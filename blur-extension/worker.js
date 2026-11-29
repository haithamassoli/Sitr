// Inference worker. engine.js starts ?role=detect (YOLOX-Nano persons + YuNet faces) and ?role=classify (gender of
// face crops) for videos; offscreen.js starts ?role=image, which runs all three on a still image. ONNX Runtime Web,
// WASM SIMD, CPU only. Pixels never leave memory.
import * as ort from "./vendor/ort/ort.wasm.min.mjs";
import {
  CUT_DIFF, MIN_FACE_SIDE, categoryFrom, decodeYolox, decodeYunet, faceCrop, frameDiff, imageCategories, letterboxScale, nms,
} from "./lib/core.js";

const role = new URL(self.location.href).searchParams.get("role");
// Threads need cross-origin isolation, which only the offscreen document has (the video engine is an iframe in the page).
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL("./vendor/ort/", import.meta.url).href;

const PERSON = { size: 416, threshold: 0.3, nms: 0.45 };
const FACE = { size: 640, threshold: 0.7, nms: 0.3 };
// Gender of a face crop: logits [woman, man]. MobileNetV3-Large at 128 px, distilled from the Mac app's ViT on FairFace
// (Models/browser/), normalisation in the graph, so it takes 0-255 RGB. `map` scales a channel value to the input.
const GENDER = { name: "classifier", size: 128, map: (v) => v };

const sessions = {};
const session = (name) =>
  (sessions[name] ??= ort.InferenceSession.create(new URL(`./models/${name}.onnx`, import.meta.url).href, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  }));

const canvases = {};
// `shrink` < 1 draws the letterboxed image smaller inside the square (a face filling the frame becomes detectable).
function pixels(bitmap, size, sx = 0, sy = 0, sw = bitmap.width, sh = bitmap.height, letterbox = true, fill = "#727272", flip = false, shrink = 1) {
  const c = (canvases[size] ??= new OffscreenCanvas(size, size));
  const ctx = c.getContext("2d", { willReadFrequently: true });
  const r = letterbox ? letterboxScale(sw, sh, size) * shrink : null;
  ctx.setTransform(flip ? -1 : 1, 0, 0, 1, flip ? size : 0, 0);
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, size, size);
  if (r) ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw * r, sh * r);
  else ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, size, size);
  return { data: ctx.getImageData(0, 0, size, size).data, r };
}

// Planar CHW float32; `order` picks channels, `map` scales a 0-255 value.
function tensor(rgba, size, order, map) {
  const n = size * size, out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[c * n + i] = map(rgba[i * 4 + order[c]]);
  return new ort.Tensor("float32", out, [1, 3, size, size]);
}

const BGR = [2, 1, 0], RGB = [0, 1, 2];
const toUnit = (b, w, h) => [b[0] / w, b[1] / h, b[2] / w, b[3] / h];

async function persons(bitmap, threshold = PERSON.threshold, shrink = 1) {
  const s = await session("yolox_nano");
  const { data, r } = pixels(bitmap, PERSON.size, 0, 0, bitmap.width, bitmap.height, true, "#727272", false, shrink);
  const out = await s.run({ [s.inputNames[0]]: tensor(data, PERSON.size, BGR, (v) => v) });
  const dets = nms(decodeYolox(out[s.outputNames[0]].data, PERSON.size, threshold), PERSON.nms);
  return dets.map((d) => ({ box: toUnit(d.box.map((v) => v / r), bitmap.width, bitmap.height), score: d.score }));
}

async function faces(bitmap, shrink = 1) {
  const s = await session("yunet");
  const { data, r } = pixels(bitmap, FACE.size, 0, 0, bitmap.width, bitmap.height, true, "#000000", false, shrink);
  const out = await s.run({ [s.inputNames[0]]: tensor(data, FACE.size, BGR, (v) => v) });
  const heads = Object.fromEntries(s.outputNames.map((k) => [k, out[k].data]));
  const dets = nms(decodeYunet(heads, FACE.size, FACE.threshold), FACE.nms);
  return dets.map((d) => ({ box: toUnit(d.box.map((v) => v / r), bitmap.width, bitmap.height), score: d.score }));
}

async function pWoman(bitmap, [sx, sy, sw, sh] = [0, 0, bitmap.width, bitmap.height], flip = false) {
  const s = await session(GENDER.name);
  const { data } = pixels(bitmap, GENDER.size, sx, sy, sw, sh, false, "#000", flip);
  const out = await s.run({ [s.inputNames[0]]: tensor(data, GENDER.size, RGB, GENDER.map) });
  const [f, m] = out[s.outputNames[0]].data; // id2label: 0 Female, 1 Male
  return 1 / (1 + Math.exp(m - f));
}

// A still image gets one look, where a video gets many: the face is classified as cropped, mirrored, and with more
// context, and keeps a category only when all three agree. Disagreement is Unknown (hidden in strict mode).
async function faceCategory(bitmap, box) {
  const W = bitmap.width, H = bitmap.height;
  const wide = [box[0] - box[2] * 0.125, box[1] - box[3] * 0.125, box[2] * 1.25, box[3] * 1.25];
  const views = [[faceCrop(box, W, H), false], [faceCrop(box, W, H), true], [faceCrop(wide, W, H), false]];
  let category = null;
  for (const [crop, flip] of views) {
    const c = categoryFrom(await pWoman(bitmap, crop, flip));
    if (c === "unknown" || (category && c !== category)) return "unknown";
    category = c;
  }
  return category;
}

// A still image: who is in it. Faces too small to classify, and people with no face, are Unknown.
const MAX_FACES = 12;
async function image(bitmap) {
  const W = bitmap.width, H = bitmap.height;
  let p = await persons(bitmap), fs = await faces(bitmap);
  // Nobody found: a face filling the whole frame is too big for both detectors. Look again at half size.
  if (!p.length && !fs.length) [p, fs] = [await persons(bitmap, PERSON.threshold, 0.5), await faces(bitmap, 0.5)];
  p = p.map((d) => d.box.map((v, i) => v * (i % 2 ? H : W)));
  const f = fs.sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]); // the largest are classified
  const out = [];
  for (const [i, d] of f.entries()) {
    const box = d.box.map((v, k) => v * (k % 2 ? H : W));
    const small = Math.min(box[2], box[3]) < MIN_FACE_SIDE;
    out.push({ box, category: small || i >= MAX_FACES ? "unknown" : await faceCategory(bitmap, box) });
  }
  return imageCategories(p, out);
}

// The format from the first bytes: a server's Content-Type can be missing or wrong.
async function sniff(blob) {
  const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const ascii = (i, s) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (b[0] === 0x89 && ascii(1, "PNG")) return "image/png";
  if (ascii(4, "ftypavi")) return "image/avif";
  return blob.type;
}

// The frames to judge: one for a still image; for an animation (GIF, animated WebP/PNG/AVIF) up to four spread over
// it, since a later frame can show someone the first does not.
async function frames(blob) {
  const type = await sniff(blob);
  if (typeof ImageDecoder === "undefined" || !/gif|webp|png|avif/.test(type) || !(await ImageDecoder.isTypeSupported(type))) {
    return [await createImageBitmap(blob)];
  }
  const dec = new ImageDecoder({ data: blob.stream(), type });
  try {
    await dec.completed;
    const n = dec.tracks.selectedTrack?.frameCount || 1;
    const out = [];
    for (const i of new Set([0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1])) {
      const { image: frame } = await dec.decode({ frameIndex: i });
      out.push(await createImageBitmap(frame));
      frame.close();
    }
    return out;
  } finally {
    dec.close();
  }
}

// Scene cuts, per guard: compare a 32x32 thumbnail with the previous frame of the same playback generation.
const thumbs = new Map(); // guard id -> { seq, data }
function sceneCut(bitmap, id, seq) {
  const data = pixels(bitmap, 32, 0, 0, bitmap.width, bitmap.height, false).data.slice();
  const prev = thumbs.get(id);
  thumbs.set(id, { seq, data });
  return !!prev && prev.seq === seq && frameDiff(prev.data, data) > CUT_DIFF;
}

// One job at a time. Detection keeps only the newest frame; classification keeps the newest crop per track.
const queue = new Map();
let busy = false;

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.size) {
    const [key, msg] = queue.entries().next().value;
    queue.delete(key);
    try {
      if (msg.type === "image") {
        self.postMessage({ job: msg.job, started: true });
        const t0 = performance.now();
        const bitmaps = msg.bitmap ? [msg.bitmap] : await frames(msg.blob);
        const categories = [];
        for (const b of bitmaps) categories.push(...(await image(b)));
        const size = [bitmaps[0].width, bitmaps[0].height];
        for (const b of bitmaps) b.close();
        self.postMessage({ job: msg.job, categories, size, frames: bitmaps.length, ms: performance.now() - t0 });
        continue;
      }
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(msg.pixels), msg.width, msg.height));
      if (msg.type === "detect") {
        const t0 = performance.now();
        const cut = sceneCut(bitmap, msg.id, msg.seq);
        const p = await persons(bitmap);
        const f = msg.faces ? await faces(bitmap) : null;
        self.postMessage({ type: "detected", id: msg.id, seq: msg.seq, sid: msg.sid, at: msg.at, cut, persons: p, faces: f, ms: performance.now() - t0 });
      } else {
        self.postMessage({ type: "classified", id: msg.id, trackId: msg.trackId, gen: msg.gen, pWoman: await pWoman(bitmap) });
      }
      bitmap.close();
    } catch (err) {
      self.postMessage({ type: "error", job: msg.job, id: msg.id, sid: msg.sid, trackId: msg.trackId, error: String(err?.message || err) });
    }
  }
  busy = false;
}

self.onmessage = ({ data: msg }) => {
  if (msg.type === "warmup") {
    const names = { detect: ["yolox_nano", "yunet"], classify: [GENDER.name], image: ["yolox_nano", "yunet", GENDER.name] }[role];
    Promise.all(names.map(session)).then(
      () => self.postMessage({ type: "ready", role }),
      (err) => self.postMessage({ type: "error", error: String(err?.message || err) }),
    );
    return;
  }
  const key = msg.type === "image" ? `image:${msg.job}` : msg.type === "detect" ? `frame:${msg.id}` : `${msg.id}:${msg.trackId}`;
  queue.delete(key);
  if (msg.type === "classify" && queue.size >= 4) {
    const [oldest, old] = queue.entries().next().value;
    queue.delete(oldest);
    self.postMessage({ type: "error", id: old.id, trackId: old.trackId, error: "dropped" });
  }
  queue.set(key, msg);
  pump();
};
