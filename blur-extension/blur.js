// Content-script module (loaded by content.js). Finds <video> elements, samples frames at FPS into the engine iframe,
// tracks the people it returns, and paints the chosen cover on a canvas laid over each video every animation frame.
import {
  Tracker, normalizeSettings, siteEnabled, shouldHide, categoryFrom, fitRect, intersect, pad, faceCrop,
} from "./lib/core.js";

const FPS = 8;
const SAMPLE_LONG_SIDE = 640;
const MIN_W = 120, MIN_H = 68;
const MIN_FACE_SIDE = 32, MIN_BODY_HEIGHT = 40; // video pixels; smaller stays Unknown (Sources/SitrCore/Category.swift)
const STALL_MS = 1200; // a playing video whose newest analysed frame is older than this counts as unsure
// Re-classify often while unsure, and keep re-checking people who are shown: the classifier can flip on a profile or
// a blurry frame, and showing someone is the costly mistake. Hidden people are re-checked rarely. A crop costs ~20 ms.
const RECHECK_UNKNOWN_MS = 300, RECHECK_SHOWN_MS = 700, RECHECK_HIDDEN_MS = 3000;
const REVEAL_AFTER = 3; // consecutive confident results before a person is shown; hiding takes one
const REVEAL_TTL_MS = 5000; // a shown person with no agreeing result for this long goes back to Unknown
const ENGINE_IDLE_MS = 60000; // drop the engine (and its models and WASM heaps) after a minute without frames

const EXT_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
// Debug readout on the overlay (data-sitr-blur) only in unpacked builds: store installs have an update_url, and
// the page must not learn who was classified as what.
const DEBUG = !("update_url" in chrome.runtime.getManifest());
const top = location.ancestorOrigins?.length ? location.ancestorOrigins[location.ancestorOrigins.length - 1] : location.origin;
const host = (() => { try { return new URL(top).hostname; } catch { return location.hostname; } })();
let settings = normalizeSettings();
const on = () => siteEnabled(settings, host);

// ---- engine (hidden extension iframe, one per frame that has a video) ----
let engine = null;
let lastSendAt = 0;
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
  const e = { frame, port: channel.port1 };
  // The target origin is pinned: if the page re-points the iframe, the port (and every frame after it) goes nowhere.
  frame.addEventListener("load", () => frame.contentWindow.postMessage("sitr-blur-connect", EXT_ORIGIN, [channel.port2]), { once: true });
  e.port.onmessage = ({ data }) => {
    if (data.type === "connected") {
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

function dropEngine() {
  if (!engine) return;
  engine.port.close();
  engine.frame.remove();
  engine = null;
}

const send = (msg) => {
  lastSendAt = performance.now();
  getEngine().port.postMessage(msg, [msg.pixels]);
};

// Frames cross into the engine as plain RGBA buffers. Transferring a video-backed ImageBitmap to the extension
// process hung the page's renderer in Chrome 152, so pixels are read here (a few ms at 640 px) and moved, not copied.
let grabCtx = null;
function grab(source, [sx, sy, sw, sh], width, height) {
  grabCtx ??= new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const c = grabCtx.canvas;
  if (c.width !== width || c.height !== height) {
    c.width = width;
    c.height = height;
  }
  try {
    grabCtx.imageSmoothingQuality = "high"; // big downscales (a face crop to 128 px) alias otherwise
    grabCtx.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);
    return { pixels: grabCtx.getImageData(0, 0, width, height).data.buffer, width, height };
  } catch (err) {
    grabCtx = null; // a cross-origin frame taints the canvas for good; start the next read on a clean one
    throw err;
  }
}

// ---- per-video guard ----
const tmp = new OffscreenCanvas(1, 1);
const tmpCtx = tmp.getContext("2d");
const base = new OffscreenCanvas(1, 1);
const baseCtx = base.getContext("2d");
let nextId = 1;

class Guard {
  id = nextId++;
  tracker = new Tracker();
  seq = 0; // playback generation: bumped on seek and source change
  sid = 0; // sample id
  inFlight = 0; // sid awaiting a reply, 0 when none
  inFlightSince = 0;
  lastSampleAt = 0;
  lastMediaTime = -1;
  lastResultAt = 0; // capture time of the newest analysed frame
  resumedAt = 0; // last 'playing' event: resuming a paused, analysed frame is not a stall
  warm = false; // a detection has arrived since the last load/seek
  inView = false;
  readable = null;
  readableSrc = null;
  frames = 0;
  hadFrame = false; // has shown a decoded frame (so a readyState drop still has a picture on screen)
  snap = null; // full-resolution copy of the frame sent with faces, so face crops match what YuNet saw
  style = null; // cached computed style bits, refreshed on resize and every ~0.5 s

  constructor(video) {
    this.video = video;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "sitr-blur-overlay";
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.style.cssText = "position:absolute!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;display:none";
    this.ctx = this.canvas.getContext("2d");
    this.reset = () => {
      this.tracker.clear();
      this.seq++;
      this.warm = false;
      this.readable = null;
    };
    for (const ev of ["seeking", "emptied", "loadstart"]) video.addEventListener(ev, this.reset);
    this.onPlaying = () => { this.resumedAt = performance.now(); };
    video.addEventListener("playing", this.onPlaying);
    // A picture-in-picture window shows the bare video, outside any overlay: leave PiP while hiding is on.
    this.onPip = () => { if (on()) document.exitPictureInPicture().catch(() => {}); };
    video.addEventListener("enterpictureinpicture", this.onPip);
    this.observer = new IntersectionObserver(([e]) => { this.inView = e.isIntersecting; });
    this.observer.observe(video);
  }

  destroy() {
    for (const ev of ["seeking", "emptied", "loadstart"]) this.video.removeEventListener(ev, this.reset);
    this.video.removeEventListener("playing", this.onPlaying);
    this.video.removeEventListener("enterpictureinpicture", this.onPip);
    this.observer.disconnect();
    this.dropSnap();
    this.canvas.remove();
  }

  dropSnap() {
    this.snap?.bitmap.then((b) => b.close(), () => {});
    this.snap = null;
  }

  checkReadable() {
    const v = this.video;
    if (v.mediaKeys) return (this.readable = false); // EME/DRM frames are black or blocked
    if (this.readable !== null && this.readableSrc === v.currentSrc) return this.readable;
    this.readableSrc = v.currentSrc;
    try {
      // A fresh canvas each time: once a cross-origin frame taints one, every later read from it fails.
      const probe = new OffscreenCanvas(2, 2).getContext("2d", { willReadFrequently: true });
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
    if (this.inFlight) {
      if (now - this.inFlightSince < 4000) return;
      // No reply for 4 s: the engine iframe or a worker is gone. Start a fresh one; fail-closed covers meanwhile.
      this.inFlight = 0;
      dropEngine();
    }
    if (now - this.lastSampleAt < 1000 / FPS || v.readyState < 2 || !v.videoWidth) return;
    // Paused on a frame already analysed: re-sample at 1 Hz only while someone is still unclassified.
    if (v.paused && v.currentTime === this.lastMediaTime && this.warm &&
      (now - this.lastSampleAt < 1000 || settings.target === "everyone" || !this.tracker.tracks.some((t) => t.category === "unknown"))) return;
    this.lastSampleAt = now;
    this.lastMediaTime = v.currentTime;
    if (!this.checkReadable()) return;
    const k = Math.min(1, SAMPLE_LONG_SIDE / Math.max(v.videoWidth, v.videoHeight));
    const sid = ++this.sid;
    try {
      const frame = grab(v, [0, 0, v.videoWidth, v.videoHeight], Math.round(v.videoWidth * k), Math.round(v.videoHeight * k));
      const faces = settings.target !== "everyone" && (this.frames++ % 4 === 0 || this.tracker.tracks.some((t) => t.category === "unknown"));
      if (faces) {
        this.dropSnap();
        this.snap = { sid, bitmap: createImageBitmap(v) }; // same frame as `frame`: both are taken in this task
      }
      send({ type: "detect", id: this.id, seq: this.seq, sid, at: now, faces, ...frame });
      this.inFlight = sid;
      this.inFlightSince = now;
    } catch {
      this.readable = null; // re-probe: the source may have turned cross-origin
    }
  }

  onEngine(msg) {
    const now = performance.now();
    if (msg.type === "detected") {
      if (msg.sid === this.inFlight) this.inFlight = 0;
      if (msg.seq !== this.seq) return; // frame from before a seek or source change
      if (msg.at < this.lastResultAt) return; // an older frame than one already applied
      if (msg.cut) this.tracker.cut();
      this.tracker.update(msg.persons.map((p) => p.box), now);
      if (msg.faces) this.tracker.assignFaces(msg.faces.map((f) => f.box), now);
      this.warm = true;
      this.lastResultAt = msg.at;
      for (const t of this.tracker.tracks) {
        if (t.category !== "unknown" && !shouldHide(t.category, settings) && now - t.verifiedAt > REVEAL_TTL_MS) {
          Object.assign(t, { category: "unknown", contrary: null, contraryHits: 0 });
        }
      }
      if (msg.faces && this.snap?.sid === msg.sid) this.classify(now, this.snap.bitmap);
      if (DEBUG) this.debug(msg);
    } else if (msg.type === "classified") {
      const category = categoryFrom(msg.pWoman);
      this.tracker.classified(msg.trackId, msg.gen, category, shouldHide(category, settings) ? 1 : REVEAL_AFTER, msg.pWoman, now);
    } else if (msg.type === "error") {
      if (msg.trackId != null) {
        const t = this.tracker.get(msg.trackId);
        if (t) t.pending = false;
      } else if (msg.sid === this.inFlight) {
        this.inFlight = 0;
      }
    }
  }

  async classify(now, snapshot) {
    if (settings.target === "everyone") return;
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    const due = this.tracker.tracks
      .filter((t) => t.face?.at === now && !t.pending && now - t.classifiedAt > recheckMs(t))
      .filter((t) => Math.min(t.face.box[2] * vw, t.face.box[3] * vh) >= MIN_FACE_SIDE && t.rect[3] * vh >= MIN_BODY_HEIGHT)
      .sort((a, b) => b.face.box[2] * b.face.box[3] - a.face.box[2] * a.face.box[3])
      .slice(0, 3);
    if (!due.length) return;
    for (const t of due) {
      t.pending = true;
      t.classifiedAt = now;
    }
    let bitmap;
    try {
      bitmap = await snapshot;
    } catch {
      for (const t of due) t.pending = false;
      return;
    }
    const bw = bitmap.width, bh = bitmap.height;
    for (const t of due) {
      const f = t.face.box;
      try {
        send({ type: "classify", id: this.id, trackId: t.id, gen: t.gen, ...grab(bitmap, faceCrop([f[0] * bw, f[1] * bh, f[2] * bw, f[3] * bh], bw, bh), 128, 128) });
      } catch {
        t.pending = false;
      }
    }
  }

  debug(msg) {
    this.canvas.dataset.sitrBlur = JSON.stringify({
      ms: Math.round(msg.ms), cut: msg.cut, people: this.tracker.tracks.length, faces: msg.faces?.length ?? null,
      tracks: this.tracker.tracks.map((t) => ({ id: t.id, category: t.category, p: t.pWoman == null ? null : +t.pWoman.toFixed(2), hidden: shouldHide(t.category, settings) })),
    });
  }

  visible() {
    const v = this.video;
    return v.isConnected && this.inView && v.offsetWidth >= MIN_W && v.offsetHeight >= MIN_H && v.checkVisibility();
  }

  frame(now) {
    const v = this.video, c = this.canvas;
    if (!on() || !this.visible()) {
      c.style.display = "none";
      return;
    }
    this.sample(now);

    if (c.previousElementSibling !== v) v.after(c);
    const w = v.offsetWidth, h = v.offsetHeight;
    if (c.width !== w || c.height !== h || !this.style || now - this.style.at > 500) {
      const cs = getComputedStyle(v);
      this.style = { at: now, fit: cs.objectFit || "contain", fixed: cs.position === "fixed", z: cs.zIndex === "auto" ? "" : cs.zIndex };
    }
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    // A fixed video has no offsetParent: place the overlay in the viewport instead.
    const r = this.style.fixed ? v.getBoundingClientRect() : null;
    const css = {
      position: this.style.fixed ? "fixed" : "absolute",
      left: `${r ? r.left : v.offsetLeft}px`, top: `${r ? r.top : v.offsetTop}px`,
      width: `${w}px`, height: `${h}px`, zIndex: this.style.z, display: "",
    };
    for (const k in css) if (c.style[k] !== css[k]) c.style.setProperty(k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`), css[k], "important");

    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);
    const unsure = this.readable === false || !this.warm || (!v.paused && now - Math.max(this.lastResultAt, this.resumedAt) > STALL_MS);
    if (!v.videoWidth || v.readyState < 2) {
      // Seek, ad break or new source: Chrome keeps showing the last frame, which can't be drawn from. Cover it solid.
      if (this.hadFrame && unsure && settings.failClosed) {
        ctx.fillStyle = settings.color;
        ctx.fillRect(0, 0, w, h);
      }
      return;
    }
    this.hadFrame = true;
    const fr = fitRect(v.videoWidth, v.videoHeight, w, h, this.style.fit);
    const hidden = this.tracker.tracks.filter((t) => shouldHide(t.category, settings));
    if ((unsure && settings.failClosed) || (settings.shape === "frame" && hidden.length)) {
      cover(ctx, v, fr, fr, "rect");
      return;
    }
    if (this.readable === false) return;
    for (const t of hidden) {
      const b = pad(Tracker.coverBox(t), settings.padding);
      cover(ctx, v, fr, [fr[0] + b[0] * fr[2], fr[1] + b[1] * fr[3], b[2] * fr[2], b[3] * fr[3]], settings.shape);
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

// Videos in the document and in open shadow roots.
// ponytail: walks every element once a second; cache shadow hosts if this shows up in a profile on huge pages.
function videos(root = document, out = []) {
  out.push(...root.querySelectorAll("video"));
  for (const el of root.querySelectorAll("*")) if (el.shadowRoot) videos(el.shadowRoot, out);
  return out;
}

function scan() {
  for (const v of videos()) {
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
  if (performance.now() - lastSendAt > ENGINE_IDLE_MS) dropEngine();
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
