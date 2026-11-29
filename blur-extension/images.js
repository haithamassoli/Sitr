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
const cache = new Map(); // url -> categories[] | null (could not be read); insertion order = age
const state = new WeakMap(); // img -> { url, cats } of the verdict now applied
const near = new Set(); // images in or near the viewport
const waiting = new Map(); // url -> Set<img> not yet sent
let inFlight = 0;

// ---- cover ----
function render() {
  if (!loaded) return;
  if (!active()) {
    sheet.textContent = "";
    return;
  }
  sheet.textContent = `img:not([data-sitr-ok]){filter:${imageFilter(settings)}!important}`;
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

function apply(img, url, cats) {
  state.set(img, { url, cats });
  const hide = cats === null ? settings.failClosed : cats.some((c) => shouldHide(c, settings));
  if (hide) img.removeAttribute("data-sitr-ok");
  else img.setAttribute("data-sitr-ok", "");
}

// ---- per image ----
const urlOf = (img) => img.currentSrc || img.src;

function consider(img) {
  if (!active() || !img.complete || !img.naturalWidth) return; // the load listener comes back
  const url = urlOf(img);
  if (!url) return;
  if (state.get(img)?.url === url) return;
  img.removeAttribute("data-sitr-ok"); // a new picture in a known element: covered until its own verdict
  if (Math.min(img.naturalWidth, img.naturalHeight) < IMAGE_MIN_SIDE) return apply(img, url, []);
  if (cache.has(url)) return apply(img, url, cache.get(url));
  if (!waiting.has(url)) waiting.set(url, new Set());
  waiting.get(url).add(img);
  pump();
}

function pump() {
  while (inFlight < MAX_IN_FLIGHT) {
    // Images near the viewport first; the rest wait until they scroll close.
    let next = null;
    for (const [url, imgs] of waiting) {
      for (const img of imgs) if (!img.isConnected || urlOf(img) !== url) imgs.delete(img);
      if (!imgs.size) waiting.delete(url);
      else if (!next && [...imgs].some((i) => near.has(i))) next = url;
    }
    if (!next) return;
    const imgs = waiting.get(next);
    waiting.delete(next);
    inFlight++;
    analyse(next, imgs).then((cats) => {
      inFlight--;
      // Unreadable stays covered (with "cover when unsure") until the element's src changes or settings change.
      if (cats) cache.set(next, cats);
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
      if (r) return r;
    } catch (err) {
      if (!wait) return { error: String(err) };
    }
    if (wait) await sleep(wait);
  }
  return { error: "no answer" };
}

// The offscreen engine fetches the URL itself (no cookies), so cross-origin images are readable there. blob: URLs
// and anything it can't fetch are re-encoded here when the page's own copy is readable (same-origin or CORS).
async function analyse(url, imgs) {
  let r = url.startsWith("blob:") ? { error: "blob" } : await ask(url);
  if (r?.error) {
    const img = [...imgs].find((i) => i.isConnected);
    const data = img && encode(img);
    if (data) r = await ask(data);
  }
  return Array.isArray(r?.categories) ? r.categories : null;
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

const seen = new WeakSet();
function watch(img) {
  if (seen.has(img)) return;
  seen.add(img);
  io.observe(img);
  consider(img);
}

function watchTree(node) {
  if (node.nodeType !== 1) return;
  if (node.tagName === "IMG") watch(node);
  else for (const img of node.getElementsByTagName("img")) watch(img);
}

new MutationObserver((records) => {
  for (const r of records) {
    if (r.type === "attributes") {
      // A new src/srcset: cover now, before the new picture can paint; its load event brings a verdict.
      if (r.target.tagName === "IMG") {
        state.delete(r.target);
        r.target.removeAttribute("data-sitr-ok");
        consider(r.target);
      }
    } else for (const n of r.addedNodes) watchTree(n);
  }
}).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset"] });
// load does not bubble; capture sees every image (lazy loads, infinite scroll, srcset switches).
document.addEventListener("load", (e) => { if (e.target.tagName === "IMG") consider(e.target); }, true);

function rescan() {
  render();
  if (!active()) return;
  for (const img of document.getElementsByTagName("img")) {
    const st = state.get(img);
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
