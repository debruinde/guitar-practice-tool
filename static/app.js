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
// Metronome
const metroToggle = document.getElementById("metro-toggle");
const metroBpmEl = document.getElementById("metro-bpm");
const metroSigEl = document.getElementById("metro-sig");
const metroVolEl = document.getElementById("metro-vol");
const metroBeatEl = document.getElementById("metro-beat");
const metroHintEl = document.getElementById("metro-hint");
// Tuner (modal)
const tunerOpenBtn = document.getElementById("tuner-open");
const tunerModal = document.getElementById("tuner-modal");
const tunerDeviceEl = document.getElementById("tuner-device");
const tunerNoteEl = document.getElementById("tuner-note");
const tunerNeedleEl = document.getElementById("tuner-needle");
const tunerCentsEl = document.getElementById("tuner-cents");
const tunerStringsEl = document.getElementById("tuner-strings");
const tunerStatusEl = document.getElementById("tuner-status");
const tunerDirFlat = document.getElementById("tuner-dir-flat");
const tunerDirSharp = document.getElementById("tuner-dir-sharp");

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
let selectedVoicing = null; // {chord, index} for the chord diagram dropdown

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
  // Reset speed to 1x for the new source — cached stretch variants belong to the
  // previous buffers and are now stale. Keeps the metronome coupling honest too.
  currentSpeed = 1;
  speedEl.value = 1;
  speedVal.textContent = "100%";
  metroResync();
  updateMetroUI();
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
  if (t && ((t.tagName === "INPUT" && t.type === "text") || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;

  if (!tunerModal.hidden) {   // tuner open: Esc closes it, nothing else runs
    if (e.key === "Escape") { e.preventDefault(); closeTuner(); }
    return;
  }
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
    case "m": case "M": // toggle metronome
      e.preventDefault(); metroToggleFn(); break;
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
speedEl.addEventListener("input", () => { speedVal.textContent = pct(parseFloat(speedEl.value)); updateMetroUI(); });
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
  metroResync();
  updateMetroUI();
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

// ---------- Metronome ----------
// The click tempo = the song's detected tempo × the current speed. When the track
// is playing we phase-lock clicks to the analysis beat grid (so they land on the
// song's own beats); otherwise the metronome free-runs at that tempo. Typing a BPM
// drives the speed slider (clamped to its 50–100% range), and vice-versa.
let metroBaseTempo = 120;   // song tempo at 100% speed (from analysis; else default)
const metro = {
  on: false, beatsPerMeasure: 4, clickVol: 0.7,
  timer: null, mode: null, nextTime: 0, beatCount: 0, nextBeatIdx: 0,
};
const METRO_LOOKAHEAD = 0.12;  // schedule clicks this far ahead (s)
const METRO_TICK = 25;         // scheduler poll interval (ms)

// Speed the UI intends (slider value) vs. what the audio engine is actually at.
const displaySpeed = () => parseFloat(speedEl.value) || currentSpeed;
const metroBpm = () => metroBaseTempo * currentSpeed;          // real click tempo
const beatWallTime = (st) => startedAt + (st - offset) / currentSpeed; // song-t -> ctx clock

// Forget where we were in the beat grid; the next scheduler tick re-anchors to the
// current playhead. Called on every transport change (play/pause/seek/speed).
function metroResync() { metro.mode = null; }

function scheduleClick(time, accent) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = "square";
  osc.frequency.value = accent ? 2000 : 1400;
  const peak = Math.max(0.0002, metro.clickVol * (accent ? 1 : 0.5));
  g.gain.setValueAtTime(0.0001, time);
  g.gain.exponentialRampToValueAtTime(peak, time + 0.001);
  g.gain.exponentialRampToValueAtTime(0.0001, time + 0.05);
  osc.connect(g); g.connect(ctx.destination);   // independent of the stem master gain
  osc.start(time); osc.stop(time + 0.06);
  setTimeout(() => flashBeat(accent), Math.max(0, (time - ctx.currentTime) * 1000));
}

function flashBeat(accent) {
  if (!metroBeatEl) return;
  metroBeatEl.classList.remove("hit", "accent");
  void metroBeatEl.offsetWidth;   // restart the CSS transition
  metroBeatEl.classList.add("hit");
  if (accent) metroBeatEl.classList.add("accent");
  setTimeout(() => metroBeatEl.classList.remove("hit", "accent"), 110);
}

function metroScheduler() {
  const ahead = ctx.currentTime + METRO_LOOKAHEAD;
  const beats = analysis && Array.isArray(analysis.beats) ? analysis.beats : null;
  const locked = isPlaying && beats && beats.length > 1;
  const mode = locked ? "locked" : "free";

  if (mode !== metro.mode) {   // transport changed — re-anchor the cursor
    metro.mode = mode;
    if (locked) {
      const ph = playhead();
      const i = beats.findIndex((b) => b >= ph - 1e-3);
      metro.nextBeatIdx = i < 0 ? beats.length : i;
    } else {
      metro.nextTime = Math.max(metro.nextTime, ctx.currentTime + 0.06);
    }
  }

  if (locked) {
    while (metro.nextBeatIdx < beats.length && beatWallTime(beats[metro.nextBeatIdx]) < ctx.currentTime) {
      metro.nextBeatIdx++;   // drop beats already in the past
    }
    while (metro.nextBeatIdx < beats.length) {
      const wt = beatWallTime(beats[metro.nextBeatIdx]);
      if (wt >= ahead) break;
      scheduleClick(wt, metro.nextBeatIdx % metro.beatsPerMeasure === 0);
      metro.nextBeatIdx++;
    }
  } else {
    const spb = 60 / Math.max(1, metroBpm());
    while (metro.nextTime < ahead) {
      scheduleClick(metro.nextTime, metro.beatCount % metro.beatsPerMeasure === 0);
      metro.nextTime += spb;
      metro.beatCount++;
    }
  }
}

function metroStart() {
  if (metro.on) return;
  if (ctx.state === "suspended") ctx.resume();
  metro.on = true;
  metro.mode = null;
  metro.beatCount = 0;
  metro.nextTime = ctx.currentTime + 0.12;
  metro.timer = setInterval(metroScheduler, METRO_TICK);
  updateMetroUI();
}

function metroStop() {
  metro.on = false;
  if (metro.timer) { clearInterval(metro.timer); metro.timer = null; }
  updateMetroUI();
}

function metroToggleFn() { metro.on ? metroStop() : metroStart(); }

function updateMetroUI() {
  if (!metroToggle) return;
  metroToggle.textContent = metro.on ? "■ Stop" : "▶ Start";
  metroToggle.classList.toggle("active", metro.on);
  const bpm = Math.round(metroBaseTempo * displaySpeed());
  if (document.activeElement !== metroBpmEl) metroBpmEl.value = bpm;
  if (metroHintEl) {
    const base = Math.round(metroBaseTempo);
    metroHintEl.textContent = displaySpeed() === 1
      ? `song tempo · ${base} BPM`
      : `${base} × ${Math.round(displaySpeed() * 100)}% = ${bpm} BPM`;
  }
}

// Typed BPM -> speed slider (clamped to its range), then reflect the achievable BPM.
function applyBpm(bpm) {
  bpm = Math.max(30, Math.min(300, bpm || metroBaseTempo));
  let s = metroBaseTempo > 0 ? bpm / metroBaseTempo : 1;
  s = Math.max(0.5, Math.min(1, s));
  speedEl.value = s;
  speedVal.textContent = pct(s);
  metroBpmEl.value = Math.round(metroBaseTempo * s);   // achievable BPM (may clamp)
  applySpeed(s);
}

metroToggle.addEventListener("click", metroToggleFn);
metroBpmEl.addEventListener("change", () => applyBpm(parseInt(metroBpmEl.value, 10)));
metroBpmEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { applyBpm(parseInt(metroBpmEl.value, 10)); metroBpmEl.blur(); }
});
metroSigEl.addEventListener("change", () => { metro.beatsPerMeasure = parseInt(metroSigEl.value, 10) || 4; });
metroVolEl.addEventListener("input", () => { metro.clickVol = parseFloat(metroVolEl.value); });

// ---------- Tuner (mic / audio-interface pitch detection, in a modal) ----------
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const TUNER_STRINGS = [  // standard tuning, low to high
  { name: "E", midi: 40 }, { name: "A", midi: 45 }, { name: "D", midi: 50 },
  { name: "G", midi: 55 }, { name: "B", midi: 59 }, { name: "E", midi: 64 },
];
const tuner = { on: false, stream: null, source: null, analyser: null, raf: null, buf: null, lastF: 0, hold: 0, deviceId: null };

const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);
const noteName = (m) => NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);

// Autocorrelation pitch detector (ACF2+, Chris Wilson / WebAudio pitch-detect, MIT).
function autoCorrelate(buf, sr) {
  const N = buf.length;
  let rms = 0;
  for (let i = 0; i < N; i++) rms += buf[i] * buf[i];
  if (Math.sqrt(rms / N) < 0.01) return -1;   // too quiet to trust
  let r1 = 0, r2 = N - 1;
  const thr = 0.2;
  for (let i = 0; i < N / 2; i++) if (Math.abs(buf[i]) < thr) { r1 = i; break; }
  for (let i = 1; i < N / 2; i++) if (Math.abs(buf[N - i]) < thr) { r2 = N - i; break; }
  const b = buf.slice(r1, r2);
  const M = b.length;
  if (M < 2) return -1;
  const c = new Float32Array(M);
  for (let i = 0; i < M; i++) for (let j = 0; j < M - i; j++) c[i] += b[j] * b[j + i];
  let d = 0;
  while (d < M - 1 && c[d] > c[d + 1]) d++;
  let maxv = -1, maxp = -1;
  for (let i = d; i < M; i++) if (c[i] > maxv) { maxv = c[i]; maxp = i; }
  if (maxp <= 0) return -1;
  let T = maxp;
  const x1 = c[T - 1] || 0, x2 = c[T], x3 = c[T + 1] || c[T];   // parabolic interp
  const a = (x1 + x3 - 2 * x2) / 2, bb = (x3 - x1) / 2;
  if (a) T = T - bb / (2 * a);
  return sr / T;
}

function openTuner() {
  tunerModal.hidden = false;
  tunerStatusEl.hidden = true;
  tunerStart(tuner.deviceId);
}
function closeTuner() {
  tunerModal.hidden = true;
  tunerStop();
}

async function tunerStart(deviceId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) audio.deviceId = { exact: deviceId };   // e.g. the HX Stomp / interface
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (_) {
    if (deviceId) { tuner.deviceId = null; return tunerStart(null); }  // stale device -> default input
    tunerStatusEl.hidden = false;
    tunerStatusEl.textContent = "Couldn't open that input. Allow microphone access (or choose another input) and try again.";
    return;
  }
  if (ctx.state === "suspended") await ctx.resume();
  tuner.stream = stream;
  const track = stream.getAudioTracks()[0];
  tuner.deviceId = (track && track.getSettings && track.getSettings().deviceId) || deviceId || null;
  tuner.source = ctx.createMediaStreamSource(stream);
  tuner.analyser = ctx.createAnalyser();
  tuner.analyser.fftSize = 2048;
  tuner.buf = new Float32Array(tuner.analyser.fftSize);
  tuner.source.connect(tuner.analyser);   // deliberately NOT to destination (no feedback)
  tuner.on = true;
  tuner.lastF = 0;
  await populateDevices();   // labels are only available once permission is granted
  tunerLoop();
}

function tunerStop() {
  tuner.on = false;
  if (tuner.raf) cancelAnimationFrame(tuner.raf);
  tuner.raf = null;
  if (tuner.source) { try { tuner.source.disconnect(); } catch (_) {} }
  if (tuner.stream) tuner.stream.getTracks().forEach((t) => t.stop());
  tuner.stream = tuner.source = tuner.analyser = null;
  resetTunerReadout();
}

function resetTunerReadout() {
  tunerNoteEl.textContent = "—";
  tunerNoteEl.classList.remove("in-tune");
  tunerCentsEl.textContent = "—";
  tunerCentsEl.classList.remove("in-tune");
  setDir(0, false);
  setNeedle(0, false);
  highlightString(-1, false);
}

async function populateDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((d) => d.kind === "audioinput");
    tunerDeviceEl.innerHTML = "";
    inputs.forEach((d, i) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || `Input ${i + 1}`;
      tunerDeviceEl.appendChild(opt);
    });
    if (tuner.deviceId) tunerDeviceEl.value = tuner.deviceId;
  } catch (_) { /* enumeration blocked -> leave the picker empty */ }
}

function tunerLoop() {
  if (!tuner.on) return;
  tuner.analyser.getFloatTimeDomainData(tuner.buf);
  const f = autoCorrelate(tuner.buf, ctx.sampleRate);
  if (f > 0 && f < 1200) {
    tuner.lastF = tuner.lastF ? tuner.lastF * 0.7 + f * 0.3 : f;   // light smoothing
    tuner.hold = 0;
    const midi = Math.round(freqToMidi(tuner.lastF));
    const cents = Math.round(1200 * Math.log2(tuner.lastF / midiToFreq(midi)));
    const inTune = Math.abs(cents) <= 5;
    tunerNoteEl.textContent = noteName(midi);
    tunerNoteEl.classList.toggle("in-tune", inTune);
    tunerCentsEl.textContent = inTune
      ? "in tune ✓"
      : `${cents > 0 ? "+" : ""}${cents}¢ · ${cents > 0 ? "tune down" : "tune up"}`;
    tunerCentsEl.classList.toggle("in-tune", inTune);
    setDir(cents, inTune);
    setNeedle(cents, inTune);
    highlightString(nearestStringIdx(midi), inTune);
  } else if (++tuner.hold > 20) {   // ~0.3s of silence -> clear the readout
    tuner.lastF = 0;
    resetTunerReadout();
  }
  tuner.raf = requestAnimationFrame(tunerLoop);
}

function setDir(cents, inTune) {
  tunerDirFlat.classList.toggle("lit", !inTune && cents < 0);   // flat -> tune up
  tunerDirSharp.classList.toggle("lit", !inTune && cents > 0);  // sharp -> tune down
}

function setNeedle(cents, inTune) {
  const c = Math.max(-50, Math.min(50, cents));
  tunerNeedleEl.style.left = (50 + c) + "%";
  tunerNeedleEl.classList.toggle("in-tune", inTune);
}

function nearestStringIdx(midi) {
  let best = -1, bd = Infinity;
  TUNER_STRINGS.forEach((s, i) => { const d = Math.abs(s.midi - midi); if (d < bd) { bd = d; best = i; } });
  return best;
}

function buildTunerStrings() {
  tunerStringsEl.innerHTML = "";
  TUNER_STRINGS.forEach((s) => {
    const el = document.createElement("div");
    el.className = "tuner-string";
    el.textContent = s.name;
    tunerStringsEl.appendChild(el);
  });
}
function highlightString(idx, inTune) {
  [...tunerStringsEl.children].forEach((c, i) => {
    c.classList.toggle("active", i === idx && !inTune);
    c.classList.toggle("in-tune", i === idx && inTune);
  });
}

tunerOpenBtn.addEventListener("click", openTuner);
tunerModal.querySelectorAll("[data-tuner-close]").forEach((el) => el.addEventListener("click", closeTuner));
tunerDeviceEl.addEventListener("change", () => {
  const id = tunerDeviceEl.value;
  tuner.deviceId = id;
  tunerStop();
  tunerStart(id);   // reopen on the chosen interface
});
buildTunerStrings();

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
  metroResync();   // re-anchor metronome clicks to the song's beat grid from here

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
  metroResync();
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
  metroResync();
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
  metroStop();   // the metronome UI is inside the player panel we're about to hide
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
  metroBaseTempo = analysis.tempo || 120;   // metronome defaults to the detected tempo
  updateMetroUI();
  overlayEl.classList.toggle("inflow", !hasVideo);  // float over video, else sit in flow
  overlayEl.hidden = false;
  scaleBtn.hidden = false;
  renderKeyAndScale();
  renderChordsPanel();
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
      const card = document.createElement("div");
      card.className = "chord-card";

      // Main diagram
      const diagramWrap = document.createElement("div");
      diagramWrap.className = "chord-diagram-wrap";
      diagramWrap.innerHTML = Fretboard.renderChordDiagram(shape);
      card.appendChild(diagramWrap);

      // Basic shape stays visible; a compact button expands the other voicings.
      const voicings = Fretboard.chordVoicings(label);
      if (voicings.length > 1) {
        const dropdownContainer = document.createElement("div");
        dropdownContainer.className = "chord-dropdown";

        const btn = document.createElement("button");
        btn.className = "btn-voicings";
        const more = voicings.length - 1;
        btn.textContent = `+ ${more} more`;

        const voicingsPanel = document.createElement("div");
        voicingsPanel.className = "chord-voicings-panel";
        voicingsPanel.hidden = true;
        voicingsPanel.appendChild(renderShapeRow(voicings));

        btn.addEventListener("click", () => {
          const open = voicingsPanel.hidden;
          voicingsPanel.hidden = !open;
          btn.classList.toggle("active", open);
          btn.textContent = open ? "− hide" : `+ ${more} more`;
        });

        dropdownContainer.appendChild(btn);
        dropdownContainer.appendChild(voicingsPanel);
        card.appendChild(dropdownContainer);
      }

      chordsGrid.appendChild(card);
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
  metroBaseTempo = 120;   // no song tempo known -> plain metronome default
  updateMetroUI();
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
}

// Helper to render a row of chord diagrams
function renderShapeRow(shapes) {
  const row = document.createElement("div");
  row.className = "chord-shapes-row";
  for (const s of shapes) {
    const wrap = document.createElement("div");
    wrap.innerHTML = Fretboard.renderChordDiagram(s);
    row.appendChild(wrap.firstChild);
  }
  return row;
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
      const data = await r.json().catch(() => ({}));
      const gpu = data && data.gpu;
      if (gpu && gpu.ok === false) {
        statusPill.className = "status-pill bad";
        statusPillText.textContent = "GPU error";
      } else if (gpu && gpu.ok === null) {
        statusPill.className = "status-pill ok";
        statusPillText.textContent = "Starting GPU…";
      } else {
        statusPill.className = "status-pill ok";
        statusPillText.textContent = "Backend running";
      }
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
      <button class="si-zip" title="Download all stems as a ZIP">⬇ ZIP</button>
      <button class="si-del">Delete</button>`;
    const zipBtn = row.querySelector(".si-zip");
    zipBtn.addEventListener("click", () => exportZip(it.hash, zipBtn));
    const delBtn = row.querySelector(".si-del");
    delBtn.addEventListener("click", async () => {
      delBtn.disabled = true;
      delBtn.textContent = "Deleting…";
      try {
        const r = await fetch("/api/discard/" + it.hash, { method: "POST" });
        const res = await r.json().catch(() => ({}));
        if (it.hash === currentHash) { teardown(); statusEl.hidden = true; }
        if (res && res.remaining) {
          setStatus(`Couldn't fully delete “${it.title}” — a file is open or locked (OneDrive/AV). Close the player and retry.`, "error");
        }
      } catch (err) {
        setStatus("Delete failed: " + (err.message || err), "error");
      } finally {
        refreshStorage();
      }
    });
    storageList.appendChild(row);
  }
}

clearAllBtn.addEventListener("click", async () => {
  if (!window.confirm("Delete ALL cached stems and downloads? This can't be undone.")) return;
  clearAllBtn.disabled = true;
  const prev = clearAllBtn.textContent;
  clearAllBtn.textContent = "Clearing…";
  try {
    const r = await fetch("/api/storage/clear", { method: "POST" });
    const res = await r.json().catch(() => ({}));
    teardown();
    statusEl.hidden = true;
    if (res && res.remaining) {
      setStatus(`Cleared, but ${res.remaining} item(s) couldn't be fully removed (files locked). Retry after closing the app.`, "error");
    }
  } catch (err) {
    setStatus("Clear failed: " + (err.message || err), "error");
  } finally {
    clearAllBtn.textContent = prev;
    refreshStorage();
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Download a source's stems as a ZIP. Inside the desktop window WebView2 blocks
// browser downloads, so the backend writes the zip to ~/Downloads instead.
async function exportZip(hash, btn) {
  if (window.chrome && window.chrome.webview) {
    if (btn) { btn.disabled = true; btn.textContent = "Zipping…"; }
    try {
      const r = await fetch("/api/export/" + hash + "/save", { method: "POST" });
      if (!r.ok) throw new Error(await errText(r));
      const res = await r.json();
      setStatus("Saved to Downloads: " + res.name, "ok");
    } catch (err) {
      setStatus("ZIP export failed: " + (err.message || err), "error");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "⬇ ZIP"; }
    }
  } else {
    location.href = "/api/export/" + hash + ".zip";
  }
}

refreshStorage();
