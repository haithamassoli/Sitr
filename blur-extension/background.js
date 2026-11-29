// Keyboard shortcut (Alt+Shift+B by default): pause or resume hiding everywhere. Also routes image requests from
// content scripts to the offscreen document, which it creates on demand.
import { normalizeSettings } from "./lib/core.js";

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-blur") return;
  const { settings } = await chrome.storage.sync.get("settings");
  const s = normalizeSettings(settings);
  await chrome.storage.sync.set({ settings: { ...s, enabled: !s.enabled } });
  chrome.action.setBadgeText({ text: s.enabled ? "off" : "" });
});

let creating = null;
async function offscreen() {
  if (creating) return creating; // hasDocument() is already true while a document is still loading
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["WORKERS"],
    justification: "Runs the on-device people detector on page images.",
  }).finally(() => { creating = null; });
  await creating;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === "sitr-offscreen-idle") {
    chrome.offscreen.closeDocument().catch(() => {});
    return;
  }
  // Only our content scripts (a tab sender) may ask; the URL is fetched without cookies.
  if (msg?.type !== "sitr-image" || !sender.tab || typeof msg.url !== "string") return;
  const run = () => chrome.runtime.sendMessage({ type: "sitr-image-run", url: msg.url });
  // A document still starting up has no listener yet ("Receiving end does not exist"): one retry after a moment.
  offscreen()
    .then(run)
    .catch(() => new Promise((r) => setTimeout(r, 500)).then(offscreen).then(run))
    .then(reply, (err) => reply({ error: String(err?.message || err), transport: true })); // the content script retries
  return true;
});
