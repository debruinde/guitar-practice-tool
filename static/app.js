"use strict";

// ---------- DOM ----------
const fileInput = document.getElementById("file-input");
const fileDrop = document.getElementById("filedrop");
const fileDropLabel = document.getElementById("filedrop-label");
const ytUrl = document.getElementById("yt-url");
const ytBtn = document.getElementById("yt-btn");
const statusEl = document.getElementById("status");
const playerPanel = document.getElementById("player-panel");
const videoWrap = document.getElementById("video-wrap");
const videoEl = document.getElementById("video");
const fsBtn = document.getElementById("fs-btn");
const playBtn = document.getElementById("play-btn");
const timeEl = document.getElementById("time");
const seekEl = document.getElementById("seek");
const speedEl = document.getElementById("speed");
const speedVal = document.getElementById("speed-val");
const mixerEl = document.getElementById("mixer");
const statusPill = document.getElementById("status-pill");
const statusPillText = document.getElementById("status-pill-text");
const storageList = document.getElementById("storage-list");
const storageTotal = document.getElementById("storage-total");
const clearAllBtn = document.getElementById("clear-all-btn");

// ---------- Audio engine state ----------
const ctx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = ctx.createGain();
masterGain.connect(ctx.destination);

// Pitch-preserving time-stretch: at speeds other than 1x the stems play at
// playbackRate=S (which also lowers/raises pitch); this worklet shifts pitch back
// by 1/S so the result is "tempo changed, pitch preserved". Bypassed at 1x so
// normal speed stays pristine.
let phaseVocoder = null;
let vocoderReady = false;
let routedThroughVocoder = false;
let currentSpeed = 1;

(async () => {
  try {
    await ctx.audioWorklet.addModule("/phase-vocoder.js");
    phaseVocoder = new AudioWorkletNode(ctx, "phase-vocoder-processor");
    phaseVocoder.connect(ctx.destination);
    vocoderReady = true;
  } catch (e) {
    console.warn("Time-stretch worklet unavailable; speed control will affect pitch.", e);
  }
})();

// Route masterGain -> [vocoder] -> destination depending on speed.
function routeMaster() {
  const useVocoder = currentSpeed !== 1 && vocoderReady;
  if (useVocoder === routedThroughVocoder) return;
  try { masterGain.disconnect(); } catch (_) {}
  masterGain.connect(useVocoder ? phaseVocoder : ctx.destination);
  routedThroughVocoder = useVocoder;
}

let stems = [];        // {name, buffer, gain, source, muted, solo, volume, el}
let duration = 0;      // seconds
let isPlaying = false;
let startedAt = 0;     // ctx.currentTime at which current playback run began
let offset = 0;        // playhead position (s) corresponding to startedAt
let hasVideo = false;
let rafId = null;
let currentHash = null;  // source loaded into the player (for ephemeral cleanup)

// ---------- Helpers ----------
function setStatus(msg, kind) {
  statusEl.hidden = false;
  statusEl.className = "status" + (kind ? " " + kind : "");
  if (kind === "loading") {
    statusEl.innerHTML = '<span class="spinner"></span>' + msg;
  } else {
    statusEl.textContent = msg;
  }
}

function fmt(t) {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function playhead() {
  // At speed S the buffer advances S seconds of song per wall-clock second.
  return isPlaying ? offset + (ctx.currentTime - startedAt) * currentSpeed : offset;
}

const anySolo = () => stems.some((s) => s.solo);

function effectiveGain(s) {
  const muteBySolo = anySolo() && !s.solo;
  return s.muted || muteBySolo ? 0 : s.volume;
}

function applyGains() {
  for (const s of stems) {
    s.gain.gain.setTargetAtTime(effectiveGain(s), ctx.currentTime, 0.01);
    s.el.classList.toggle("dimmed", effectiveGain(s) === 0);
  }
}

// ---------- Upload flow ----------
fileInput.addEventListener("change", () => {
  if (fileInput.files.length) handleFile(fileInput.files[0]);
});
fileDrop.addEventListener("dragover", (e) => { e.preventDefault(); fileDrop.classList.add("drag"); });
fileDrop.addEventListener("dragleave", () => fileDrop.classList.remove("drag"));
fileDrop.addEventListener("drop", (e) => {
  e.preventDefault();
  fileDrop.classList.remove("drag");
  if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
});

async function handleFile(file) {
  teardown();
  if (loadingSource) return;
  loadingSource = true;
  fileDropLabel.textContent = file.name;
  setStatus("Uploading…", "loading");
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await fetch("/api/upload", { method: "POST", body: fd });
    if (!up.ok) throw new Error(await errText(up));
    await separateAndLoad(await up.json());
  } catch (err) {
    setStatus("Error: " + (err && err.message ? err.message : err), "error");
  } finally {
    loadingSource = false;
  }
}

ytBtn.addEventListener("click", () => handleYouTubeUrl(ytUrl.value.trim()));
ytUrl.addEventListener("keydown", (e) => { if (e.key === "Enter") handleYouTubeUrl(ytUrl.value.trim()); });

let loadingSource = false;  // guards against overlapping loads (e.g. queue poll)

async function handleYouTubeUrl(url) {
  if (!url || loadingSource) return;
  loadingSource = true;
  ytUrl.value = url;
  teardown();
  ytBtn.disabled = true;
  setStatus("Downloading from YouTube…", "loading");
  try {
    const res = await fetch("/api/youtube", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(await errText(res));
    await separateAndLoad(await res.json());
  } catch (err) {
    setStatus("Error: " + (err && err.message ? err.message : err), "error");
  } finally {
    ytBtn.disabled = false;
    loadingSource = false;
  }
}

// Shared by both inputs: run separation (or load cache) and build the player.
async function separateAndLoad(info) {
  setStatus(info.cached ? "Loading cached stems…" : "Separating stems on GPU… (a few seconds)", "loading");
  const sep = await fetch("/api/separate/" + info.hash, { method: "POST" });
  if (!sep.ok) throw new Error(await errText(sep));
  await loadStems(await sep.json());
  statusEl.hidden = true;
  refreshStorage();
}

// Pull a clean message out of a FastAPI error response ({"detail": ...}).
async function errText(res) {
  const raw = await res.text();
  try { return JSON.parse(raw).detail || raw; } catch (_) { return raw; }
}

// ---------- Load + decode stems ----------
async function loadStems(meta) {
  duration = meta.duration || 0;
  hasVideo = !!meta.has_video;

  setStatus("Decoding stems…", "loading");
  const loaded = await Promise.all(
    meta.stems.map(async (name) => {
      const res = await fetch(`/stems/${meta.hash}/${name}.wav`);
      const buf = await res.arrayBuffer();
      const audio = await ctx.decodeAudioData(buf);
      const gain = ctx.createGain();
      gain.connect(masterGain);
      return { name, buffer: audio, gain, source: null, muted: false, solo: false, volume: 1 };
    })
  );
  stems = loaded;
  currentHash = meta.hash;
  if (!duration && stems.length) duration = stems[0].buffer.duration;

  buildMixer();
  setupVideo(meta.hash);

  playerPanel.hidden = false;
  playBtn.disabled = false;
  seekEl.disabled = false;
  offset = 0;
  isPlaying = false;
  updateTransportUI();
}

function buildMixer() {
  mixerEl.innerHTML = "";
  for (const s of stems) {
    const row = document.createElement("div");
    row.className = "stem";

    const name = document.createElement("div");
    name.className = "name";
    name.textContent = s.name;

    const mute = document.createElement("button");
    mute.className = "toggle mute";
    mute.textContent = "Mute";
    mute.addEventListener("click", () => { s.muted = !s.muted; mute.classList.toggle("active", s.muted); applyGains(); });

    const solo = document.createElement("button");
    solo.className = "toggle solo";
    solo.textContent = "Solo";
    solo.addEventListener("click", () => { s.solo = !s.solo; solo.classList.toggle("active", s.solo); applyGains(); });

    const vol = document.createElement("input");
    vol.className = "vol";
    vol.type = "range"; vol.min = "0"; vol.max = "1"; vol.step = "0.01"; vol.value = "1";
    const volVal = document.createElement("div");
    volVal.className = "vol-val";
    volVal.textContent = "100%";
    vol.addEventListener("input", () => {
      s.volume = parseFloat(vol.value);
      volVal.textContent = Math.round(s.volume * 100) + "%";
      applyGains();
    });

    row.append(name, mute, solo, vol, volVal);
    s.el = row;
    mixerEl.appendChild(row);
  }
  applyGains();
}

function setupVideo(hash) {
  if (hasVideo) {
    videoEl.src = "/media/" + hash;
    videoEl.muted = true;
    videoWrap.hidden = false;
    fsBtn.hidden = false;
  } else {
    videoEl.removeAttribute("src");
    videoWrap.hidden = true;
    fsBtn.hidden = true;
  }
}

// Fullscreen the video. Stems keep playing (audio is the Web Audio engine, not the
// muted video element). Uses a CSS "theater" fill (reliable inside the desktop
// window) plus the native Fullscreen API (true full-monitor in a browser). Esc or
// the button exits.
let theater = false;
function setTheater(on) {
  theater = on;
  videoEl.classList.toggle("video-theater", on);
  fsBtn.textContent = on ? "🗗" : "⛶";
  fsBtn.title = on ? "Exit fullscreen" : "Fullscreen video";
  if (on) {
    if (videoEl.requestFullscreen) videoEl.requestFullscreen().catch(() => {});
    else if (videoEl.webkitRequestFullscreen) videoEl.webkitRequestFullscreen();
  } else if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}
fsBtn.addEventListener("click", () => setTheater(!theater));
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && theater) setTheater(false);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && theater) setTheater(false); });

// ---------- Transport ----------
playBtn.addEventListener("click", () => (isPlaying ? pause() : play()));

seekEl.addEventListener("input", () => {
  const t = (parseFloat(seekEl.value) / 1000) * duration;
  seekTo(t);
});

speedEl.addEventListener("input", () => setSpeed(parseFloat(speedEl.value)));

// Change tempo without changing pitch (see the phase-vocoder routing above).
function setSpeed(S) {
  S = Math.max(0.5, Math.min(1, S));
  speedVal.textContent = Math.round(S * 100) + "%";
  if (S === currentSpeed) return;

  // Re-anchor so the playhead stays continuous across the rate change.
  if (isPlaying) { offset = playhead(); startedAt = ctx.currentTime; }
  currentSpeed = S;

  if (phaseVocoder) phaseVocoder.parameters.get("pitchFactor").value = 1 / S;
  if (isPlaying) for (const s of stems) if (s.source) s.source.playbackRate.value = S;
  if (hasVideo) videoEl.playbackRate = S;
  routeMaster();
}

async function play() {
  if (!stems.length) return;
  if (ctx.state === "suspended") await ctx.resume();
  if (offset >= duration) offset = 0;

  routeMaster();
  const when = ctx.currentTime + 0.06; // small lookahead so all stems start together
  for (const s of stems) {
    const src = ctx.createBufferSource();
    src.buffer = s.buffer;
    src.playbackRate.value = currentSpeed;
    src.connect(s.gain);
    src.start(when, offset);
    s.source = src;
  }
  startedAt = when;
  isPlaying = true;

  if (hasVideo) {
    try { videoEl.currentTime = offset; videoEl.playbackRate = currentSpeed; await videoEl.play(); } catch (_) {}
  }
  updateTransportUI();
  tick();
}

function pause() {
  const at = playhead();
  stopSources();
  offset = Math.min(at, duration);
  isPlaying = false;
  if (hasVideo) videoEl.pause();
  cancelAnimationFrame(rafId);
  updateTransportUI();
}

function stopSources() {
  for (const s of stems) {
    if (s.source) {
      try { s.source.stop(); } catch (_) {}
      s.source.disconnect();
      s.source = null;
    }
  }
}

function seekTo(t) {
  const wasPlaying = isPlaying;
  if (isPlaying) { stopSources(); isPlaying = false; }
  offset = Math.max(0, Math.min(t, duration));
  if (hasVideo) videoEl.currentTime = offset;
  if (wasPlaying) play(); else updateTransportUI();
}

function tick() {
  const t = playhead();
  if (t >= duration) {
    stopSources();
    isPlaying = false;
    offset = 0;
    if (hasVideo) { videoEl.pause(); videoEl.currentTime = 0; }
    updateTransportUI();
    return;
  }
  // light video drift correction
  if (hasVideo && Math.abs(videoEl.currentTime - t) > 0.3) videoEl.currentTime = t;
  updateTransportUI();
  rafId = requestAnimationFrame(tick);
}

function updateTransportUI() {
  const t = Math.min(playhead(), duration);
  timeEl.textContent = fmt(t) + " / " + fmt(duration);
  if (document.activeElement !== seekEl) {
    seekEl.value = duration ? Math.round((t / duration) * 1000) : 0;
  }
  playBtn.textContent = isPlaying ? "⏸ Pause" : "▶ Play";
}

function teardown() {
  currentHash = null;
  stopSources();
  cancelAnimationFrame(rafId);
  for (const s of stems) s.gain.disconnect();
  stems = [];
  isPlaying = false;
  offset = 0;
  duration = 0;
  playerPanel.hidden = true;
  playBtn.disabled = true;
  seekEl.disabled = true;
}

// ---------- Backend status pill ----------
// The backend runs for the whole life of the app window; while the window is
// minimized WebView2 pauses our timers/fetches, so a single miss doesn't mean
// it died. Only show "offline" after two consecutive failures, and re-check
// immediately when the window regains focus.
let healthFails = 0;
async function pollHealth() {
  try {
    const r = await fetch("/healthz", { cache: "no-store" });
    if (r.ok) {
      healthFails = 0;
      statusPill.className = "status-pill ok";
      statusPillText.textContent = "Backend running";
      return;
    }
  } catch (_) {}
  if (++healthFails >= 2) {
    statusPill.className = "status-pill bad";
    statusPillText.textContent = "Backend offline";
  }
}
pollHealth();
setInterval(pollHealth, 5000);
window.addEventListener("focus", pollHealth);
document.addEventListener("visibilitychange", () => { if (!document.hidden) pollHealth(); });

// ---------- "Send to app" queue (from the Chrome extension) ----------
// The extension POSTs a YouTube URL to the backend; we poll for it and load it.
async function pollQueue() {
  if (loadingSource) return;
  try {
    const r = await fetch("/api/queue/poll", { cache: "no-store" });
    const { url } = await r.json();
    if (url) handleYouTubeUrl(url);  // loads ready-to-play; user presses Play
  } catch (_) {}
}
setInterval(pollQueue, 1500);

// ---------- Storage card ----------
async function refreshStorage() {
  let data;
  try {
    const r = await fetch("/api/storage", { cache: "no-store" });
    data = await r.json();
  } catch (_) { return; }

  storageTotal.textContent = data.items.length
    ? `${data.items.length} item${data.items.length > 1 ? "s" : ""} · ${data.total_mb} MB`
    : "0 MB";
  clearAllBtn.disabled = data.items.length === 0;

  storageList.innerHTML = "";
  if (!data.items.length) {
    const empty = document.createElement("div");
    empty.className = "storage-empty";
    empty.textContent = "No stored files.";
    storageList.appendChild(empty);
    return;
  }
  for (const it of data.items) {
    const row = document.createElement("div");
    row.className = "storage-item";
    row.innerHTML = `
      <span class="si-badge">${it.has_video ? "Video" : "Audio"}</span>
      <span class="si-title">${escapeHtml(it.title)}</span>
      <span class="si-size">${it.size_mb} MB</span>
      <button class="si-del">Delete</button>`;
    row.querySelector(".si-del").addEventListener("click", async () => {
      await fetch("/api/discard/" + it.hash, { method: "POST" });
      if (it.hash === currentHash) { teardown(); statusEl.hidden = true; }
      refreshStorage();
    });
    storageList.appendChild(row);
  }
}

clearAllBtn.addEventListener("click", async () => {
  await fetch("/api/storage/clear", { method: "POST" });
  teardown();
  statusEl.hidden = true;
  refreshStorage();
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

refreshStorage();
