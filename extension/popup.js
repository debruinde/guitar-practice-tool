"use strict";

const BACKEND = "http://127.0.0.1:8000";
const dot = document.getElementById("dot");
const statusText = document.getElementById("status-text");
const keepDefault = document.getElementById("keep-default");

// Backend health.
fetch(`${BACKEND}/healthz`, { cache: "no-store" })
  .then((r) => {
    if (r.ok) { dot.className = "dot ok"; statusText.textContent = "Backend connected"; }
    else { dot.className = "dot bad"; statusText.textContent = "Backend error"; }
  })
  .catch(() => { dot.className = "dot bad"; statusText.textContent = "Backend not running"; });

// Default-keep setting, persisted and read by the content script.
chrome.storage.sync.get({ keepDefault: false }).then((v) => { keepDefault.checked = !!v.keepDefault; });
keepDefault.addEventListener("change", () => {
  chrome.storage.sync.set({ keepDefault: keepDefault.checked });
});
