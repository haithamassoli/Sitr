import { normalizeSettings } from "./lib/core.js";

const $ = (id) => document.getElementById(id);
const arabic = (navigator.language || "en").toLowerCase().startsWith("ar");
let s = normalizeSettings();
let host = "";

function render() {
  $("enabled").checked = s.enabled;
  $("site").checked = !s.disabledSites.includes(host);
  $("site").disabled = !host;
  for (const name of ["target", "shape", "style"]) {
    for (const r of document.querySelectorAll(`input[name=${name}]`)) r.checked = r.value === s[name];
  }
  $("strict").checked = s.target === "everyone" || s.strict;
  $("strict").disabled = s.target === "everyone";
  $("color").value = s.color;
  $("colorRow").hidden = s.style !== "solid";
  $("intensityRow").hidden = s.style === "solid";
  $("intensity").value = s.intensity;
  $("intensityValue").textContent = s.intensity;
  $("padding").value = s.padding;
  $("paddingValue").textContent = `${s.padding}%`;
  $("failClosed").checked = s.failClosed;
  $("images").checked = s.images;
}

async function save(patch) {
  const { settings } = await chrome.storage.sync.get("settings"); // re-read: never write back a stale copy
  s = normalizeSettings({ ...normalizeSettings(settings), ...patch });
  render();
  await chrome.storage.sync.set({ settings: s });
}

document.addEventListener("DOMContentLoaded", async () => {
  if (!arabic) {
    document.documentElement.lang = "en";
    document.documentElement.dir = "ltr";
    for (const el of document.querySelectorAll("[data-en]")) el.textContent = el.dataset.en;
  }
  $("enabled").setAttribute("aria-label", arabic ? "تشغيل" : "On");
  try {
    const [tab] = await chrome.tabs?.query?.({ active: true, currentWindow: true }) ?? [];
    host = tab?.url ? new URL(tab.url).hostname : "";
  } catch {}
  $("host").textContent = host;
  s = normalizeSettings((await chrome.storage.sync.get("settings")).settings);
  render();
  chrome.commands?.getAll?.((cmds) => {
    const k = cmds?.find((c) => c.name === "toggle-blur")?.shortcut;
    if (k) $("shortcut").textContent = k;
  });

  // The shortcut or another popup may change settings while this one is open: always edit the latest copy.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync" || !changes.settings) return;
    s = normalizeSettings(changes.settings.newValue);
    render();
  });
  $("enabled").addEventListener("change", (e) => save({ enabled: e.target.checked }));
  $("site").addEventListener("change", (e) => save({
    disabledSites: e.target.checked ? s.disabledSites.filter((h) => h !== host) : [...s.disabledSites, host],
  }));
  for (const name of ["target", "shape", "style"]) {
    for (const r of document.querySelectorAll(`input[name=${name}]`)) r.addEventListener("change", () => save({ [name]: r.value }));
  }
  $("strict").addEventListener("change", (e) => save({ strict: e.target.checked }));
  // storage.sync allows ~120 writes a minute: sliders and the colour picker save on release, not on every step.
  $("color").addEventListener("change", (e) => save({ color: e.target.value }));
  $("intensity").addEventListener("input", (e) => { $("intensityValue").textContent = e.target.value; });
  $("intensity").addEventListener("change", (e) => save({ intensity: Number(e.target.value) }));
  $("padding").addEventListener("input", (e) => { $("paddingValue").textContent = `${e.target.value}%`; });
  $("padding").addEventListener("change", (e) => save({ padding: Number(e.target.value) }));
  $("failClosed").addEventListener("change", (e) => save({ failClosed: e.target.checked }));
  $("images").addEventListener("change", (e) => save({ images: e.target.checked }));
});
