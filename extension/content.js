"use strict";
/*
 * Stem Practice — in-page YouTube content script.
 *
 * Pre-processed playback: the local backend downloads + separates the current
 * video; we mute YouTube's own audio and play the chosen stems synced to the
 * page's <video> (the video is the master clock).
 *
 * Stems play through <audio> elements (pitch-preserved on speed change). Sync is
 * a SOFT phase-lock — we nudge each stem's playbackRate to converge on the video
 * time instead of hard-seeking, which avoids the clicks/stutter that seeking causes.
 *
 * Storage is ephemeral: stems are auto-deleted when you close the panel or when
 * YouTube loads a new video — unless you click "Save WAVs".
 */

const BACKEND = "http://127.0.0.1:8000";

// ---------- engine state ----------
let stems = [];            // {name, el(<audio>), muted, solo, volume}
let engaged = false;
let saved = false;         // user chose to keep this video's stems
let videoEl = null;
let videoHash = null;
let prevMutedState = null;
let playing = false;
let driftTimer = null;
let adActive = false;

// ---------- DOM helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const moviePlayer = () => $("#movie_player");

function videoId() {
  try { return new URL(location.href).searchParams.get("v"); } catch (_) { return null; }
}
function getVideo() {
  return $("#movie_player video") || $("video.html5-main-video") || $("video");
}
function isAdShowing() {
  const p = moviePlayer();
  return !!(p && p.classList.contains("ad-showing"));
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- YouTube audio mute (robust via player API) ----------
function muteYouTube() {
  const p = moviePlayer();
  if (p && typeof p.isMuted === "function") {
    if (prevMutedState === null) prevMutedState = p.isMuted();
    p.mute();
  }
  if (videoEl) videoEl.muted = true;
}
function unmuteYouTube() {
  const p = moviePlayer();
  if (p && typeof p.unMute === "function" && prevMutedState === false) p.unMute();
  if (videoEl) videoEl.muted = prevMutedState ?? false;
  prevMutedState = null;
}

// ===================================================================
// UI: control-bar button + floating mixer panel
// ===================================================================
function injectButton() {
  const controls = $(".ytp-right-controls");
  if (!controls || $("#sp-btn")) return;
  const btn = document.createElement("button");
  btn.id = "sp-btn";
  btn.className = "ytp-button sp-btn";
  btn.title = "Remove stems (Stem Practice)";
  btn.textContent = "🎸 Remove Stems";
  btn.addEventListener("click", () => (engaged ? close() : engage()));
  controls.insertBefore(btn, controls.firstChild);
}

function panel() {
  let el = $("#sp-panel");
  if (el) return el;
  el = document.createElement("div");
  el.id = "sp-panel";
  el.innerHTML = `
    <div class="sp-head">
      <span class="sp-title">🎸 Stem Practice</span>
      <div class="sp-head-btns">
        <button class="sp-icon" id="sp-min" title="Minimize">–</button>
        <button class="sp-icon" id="sp-close" title="Close">✕</button>
      </div>
    </div>
    <div class="sp-body" id="sp-body">
      <div class="sp-status" id="sp-status"></div>
      <div class="sp-speed" id="sp-speed">
        <span class="sp-speed-label">Speed</span>
        <button class="sp-rate on" data-rate="1">1×</button>
        <button class="sp-rate" data-rate="0.75">0.75×</button>
        <button class="sp-rate" data-rate="0.5">0.5×</button>
        <button class="sp-rate" data-rate="0.25">0.25×</button>
      </div>
      <div class="sp-mixer" id="sp-mixer"></div>
      <div class="sp-foot">
        <span class="sp-foot-note">Stems auto-delete on close / next video.</span>
        <button class="sp-save" id="sp-save">💾 Save WAVs</button>
      </div>
    </div>`;
  document.body.appendChild(el);

  $("#sp-close", el).addEventListener("click", close);
  $("#sp-min", el).addEventListener("click", toggleCollapse);
  $("#sp-save", el).addEventListener("click", toggleSave);
  el.querySelectorAll(".sp-rate").forEach((b) =>
    b.addEventListener("click", () => setSpeed(parseFloat(b.dataset.rate)))
  );

  try {
    chrome.storage.sync.get({ spCollapsed: false }).then((v) => {
      if (v.spCollapsed) el.classList.add("sp-collapsed");
      updateMinLabel();
    });
  } catch (_) {}
  return el;
}
function setStatus(msg, spinner) {
  $("#sp-status", panel()).innerHTML = (spinner ? '<span class="sp-spin"></span>' : "") + msg;
}
function showPanel(show) { panel().style.display = show ? "block" : "none"; }

function toggleCollapse() {
  const el = panel();
  const collapsed = el.classList.toggle("sp-collapsed");
  updateMinLabel();
  try { chrome.storage.sync.set({ spCollapsed: collapsed }); } catch (_) {}
}
function updateMinLabel() {
  const collapsed = panel().classList.contains("sp-collapsed");
  const b = $("#sp-min", panel());
  if (b) { b.textContent = collapsed ? "▢" : "–"; b.title = collapsed ? "Expand" : "Minimize"; }
}

function toggleSave() {
  saved = !saved;
  const b = $("#sp-save", panel());
  b.textContent = saved ? "✓ Saved" : "💾 Save WAVs";
  b.classList.toggle("on", saved);
}
function resetSaveButton() {
  saved = false;
  const b = $("#sp-save");
  if (b) { b.textContent = "💾 Save WAVs"; b.classList.remove("on"); }
}

function buildMixer() {
  const m = $("#sp-mixer", panel());
  m.innerHTML = "";
  for (const s of stems) {
    const row = document.createElement("div");
    row.className = "sp-stem";
    row.innerHTML = `
      <span class="sp-name">${s.name}</span>
      <button class="sp-t sp-mute">Mute</button>
      <button class="sp-t sp-solo">Solo</button>
      <input class="sp-vol" type="range" min="0" max="1" step="0.01" value="1">`;
    const mute = $(".sp-mute", row), solo = $(".sp-solo", row), vol = $(".sp-vol", row);
    mute.addEventListener("click", () => { s.muted = !s.muted; mute.classList.toggle("on", s.muted); applyGains(); });
    solo.addEventListener("click", () => { s.solo = !s.solo; solo.classList.toggle("on", s.solo); applyGains(); });
    vol.addEventListener("input", () => { s.volume = parseFloat(vol.value); applyGains(); });
    m.appendChild(row);
  }
}
function markSpeed(rate) {
  panel().querySelectorAll(".sp-rate").forEach((b) =>
    b.classList.toggle("on", parseFloat(b.dataset.rate) === rate)
  );
}

// ===================================================================
// Gains (mute / solo / volume)
// ===================================================================
const anySolo = () => stems.some((s) => s.solo);
function effGain(s) {
  const mutedBySolo = anySolo() && !s.solo;
  return s.muted || mutedBySolo ? 0 : s.volume;
}
function applyGains() {
  for (const s of stems) s.el.volume = effGain(s);
}

// ===================================================================
// Engage / close (auto-delete unless saved)
// ===================================================================
async function engage() {
  const id = videoId();
  if (!id) return;
  videoEl = getVideo();
  if (!videoEl) return;

  showPanel(true);
  resetSaveButton();
  $("#sp-btn").textContent = "🎸 Separating…";
  setStatus("Downloading + separating on GPU…", true);

  try {
    const sep = await separateOnBackend(id);
    stems = sep.stems.map((name) => {
      const el = new Audio(`${BACKEND}/stems/${id}/${name}.wav`);
      el.preload = "auto";
      el.preservesPitch = true;
      el.mozPreservesPitch = true;
      el.webkitPreservesPitch = true;
      return { name, el, muted: false, solo: false, volume: 1 };
    });
    setStatus("Buffering stems…", true);
    await Promise.all(stems.map((s) => waitBuffered(s.el)));

    videoHash = id;
    engaged = true;
    buildMixer();
    applyGains();
    markSpeed(videoEl.playbackRate || 1);
    $("#sp-btn").textContent = "🎸 Stems: On";
    setStatus("Active — YouTube muted, stems playing.");

    takeOverAudio();
  } catch (err) {
    setStatus("Error: " + (err && err.message ? err.message : err));
    $("#sp-btn").textContent = "🎸 Remove Stems";
    engaged = false;
  }
}

// Close the tool: stop audio and auto-delete the stems unless the user saved them.
function close() {
  const h = videoHash;
  const wasSaved = saved;
  teardownAudio();
  showPanel(false);
  videoHash = null;
  if (h && !wasSaved) discard(h);
}

// Release audio + restore YouTube, without touching files.
function teardownAudio() {
  engaged = false;
  stopStems();
  detachVideoEvents();
  if (driftTimer) { clearInterval(driftTimer); driftTimer = null; }
  unmuteYouTube();
  for (const s of stems) { try { s.el.pause(); s.el.removeAttribute("src"); s.el.load(); } catch (_) {} }
  stems = [];
  const btn = $("#sp-btn");
  if (btn) btn.textContent = "🎸 Remove Stems";
}

function waitBuffered(el) {
  return new Promise((resolve) => {
    if (el.readyState >= 4) return resolve();  // HAVE_ENOUGH_DATA
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener("canplaythrough", finish);
      el.removeEventListener("error", finish);
      resolve();
    };
    el.addEventListener("canplaythrough", finish);
    el.addEventListener("error", finish);
    setTimeout(finish, 8000);  // don't hang if it never reaches full buffer
  });
}

// ===================================================================
// Backend calls
// ===================================================================
async function separateOnBackend(id) {
  const dl = await fetch(`${BACKEND}/api/youtube`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=" + id }),
  });
  if (!dl.ok) throw new Error(await errText(dl));
  const sep = await fetch(`${BACKEND}/api/separate/${id}`, { method: "POST" });
  if (!sep.ok) throw new Error(await errText(sep));
  return sep.json();
}
function discard(hash) {
  // Small delay so the browser finishes releasing the <audio> file handles first.
  setTimeout(() => fetch(`${BACKEND}/api/discard/${hash}`, { method: "POST", keepalive: true }).catch(() => {}), 150);
}
async function errText(res) {
  const raw = await res.text();
  try { return JSON.parse(raw).detail || raw; } catch (_) { return raw; }
}

// ===================================================================
// Audio slaved to the page <video> (soft phase-lock, click-free)
// ===================================================================
function takeOverAudio() {
  muteYouTube();
  const rate = videoEl.playbackRate || 1;
  for (const s of stems) s.el.playbackRate = rate;
  attachVideoEvents();
  if (!videoEl.paused && !isAdShowing()) startStems();
  driftTimer = setInterval(driftCheck, 200);
}

const onPlay = () => { if (engaged && !isAdShowing()) startStems(); };
const onPause = () => stopStems();
const onSeeking = () => stopStems();
const onSeeked = () => { if (engaged && !videoEl.paused && !isAdShowing()) startStems(); };
const onRate = () => { setRateOnStems(videoEl.playbackRate || 1); markSpeed(videoEl.playbackRate || 1); };

function attachVideoEvents() {
  videoEl.addEventListener("play", onPlay);
  videoEl.addEventListener("pause", onPause);
  videoEl.addEventListener("seeking", onSeeking);
  videoEl.addEventListener("seeked", onSeeked);
  videoEl.addEventListener("ratechange", onRate);
}
function detachVideoEvents() {
  if (!videoEl) return;
  videoEl.removeEventListener("play", onPlay);
  videoEl.removeEventListener("pause", onPause);
  videoEl.removeEventListener("seeking", onSeeking);
  videoEl.removeEventListener("seeked", onSeeked);
  videoEl.removeEventListener("ratechange", onRate);
}

function startStems() {
  const t = videoEl.currentTime;
  const rate = videoEl.playbackRate || 1;
  for (const s of stems) {
    s.el.currentTime = t;
    s.el.playbackRate = rate;
    const p = s.el.play();
    if (p && p.catch) p.catch(() => {});
  }
  playing = true;
}
function stopStems() {
  for (const s of stems) { try { s.el.pause(); } catch (_) {} }
  playing = false;
}
function setRateOnStems(rate) {
  for (const s of stems) s.el.playbackRate = rate;
}
function setSpeed(rate) {
  const p = moviePlayer();
  if (p && typeof p.setPlaybackRate === "function") p.setPlaybackRate(rate);
  else if (videoEl) videoEl.playbackRate = rate;
  setRateOnStems(rate);
  markSpeed(rate);
}

function driftCheck() {
  if (!engaged || !videoEl) return;

  if (isAdShowing()) {
    if (!adActive) { adActive = true; stopStems(); unmuteYouTube(); }
    return;
  }
  if (adActive) { adActive = false; muteYouTube(); if (!videoEl.paused) startStems(); }

  const p = moviePlayer();
  if (p && typeof p.isMuted === "function" && !p.isMuted()) p.mute();
  if (videoEl && !videoEl.muted) videoEl.muted = true;

  if (!playing || videoEl.paused) return;

  // Soft phase-lock: nudge playbackRate toward the video clock; only hard-seek on
  // a large gap (real seek / long stall). Nudging is inaudible (pitch preserved),
  // whereas a currentTime seek would click.
  const base = videoEl.playbackRate || 1;
  for (const s of stems) {
    const err = videoEl.currentTime - s.el.currentTime;  // >0 means stem is behind
    if (Math.abs(err) > 0.35) {
      s.el.currentTime = videoEl.currentTime;
      s.el.playbackRate = base;
    } else {
      s.el.playbackRate = base + clamp(err * 0.5, -0.05, 0.05);
    }
  }
}

// ===================================================================
// Lifecycle: inject, SPA navigation (auto-delete unless saved)
// ===================================================================
setInterval(injectButton, 1000);
injectButton();

document.addEventListener("yt-navigate-finish", () => {
  if (engaged) {
    const h = videoHash;
    const wasSaved = saved;
    teardownAudio();
    showPanel(false);
    videoHash = null;
    if (h && !wasSaved) discard(h);  // next video autoloaded -> delete previous stems
  }
  resetSaveButton();
  setTimeout(injectButton, 500);
});
