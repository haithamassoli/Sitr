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
  images: true, // also hide people in <img> (whole image)
  disabledSites: [],
});

const ONE_OF = { target: ["women", "men", "everyone"], shape: ["rect", "rounded", "ellipse", "frame"], style: ["blur", "pixelate", "solid"] };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Storage is written by our popup, but anything stored is still validated before use.
export function normalizeSettings(raw) {
  const s = { ...DEFAULTS };
  if (!raw || typeof raw !== "object") return s;
  for (const k of ["enabled", "strict", "failClosed", "images"]) if (typeof raw[k] === "boolean") s[k] = raw[k];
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

// Scene-cut test on two small RGBA thumbnails of the same size: mean absolute luma change, 0..1.
// ponytail: global threshold (CUT_DIFF); a fast pan over high-contrast texture can trip it, which only costs a
// re-classification. A histogram or per-block test is the upgrade if that shows up.
export const CUT_DIFF = 0.18;
export function frameDiff(a, b) {
  let sum = 0;
  const n = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(0.299 * (a[i] - b[i]) + 0.587 * (a[i + 1] - b[i + 1]) + 0.114 * (a[i + 2] - b[i + 2]));
  }
  return n ? sum / n / 255 : 0;
}

// Port of Sources/SitrCore/Tracker.swift. Times in ms. Category evidence comes from the classifier a few times a
// second, so the number of results a category change needs is set per call (see classified).
export class Tracker {
  static MATCH_IOU = 0.3;
  static SMOOTHING = 0.5;
  static PERSIST_MS = 500;

  tracks = [];
  #nextId = 1;

  update(boxes, now) {
    const pairs = [];
    this.tracks.forEach((t, ti) => boxes.forEach((b, bi) => {
      const v = iou(t.rect, b);
      if (v >= Tracker.MATCH_IOU) pairs.push([v, ti, bi]);
    }));
    pairs.sort((a, b) => b[0] - a[0]);
    // A track that could be two boxes, or a box that could be two tracks: people crossing. Ids may swap, so the
    // categories of everyone involved are forgotten rather than carried onto the wrong person.
    const perT = new Map(), perB = new Map();
    for (const [, ti, bi] of pairs) {
      perT.set(ti, (perT.get(ti) || 0) + 1);
      perB.set(bi, (perB.get(bi) || 0) + 1);
    }
    const ambiguous = new Set(pairs.filter(([, ti, bi]) => perT.get(ti) > 1 || perB.get(bi) > 1).map(([, ti]) => ti));
    for (const ti of ambiguous) this.#forget(this.tracks[ti]);
    const usedT = new Set(), usedB = new Set();
    for (const [, ti, bi] of pairs) {
      if (usedT.has(ti) || usedB.has(bi)) continue;
      usedT.add(ti); usedB.add(bi);
      const t = this.tracks[ti], a = Tracker.SMOOTHING;
      t.rect = t.rect.map((v, i) => v + (boxes[bi][i] - v) * a);
      t.last = boxes[bi];
      t.lastSeen = now;
      t.hits++;
    }
    boxes.forEach((b, bi) => {
      if (usedB.has(bi)) return;
      this.tracks.push({
        id: this.#nextId++, gen: 0, rect: b, last: b, category: "unknown", lastSeen: now, hits: 1, contrary: null,
        contraryHits: 0, face: null, pending: false, classifiedAt: -Infinity, verifiedAt: -Infinity, pWoman: null,
      });
    });
    // Expiry only runs when a detection arrives, so a slow or stalled detector keeps people covered (the content
    // script's stall timer then covers the whole video) instead of letting tracks lapse between results.
    this.tracks = this.tracks.filter((t) => now - t.lastSeen <= Tracker.PERSIST_MS);
  }

  clear() {
    this.tracks = [];
  }

  // Scene cut: the person in a box may now be somebody else. Keep the boxes, forget who they were, and ignore
  // classifier replies still in flight for the old generation.
  cut() {
    for (const t of this.tracks) this.#forget(t);
  }

  #forget(t) {
    Object.assign(t, { gen: t.gen + 1, category: "unknown", contrary: null, contraryHits: 0, face: null, pending: false, classifiedAt: -Infinity, verifiedAt: -Infinity, pWoman: null });
  }

  get(id) {
    return this.tracks.find((t) => t.id === id);
  }

  // Where to paint: the smoothed box grown to include the latest detection, so smoothing never trails a mover.
  static coverBox(t) {
    const x = Math.min(t.rect[0], t.last[0]), y = Math.min(t.rect[1], t.last[1]);
    return [x, y, Math.max(t.rect[0] + t.rect[2], t.last[0] + t.last[2]) - x, Math.max(t.rect[1] + t.rect[3], t.last[1] + t.last[3]) - y];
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

  // One classifier result for track `id` as of generation `gen`. A track takes a new category, "unknown" included,
  // after `needed` consecutive results agree; the content script passes 1 when that category gets hidden and 3 when
  // it gets shown, so hiding is fast and revealing needs confirmation. verifiedAt is the last result that agreed.
  classified(id, gen, category, needed, pWoman, now) {
    const t = this.get(id);
    if (!t || t.gen !== gen) return;
    t.pending = false;
    t.pWoman = pWoman;
    if (category === t.category) {
      Object.assign(t, { contrary: null, contraryHits: 0, verifiedAt: now });
      return;
    }
    if (category === t.contrary) t.contraryHits++;
    else Object.assign(t, { contrary: category, contraryHits: 1 });
    if (t.contraryHits >= needed) Object.assign(t, { category, contrary: null, contraryHits: 0, verifiedAt: now });
  }
}

// ---- images ----
// Natural size below this on the short side: icons, sprites, tracking pixels. Not analysed, never covered.
export const IMAGE_MIN_SIDE = 48;
export const MIN_FACE_SIDE = 32; // pixels of the source; smaller faces stay Unknown (Sources/SitrCore/Category.swift)

// Categories for one still image. persons: boxes; faces: [{ box, category }] (category "unknown" when the face was too
// small to classify). A face belongs to the smallest person covering 60 % of it; a person with no face is Unknown,
// and a face no person box covers still counts (close-up portraits).
export function imageCategories(persons, faces) {
  const withFace = new Set();
  for (const f of faces) {
    let best = -1;
    persons.forEach((p, i) => {
      if (coverage(f.box, p) >= 0.6 && (best < 0 || p[2] * p[3] < persons[best][2] * persons[best][3])) best = i;
    });
    if (best >= 0) withFace.add(best);
  }
  return [...faces.map((f) => f.category), ...persons.filter((_, i) => !withFace.has(i)).map(() => "unknown")];
}

// CSS filter for a hidden image, from the cover style. Pixels and solid colour are SVG filters the content script adds.
export function imageFilter(s) {
  if (s.style === "solid") return "url(#sitr-blur-solid)";
  if (s.style === "pixelate") return "url(#sitr-blur-pixels)";
  return `blur(${Math.round(4 + s.intensity * 0.4)}px)`;
}

// Hosts the image engine may fetch: not loopback, private, link-local or local names. A page chooses image URLs, and
// the engine's fetch runs with the extension's privileges, so it must not reach the user's network for the page.
export function isPublicHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !h.includes(":")) return false;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
  }
  if (h.includes(":")) return !(h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89a-f]/.test(h) || h.startsWith("::ffff:"));
  return true;
}
