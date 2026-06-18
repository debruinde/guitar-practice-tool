"use strict";
/*
 * Backstop cleanup. The content script handles discard on disengage / SPA-nav /
 * pagehide, but if a tab is closed abruptly that may not fire. We track the
 * active {tabId -> hash} and discard on tab close / navigation unless the user
 * chose to keep (the content script only reports a hash while not keeping).
 */

const BACKEND = "http://127.0.0.1:8000";
const active = new Map(); // tabId -> youtube id

chrome.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender.tab && sender.tab.id;
  if (tabId == null) return;
  if (msg.type === "engaged") active.set(tabId, msg.hash);
  else if (msg.type === "disengaged") active.delete(tabId);
});

function discard(hash) {
  if (!hash) return;
  fetch(`${BACKEND}/api/discard/${hash}`, { method: "POST" }).catch(() => {});
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (active.has(tabId)) { discard(active.get(tabId)); active.delete(tabId); }
});

// Navigating the tab away from the current video: clean up the prior one.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && active.has(tabId)) {
    const stillSame = changeInfo.url.includes("v=" + active.get(tabId));
    if (!stillSame) { discard(active.get(tabId)); active.delete(tabId); }
  }
});
