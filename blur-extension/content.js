// Classic content script (MV3 has no module content scripts): bootstraps the ES module graph in the isolated world.
(() => {
  if (globalThis.__sitrBlurLoaded) return;
  globalThis.__sitrBlurLoaded = true;
  import(chrome.runtime.getURL("blur.js")).catch((err) => console.error("[sitr-blur] failed to load", err));
})();
