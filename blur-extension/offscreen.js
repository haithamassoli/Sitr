// Offscreen document (one per browser, created by background.js): analyses still images for every tab. It is
// cross-origin isolated (COOP/COEP in the manifest), so ONNX Runtime runs multithreaded here. Images are fetched
// from the extension origin without cookies, so cross-origin pictures are readable; only categories leave.
import { isPublicHost } from "./lib/core.js";

const CACHE_MAX = 3000;
const MAX_BYTES = 20e6;
const JOB_MS = 20000; // a job running this long means a stuck worker: replace it
const FETCH_MS = 15000;
const MAX_QUEUE = 24; // requests being answered, all tabs together; beyond this, tabs are asked to come back
const IDLE_MS = 120000;
const cache = new Map(); // url -> Promise<{ categories, size } | { error }>
let lastUse = performance.now();
let open = 0; // requests being answered (fetch + inference)

let worker = null;
const pending = new Map(); // job id -> resolve
let nextJob = 1;
function resetWorker(error) {
  worker?.terminate();
  worker = null;
  for (const r of pending.values()) r({ error });
  pending.clear();
}
function getWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js?role=image", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.started) return started(data.job);
    pending.get(data.job)?.(data);
    pending.delete(data.job);
  };
  worker.onerror = (e) => resetWorker(e.message || "worker failed");
  return worker;
}
// The deadline starts when the worker picks a job up, not while it waits behind other tabs' jobs.
const timers = new Map();
const started = (job) => timers.set(job, setTimeout(() => resetWorker("timeout"), JOB_MS));
const run = (data, transfer = []) => new Promise((resolve) => {
  const job = nextJob++;
  pending.set(job, (r) => {
    clearTimeout(timers.get(job));
    timers.delete(job);
    resolve(r);
  });
  getWorker().postMessage({ type: "image", job, ...data }, transfer);
});

// The body, read up to MAX_BYTES: Content-Length can be missing or wrong.
async function body(res) {
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      reader.cancel();
      throw new Error("too big");
    }
    parts.push(value);
  }
  return new Blob(parts, { type: res.headers.get("content-type") || "" });
}

// SVG can't be decoded in a worker: rasterise it here (it may be an illustration of a person, not only an icon).
async function rasterise(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || 300, h = img.naturalHeight || 150, k = Math.min(1, 1024 / Math.max(w, h));
    return await createImageBitmap(img, { resizeWidth: Math.round(w * k), resizeHeight: Math.round(h * k) });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function analyse(url) {
  const u = new URL(url);
  if (u.protocol !== "data:") {
    if (!["http:", "https:"].includes(u.protocol)) return { error: "scheme" };
    if (!isPublicHost(u.hostname)) return { error: "private host" };
  }
  // no-store: the copy is analysed in memory and never lands in the HTTP cache on disk. The deadline covers the body.
  // Redirects are refused, so a public URL can't bounce the request into the user's network (the page's own copy
  // or "cover when unsure" takes over).
  const res = await fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) return { error: `http ${res.status}` };
  const blob = await body(res);
  const r = /^image\/svg\+xml/.test(blob.type) ? await rasterise(blob).then((b) => run({ bitmap: b }, [b])) : await run({ blob });
  return r.error ? { error: r.error } : { categories: r.categories, size: r.size };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Only background.js routes requests here; content scripts (which have a tab) go through it.
  if (msg?.type !== "sitr-image-run" || typeof msg.url !== "string" || sender.tab) return;
  lastUse = performance.now();
  if (!cache.has(msg.url) && open >= MAX_QUEUE) {
    reply({ error: "busy", busy: true });
    return;
  }
  open++;
  // data: URLs are one-off page encodings; caching them would only hold memory.
  let p = cache.get(msg.url);
  if (!p) {
    p = analyse(msg.url).catch((err) => ({ error: String(err?.message || err) }));
    if (!msg.url.startsWith("data:")) {
      cache.set(msg.url, p);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      p.then((r) => { if (r.error) cache.delete(msg.url); }); // a failed fetch may work next time
    }
  }
  p.then((r) => {
    open--;
    lastUse = performance.now();
    reply(r);
  });
  return true;
});

// Free the models when no tab has asked for a while; background.js recreates the document on demand.
setInterval(() => {
  if (!open && performance.now() - lastUse > IDLE_MS) chrome.runtime.sendMessage({ type: "sitr-offscreen-idle" });
}, 30000);
