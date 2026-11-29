// Content-script module (loaded by content.js): hides people in <img>. Every image starts blurred by the sheet
// content.js adds at document_start; an image is shown (data-sitr-ok) only once the offscreen engine finds no one to
// hide in it. Hidden images keep the cover style as a CSS filter on the whole image.
// ponytail: whole-image cover only; per-person boxes on images, CSS backgrounds and images inside shadow roots are not
// handled yet.
import { IMAGE_MIN_SIDE, imageFilter, normalizeSettings, shouldHide, siteEnabled } from "./lib/core.js";

const MAX_IN_FLIGHT = 6;
const CACHE_MAX = 2000;
const top = location.ancestorOrigins?.length ? location.ancestorOrigins[location.ancestorOrigins.length - 1] : location.origin;
const host = (() => { try { return new URL(top).hostname; } catch { return location.hostname; } })();
let settings = normalizeSettings();
let loaded = false; // until settings arrive, images stay under the startup blur and nothing is analysed
const active = () => loaded && siteEnabled(settings, host) && settings.images;

const sheet = globalThis.__sitrImageSheet;
const token = globalThis.__sitrImageToken;
const OK = "data-sitr-ok";
const cache = new Map(); // url -> categories[] | null (could not be read); insertion order = age
const state = new WeakMap(); // img -> { url, cats } of the verdict now applied
const near = new Set(); // images in or near the viewport
const waiting = new Map(); // url -> Set<img> not yet sent
const retryAt = new Map(); // url -> time before which a busy engine should not be asked again
let inFlight = 0;

// ---- cover ----
function render() {
  if (!loaded) return;
  if (!active()) {
    sheet.textContent = "";
    return;
  }
  // Blur grows with the rendered size (--sitr-b, set per image): a fixed radius leaves a big face recognisable.
  const f = settings.style === "blur" ? `blur(var(--sitr-b,${imageFilter(settings).slice(5, -1)}))` : imageFilter(settings);
  sheet.textContent = `img:not([${OK}="${token}"]){filter:${f}!important}`;
  if (settings.style !== "blur") svgFilters();
}

let svg = null;
function svgFilters() {
  const b = Math.round(4 + settings.intensity * 0.4); // pixel block, CSS px
  const markup = `<filter id="sitr-blur-pixels" x="0" y="0" width="1" height="1"><feFlood x="${b / 2}" y="${b / 2}" width="1" height="1"/>` +
    `<feComposite width="${b}" height="${b}"/><feTile result="a"/><feComposite in="SourceGraphic" in2="a" operator="in"/>` +
    `<feMorphology operator="dilate" radius="${b / 2}"/></filter>` +
    `<filter id="sitr-blur-solid" x="0" y="0" width="1" height="1"><feFlood flood-color="${settings.color}"/></filter>`;
  if (!svg?.isConnected) {
    svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "position:absolute!important;width:0!important;height:0!important;overflow:hidden!important";
    document.documentElement.append(svg);
  }
  if (svg.innerHTML !== markup) svg.innerHTML = markup;
}

// Shown only by our own verdict for the picture it displays now.
function shown(img) {
  const st = state.get(img);
  return !!st && st.url === urlOf(img) && !(st.cats === null ? settings.failClosed : st.cats.some((c) => shouldHide(c, settings)));
}

function apply(img, url, cats, icon = false) {
  state.set(img, { url, cats, icon });
  const hide = cats === null ? settings.failClosed : cats.some((c) => shouldHide(c, settings));
  if (hide) img.removeAttribute(OK);
  else img.setAttribute(OK, token);
}

// ---- per image ----
const urlOf = (img) => img.currentSrc || img.src;

function consider(img) {
  if (!active() || !img.complete || !img.naturalWidth) return; // the load listener comes back
  const url = urlOf(img);
  if (!url) return;
  if (state.get(img)?.url === url) return;
  img.removeAttribute(OK); // a new picture in a known element: covered until its own verdict
  // Icons: small both as decoded (naturalWidth is density-corrected for srcset 2x/3x) and as drawn. Not laid out yet
  // (0 x 0): undecided until the ResizeObserver reports a size. An icon that grows is judged again (see `ro`).
  const r = img.getBoundingClientRect();
  const drawn = Math.min(r.width, r.height);
  if (drawn > 0 && Math.max(Math.min(img.naturalWidth, img.naturalHeight), drawn) < IMAGE_MIN_SIDE) return apply(img, url, [], true);
  if (cache.has(url)) return apply(img, url, cache.get(url));
  if (!near.has(img)) return; // analysed when it scrolls close (the IntersectionObserver comes back)
  if (!waiting.has(url)) waiting.set(url, new Set());
  waiting.get(url).add(img);
  pump();
}

function pump() {
  while (active() && inFlight < MAX_IN_FLIGHT) {
    // Images near the viewport first; the rest wait until they scroll close.
    let next = null;
    for (const [url, imgs] of waiting) {
      for (const img of imgs) if (!img.isConnected || urlOf(img) !== url) imgs.delete(img);
      if (!imgs.size) waiting.delete(url);
      else if (!next && !(retryAt.get(url) > performance.now()) && [...imgs].some((i) => near.has(i))) next = url;
    }
    if (!next) return;
    const imgs = waiting.get(next);
    waiting.delete(next);
    inFlight++;
    analyse(next, imgs).catch(() => null).then((cats) => {
      inFlight--;
      if (cats === undefined) { // the shared engine is full: this URL goes back in line for 2 s, the rest go on
        const now = waiting.get(next);
        if (now) for (const i of imgs) now.add(i);
        else waiting.set(next, imgs);
        retryAt.set(next, performance.now() + 2000);
        setTimeout(pump, 2000);
        pump();
        return;
      }
      retryAt.delete(next);
      // Unreadable stays covered (with "cover when unsure") until the element's src changes or settings change.
      if (cats && next.length < 4096) cache.set(next, cats);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      for (const img of imgs) if (urlOf(img) === next) apply(img, next, cats);
      pump();
    });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A messaging failure (service worker still starting, engine restarting) is retried twice; an answer is final.
async function ask(url) {
  for (const wait of [1000, 3000, 0]) {
    try {
      const r = await chrome.runtime.sendMessage({ type: "sitr-image", url });
      if (r && !r.transport) return r;
    } catch (err) {
      if (!wait) return { error: String(err) };
    }
    if (wait) await sleep(wait);
  }
  return { error: "no answer" };
}

// What is on screen is what gets judged. When the page can read its own copy (same origin, data:, blob:, CORS), the
// drawn element is sent; if the file is an animation, its bytes are judged too and the categories added (a second
// request could return other bytes, but adding can only cover more). Otherwise the engine fetches the URL without
// cookies; a signed-in page can be served a different picture than that anonymous fetch, so a fetched picture whose
// shape differs from the displayed one does not count. Returns categories, null when unreadable, undefined when busy.
async function analyse(url, imgs) {
  const img = () => [...imgs].find((i) => i.isConnected && urlOf(i) === url);
  const own = () => { const i = img(); return i ? encode(i) : null; };
  let r = null;
  if (readable(url, img())) {
    const data = own();
    if (data) r = await ask(data);
    const frames = Array.isArray(r?.categories) && (await bytes(url, img()));
    if (frames) {
      const more = await ask(frames);
      r = Array.isArray(more?.categories) ? { categories: [...r.categories, ...more.categories] } : more?.busy ? more : null;
    }
  }
  if (!r && !url.startsWith("data:")) {
    r = await ask(url);
    const i = img();
    if (r?.size && i && Math.abs(r.size[0] / r.size[1] - i.naturalWidth / i.naturalHeight) > 0.02) r = { error: "different picture" };
    let data;
    if (r?.error && !r.busy && (data = own())) r = await ask(data);
  }
  if (r?.busy) return undefined;
  return Array.isArray(r?.categories) ? r.categories : null;
}

// The bytes of a readable image when they are an animation (GIF, animated WebP or PNG), as a data: URL; else null.
const MAX_BYTES = 20e6;
function isAnimation(b) {
  const at = (i, s) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (at(0, "GIF8")) return true;
  if (at(0, "RIFF") && at(8, "WEBP")) return at(12, "VP8X") && (b[20] & 2) !== 0;
  if (b[0] === 0x89 && at(1, "PNG")) { // an acTL chunk before the first IDAT
    for (let i = 8; i + 8 <= b.length;) {
      if (at(i + 4, "acTL")) return true;
      if (at(i + 4, "IDAT")) return false;
      i += 12 + ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    }
  }
  return false;
}
async function bytes(url, img) {
  if (!img) return null;
  try {
    const credentials = img.crossOrigin === "anonymous" || img.crossOrigin === "" ? "same-origin" : "include";
    const res = await fetch(url, { credentials, cache: "force-cache" });
    const blob = res.ok ? await res.blob() : null;
    if (!blob || blob.size > MAX_BYTES || !isAnimation(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()))) return null;
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

function readable(url, img) {
  if (!img) return false;
  if (/^(data|blob):/.test(url) || img.crossOrigin != null) return true;
  try { return new URL(url).origin === location.origin; } catch { return false; }
}

function encode(img) {
  try {
    const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.92); // throws on a tainted canvas
  } catch {
    return null;
  }
}

// ---- discovery ----
const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (e.isIntersecting) near.add(e.target);
    else near.delete(e.target);
    if (e.isIntersecting) consider(e.target);
  }
  pump();
}, { rootMargin: "400px" });

// Blur radius follows the drawn size: a fixed radius leaves a big face recognisable.
function radius(img, rect) {
  const side = Math.min(rect.width, rect.height);
  img.style.setProperty("--sitr-b", `${Math.round((4 + settings.intensity * 0.4) * Math.max(1, side / 200))}px`);
}
const ro = new ResizeObserver((entries) => {
  for (const e of entries) {
    radius(e.target, e.contentRect);
    const st = state.get(e.target), side = Math.min(e.contentRect.width, e.contentRect.height);
    if (st?.icon && side >= IMAGE_MIN_SIDE) invalidate(e.target); // an "icon" drawn large: judge it
    else if (!st && side > 0) consider(e.target); // laid out for the first time
  }
});

const seen = new WeakSet();
function watch(img) {
  if (seen.has(img)) return;
  seen.add(img);
  if (!shown(img)) img.removeAttribute(OK); // a clone of a shown image brings the mark with it, not the verdict
  io.observe(img);
  ro.observe(img);
  consider(img);
}

// A new src, srcset or sizes, or a changed <source> of a <picture>: cover now, before the new picture can paint; its
// load event brings a verdict.
function invalidate(img) {
  if (!img) return;
  state.delete(img);
  img.removeAttribute(OK);
  consider(img);
}
const pictureImg = (el) => (el.tagName === "SOURCE" && el.parentElement?.tagName === "PICTURE" ? el.parentElement.querySelector("img") : null);

function watchTree(node) {
  if (node.nodeType !== 1) return;
  if (node.tagName === "IMG") watch(node);
  else if (node.tagName === "SOURCE") invalidate(pictureImg(node));
  else for (const img of node.getElementsByTagName("img")) watch(img);
}

new MutationObserver((records) => {
  for (const r of records) {
    if (r.type === "attributes") {
      if (r.attributeName !== OK) invalidate(r.target.tagName === "IMG" ? r.target : pictureImg(r.target));
      else if (r.target.tagName === "IMG" && r.target.getAttribute(OK) === token && !shown(r.target)) r.target.removeAttribute(OK); // forged mark
    } else {
      for (const n of r.addedNodes) watchTree(n);
      for (const n of r.removedNodes) if (n.tagName === "SOURCE" && r.target.tagName === "PICTURE") invalidate(r.target.querySelector("img"));
      for (const n of r.removedNodes) if (n.nodeType === 1) for (const img of n.tagName === "IMG" ? [n] : n.getElementsByTagName("img")) {
        io.unobserve(img);
        ro.unobserve(img);
        near.delete(img);
        seen.delete(img); // watched again if it comes back
      }
    }
  }
}).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset", "sizes", "media", "type", OK] });
// load does not bubble; capture sees every image (lazy loads, infinite scroll, srcset switches).
document.addEventListener("load", (e) => { if (e.target.tagName === "IMG") consider(e.target); }, true);

function rescan() {
  render();
  if (!active()) {
    waiting.clear();
    return;
  }
  for (const img of document.getElementsByTagName("img")) {
    const st = state.get(img);
    if (seen.has(img)) radius(img, img.getBoundingClientRect()); // the strength may have changed
    if (st && !st.cats) state.delete(img); // unreadable last time: try again
    if (st?.cats && st.url === urlOf(img)) apply(img, st.url, st.cats);
    else if (seen.has(img)) consider(img);
    else watch(img);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.settings) return;
  settings = normalizeSettings(changes.settings.newValue);
  rescan();
});
chrome.storage.sync.get("settings").then((r) => { settings = normalizeSettings(r.settings); }, () => {}).then(() => {
  loaded = true;
  rescan();
});
