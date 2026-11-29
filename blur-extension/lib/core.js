// Pure logic shared by the content script and the inference worker. No DOM, no chrome.*: node --test runs it as is.
// Boxes are [x, y, w, h]. Tracker and content script use 0..1 units of the video frame.

export const DEFAULTS = Object.freeze({
  enabled: true,
  target: "women", // women | men | everyone
  strict: true, // also hide people the classifier is unsure about, and people not classified yet
  shape: "rounded", // rect | rounded | ellipse | frame (cover the whole video while someone hidden is on screen)
  style: "blur", // blur | pixelate | solid
  color: "#101418",
  intensity: 60, // 1..100
  padding: 15, // percent of the box, each side
  failClosed: true, // cover the whole video while loading, after a seek, or when its pixels cannot be read
  disabledSites: [],
});

const ONE_OF = { target: ["women", "men", "everyone"], shape: ["rect", "rounded", "ellipse", "frame"], style: ["blur", "pixelate", "solid"] };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Storage is written by our popup, but anything stored is still validated before use.
export function normalizeSettings(raw) {
  const s = { ...DEFAULTS };
  if (!raw || typeof raw !== "object") return s;
  for (const k of ["enabled", "strict", "failClosed"]) if (typeof raw[k] === "boolean") s[k] = raw[k];
  for (const [k, ok] of Object.entries(ONE_OF)) if (ok.includes(raw[k])) s[k] = raw[k];
  if (typeof raw.color === "string" && /^#[0-9a-f]{6}$/i.test(raw.color)) s.color = raw.color;
  if (Number.isFinite(raw.intensity)) s.intensity = clamp(Math.round(raw.intensity), 1, 100);
  if (Number.isFinite(raw.padding)) s.padding = clamp(Math.round(raw.padding), 0, 50);
  if (Array.isArray(raw.disabledSites)) s.disabledSites = raw.disabledSites.filter((h) => typeof h === "string").slice(0, 500);
  return s;
}

export const siteEnabled = (s, host) => s.enabled && !s.disabledSites.includes(host);

// Category is "woman" | "man" | "unknown". Unclassified tracks are "unknown", so strict mode covers them from the first frame.
export function shouldHide(category, s) {
  if (s.target === "everyone") return true;
  if (category === "unknown") return s.strict;
  return (s.target === "women") === (category === "woman");
}

// Same rule as the Mac app (Models/dist/SOURCE.md): below 0.80 either way is Unknown.
export const CONFIDENCE = 0.8;
export const categoryFrom = (pWoman) => (pWoman >= CONFIDENCE ? "woman" : 1 - pWoman >= CONFIDENCE ? "man" : "unknown");

export function iou(a, b) {
  const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

// Fraction of `inner` that lies inside `outer`.
export function coverage(inner, outer) {
  const ix = Math.max(0, Math.min(inner[0] + inner[2], outer[0] + outer[2]) - Math.max(inner[0], outer[0]));
  const iy = Math.max(0, Math.min(inner[1] + inner[3], outer[1] + outer[3]) - Math.max(inner[1], outer[1]));
  const area = inner[2] * inner[3];
  return area > 0 ? (ix * iy) / area : 0;
}

// Greedy NMS over {box, score}, highest score first.
export function nms(dets, threshold) {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const keep = [];
  for (const d of sorted) if (keep.every((k) => iou(k.box, d.box) < threshold)) keep.push(d);
  return keep;
}

// Fit a w x h image into a size x size square, top-left aligned (YOLOX's and YuNet's letterbox).
export const letterboxScale = (w, h, size) => Math.min(size / w, size / h);

// YOLOX output [n, 85] with raw grid offsets (exported with decode_in_inference=False): cx, cy, log w, log h, obj, 80 classes.
// Only COCO class 0 (person). Returns boxes in model-input pixels.
export function decodeYolox(data, size, threshold, strides = [8, 16, 32]) {
  const out = [];
  let row = 0;
  for (const s of strides) {
    const g = size / s;
    for (let gy = 0; gy < g; gy++) {
      for (let gx = 0; gx < g; gx++, row++) {
        const o = row * 85;
        const score = data[o + 4] * data[o + 5];
        if (score < threshold) continue;
        const w = Math.exp(data[o + 2]) * s, h = Math.exp(data[o + 3]) * s;
        const cx = (data[o] + gx) * s, cy = (data[o + 1] + gy) * s;
        out.push({ box: [cx - w / 2, cy - h / 2, w, h], score });
      }
    }
  }
  return out;
}

// YuNet 2023mar heads (OpenCV FaceDetectorYN decode): per stride, cls/obj [n,1], bbox [n,4]. Boxes in model-input pixels.
export function decodeYunet(outputs, size, threshold, strides = [8, 16, 32]) {
  const out = [];
  for (const s of strides) {
    const cls = outputs[`cls_${s}`], obj = outputs[`obj_${s}`], bbox = outputs[`bbox_${s}`];
    const cols = size / s;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (score < threshold) continue;
      const cx = ((i % cols) + bbox[i * 4]) * s, cy = (Math.floor(i / cols) + bbox[i * 4 + 1]) * s;
      const w = Math.exp(bbox[i * 4 + 2]) * s, h = Math.exp(bbox[i * 4 + 3]) * s;
      out.push({ box: [cx - w / 2, cy - h / 2, w, h], score });
    }
  }
  return out;
}

// Square face crop of 1.4x the longer side around the centre, clamped to the frame (Mac app rule). Units of the frame.
export function faceCrop(box, frameW, frameH) {
  const side = Math.min(Math.max(box[2], box[3]) * 1.4, frameW, frameH);
  const x = clamp(box[0] + box[2] / 2 - side / 2, 0, frameW - side);
  const y = clamp(box[1] + box[3] / 2 - side / 2, 0, frameH - side);
  return [x, y, side, side];
}

// Where the video frame lands inside its element, for its CSS object-fit (contain is the <video> default).
// ponytail: centred only; object-position other than 50% 50% is rare on video sites.
export function fitRect(videoW, videoH, elW, elH, fit = "contain") {
  if (!videoW || !videoH || fit === "fill") return [0, 0, elW, elH];
  let scale = (fit === "cover" ? Math.max : Math.min)(elW / videoW, elH / videoH);
  if (fit === "none") scale = 1;
  if (fit === "scale-down") scale = Math.min(1, elW / videoW, elH / videoH);
  const w = videoW * scale, h = videoH * scale;
  return [(elW - w) / 2, (elH - h) / 2, w, h];
}

export function intersect(a, b) {
  const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]);
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - x, h = Math.min(a[1] + a[3], b[1] + b[3]) - y;
  return w > 0 && h > 0 ? [x, y, w, h] : null;
}

export function pad(box, percent) {
  const dx = (box[2] * percent) / 100, dy = (box[3] * percent) / 100;
  return [box[0] - dx, box[1] - dy, box[2] + 2 * dx, box[3] + 2 * dy];
}

// Port of Sources/SitrCore/Tracker.swift. Times in ms. Category evidence comes from the classifier, at most a few
// times per second, so a flip needs at most FLIP consecutive results instead of the app's 3 frames.
export class Tracker {
  static MATCH_IOU = 0.3;
  static SMOOTHING = 0.5;
  static PERSIST_MS = 500;
  static FLIP = 2;

  tracks = [];
  #nextId = 1;

  update(boxes, now) {
    const pairs = [];
    this.tracks.forEach((t, ti) => boxes.forEach((b, bi) => {
      const v = iou(t.rect, b);
      if (v >= Tracker.MATCH_IOU) pairs.push([v, ti, bi]);
    }));
    pairs.sort((a, b) => b[0] - a[0]);
    const usedT = new Set(), usedB = new Set();
    for (const [, ti, bi] of pairs) {
      if (usedT.has(ti) || usedB.has(bi)) continue;
      usedT.add(ti); usedB.add(bi);
      const t = this.tracks[ti], a = Tracker.SMOOTHING;
      t.rect = t.rect.map((v, i) => v + (boxes[bi][i] - v) * a);
      t.lastSeen = now;
      t.hits++;
    }
    boxes.forEach((b, bi) => {
      if (!usedB.has(bi)) this.tracks.push({ id: this.#nextId++, rect: b, category: "unknown", lastSeen: now, hits: 1, contrary: null, contraryHits: 0, face: null, pending: false, classifiedAt: -Infinity });
    });
    this.expire(now);
  }

  expire(now) {
    this.tracks = this.tracks.filter((t) => now - t.lastSeen <= Tracker.PERSIST_MS);
  }

  // Shift lastSeen so a pause doesn't age tracks out.
  hold(ms) {
    for (const t of this.tracks) t.lastSeen += ms;
  }

  clear() {
    this.tracks = [];
  }

  // Attach each face to the smallest track that contains most of it.
  assignFaces(faces, now) {
    for (const f of faces) {
      let best = null;
      for (const t of this.tracks) {
        if (coverage(f, t.rect) < 0.6) continue;
        if (!best || t.rect[2] * t.rect[3] < best.rect[2] * best.rect[3]) best = t;
      }
      if (best) best.face = { box: f, at: now };
    }
  }

  // One classifier result. A track takes a new category after `needed` consecutive results agree; the content script
  // passes 1 when that category gets hidden and 3 when it gets shown, so hiding is fast and revealing needs
  // confirmation. A low-confidence result breaks the streak and changes nothing.
  classified(id, category, needed = Tracker.FLIP, pWoman = null) {
    const t = this.tracks.find((x) => x.id === id);
    if (!t) return;
    t.pending = false;
    if (pWoman != null) t.pWoman = pWoman;
    if (category === "unknown" || category === t.category) {
      t.contrary = null;
      t.contraryHits = 0;
      return;
    }
    if (category === t.contrary) t.contraryHits++;
    else Object.assign(t, { contrary: category, contraryHits: 1 });
    if (t.contraryHits >= needed) Object.assign(t, { category, contrary: null, contraryHits: 0 });
  }
}
