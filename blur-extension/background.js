// Keyboard shortcut (Alt+Shift+B by default): pause or resume hiding everywhere.
import { normalizeSettings } from "./lib/core.js";

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-blur") return;
  const { settings } = await chrome.storage.sync.get("settings");
  const s = normalizeSettings(settings);
  await chrome.storage.sync.set({ settings: { ...s, enabled: !s.enabled } });
  chrome.action.setBadgeText({ text: s.enabled ? "off" : "" });
});
