"use strict";

// Vocal-practice page controller. The audio engine (multi-stem Web Audio playback
// slaved to a muted video) is copied from the guitar page's app.js and trimmed:
// no speed slider, no metronome, no chord overlay. New here: the piano roll,
// the mic pitch tracker (same pattern as the guitar tuner), loop A/B, latency
// calibration, and take grading/coaching.

// ---------- DOM ----------
const fileInput = document.getElementById("file-input");
const fileDrop = document.getElementById("filedrop");
const fileDropLabel = document.getElementById("filedrop-label");
const ytUrl = document.getElementById("yt-url");
const ytBtn = document.getElementById("yt-btn");
const statusEl = document.getElementById("status");
const libraryEl = document.getElementById("library");
const practicePanel = document.getElementById("practice-panel");
const practiceTitle = document.getElementById("practice-title");
const songInfoEl = document.getElementById("song-info");
const dlZipBtn = document.getElementById("dl-zip");
const dlMidiBtn = document.getElementById("dl-midi");
const videoWrap = document.getElementById("video-wrap");
const videoEl = document.getElementById("video");
const rollWrap = document.getElementById("roll-wrap");
const rollCanvas = document.getElementById("roll");
const rollEmpty = document.getElementById("roll-empty");
const playBtn = document.getElementById("play-btn");
const timeEl = document.getElementById("time");
const seekEl = document.getElementById("seek");
const loopABtn = document.getElementById("loop-a");
const loopBBtn = document.getElementById("loop-b");
const loopXBtn = document.getElementById("loop-x");
const loopReadEl = document.getElementById("loop-read");
const micDeviceEl = document.getElementById("mic-device");
const micBtn = document.getElementById("mic-btn");
const micReadEl = document.getElementById("mic-read");
const micStatusEl = document.getElementById("mic-status");
const calBtn = document.getElementById("cal-btn");
const calReadEl = document.getElementById("cal-read");
const foldOctEl = document.getElementById("fold-oct");
const traceClearBtn = document.getElementById("trace-clear");
const mixerEl = document.getElementById("mixer");
const resultsCard = document.getElementById("results-card");
const gradeBadge = document.getElementById("grade-badge");
const gradeSummary = document.getElementById("grade-summary");
const takeAudioEl = document.getElementById("take-audio");
const phraseListEl = document.getElementById("phrase-list");
const adviceListEl = document.getElementById("advice-list");
const takesHistoryEl = document.getElementById("takes-history");
const statusPill = document.getElementById("status-pill");
const statusPillText = document.getElementById("status-pill-text");

// ---------- Audio engine state (mirrors app.js; speed fixed at 1×) ----------
const ctx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = ctx.createGain();
masterGain.connect(ctx.destination);
const currentSpeed = 1;   // kept for clock-math parity with app.js

// Live mic monitor: a second "vocal track" — your own voice, routed straight to
// the output so you can hear it through the app. Off by default: if your input
// already has its own zero-latency hardware monitoring (audio interfaces like an
// HX Stomp usually do), this would add a second, audibly delayed copy on top of
// it. Turn it on only for a plain mic + headphones setup with no monitoring of
// its own. Gain is silent whenever the mic itself is off.
const monitorGain = ctx.createGain();
monitorGain.gain.value = 0;
monitorGain.connect(masterGain);
let micMonitorOn = false;
let micMonitorVolume = 0.8;
let micRowEl = null;   // the mixer row for the live mic, rebuilt with the stems

function applyMicMonitor() {
  monitorGain.gain.setTargetAtTime(mic.on && micMonitorOn ? micMonitorVolume : 0, ctx.currentTime, 0.01);
  if (micRowEl) micRowEl.classList.toggle("dimmed", !(mic.on && micMonitorOn));
}

let stems = [];
let duration = 0;
let isPlaying = false;
let startedAt = 0;
let offset = 0;
let hasVideo = false;
let rafId = null;
let currentHash = null;
let loadingSource = false;

let melody = null;         // /api/melody result (null => no vocals / not extracted)
let songTuning = 0;
const loop = { a: null, b: null, on: false };

const roll = VocalRoll(rollCanvas);

// ---------- Small helpers (as in app.js) ----------
function setStatus(msg, kind) {
  statusEl.hidden = false;
  statusEl.className = "status" + (kind ? " " + kind : "");
  if (kind === "loading") statusEl.innerHTML = '<span class="spinner"></span>' + msg;
  else statusEl.textContent = msg;
}

function fmt(t) {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function playhead() {
  return isPlaying ? offset + (ctx.currentTime - startedAt) * currentSpeed : offset;
}

async function errText(res) {
  const raw = await res.text();
  try { return JSON.parse(raw).detail || raw; } catch (_) { return raw; }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);
const noteName = (m) => NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);

// ---------- Stem gains ----------
const anySolo = () => stems.some((s) => s.solo);

function effectiveGain(s) {
  // Every stem — including the guide vocal — is a plain mute/solo/volume mixer
  // channel, same as the guitar page. Mute it yourself before recording a take
  // you want graded cleanly (see the headphones hint above the mixer).
  const muteBySolo = anySolo() && !s.solo;
  return s.muted || muteBySolo ? 0 : s.volume;
}

function applyGains() {
  for (const s of stems) {
    s.gain.gain.setTargetAtTime(effectiveGain(s), ctx.currentTime, 0.01);
    s.el.classList.toggle("dimmed", effectiveGain(s) === 0);
  }
}

// ---------- Source flows ----------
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
  if (loadingSource) return;
  loadingSource = true;
  teardown();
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

async function handleYouTubeUrl(url) {
  if (!url || loadingSource) return;
  loadingSource = true;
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

async function separateAndLoad(info) {
  setStatus(info.cached ? "Loading cached stems…" : "Separating stems on GPU… (a few seconds)", "loading");
  const sep = await fetch("/api/separate/" + info.hash, { method: "POST" });
  if (!sep.ok) throw new Error(await errText(sep));
  const meta = await sep.json();
  await loadStems(meta);
  await loadMelody(meta.hash);
  statusEl.hidden = true;
  refreshLibrary();
  loadTakes(meta.hash);
  loadSongInfo(meta.hash);   // fire-and-forget key/tempo readout
}

// ---------- Stems ----------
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
      // Every stem, including the recorded lead vocal, starts on — same as the
      // guitar page. Mute or turn down "vocals" in the mixer to sing without it.
      return { name, buffer: audio, gain, source: null, muted: false, solo: false, volume: 1 };
    })
  );
  stems = loaded;
  currentHash = meta.hash;
  if (!duration && stems.length) duration = stems[0].buffer.duration;

  buildMixer();
  setupVideo(meta.hash);

  practiceTitle.textContent = meta.filename ? meta.filename.replace(/\.[^.]+$/, "") : "Practice";
  practicePanel.hidden = false;
  playBtn.disabled = false;
  seekEl.disabled = false;
  offset = 0;
  isPlaying = false;
  clearLoop();
  updateTransportUI();
}

function buildMixer() {
  mixerEl.innerHTML = "";
  for (const s of stems) {
    const row = document.createElement("div");
    row.className = "stem";

    const name = document.createElement("div");
    name.className = "name";
    name.textContent = s.name === "vocals" ? "vocals (song)" : s.name;

    const mute = document.createElement("button");
    mute.className = "toggle mute" + (s.muted ? " active" : "");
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
  buildMicMixerRow();
  applyGains();
  applyMicMonitor();
}

// A second "vocal track" alongside the song's own — your live mic, mixed straight
// to the output. Laid out identically to the stem rows above (mute + volume); no
// solo column since it isn't one of the song's stems.
function buildMicMixerRow() {
  const row = document.createElement("div");
  row.className = "stem";

  const name = document.createElement("div");
  name.className = "name";
  name.textContent = "your mic (live)";

  const mute = document.createElement("button");
  mute.className = "toggle mute" + (!micMonitorOn ? " active" : "");
  mute.textContent = "Mute";
  mute.addEventListener("click", () => {
    micMonitorOn = !micMonitorOn;
    mute.classList.toggle("active", !micMonitorOn);
    applyMicMonitor();
  });

  const spacer = document.createElement("div");   // keeps the grid's solo column aligned

  const vol = document.createElement("input");
  vol.className = "vol";
  vol.type = "range"; vol.min = "0"; vol.max = "1"; vol.step = "0.01"; vol.value = String(micMonitorVolume);
  const volVal = document.createElement("div");
  volVal.className = "vol-val";
  volVal.textContent = Math.round(micMonitorVolume * 100) + "%";
  vol.addEventListener("input", () => {
    micMonitorVolume = parseFloat(vol.value);
    volVal.textContent = Math.round(micMonitorVolume * 100) + "%";
    applyMicMonitor();
  });

  row.append(name, mute, spacer, vol, volVal);
  micRowEl = row;
  mixerEl.appendChild(row);
}

function setupVideo(hash) {
  if (hasVideo) {
    videoEl.src = "/media/" + hash;
    videoEl.muted = true;
    videoWrap.hidden = false;
  } else {
    videoEl.removeAttribute("src");
    videoWrap.hidden = true;
  }
}

// ---------- Melody / analysis ----------
async function loadMelody(hash) {
  melody = null;
  songTuning = 0;
  setStatus("Extracting vocal melody… (first time takes a few seconds)", "loading");
  try {
    const r = await fetch("/api/melody/" + hash, { method: "POST" });
    if (!r.ok) throw new Error(await errText(r));
    const m = await r.json();
    if (m.notes && m.notes.length) { melody = m; songTuning = m.tuning || 0; }
  } catch (err) {
    console.warn("Melody extraction failed:", err);
  }
  roll.setMelody(melody);
  rollWrap.hidden = !melody;
  rollEmpty.hidden = !!melody;
  dlMidiBtn.hidden = !melody;
}

async function loadSongInfo(hash) {
  songInfoEl.textContent = "";
  try {
    const r = await fetch("/api/analyze/" + hash, { method: "POST" });
    if (!r.ok) return;
    const a = await r.json();
    const bits = [];
    if (a.key) bits.push(a.key);
    if (a.tempo) bits.push(Math.round(a.tempo) + " BPM");
    if (melody && melody.range) {
      bits.push("range " + noteName(melody.range.min_midi) + "–" + noteName(melody.range.max_midi));
    }
    songInfoEl.textContent = bits.join(" · ");
  } catch (_) { /* non-fatal */ }
}

// ---------- Transport ----------
playBtn.addEventListener("click", () => (isPlaying ? pause() : play()));

async function play(fromSeek) {
  if (!stems.length) return;
  if (ctx.state === "suspended") await ctx.resume();
  if (offset >= duration) offset = 0;

  const when = ctx.currentTime + 0.06;
  for (const s of stems) {
    const src = ctx.createBufferSource();
    src.buffer = s.buffer;
    src.connect(s.gain);
    src.start(when, offset / currentSpeed);
    s.source = src;
  }
  startedAt = when;
  isPlaying = true;
  if (!fromSeek) {
    takeArmed = true;   // a fresh ▶ press starts/continues a take
    startRecording();
  }
  applyGains();

  if (hasVideo) {
    try { videoEl.currentTime = offset; await videoEl.play(); } catch (_) {}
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
  applyGains();
  updateTransportUI();
  finishTake();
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
  if (wasPlaying) play(true); else updateTransportUI();
}

function tick() {
  const t = playhead();
  if (loop.on && loop.b != null && t >= loop.b) {
    seekTo(loop.a || 0);
    return;
  }
  if (t >= duration) {
    stopSources();
    isPlaying = false;
    offset = 0;
    if (hasVideo) { videoEl.pause(); videoEl.currentTime = 0; }
    applyGains();
    updateTransportUI();
    finishTake();
    return;
  }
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
}

seekEl.addEventListener("input", () => {
  const t = (parseFloat(seekEl.value) / 1000) * duration;
  seekTo(t);
});
let seekDragging = false;
seekEl.addEventListener("pointerdown", () => { seekDragging = true; });
seekEl.addEventListener("pointerup", () => { seekDragging = false; });
seekEl.addEventListener("pointercancel", () => { seekDragging = false; });

function teardown() {
  currentHash = null;
  stopSources();
  cancelAnimationFrame(rafId);
  for (const s of stems) s.gain.disconnect();
  stems = [];
  isPlaying = false;
  offset = 0;
  duration = 0;
  melody = null;
  roll.setMelody(null);
  take.samples = [];
  takeArmed = false;
  if (recorder && recorder.state !== "inactive") { try { recorder.stop(); } catch (_) {} }
  recorder = null;
  recordedChunks = [];
  setTakeAudio(null);
  clearLoop();
  practicePanel.hidden = true;
  resultsCard.hidden = true;
  playBtn.disabled = true;
  seekEl.disabled = true;
}

// ---------- Loop A/B ----------
function clearLoop() {
  loop.a = loop.b = null;
  loop.on = false;
  updateLoopUI();
}

function setLoop(a, b) {
  loop.a = Math.max(0, a);
  loop.b = Math.min(duration || b, b);
  loop.on = loop.b > loop.a;
  updateLoopUI();
}

function updateLoopUI() {
  loopABtn.classList.toggle("active", loop.a != null);
  loopBBtn.classList.toggle("active", loop.on);
  loopXBtn.disabled = loop.a == null && !loop.on;
  loopReadEl.textContent = loop.on
    ? `loop ${fmt(loop.a)}–${fmt(loop.b)}`
    : loop.a != null ? `loop from ${fmt(loop.a)}…` : "";
}

loopABtn.addEventListener("click", () => { loop.a = playhead(); loop.on = false; loop.b = null; updateLoopUI(); });
loopBBtn.addEventListener("click", () => {
  const t = playhead();
  if (loop.a == null || t <= loop.a) return;
  setLoop(loop.a, t);
});
loopXBtn.addEventListener("click", clearLoop);

// ---------- Mic (pattern copied from the guitar tuner) ----------
const mic = { on: false, stream: null, source: null, analyser: null, buf: null, lastF: 0, lastT: 0, hold: 0, deviceId: null };
let latency = { sec: 0, calibrated: false };

// Autocorrelation pitch detector (ACF2+, Chris Wilson / WebAudio pitch-detect, MIT).
function autoCorrelate(buf, sr) {
  const N = buf.length;
  let rms = 0;
  for (let i = 0; i < N; i++) rms += buf[i] * buf[i];
  if (Math.sqrt(rms / N) < 0.01) return -1;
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
  const x1 = c[T - 1] || 0, x2 = c[T], x3 = c[T + 1] || c[T];
  const a = (x1 + x3 - 2 * x2) / 2, bb = (x3 - x1) / 2;
  if (a) T = T - bb / (2 * a);
  return sr / T;
}

micBtn.addEventListener("click", () => (mic.on ? micStop() : micStart(mic.deviceId)));

async function micStart(deviceId) {
  micStatusEl.hidden = true;
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) audio.deviceId = { exact: deviceId };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (_) {
    if (deviceId) { mic.deviceId = null; return micStart(null); }
    micStatusEl.hidden = false;
    micStatusEl.textContent = "Couldn't open that input. Allow microphone access (or choose another input) and try again.";
    return;
  }
  if (ctx.state === "suspended") await ctx.resume();
  mic.stream = stream;
  const track = stream.getAudioTracks()[0];
  mic.deviceId = (track && track.getSettings && track.getSettings().deviceId) || deviceId || null;
  mic.source = ctx.createMediaStreamSource(stream);
  mic.analyser = ctx.createAnalyser();
  mic.analyser.fftSize = 4096;   // ~85 ms window: reaches a low male voice (~85 Hz)
  mic.buf = new Float32Array(mic.analyser.fftSize);
  mic.source.connect(mic.analyser);   // pitch-detection tap (not to destination)
  mic.source.connect(monitorGain);    // live self-monitor tap, so you can hear yourself
  mic.on = true;
  mic.lastF = 0;
  micBtn.classList.add("active");
  micBtn.textContent = "🎙 Mic off";
  calBtn.disabled = false;
  loadLatency();
  await populateDevices();
  applyGains();
  applyMicMonitor();
}

function micStop() {
  mic.on = false;
  if (mic.source) { try { mic.source.disconnect(); } catch (_) {} }
  if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
  mic.stream = mic.source = mic.analyser = null;
  micBtn.classList.remove("active");
  micBtn.textContent = "🎙 Mic on";
  micReadEl.textContent = "—";
  micReadEl.classList.remove("in-tune");
  calBtn.disabled = true;
  applyGains();
  applyMicMonitor();
}

async function populateDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((d) => d.kind === "audioinput");
    micDeviceEl.innerHTML = "";
    inputs.forEach((d, i) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || `Input ${i + 1}`;
      micDeviceEl.appendChild(opt);
    });
    if (mic.deviceId) micDeviceEl.value = mic.deviceId;
  } catch (_) { /* enumeration blocked -> leave the picker empty */ }
}

micDeviceEl.addEventListener("change", () => {
  const id = micDeviceEl.value;
  mic.deviceId = id;
  if (mic.on) { micStop(); micStart(id); }
});

// ---------- Take capture ----------
let take = { samples: [] };
let takeArmed = false;
let lastGradedCount = 0;

// Recorded audio (just your mic, not the mixed song) for the current practice
// pass — one MediaRecorder per fresh ▶ press, finalized on pause/song end and
// paired with that pass's grade. `takeAudioUrl` is the object URL currently
// loaded into the inline player, revoked whenever it's replaced.
let recorder = null;
let recordedChunks = [];
let takeAudioUrl = null;

function pickRecorderMime() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  for (const c of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "";
}

function startRecording() {
  if (!mic.on || !mic.stream || !melody) return;
  if (recorder && recorder.state !== "inactive") { try { recorder.stop(); } catch (_) {} }
  recordedChunks = [];
  try {
    const mime = pickRecorderMime();
    recorder = mime ? new MediaRecorder(mic.stream, { mimeType: mime }) : new MediaRecorder(mic.stream);
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) recordedChunks.push(e.data); };
    recorder.start();
  } catch (_) { recorder = null; }
}

// Stop the current recorder (if any) and resolve its finished Blob.
function stopRecording() {
  const rec = recorder;
  recorder = null;
  if (!rec || rec.state === "inactive") return Promise.resolve(null);
  const chunks = recordedChunks;
  return new Promise((resolve) => {
    rec.addEventListener("stop", () => resolve(chunks.length ? new Blob(chunks, { type: rec.mimeType || "audio/webm" }) : null), { once: true });
    try { rec.stop(); } catch (_) { resolve(null); }
  });
}

function setTakeAudio(blob, url) {
  if (takeAudioUrl) { URL.revokeObjectURL(takeAudioUrl); takeAudioUrl = null; }
  if (blob && blob.size) {
    takeAudioUrl = URL.createObjectURL(blob);
    takeAudioEl.src = takeAudioUrl;
    takeAudioEl.hidden = false;
  } else if (url) {
    takeAudioEl.src = url;
    takeAudioEl.hidden = false;
  } else {
    takeAudioEl.pause();
    takeAudioEl.removeAttribute("src");
    takeAudioEl.hidden = true;
  }
}

traceClearBtn.addEventListener("click", () => {
  take.samples = [];
  lastGradedCount = 0;
  roll.clearTrace();
});

foldOctEl.addEventListener("change", () => {
  // Re-fold the display trace on toggle so the dots land where grading looks.
  const fold = foldOctEl.checked;
  for (const s of take.samples) {
    const ref = roll.noteAt(s.t);
    s.md = fold && ref ? s.m + 12 * Math.round(((ref.midi + songTuning) - s.m) / 12) : s.m;
  }
});

function micSample() {
  if (!mic.on || !mic.analyser) return;
  mic.analyser.getFloatTimeDomainData(mic.buf);
  let f = autoCorrelate(mic.buf, ctx.sampleRate);
  if (f >= 65 && f <= 1050) {
    // Octave-continuity snap: a sudden jump to ~2× or ~0.5× of the running pitch
    // within 150 ms is almost always a detector flip, not a real octave leap.
    const now = ctx.currentTime;
    if (mic.lastF > 0 && now - mic.lastT < 0.15) {
      const r = f / mic.lastF;
      if (r > 1.88 && r < 2.12) f /= 2;
      else if (r > 0.47 && r < 0.53) f *= 2;
    }
    mic.lastF = mic.lastF ? mic.lastF * 0.7 + f * 0.3 : f;
    mic.lastT = now;
    mic.hold = 0;

    const m = freqToMidi(mic.lastF);
    const nearest = Math.round(m);
    const cents = Math.round((m - nearest) * 100);
    micReadEl.textContent = `${noteName(nearest)} ${cents > 0 ? "+" : ""}${cents}¢`;
    micReadEl.classList.toggle("in-tune", Math.abs(cents) <= 15);

    if (isPlaying && takeArmed && melody) {
      const t = playhead() - latency.sec;
      const ref = roll.noteAt(t);
      const md = foldOctEl.checked && ref
        ? m + 12 * Math.round(((ref.midi + songTuning) - m) / 12) : m;
      const s = { t, m, md };
      take.samples.push(s);
      roll.pushSample(s);
    }
  } else if (++mic.hold > 20) {
    mic.lastF = 0;
    micReadEl.textContent = "—";
    micReadEl.classList.remove("in-tune");
  }
}

// ---------- Latency calibration ----------
function latencyKey() { return "vocal.latency." + (mic.deviceId || "default"); }

function loadLatency() {
  const v = parseFloat(localStorage.getItem(latencyKey()));
  if (isFinite(v)) {
    latency = { sec: v, calibrated: true };
    calReadEl.textContent = `Δ ${Math.round(v * 1000)} ms ✓`;
  } else {
    latency = { sec: 0, calibrated: false };
    calReadEl.textContent = "not calibrated";
  }
}

calBtn.addEventListener("click", calibrate);

async function calibrate() {
  if (!mic.on || !mic.source || isPlaying) return;
  calBtn.disabled = true;
  calReadEl.textContent = "listening…";
  micStatusEl.hidden = true;

  // Capture the mic's energy envelope while playing three short clicks, then
  // measure click -> mic-onset delay. ~5 ms resolution via 256-sample blocks.
  const blocks = [];
  const sp = ctx.createScriptProcessor(1024, 1, 1);
  sp.onaudioprocess = (e) => {
    const ch = e.inputBuffer.getChannelData(0);
    const t0 = e.playbackTime;
    for (let off = 0; off < ch.length; off += 256) {
      let s = 0;
      const n = Math.min(256, ch.length - off);
      for (let i = 0; i < n; i++) s += ch[off + i] * ch[off + i];
      blocks.push({ t: t0 + off / ctx.sampleRate, r: Math.sqrt(s / n) });
    }
  };
  const sink = ctx.createGain();
  sink.gain.value = 0;                  // processor must reach destination to run
  mic.source.connect(sp);
  sp.connect(sink);
  sink.connect(ctx.destination);

  const clicks = [];
  const start = ctx.currentTime + 0.4;
  for (let k = 0; k < 3; k++) {
    const at = start + k * 0.9;
    clicks.push(at);
    const osc = ctx.createOscillator();
    osc.frequency.value = 1000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.9, at + 0.002);
    g.gain.setValueAtTime(0.9, at + 0.03);
    g.gain.linearRampToValueAtTime(0, at + 0.04);
    osc.connect(g);
    g.connect(ctx.destination);         // straight out, independent of the mixer
    osc.start(at);
    osc.stop(at + 0.06);
  }

  await new Promise((res) => setTimeout(res, (clicks[2] - ctx.currentTime + 0.6) * 1000));
  try { mic.source.disconnect(sp); } catch (_) {}
  sp.disconnect();
  sink.disconnect();

  const pre = blocks.filter((b) => b.t < clicks[0] - 0.05).map((b) => b.r).sort((a, b) => a - b);
  const floor = pre.length ? pre[pre.length >> 1] : 0.001;
  const thr = Math.max(floor * 6, 0.02);
  const deltas = [];
  for (const c of clicks) {
    const hit = blocks.find((b) => b.t >= c - 0.02 && b.t <= c + 0.45 && b.r >= thr);
    if (hit) deltas.push(hit.t - c);
  }
  calBtn.disabled = false;

  if (deltas.length < 2) {
    calReadEl.textContent = "not calibrated";
    micStatusEl.hidden = false;
    micStatusEl.textContent = "Couldn't hear the click — hold an earcup to the mic, or calibrate once with speakers on.";
    return;
  }
  deltas.sort((a, b) => a - b);
  const lat = Math.max(0, Math.min(0.45, deltas[deltas.length >> 1]));
  localStorage.setItem(latencyKey(), String(lat));
  loadLatency();
}

// ---------- Grading + results ----------
async function finishTake() {
  const blob = await stopRecording();   // always finalize, even if this pass won't grade

  if (!melody || take.samples.length < 100 || take.samples.length === lastGradedCount) return;
  lastGradedCount = take.samples.length;

  const report = VocalGrade.gradeTake(melody, take.samples, {
    calibrated: latency.calibrated,
    ignoreOctave: foldOctEl.checked,
  });
  if (!report) return;
  renderReport(report, blob);

  const fd = new FormData();
  fd.append("take", JSON.stringify({
    when: new Date().toISOString(),
    overall: Math.round(report.overall * 10) / 10,
    letter: report.letter,
    notesHit: report.notesHit,
    notesTotal: report.notesTotal,
    calibrated: report.calibrated,
    ignoreOctave: report.fold,
    phrases: report.phrases.map((p) => ({
      start: Math.round(p.start * 100) / 100,
      end: Math.round(p.end * 100) / 100,
      score: Math.round(p.score),
    })),
  }));
  if (blob && blob.size) fd.append("audio", blob, "take.webm");

  fetch("/api/takes/" + currentHash, { method: "POST", body: fd })
    .then((r) => r.json()).then((d) => renderTakesHistory(d.takes)).catch(() => {});
}

function loopPhrase(p) {
  setLoop(Math.max(0, p.start - 0.5), Math.min(duration, p.end + 0.25));
  seekTo(loop.a);
  if (!isPlaying) play();
}

function renderReport(report, blob) {
  resultsCard.hidden = false;
  setTakeAudio(blob);
  gradeBadge.textContent = `${report.letter} · ${Math.round(report.overall)}%`;

  const lagBit = report.calibrated
    ? "input delay calibrated"
    : `auto lag compensation ${report.lagMs} ms — timing feedback needs calibration`;
  gradeSummary.textContent =
    `${report.notesHit} of ${report.notesTotal} notes hit (≥50% voiced within ±50¢)` +
    (report.fold ? " · octave ignored" : "") + ` · ${lagBit}.`;

  phraseListEl.innerHTML = "";
  report.phrases.forEach((p) => {
    const row = document.createElement("div");
    row.className = "phrase-row" + (p.worst ? " worst" : "");
    row.innerHTML = `
      <span class="phrase-when">${fmt(p.start)}–${fmt(p.end)}</span>
      <span class="phrase-bar"><i style="width:${Math.max(2, Math.round(p.score))}%"></i></span>
      <span class="phrase-score">${Math.round(p.score)}%</span>
      <button class="phrase-loop">Loop this phrase</button>`;
    row.querySelector(".phrase-loop").addEventListener("click", () => loopPhrase(p));
    phraseListEl.appendChild(row);
  });

  const advice = VocalGrade.coachAdvice(report);
  adviceListEl.innerHTML = "";
  if (!advice.length) {
    adviceListEl.innerHTML = '<div class="advice-empty">Nothing systematic to fix — solid take. Push the tempo, dynamics, or expression next.</div>';
  }
  for (const a of advice) {
    const div = document.createElement("div");
    div.className = "advice";
    const chips = (a.phrases || []).map((i) => {
      const p = report.phrases[i];
      return `<button class="phrase-loop" data-pi="${i}">↺ ${fmt(p.start)}–${fmt(p.end)}</button>`;
    }).join("");
    div.innerHTML = `
      <div class="advice-title">${escapeHtml(a.title)}</div>
      <div class="advice-msg">${escapeHtml(a.msg)}</div>
      ${chips ? `<div class="advice-chips">${chips}</div>` : ""}
      <div class="cite">${escapeHtml(a.cite.join(" · "))}</div>`;
    div.querySelectorAll(".phrase-loop").forEach((btn) =>
      btn.addEventListener("click", () => loopPhrase(report.phrases[parseInt(btn.dataset.pi, 10)])));
    adviceListEl.appendChild(div);
  }

  resultsCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function loadTakes(hash) {
  try {
    const r = await fetch("/api/takes/" + hash, { cache: "no-store" });
    const d = await r.json();
    const takes = d.takes || [];
    renderTakesHistory(takes);
    if (takes.length) resultsCard.hidden = false;   // surface prior takes even with no fresh grade yet
  } catch (_) { renderTakesHistory([]); }
}

function renderTakesHistory(takes) {
  takesHistoryEl.innerHTML = "";
  if (!takes || !takes.length) {
    takesHistoryEl.textContent = "No takes yet — turn the mic on, press play, and sing.";
    return;
  }
  [...takes].reverse().slice(0, 8).forEach((t) => {
    const row = document.createElement("div");
    row.className = "take-row";
    const when = t.when ? new Date(t.when).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
    row.innerHTML = `
      <span>${escapeHtml(when)}</span>
      <b>${escapeHtml(t.letter || "—")} · ${t.overall}%</b>
      <span>${t.notesHit}/${t.notesTotal} notes</span>
      <span class="take-actions">
        ${t.hasRecording ? '<button class="take-play" title="Play this take back">▶</button>' : ""}
        <button class="take-del" title="Delete this take">🗑</button>
      </span>`;
    if (t.hasRecording) {
      row.querySelector(".take-play").addEventListener("click", () => playTakeRecording(t.id));
    }
    row.querySelector(".take-del").addEventListener("click", () => deleteTake(t.id));
    takesHistoryEl.appendChild(row);
  });
}

function playTakeRecording(id) {
  if (!currentHash) return;
  setTakeAudio(null, "/api/takes/" + currentHash + "/recording/" + id);
  takeAudioEl.play().catch(() => {});
  takeAudioEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function deleteTake(id) {
  if (!currentHash) return;
  try {
    const r = await fetch("/api/takes/" + currentHash + "/" + id, { method: "DELETE" });
    const d = await r.json();
    renderTakesHistory(d.takes || []);
  } catch (_) { /* non-fatal */ }
}

// ---------- Downloads ----------
dlZipBtn.addEventListener("click", async () => {
  if (!currentHash) return;
  if (window.chrome && window.chrome.webview) {
    dlZipBtn.disabled = true;
    try {
      const r = await fetch("/api/export/" + currentHash + "/save", { method: "POST" });
      if (!r.ok) throw new Error(await errText(r));
      const res = await r.json();
      setStatus("Saved to Downloads: " + res.name);
    } catch (err) {
      setStatus("ZIP export failed: " + (err.message || err), "error");
    } finally {
      dlZipBtn.disabled = false;
    }
  } else {
    location.href = "/api/export/" + currentHash + ".zip";
  }
});

dlMidiBtn.addEventListener("click", async () => {
  if (!currentHash) return;
  if (window.chrome && window.chrome.webview) {
    dlMidiBtn.disabled = true;
    try {
      const r = await fetch("/api/melody/" + currentHash + "/midi/save", { method: "POST" });
      if (!r.ok) throw new Error(await errText(r));
      const res = await r.json();
      setStatus("Saved to Downloads: " + res.name);
    } catch (err) {
      setStatus("MIDI export failed: " + (err.message || err), "error");
    } finally {
      dlMidiBtn.disabled = false;
    }
  } else {
    location.href = "/api/melody/" + currentHash + "/midi";
  }
});

// ---------- Library (cached songs) ----------
async function refreshLibrary() {
  let data;
  try {
    const r = await fetch("/api/storage", { cache: "no-store" });
    data = await r.json();
  } catch (_) { return; }

  libraryEl.innerHTML = "";
  if (!data.items.length) {
    const empty = document.createElement("div");
    empty.className = "storage-empty";
    empty.textContent = "Nothing separated yet — load a song below (or on the guitar page).";
    libraryEl.appendChild(empty);
    return;
  }
  for (const it of data.items) {
    const row = document.createElement("div");
    row.className = "storage-item";
    row.innerHTML = `
      <span class="si-badge">${it.has_video ? "Video" : "Audio"}</span>
      <span class="si-title">${escapeHtml(it.title)}</span>
      <span class="si-size">${it.size_mb} MB</span>
      <button class="lib-practice">Practice</button>`;
    row.querySelector(".lib-practice").addEventListener("click", async () => {
      if (loadingSource) return;
      loadingSource = true;
      teardown();
      try {
        await separateAndLoad({ hash: it.hash, cached: true });
      } catch (err) {
        setStatus("Error: " + (err.message || err), "error");
      } finally {
        loadingSource = false;
      }
    });
    libraryEl.appendChild(row);
  }
}

// ---------- Keyboard shortcuts ----------
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t && ((t.tagName === "INPUT" && t.type === "text") || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
  if (practicePanel.hidden || !stems.length) return;

  switch (e.key) {
    case " ":
      e.preventDefault(); isPlaying ? pause() : play(); break;
    case "0":
      e.preventDefault(); seekTo(0); break;
    case "ArrowLeft":
      e.preventDefault(); seekTo(playhead() - 5); break;
    case "ArrowRight":
      e.preventDefault(); seekTo(playhead() + 5); break;
    case "m": case "M":
      e.preventDefault(); mic.on ? micStop() : micStart(mic.deviceId); break;
  }
});

// ---------- Always-on UI loop: piano roll + mic sampling ----------
function uiLoop() {
  if (melody && !practicePanel.hidden) roll.draw(Math.min(playhead(), duration));
  micSample();
  requestAnimationFrame(uiLoop);
}
requestAnimationFrame(uiLoop);

// ---------- Backend health pill (as on the guitar page) ----------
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

refreshLibrary();
