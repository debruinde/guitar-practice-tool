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
const stageEl = document.getElementById("stage");
const fsBtn = document.getElementById("fs-btn");
const playBtn = document.getElementById("play-btn");
const timeEl = document.getElementById("time");
const seekEl = document.getElementById("seek");
const speedEl = document.getElementById("speed");
const speedVal = document.getElementById("speed-val");
const volumeEl = document.getElementById("volume");
const volumeVal = document.getElementById("volume-val");
const mixerEl = document.getElementById("mixer");
const statusPill = document.getElementById("status-pill");
const statusPillText = document.getElementById("status-pill-text");
const storageList = document.getElementById("storage-list");
const storageTotal = document.getElementById("storage-total");
const clearAllBtn = document.getElementById("clear-all-btn");
// Overlay (key / chords / pentatonic)
const overlayEl = document.getElementById("overlay");
const ovKey = document.getElementById("ov-key");
const ovChords = document.getElementById("ov-chords");
const ovScale = document.getElementById("ov-scale");
const scaleBtn = document.getElementById("scale-btn");
// Chord-diagram panel
const chordsCard = document.getElementById("chords-card");
const chordsGrid = document.getElementById("chords-grid");
const chordsKey = document.getElementById("chords-key");
// Ask llama
const chatLog = document.getElementById("chat-log");
const chatInput = document.getElementById("chat-input");
const chatSend = document.getElementById("chat-send");
const chatChips = document.getElementById("chat-chips");
const llmStatus = document.getElementById("llm-status");

// ---------- Audio engine state ----------
const ctx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = ctx.createGain();
masterGain.connect(ctx.destination);

// Speed/tempo: we don't change playbackRate (that shifts pitch). Instead each stem
// is time-stretched OFFLINE to the chosen tempo with a WSOLA worker, cached, and
// played back at rate 1 — clean, pitch-preserved, click-free. 1x = original buffer.
let currentSpeed = 1;

// Offline-stretch one stem's buffer to `tempo`, returning a new AudioBuffer.
function stretchBuffer(buffer, tempo) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/stretch-worker.js", { type: "module" });
    const left = buffer.getChannelData(0).slice();
    const right = (buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : buffer.getChannelData(0)).slice();
    worker.onmessage = (e) => {
      worker.terminate();
      if (e.data.error) return reject(new Error(e.data.error));
      const { left: L, right: R } = e.data;
      const out = ctx.createBuffer(2, L.length, buffer.sampleRate);
      out.copyToChannel(L, 0);
      out.copyToChannel(R, 1);
      resolve(out);
    };
    worker.onerror = (err) => { worker.terminate(); reject(err); };
    worker.postMessage({ id: 0, left, right, tempo }, [left.buffer, right.buffer]);
  });
}

// The AudioBuffer to play for a stem at the current speed (cached per speed).
function variantFor(s, speed) {
  return speed === 1 ? s.buffer : (s.variants && s.variants.get(speed)) || s.buffer;
}

let stems = [];        // {name, buffer, gain, source, muted, solo, volume, el}
let duration = 0;      // seconds
let isPlaying = false;
let startedAt = 0;     // ctx.currentTime at which current playback run began
let offset = 0;        // playhead position (s) corresponding to startedAt
let hasVideo = false;
let rafId = null;
let currentHash = null;  // source loaded into the player (for ephemeral cleanup)

// ---------- Analysis (key / chords / scale) ----------
let analysis = null;     // {key, chords:[{start,end,label,root,quality}], ...}
let keyInfo = null;      // {rootPc, pcs, major} parsed from analysis.key
let transpose = 0;       // semitone shift for display (capo / match-a-chart)
let scaleOn = false;     // pentatonic overlay toggle
let lastChordIdx = -2;   // last-rendered chord segment (avoid rebuilding every frame)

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
  await loadAnalysis(info.hash);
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
      return { name, buffer: audio, gain, source: null, muted: false, solo: false, volume: 1, variants: new Map() };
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

// Fullscreen the "stage" (video + transport together), so the seek bar stays usable
// while fullscreen — you can scrub to any point, just like YouTube. Stems keep playing
// (audio is the Web Audio engine, not the muted video element). Uses a CSS "theater"
// fill (reliable inside the desktop window) plus the native Fullscreen API (true
// full-monitor in a browser). Esc, F, or the button exits.
let theater = false;
function setTheater(on) {
  if (!hasVideo) return;  // only meaningful when there's a video
  theater = on;
  stageEl.classList.toggle("stage-theater", on);
  fsBtn.textContent = on ? "🗗" : "⛶";
  fsBtn.title = on ? "Exit fullscreen (f)" : "Fullscreen video (f)";
  if (on) {
    if (stageEl.requestFullscreen) stageEl.requestFullscreen().catch(() => {});
    else if (stageEl.webkitRequestFullscreen) stageEl.webkitRequestFullscreen();
  } else if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}
fsBtn.addEventListener("click", () => setTheater(!theater));
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && theater) setTheater(false);
});

// Keyboard shortcuts (ignored while typing in the URL box).
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t && ((t.tagName === "INPUT" && t.type === "text") || t.tagName === "TEXTAREA")) return;

  if (e.key === "Escape" && theater) { setTheater(false); return; }
  if (playerPanel.hidden || !stems.length) return;

  switch (e.key) {
    case " ":          // play / pause
      e.preventDefault(); isPlaying ? pause() : play(); break;
    case "0":          // restart to the beginning (keeps playing if it was)
      e.preventDefault(); seekTo(0); break;
    case "ArrowLeft":  // skip back 5s
      e.preventDefault(); seekTo(playhead() - 5); break;
    case "ArrowRight": // skip ahead 5s
      e.preventDefault(); seekTo(playhead() + 5); break;
    case "ArrowUp":    // overall volume up
      e.preventDefault(); nudgeVolume(0.05); break;
    case "ArrowDown":  // overall volume down
      e.preventDefault(); nudgeVolume(-0.05); break;
    case "s": case "S": // toggle pentatonic scale overlay
      if (analysis) { e.preventDefault(); toggleScale(); }
      break;
    case "f": case "F": // toggle fullscreen
      if (hasVideo) { e.preventDefault(); setTheater(!theater); }
      break;
  }
});

// ---------- Transport ----------
playBtn.addEventListener("click", () => (isPlaying ? pause() : play()));

seekEl.addEventListener("input", () => {
  const t = (parseFloat(seekEl.value) / 1000) * duration;
  seekTo(t);
});

// Track an active pointer-drag on the seek bar so the playhead loop doesn't fight it,
// while still letting keyboard seeks (arrows) move the thumb.
let seekDragging = false;
seekEl.addEventListener("pointerdown", () => { seekDragging = true; });
seekEl.addEventListener("pointerup", () => { seekDragging = false; });
seekEl.addEventListener("pointercancel", () => { seekDragging = false; });

const pct = (x) => Math.round(x * 100) + "%";

// Dragging updates the label live; the actual (offline) stretch applies on release.
speedEl.addEventListener("input", () => { speedVal.textContent = pct(parseFloat(speedEl.value)); });
speedEl.addEventListener("change", () => applySpeed(parseFloat(speedEl.value)));

let preparing = false;
let pendingSpeed = null;

async function applySpeed(S) {
  S = Math.max(0.5, Math.min(1, S));
  if (preparing) { pendingSpeed = S; return; }
  if (S === currentSpeed) return;

  if (S !== 1 && stems.some((s) => !s.variants.has(S))) {
    preparing = true;
    speedEl.disabled = true;
    setStatus(`Preparing ${pct(S)} speed…`, "loading");
    try {
      await Promise.all(stems.map(async (s) => {
        if (!s.variants.has(S)) {
          s.variants.set(S, await stretchBuffer(s.buffer, S));
          // Cap cached variants per stem to bound memory.
          if (s.variants.size > 3) s.variants.delete(s.variants.keys().next().value);
        }
      }));
    } catch (err) {
      setStatus("Could not prepare slowed audio: " + (err.message || err), "error");
      preparing = false; speedEl.disabled = false; return;
    }
    statusEl.hidden = true;
    preparing = false;
    speedEl.disabled = false;
    if (pendingSpeed !== null) { const p = pendingSpeed; pendingSpeed = null; return applySpeed(p); }
  }
  switchToSpeed(S);
}

// Swap to the prepared buffers at the same song position (a brief gap, like a seek).
function switchToSpeed(S) {
  const songPos = Math.min(playhead(), duration);
  const wasPlaying = isPlaying;
  if (isPlaying) { stopSources(); isPlaying = false; }
  currentSpeed = S;
  offset = songPos;
  if (hasVideo) { videoEl.playbackRate = S; videoEl.currentTime = songPos; }
  if (wasPlaying) play(); else updateTransportUI();
}

// Master volume — overall stem level (e.g. to balance against an external amp/HX Stomp).
// Shared by the slider and the up/down arrow shortcuts.
function setMasterVolume(v) {
  v = Math.max(0, Math.min(1.5, v));
  masterGain.gain.value = v;
  volumeEl.value = v;
  volumeVal.textContent = pct(v);
}
function nudgeVolume(d) { setMasterVolume(parseFloat(volumeEl.value) + d); }
volumeEl.addEventListener("input", () => setMasterVolume(parseFloat(volumeEl.value)));

async function play() {
  if (!stems.length) return;
  if (ctx.state === "suspended") await ctx.resume();
  if (offset >= duration) offset = 0;

  const when = ctx.currentTime + 0.06; // small lookahead so all stems start together
  for (const s of stems) {
    const src = ctx.createBufferSource();
    src.buffer = variantFor(s, currentSpeed);   // already time-stretched for the speed
    src.connect(s.gain);
    src.start(when, offset / currentSpeed);      // map song time -> stretched-buffer time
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
  if (!seekDragging) {
    seekEl.value = duration ? Math.round((t / duration) * 1000) : 0;
  }
  playBtn.textContent = isPlaying ? "⏸ Pause" : "▶ Play";
  updateOverlay(t);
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
  clearAnalysis();
}

// ---------- Analysis: key, chords, pentatonic overlay ----------
let chatContext = null;     // {key, chords:[...]} sent to llama
let chatHistory = [];       // [{role, content}] conversation so far
let chatBusy = false;

async function loadAnalysis(hash) {
  clearAnalysis();
  setStatus("Analyzing key & chords…", "loading");
  try {
    const r = await fetch("/api/analyze/" + hash, { method: "POST" });
    if (!r.ok) throw new Error(await errText(r));
    analysis = await r.json();
  } catch (err) {
    analysis = null;  // non-fatal — the player still works without analysis
    console.warn("Analysis failed:", err);
    return;
  }
  renderAnalysis();
}

function renderAnalysis() {
  if (!analysis || !analysis.chords || !analysis.chords.length) { clearAnalysis(); return; }
  keyInfo = Fretboard.pentatonicForKey(analysis.key);  // {rootPc, pcs, major} or null
  transpose = 0;
  overlayEl.classList.toggle("inflow", !hasVideo);  // float over video, else sit in flow
  overlayEl.hidden = false;
  scaleBtn.hidden = false;
  renderKeyAndScale();
  renderChordsPanel();
  updateChatContext();
  buildChips();
  lastChordIdx = -2;
  updateOverlay(playhead());
}

// Display label for a detected chord, transposed + spelled for the current key.
function displayLabel(ch) {
  if (ch.label === "N.C." || ch.root < 0 || !keyInfo) return ch.label;
  return Fretboard.transposeLabel(ch.root, ch.quality, transpose, keyInfo.rootPc, keyInfo.major);
}

// Distinct chord labels in the song (transposed), in order of first appearance.
function currentChordLabels() {
  if (!analysis) return [];
  const seen = new Set(), out = [];
  for (const ch of analysis.chords) {
    if (ch.label === "N.C.") continue;
    const l = displayLabel(ch);
    if (!seen.has(l)) { seen.add(l); out.push(l); }
  }
  return out;
}

// Key readout (+ transpose stepper) and the pentatonic neck, for the current transpose.
function renderKeyAndScale() {
  const keyLabel = keyInfo ? Fretboard.transposeKey(keyInfo.rootPc, keyInfo.major, transpose) : (analysis.key || "—");
  const tag = transpose ? ` (${transpose > 0 ? "+" : ""}${transpose})` : "";
  ovKey.innerHTML =
    `<span class="ov-key-label">Key: ${escapeHtml(keyLabel)}${tag}</span>` +
    `<button class="ov-key-btn" id="tr-down" title="Transpose down (capo)">−</button>` +
    `<button class="ov-key-btn" id="tr-up" title="Transpose up">+</button>`;
  ovKey.querySelector("#tr-down").onclick = () => setTranspose(transpose - 1);
  ovKey.querySelector("#tr-up").onclick = () => setTranspose(transpose + 1);
  if (keyInfo) {
    const pcs = new Set([...keyInfo.pcs].map((p) => ((p + transpose) % 12 + 12) % 12));
    const root = ((keyInfo.rootPc + transpose) % 12 + 12) % 12;
    ovScale.innerHTML = Fretboard.renderScaleNeck(root, pcs);
  } else {
    ovScale.innerHTML = "";
  }
  setScale(scaleOn);
}

// The "Chords in this song" diagram panel (transposed, from the real DB).
function renderChordsPanel() {
  const keyLabel = keyInfo ? Fretboard.transposeKey(keyInfo.rootPc, keyInfo.major, transpose) : (analysis.key || "—");
  const tag = transpose ? ` (${transpose > 0 ? "+" : ""}${transpose})` : "";
  chordsKey.textContent = `Key: ${keyLabel}${tag} · ${analysis.tempo || "?"} BPM`;
  chordsGrid.innerHTML = "";
  for (const label of currentChordLabels()) {
    const shape = Fretboard.chordShape(label);
    if (shape) {
      const wrap = document.createElement("div");
      wrap.innerHTML = Fretboard.renderChordDiagram(shape);
      chordsGrid.appendChild(wrap.firstChild);
    } else {
      const span = document.createElement("span");
      span.className = "chords-empty";
      span.textContent = label;
      chordsGrid.appendChild(span);
    }
  }
  chordsCard.hidden = false;
}

function setTranspose(n) {
  transpose = Math.max(-11, Math.min(11, n));
  lastChordIdx = -2;
  renderKeyAndScale();
  renderChordsPanel();
  updateChatContext();
  buildChips();
  updateOverlay(playhead());
}

// Render the "current chord + next 3" strip; only rebuilds when the chord changes.
function updateOverlay(t) {
  if (!analysis || !analysis.chords || !analysis.chords.length) return;
  const chords = analysis.chords;
  let idx = chords.findIndex((c) => t >= c.start && t < c.end);
  if (idx === -1) idx = t < chords[0].start ? 0 : chords.length - 1;
  if (idx === lastChordIdx) return;
  lastChordIdx = idx;

  const parts = [chordPill(displayLabel(chords[idx]), "Now", true)];
  for (let k = 1; k <= 3 && idx + k < chords.length; k++) {
    parts.push(chordPill(displayLabel(chords[idx + k]), k === 1 ? "Next" : "", false));
  }
  ovChords.innerHTML = parts.join("");
}

function chordPill(label, when, current) {
  const tag = when ? `<span class="ov-when">${when}</span>` : "";
  return `<div class="ov-chord${current ? " current" : ""}">${tag}${escapeHtml(label)}</div>`;
}

function setScale(on) {
  scaleOn = on && !!analysis;
  ovScale.hidden = !scaleOn;
  scaleBtn.classList.toggle("active", scaleOn);
}
function toggleScale() { setScale(!scaleOn); }
scaleBtn.addEventListener("click", () => { if (analysis) toggleScale(); });

function clearAnalysis() {
  analysis = null;
  keyInfo = null;
  transpose = 0;
  lastChordIdx = -2;
  overlayEl.hidden = true;
  overlayEl.classList.remove("inflow");
  ovChords.innerHTML = "";
  ovKey.textContent = "";
  ovScale.innerHTML = "";
  setScale(false);
  scaleBtn.hidden = true;
  chordsCard.hidden = true;
  chordsGrid.innerHTML = "";
  chatContext = null;
  buildChips();
}

// ---------- Ask llama ----------
function updateChatContext() {
  chatContext = analysis
    ? { key: keyInfo ? Fretboard.transposeKey(keyInfo.rootPc, keyInfo.major, transpose) : analysis.key,
        chords: currentChordLabels() }
    : null;
}

function buildChips() {
  chatChips.innerHTML = "";
  const chips = [];
  if (chatContext && chatContext.key) chips.push({ text: "What scale should I solo with?", ask: true });
  for (const c of currentChordLabels().slice(0, 6)) chips.push({ text: c + " voicings", chord: c });
  for (const c of chips) {
    const chip = document.createElement("button");
    chip.className = "chat-chip";
    chip.textContent = c.text;
    chip.addEventListener("click", () => {
      if (c.chord) showVoicings(c.chord);           // instant, from the DB
      else { chatInput.value = c.text; sendChat(); } // theory question -> llama
    });
    chatChips.appendChild(chip);
  }
}

// Show every verified voicing for a chord directly (no model call).
function showVoicings(label) {
  const voicings = Fretboard.chordVoicings(label);
  const shapes = voicings.length ? voicings
    : (Fretboard.chordShape(label) ? [Fretboard.chordShape(label)] : []);
  const b = addBubble("assistant", "");
  b.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = shapes.length
    ? `${label} — ${shapes.length} voicing${shapes.length > 1 ? "s" : ""} (low → high):`
    : `No diagram found for ${label}.`;
  b.appendChild(head);
  if (shapes.length) b.appendChild(shapeRow(shapes.slice(0, 8)));
  chatLog.scrollTop = chatLog.scrollHeight;
}

function shapeRow(shapes) {
  const row = document.createElement("div");
  row.className = "bubble-shapes";
  for (const s of shapes) {
    const wrap = document.createElement("div");
    wrap.innerHTML = Fretboard.renderChordDiagram(s);
    row.appendChild(wrap.firstChild);
  }
  return row;
}

async function checkLlm() {
  try {
    const r = await fetch("/api/llm/health", { cache: "no-store" });
    const d = await r.json();
    if (d.ok && d.models && d.models.length) {
      llmStatus.className = "small ok";
      llmStatus.textContent = "llama ready · " + d.models[0];
    } else {
      llmStatus.className = "small bad";
      llmStatus.textContent = d.error || "Ollama not reachable";
    }
  } catch (_) {
    llmStatus.className = "small bad";
    llmStatus.textContent = "Ollama not reachable";
  }
}

function addBubble(role, html, cls) {
  const b = document.createElement("div");
  b.className = "bubble " + role + (cls ? " " + cls : "");
  b.innerHTML = html;
  chatLog.appendChild(b);
  chatLog.scrollTop = chatLog.scrollHeight;
  return b;
}

async function sendChat() {
  const prompt = chatInput.value.trim();
  if (!prompt || chatBusy) return;
  chatBusy = true;
  chatSend.disabled = true;
  chatInput.value = "";
  addBubble("user", escapeHtml(prompt));
  const thinking = addBubble("assistant", '<span class="spinner"></span>Thinking…');
  try {
    const r = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, history: chatHistory, context: chatContext }),
    });
    if (!r.ok) throw new Error(await errText(r));
    const { answer } = await r.json();
    renderAssistant(thinking, answer || "(no response)");
    chatHistory.push({ role: "user", content: prompt });
    chatHistory.push({ role: "assistant", content: answer || "" });
    if (chatHistory.length > 16) chatHistory = chatHistory.slice(-16);
  } catch (err) {
    thinking.className = "bubble assistant error";
    thinking.textContent = "Error: " + (err && err.message ? err.message : err);
  } finally {
    chatBusy = false;
    chatSend.disabled = false;
  }
}

// Assistant reply = llama's prose + ACCURATE diagrams (from the DB) for any chord it
// names. llama never supplies fret numbers anymore, so its shapes can't be wrong.
function renderAssistant(bubble, text) {
  bubble.className = "bubble assistant";
  bubble.innerHTML = "";
  const txt = document.createElement("div");
  txt.textContent = (text || "").trim() || "(no response)";
  bubble.appendChild(txt);

  const known = new Set(currentChordLabels());
  const shapes = [];
  for (const tok of Fretboard.parseChordTokens(text, known).slice(0, 8)) {
    const s = Fretboard.chordShape(tok);
    if (s) shapes.push(s);
  }
  if (shapes.length) bubble.appendChild(shapeRow(shapes));
  chatLog.scrollTop = chatLog.scrollHeight;
}

chatSend.addEventListener("click", sendChat);
chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
});
checkLlm();
buildChips();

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
