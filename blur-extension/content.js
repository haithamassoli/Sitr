// Classic content script (MV3 has no module content scripts): bootstraps the ES module graph in the isolated world.
(() => {
  if (globalThis.__sitrBlurLoaded) return;
  globalThis.__sitrBlurLoaded = true;
  // Images start blurred, synchronously at document_start, so nothing paints before a verdict. images.js rewrites this
  // sheet from the settings (or empties it when off) and marks safe images data-sitr-ok=<token>.
  // The "shown" mark carries a per-page token, so a page's own data-sitr-ok attribute doesn't exempt an image.
  const token = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join(""); // randomUUID needs https
  const sheet = document.createElement("style");
  sheet.textContent = `img:not([data-sitr-ok="${token}"]){filter:blur(28px)!important}`;
  (document.head || document.documentElement).append(sheet);
  globalThis.__sitrImageSheet = sheet;
  globalThis.__sitrImageToken = token;
  for (const m of ["blur.js", "images.js"]) {
    import(chrome.runtime.getURL(m)).catch((err) => console.error("[sitr-blur] failed to load", m, err));
  }
})();
