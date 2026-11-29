// Offscreen document (one per browser, created by background.js): analyses still images for every tab. It is
// cross-origin isolated (COOP/COEP in the manifest), so ONNX Runtime runs multithreaded here. Images are fetched
// from the extension origin without cookies, so cross-origin pictures are readable; only categories leave.
const CACHE_MAX = 3000;
const MAX_BYTES = 25e6;
const IDLE_MS = 120000;
const cache = new Map(); // url -> Promise<{ categories } | { error }>
let lastUse = performance.now();

let worker = null;
const pending = new Map(); // job id -> resolve
let nextJob = 1;
function getWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js?role=image", { type: "module" });
  worker.onmessage = ({ data }) => {
    pending.get(data.job)?.(data);
    pending.delete(data.job);
  };
  worker.onerror = (e) => {
    worker.terminate();
    worker = null;
    for (const r of pending.values()) r({ error: e.message || "worker failed" });
    pending.clear();
  };
  return worker;
}
const run = (blob) => new Promise((resolve) => {
  const job = nextJob++;
  pending.set(job, resolve);
  getWorker().postMessage({ type: "image", job, blob });
});

async function analyse(url) {
  const u = new URL(url);
  if (!["http:", "https:", "data:"].includes(u.protocol)) return { error: "scheme" };
  const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) return { error: `http ${res.status}` };
  const type = res.headers.get("content-type") || "";
  if (/svg/.test(type)) return { categories: [] }; // vector art: logos and icons, not decodable in a worker
  if (Number(res.headers.get("content-length")) > MAX_BYTES) return { error: "too big" };
  const blob = await res.blob();
  if (blob.size > MAX_BYTES) return { error: "too big" };
  const r = await run(blob);
  return r.error ? { error: r.error } : { categories: r.categories };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type !== "sitr-image-run" || typeof msg.url !== "string") return;
  lastUse = performance.now();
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
  p.then(reply);
  return true;
});

// Free the models (~100 MB) when no tab has asked for a while; background.js recreates the document on demand.
setInterval(() => {
  if (performance.now() - lastUse > IDLE_MS && !pending.size) chrome.runtime.sendMessage({ type: "sitr-offscreen-idle" });
}, 30000);
