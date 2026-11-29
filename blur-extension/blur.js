// Content-script module (loaded by content.js). Finds <video> elements, samples frames at FPS into the engine iframe,
// tracks the people it returns, and paints the chosen cover on a canvas laid over each video every animation frame.
import {
  Tracker, normalizeSettings, siteEnabled, shouldHide, categoryFrom, fitRect, intersect, pad, faceCrop,
} from "./lib/core.js";

const FPS = 8;
const SAMPLE_LONG_SIDE = 640;
const MIN_W = 120, MIN_H = 68;
const MIN_FACE_PX = 32; // smaller faces stay Unknown (Mac app rule)
const STALL_MS = 1500; // a playing video with no detection for this long counts as unsure
// Re-classify often while unsure, and keep re-checking people who are shown: the ViT can flip on a profile or a
// blurry frame, and showing someone is the costly mistake. Hidden people are re-checked rarely.
const RECHECK_UNKNOWN_MS = 700, RECHECK_SHOWN_MS = 1500, RECHECK_HIDDEN_MS = 4000;
const REVEAL_AFTER = 3; // consecutive confident results before a person is shown; hiding takes one

const top = location.ancestorOrigins?.length ? location.ancestorOrigins[location.ancestorOrigins.length - 1] : location.origin;
const host = (() => { try { return new URL(top).hostname; } catch { return location.hostname; } })();
let settings = normalizeSettings();
const on = () => siteEnabled(settings, host);

// ---- engine (hidden extension iframe, one per frame that has a video) ----
let engine = null;
const guards = new Map(); // id -> Guard

function getEngine() {
  if (engine?.frame.isConnected) return engine;
  engine?.port.close();
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("engine.html");
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed!important;width:0!important;height:0!important;border:0!important;opacity:0!important;pointer-events:none!important";
  const channel = new MessageChannel();
  const e = { frame, port: channel.port1, connected: false };
  frame.addEventListener("load", () => frame.contentWindow.postMessage("sitr-blur-connect", new URL(frame.src).origin, [channel.port2]), { once: true });
  e.port.onmessage = ({ data }) => {
    if (data.type === "connected") {
      e.connected = true;
      e.port.postMessage({ type: "warmup", role: "detect" });
      if (settings.target !== "everyone") e.port.postMessage({ type: "warmup", role: "classify" });
      return;
    }
    if (data.type === "error" && data.error !== "dropped") console.warn("[sitr-blur]", data.error);
    guards.get(data.id)?.onEngine(data);
  };
  (document.body || document.documentElement).append(frame);
  return (engine = e);
}

const send = (msg) => getEngine().port.postMessage(msg, [msg.pixels]);

// Frames cross into the engine as plain RGBA buffers. Transferring a video-backed ImageBitmap to the extension
// process hung the page's renderer in Chrome 152, so pixels are read here (a few ms at 640 px) and moved, not copied.
const grabCanvas = new OffscreenCanvas(1, 1);
const grabCtx = grabCanvas.getContext("2d", { willReadFrequently: true });
function grab(v, [sx, sy, sw, sh], width, height) {
  if (grabCanvas.width !== width || grabCanvas.height !== height) {
    grabCanvas.width = width;
    grabCanvas.height = height;
  }
  grabCtx.drawImage(v, sx, sy, sw, sh, 0, 0, width, height);
  return { pixels: grabCtx.getImageData(0, 0, width, height).data.buffer, width, height };
}

// ---- per-video guard ----
const probe = new OffscreenCanvas(2, 2).getContext("2d", { willReadFrequently: true });
const tmp = new OffscreenCanvas(1, 1);
const tmpCtx = tmp.getContext("2d");
const base = new OffscreenCanvas(1, 1);
const baseCtx = base.getContext("2d");
let nextId = 1;

class Guard {
  id = nextId++;
  tracker = new Tracker();
  seq = 0;
  inFlightSince = 0;
  lastSampleAt = 0;
  lastMediaTime = -1;
  lastResultAt = 0;
  warm = false; // a detection has arrived since the last load/seek
  readable = null;
  readableSrc = null;
  lastPaint = 0;
  frames = 0;
  fit = "contain";

  constructor(video) {
    this.video = video;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "sitr-blur-overlay";
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.style.cssText = "position:absolute!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;display:none";
    this.ctx = this.canvas.getContext("2d");
    this.reset = () => { this.tracker.clear(); this.seq++; this.inFlightSince = 0; this.warm = false; this.readable = null; };
    for (const ev of ["seeking", "emptied", "loadstart"]) video.addEventListener(ev, this.reset);
  }

  destroy() {
    for (const ev of ["seeking", "emptied", "loadstart"]) this.video.removeEventListener(ev, this.reset);
    this.canvas.remove();
  }

  checkReadable() {
    const v = this.video;
    if (v.mediaKeys) return (this.readable = false); // EME/DRM frames are black or blocked
    if (this.readable !== null && this.readableSrc === v.currentSrc) return this.readable;
    this.readableSrc = v.currentSrc;
    try {
      probe.drawImage(v, 0, 0, 2, 2);
      probe.getImageData(0, 0, 1, 1);
      this.readable = true;
    } catch {
      this.readable = false;
    }
    return this.readable;
  }

  sample(now) {
    const v = this.video;
    if (this.inFlightSince && now - this.inFlightSince < 4000) return;
    if (now - this.lastSampleAt < 1000 / FPS || v.readyState < 2 || !v.videoWidth) return;
    // Paused on a frame already analysed: re-sample at 1 Hz only while someone is still unclassified.
    if (v.paused && v.currentTime === this.lastMediaTime && this.warm &&
      (now - this.lastSampleAt < 1000 || settings.target === "everyone" || !this.tracker.tracks.some((t) => t.category === "unknown"))) return;
    this.lastSampleAt = now;
    this.lastMediaTime = v.currentTime;
    if (!this.checkReadable()) return;
    const k = Math.min(1, SAMPLE_LONG_SIDE / Math.max(v.videoWidth, v.videoHeight));
    this.inFlightSince = now;
    const seq = this.seq;
    try {
      const frame = grab(v, [0, 0, v.videoWidth, v.videoHeight], Math.round(v.videoWidth * k), Math.round(v.videoHeight * k));
      const faces = settings.target !== "everyone" && (this.frames++ % 4 === 0 || this.tracker.tracks.some((t) => t.category === "unknown"));
      send({ type: "detect", id: this.id, seq, faces, ...frame });
    } catch {
      this.inFlightSince = 0;
    }
  }

  onEngine(msg) {
    const now = performance.now();
    if (msg.type === "detected") {
      this.inFlightSince = 0;
      if (msg.seq !== this.seq) return; // frame from before a seek or source change
      this.tracker.update(msg.persons.map((p) => p.box), now);
      if (msg.faces) this.tracker.assignFaces(msg.faces.map((f) => f.box), now);
      this.warm = true;
      this.lastResultAt = now;
      this.classify(now);
      this.canvas.dataset.sitrBlur = JSON.stringify({
        ms: Math.round(msg.ms), people: this.tracker.tracks.length, faces: msg.faces?.length ?? null,
        tracks: this.tracker.tracks.map((t) => ({ id: t.id, category: t.category, p: t.pWoman == null ? null : +t.pWoman.toFixed(2), hidden: shouldHide(t.category, settings) })),
      });
    } else if (msg.type === "classified") {
      const category = categoryFrom(msg.pWoman);
      this.tracker.classified(msg.trackId, category, shouldHide(category, settings) ? 1 : REVEAL_AFTER, msg.pWoman);
    } else if (msg.type === "error") {
      if (msg.trackId != null) this.tracker.classified(msg.trackId, "unknown", 1);
      else if (msg.seq === this.seq || msg.seq == null) this.inFlightSince = 0;
    }
  }

  classify(now) {
    if (settings.target === "everyone") return;
    const v = this.video, vw = v.videoWidth, vh = v.videoHeight;
    const due = this.tracker.tracks
      .filter((t) => t.face?.at === now && !t.pending && now - t.classifiedAt > recheckMs(t))
      .filter((t) => Math.max(t.face.box[2] * vw, t.face.box[3] * vh) >= MIN_FACE_PX)
      .sort((a, b) => b.face.box[2] * b.face.box[3] - a.face.box[2] * a.face.box[3])
      .slice(0, 3);
    for (const t of due) {
      const f = t.face.box;
      t.pending = true;
      t.classifiedAt = now;
      try {
        send({ type: "classify", id: this.id, trackId: t.id, ...grab(v, faceCrop([f[0] * vw, f[1] * vh, f[2] * vw, f[3] * vh], vw, vh), 224, 224) });
      } catch {
        t.pending = false;
      }
    }
  }

  visible() {
    const v = this.video;
    return v.isConnected && v.offsetWidth >= MIN_W && v.offsetHeight >= MIN_H && (v.offsetParent !== null || document.fullscreenElement?.contains(v));
  }

  frame(now) {
    const v = this.video, c = this.canvas;
    const dt = now - (this.lastPaint || now);
    this.lastPaint = now;
    if (!on() || !this.visible()) {
      c.style.display = "none";
      return;
    }
    if (v.paused) this.tracker.hold(dt);
    else this.tracker.expire(now);
    this.sample(now);

    if (c.previousElementSibling !== v) v.after(c);
    const w = v.offsetWidth, h = v.offsetHeight;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
      const cs = getComputedStyle(v);
      this.fit = cs.objectFit || "contain";
      c.style.zIndex = cs.zIndex === "auto" ? "" : cs.zIndex;
    }
    const s = c.style;
    if (s.left !== `${v.offsetLeft}px`) s.left = `${v.offsetLeft}px`;
    if (s.top !== `${v.offsetTop}px`) s.top = `${v.offsetTop}px`;
    if (s.width !== `${w}px`) { s.width = `${w}px`; s.height = `${h}px`; }
    s.display = "";

    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);
    if (!v.videoWidth || v.readyState < 2) return;
    const fr = fitRect(v.videoWidth, v.videoHeight, w, h, this.fit);
    const unsure = this.readable === false || !this.warm || (!v.paused && now - this.lastResultAt > STALL_MS);
    const hidden = this.tracker.tracks.filter((t) => shouldHide(t.category, settings));
    if ((unsure && settings.failClosed) || (settings.shape === "frame" && hidden.length)) {
      cover(ctx, v, fr, fr, "rect");
      return;
    }
    if (this.readable === false) return;
    for (const t of hidden) {
      const r = pad(t.rect, settings.padding);
      cover(ctx, v, fr, [fr[0] + r[0] * fr[2], fr[1] + r[1] * fr[3], r[2] * fr[2], r[3] * fr[3]], settings.shape);
    }
  }
}

// Paint one cover. `box` and `fr` (where the video frame sits) are canvas pixels.
function cover(ctx, v, fr, box, shape) {
  const [x, y, w, h] = box;
  ctx.save();
  ctx.beginPath();
  if (shape === "ellipse") ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, 2 * Math.PI);
  else if (shape === "rounded") ctx.roundRect(x, y, w, h, Math.min(w, h) * 0.2);
  else ctx.rect(x, y, w, h);
  ctx.clip();
  const i = intersect(box, fr);
  if (settings.style === "solid" || !i || v.readyState < 2) {
    ctx.fillStyle = settings.color;
    ctx.fillRect(x, y, w, h);
  } else {
    const sx = v.videoWidth / fr[2], sy = v.videoHeight / fr[3];
    const src = [(i[0] - fr[0]) * sx, (i[1] - fr[1]) * sy, i[2] * sx, i[3] * sy];
    const t = settings.intensity;
    if (settings.style === "pixelate") {
      const block = 4 + t * 0.6;
      draw(tmp, tmpCtx, v, src, Math.ceil(i[2] / block), Math.ceil(i[3] / block));
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, ...i);
    } else {
      // A coarse, unrecognisable base first, so the soft edges of the blur never show the sharp video beneath.
      const radius = 2 + t * 0.4, q = 0.25;
      draw(base, baseCtx, v, src, Math.ceil(i[2] / 24), Math.ceil(i[3] / 24));
      ctx.drawImage(base, 0, 0, base.width, base.height, ...i);
      draw(tmp, tmpCtx, v, src, Math.ceil(i[2] * q), Math.ceil(i[3] * q), `blur(${radius * q}px)`);
      ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, ...i);
    }
  }
  ctx.restore();
}

// Resizing a canvas resets its context state, so the filter is set after any resize.
function draw(canvas, ctx, v, src, w, h, filter = "none") {
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = Math.max(1, w);
    canvas.height = Math.max(1, h);
  }
  ctx.filter = filter;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(v, ...src, 0, 0, canvas.width, canvas.height);
}

function recheckMs(t) {
  if (t.category === "unknown") return RECHECK_UNKNOWN_MS;
  return shouldHide(t.category, settings) ? RECHECK_HIDDEN_MS : RECHECK_SHOWN_MS;
}

// ---- discovery and the shared animation loop ----
const byVideo = new Map(); // video -> Guard
let raf = 0;

function scan() {
  for (const v of document.querySelectorAll("video")) {
    if (!byVideo.has(v)) {
      const g = new Guard(v);
      byVideo.set(v, g);
      guards.set(g.id, g);
    }
  }
  for (const [v, g] of byVideo) {
    if (!v.isConnected) {
      g.destroy();
      byVideo.delete(v);
      guards.delete(g.id);
    }
  }
  if (byVideo.size && !raf) raf = requestAnimationFrame(loop);
}

function loop(now) {
  raf = 0;
  for (const g of byVideo.values()) g.frame(now);
  if (byVideo.size) raf = requestAnimationFrame(loop);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.settings) settings = normalizeSettings(changes.settings.newValue);
});
const ready = chrome.storage.sync.get("settings").then((r) => { settings = normalizeSettings(r.settings); }, () => {});
ready.then(scan);
setInterval(scan, 1000);
document.addEventListener("play", scan, true);
