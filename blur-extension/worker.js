// Inference worker, started twice by engine.js: ?role=detect (YOLOX-Nano persons + YuNet faces) and ?role=classify
// (FairFace ViT on face crops). ONNX Runtime Web, WASM SIMD, one thread, CPU only. Frames arrive as RGBA buffers and
// never leave memory.
import * as ort from "./vendor/ort/ort.wasm.min.mjs";
import { CUT_DIFF, decodeYolox, decodeYunet, frameDiff, letterboxScale, nms } from "./lib/core.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL("./vendor/ort/", import.meta.url).href;

const role = new URL(self.location.href).searchParams.get("role");
const PERSON = { size: 416, threshold: 0.3, nms: 0.45 };
const FACE = { size: 640, threshold: 0.7, nms: 0.3 };
const GENDER = 224;

const sessions = {};
const session = (name) =>
  (sessions[name] ??= ort.InferenceSession.create(new URL(`./models/${name}.onnx`, import.meta.url).href, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  }));

const canvases = {};
function pixels(bitmap, size, sx = 0, sy = 0, sw = bitmap.width, sh = bitmap.height, letterbox = true, fill = "#727272") {
  const c = (canvases[size] ??= new OffscreenCanvas(size, size));
  const ctx = c.getContext("2d", { willReadFrequently: true });
  const r = letterbox ? letterboxScale(sw, sh, size) : null;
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

async function persons(bitmap) {
  const s = await session("yolox_nano");
  const { data, r } = pixels(bitmap, PERSON.size, 0, 0, bitmap.width, bitmap.height, true, "#727272");
  const out = await s.run({ [s.inputNames[0]]: tensor(data, PERSON.size, BGR, (v) => v) });
  const dets = nms(decodeYolox(out[s.outputNames[0]].data, PERSON.size, PERSON.threshold), PERSON.nms);
  return dets.map((d) => ({ box: toUnit(d.box.map((v) => v / r), bitmap.width, bitmap.height), score: d.score }));
}

async function faces(bitmap) {
  const s = await session("yunet");
  const { data, r } = pixels(bitmap, FACE.size, 0, 0, bitmap.width, bitmap.height, true, "#000000");
  const out = await s.run({ [s.inputNames[0]]: tensor(data, FACE.size, BGR, (v) => v) });
  const heads = Object.fromEntries(s.outputNames.map((k) => [k, out[k].data]));
  const dets = nms(decodeYunet(heads, FACE.size, FACE.threshold), FACE.nms);
  return dets.map((d) => ({ box: toUnit(d.box.map((v) => v / r), bitmap.width, bitmap.height), score: d.score }));
}

async function pWoman(bitmap) {
  const s = await session("gender");
  const { data } = pixels(bitmap, GENDER, 0, 0, bitmap.width, bitmap.height, false);
  const out = await s.run({ [s.inputNames[0]]: tensor(data, GENDER, RGB, (v) => v / 127.5 - 1) });
  const [f, m] = out[s.outputNames[0]].data; // id2label: 0 Female, 1 Male
  return 1 / (1 + Math.exp(m - f));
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
      self.postMessage({ type: "error", id: msg.id, sid: msg.sid, trackId: msg.trackId, error: String(err?.message || err) });
    }
  }
  busy = false;
}

self.onmessage = ({ data: msg }) => {
  if (msg.type === "warmup") {
    const names = role === "detect" ? ["yolox_nano", "yunet"] : ["gender"];
    Promise.all(names.map(session)).then(
      () => self.postMessage({ type: "ready", role }),
      (err) => self.postMessage({ type: "error", error: String(err?.message || err) }),
    );
    return;
  }
  const key = msg.type === "detect" ? `frame:${msg.id}` : `${msg.id}:${msg.trackId}`;
  queue.delete(key);
  if (msg.type === "classify" && queue.size >= 4) {
    const [oldest, old] = queue.entries().next().value;
    queue.delete(oldest);
    self.postMessage({ type: "error", id: old.id, trackId: old.trackId, error: "dropped" });
  }
  queue.set(key, msg);
  pump();
};
