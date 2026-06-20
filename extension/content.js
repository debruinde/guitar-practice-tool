"use strict";
/*
 * Stem Practice — "Send to app" button on YouTube.
 *
 * No in-page audio. Clicking the button posts the current video URL to the local
 * Stem Practice app (backend at 127.0.0.1:8000), which downloads + separates it and
 * plays it with the app's high-quality engine. Browse YouTube normally; send the
 * songs you want to practice to the app.
 */

const BACKEND = "http://127.0.0.1:8000";

function injectButton() {
  const controls = document.querySelector(".ytp-right-controls");
  if (!controls || document.querySelector("#sp-btn")) return;
  const btn = document.createElement("button");
  btn.id = "sp-btn";
  btn.className = "ytp-button sp-btn";
  btn.title = "Send this video to the Stem Practice app";
  btn.textContent = "🎸 Send to Stem Practice";
  btn.addEventListener("click", sendCurrent);
  controls.insertBefore(btn, controls.firstChild);
}

async function sendCurrent() {
  const url = location.href;
  try {
    const res = await fetch(`${BACKEND}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (res.ok) toast("Sent to the app ✓");
    else {
      const msg = await res.text();
      let detail = msg;
      try { detail = JSON.parse(msg).detail || msg; } catch (_) {}
      toast(detail || "Could not send", true);
    }
  } catch (_) {
    toast("Open the Stem Practice app first", true);
  }
}

let toastTimer = null;
function toast(message, isError) {
  let el = document.querySelector("#sp-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "sp-toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.toggle("error", !!isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

// Inject now and keep trying (player loads async); re-inject after SPA navigation.
setInterval(injectButton, 1000);
injectButton();
document.addEventListener("yt-navigate-finish", () => setTimeout(injectButton, 500));
