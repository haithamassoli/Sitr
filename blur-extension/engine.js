// Hidden extension-origin iframe the content script injects into each page with a video. It owns the two inference
// workers, so model files and WASM load under the extension's CSP, not the page's, and inference never runs on the
// page's main thread. The content script hands over a MessagePort; page scripts never get one.
let port = null;
const workers = {};
const worker = (role) => {
  if (workers[role]) return workers[role];
  const w = new Worker(`worker.js?role=${role}`, { type: "module" });
  w.onmessage = ({ data }) => port?.postMessage(data);
  w.onerror = (e) => {
    // A dead worker is replaced on the next message instead of swallowing frames for the life of the page.
    w.terminate();
    if (workers[role] === w) delete workers[role];
    port?.postMessage({ type: "error", error: e.message || "worker failed" });
  };
  w.postMessage({ type: "warmup" });
  return (workers[role] = w);
};

addEventListener("message", (e) => {
  if (port || e.source !== parent || e.data !== "sitr-blur-connect" || !e.ports[0]) return;
  port = e.ports[0];
  port.onmessage = ({ data }) => {
    if (data.type === "warmup") return worker(data.role);
    worker(data.type === "classify" ? "classify" : "detect").postMessage(data, data.pixels ? [data.pixels] : []);
  };
  port.postMessage({ type: "connected" });
});
