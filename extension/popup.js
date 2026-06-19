"use strict";

const BACKEND = "http://127.0.0.1:8000";
const dot = document.getElementById("dot");
const statusText = document.getElementById("status-text");

fetch(`${BACKEND}/healthz`, { cache: "no-store" })
  .then((r) => {
    if (r.ok) { dot.className = "dot ok"; statusText.textContent = "Backend connected"; }
    else { dot.className = "dot bad"; statusText.textContent = "Backend error"; }
  })
  .catch(() => { dot.className = "dot bad"; statusText.textContent = "Backend not running — open the app"; });
