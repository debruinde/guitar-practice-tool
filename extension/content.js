"use strict";
/*
 * Stem Practice — in-page YouTube content script.
 *
 * Pre-processed playback: asks the local backend to download + separate the
 * current video, then mutes YouTube's own audio and plays the chosen stems
 * synced to the page's <video> (the video is the master clock).
 *
 * Stems play through <audio> elements (not AudioBufferSourceNodes) so that
 * changing speed PRESERVES PITCH (browser time-stretch) instead of resampling
 * the audio into a chipmunk/warped sound.
 */

const BACKEND = "http://127.0.0.1:8000";

// ---------- engine state ----------
let stems = [];            // {name, el(<audio>), muted, solo, volume}
let engaged = false;
let videoEl = null;
let videoHash = null;
let prevMutedState = null; // YouTube player's mute state before we took over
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
async function keepDefault() {
  try { return !!(await chrome.storage.sync.get({ keepDefault: false })).keepDefault; }
  catch (_) { return false; }
}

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
  btn.addEventListener("click", () => (engaged ? disengage(true) : engage()));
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
      <button class="sp-x" id="sp-close" title="Disengage">✕</button>
    </div>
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
      <label class="sp-keep"><input type="checkbox" id="sp-keep"> Keep after</label>
      <button class="sp-discard" id="sp-discard">Discard now</button>
    </div>`;
  document.body.appendChild(el);
  $("#sp-close", el).addEventListener("click", () => disengage(true));
  $("#sp-discard", el).addEventListener("click", async () => {
    const h = videoHash;
    await disengage(false);
    if (h) discard(h);
    setStatus("Discarded. Files removed.");
  });
  el.querySelectorAll(".sp-rate").forEach((b) =>
    b.addEventListener("click", () => setSpeed(parseFloat(b.dataset.rate)))
  );
  return el;
}
function setStatus(msg, spinner) {
  $("#sp-status", panel()).innerHTML = (spinner ? '<span class="sp-spin"></span>' : "") + msg;
}
function showPanel(show) { panel().style.display = show ? "block" : "none"; }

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
// Gains (mute / solo / volume) — applied to each <audio>.volume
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
// Engage / disengage
// ===================================================================
async function engage() {
  const id = videoId();
  if (!id) return;
  videoEl = getVideo();
  if (!videoEl) return;

  showPanel(true);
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
    // Wait until each stem can play through (so they start together cleanly).
    await Promise.all(stems.map((s) => waitCanPlay(s.el)));

    videoHash = id;
    engaged = true;
    buildMixer();
    applyGains();
    $("#sp-keep").checked = await keepDefault();
    markSpeed(videoEl.playbackRate || 1);
    $("#sp-btn").textContent = "🎸 Stems: On";
    setStatus("Active — YouTube muted, stems playing.");

    takeOverAudio();
    try { chrome.runtime.sendMessage({ type: "engaged", hash: id }); } catch (_) {}
  } catch (err) {
    setStatus("Error: " + (err && err.message ? err.message : err));
    $("#sp-btn").textContent = "🎸 Remove Stems";
    engaged = false;
  }
}

async function disengage(hide) {
  engaged = false;
  stopStems();
  detachVideoEvents();
  if (driftTimer) { clearInterval(driftTimer); driftTimer = null; }
  unmuteYouTube();
  for (const s of stems) { try { s.el.src = ""; } catch (_) {} }
  stems = [];
  const btn = $("#sp-btn");
  if (btn) btn.textContent = "🎸 Remove Stems";
  if (hide) showPanel(false);

  const keep = $("#sp-keep") && $("#sp-keep").checked;
  const h = videoHash;
  try { chrome.runtime.sendMessage({ type: "disengaged", hash: h }); } catch (_) {}
  videoHash = null;
  if (h && !keep) discard(h);
}

function waitCanPlay(el) {
  return new Promise((resolve) => {
    if (el.readyState >= 3) return resolve();
    const done = () => { el.removeEventListener("canplay", done); el.removeEventListener("error", done); resolve(); };
    el.addEventListener("canplay", done);
    el.addEventListener("error", done);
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
  const url = `${BACKEND}/api/discard/${hash}`;
  if (navigator.sendBeacon) navigator.sendBeacon(url);
  else fetch(url, { method: "POST", keepalive: true }).catch(() => {});
}
async function errText(res) {
  const raw = await res.text();
  try { return JSON.parse(raw).detail || raw; } catch (_) { return raw; }
}

// ===================================================================
// Audio slaved to the page <video> (the master clock)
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

// User-facing speed control (also moves the YouTube video so they stay together).
function setSpeed(rate) {
  const p = moviePlayer();
  if (p && typeof p.setPlaybackRate === "function") p.setPlaybackRate(rate);
  else if (videoEl) videoEl.playbackRate = rate;
  setRateOnStems(rate);
  markSpeed(rate);
}

function driftCheck() {
  if (!engaged || !videoEl) return;

  // Ads: the <video> is the ad, not the track. Hand audio back to YouTube.
  if (isAdShowing()) {
    if (!adActive) { adActive = true; stopStems(); unmuteYouTube(); }
    return;
  }
  if (adActive) { adActive = false; muteYouTube(); if (!videoEl.paused) startStems(); }

  // Keep YouTube muted (YT can restore its own volume/mute state).
  const p = moviePlayer();
  if (p && typeof p.isMuted === "function" && !p.isMuted()) p.mute();
  if (videoEl && !videoEl.muted) videoEl.muted = true;

  if (!playing || videoEl.paused) return;
  // Re-sync any stem that has drifted from the video clock.
  for (const s of stems) {
    if (Math.abs(s.el.currentTime - videoEl.currentTime) > 0.06) {
      s.el.currentTime = videoEl.currentTime;
    }
  }
}

// ===================================================================
// Lifecycle: inject, SPA navigation, unload
// ===================================================================
setInterval(injectButton, 1000);
injectButton();

document.addEventListener("yt-navigate-finish", () => {
  if (engaged) disengage(true);
  setTimeout(injectButton, 500);
});

window.addEventListener("pagehide", () => {
  const keep = $("#sp-keep") && $("#sp-keep").checked;
  if (videoHash && !keep) discard(videoHash);
});
