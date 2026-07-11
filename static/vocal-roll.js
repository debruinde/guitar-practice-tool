"use strict";

// Piano-roll renderer for the vocal-practice page: reference melody bars scroll
// under a fixed playhead, with the singer's live pitch trace drawn on top,
// colored by cents error. All coordinates are song-time, so seeking/looping
// re-renders the trace for free and a finished take can be scrubbed through.
function VocalRoll(canvas) {
  const g = canvas.getContext("2d");

  const SPAN = 8;        // seconds visible
  const AHEAD = 0.75;    // playhead sits 25% in => 2s behind, 6s ahead
  const GUTTER = 34;     // px, note-name gutter on the left

  const COLORS = {
    grid: "rgba(255,255,255,0.045)",
    gridC: "rgba(255,255,255,0.10)",
    label: "#6b7280",
    bar: "rgba(79,156,255,0.42)",
    barActive: "#7db8ff",
    contour: "rgba(154,161,173,0.35)",
    playhead: "rgba(56,211,159,0.65)",
    g1: "#38d39f", g2: "#2aa87f", amber: "#ffb74d", red: "#ff6b6b", grey: "#6b7280",
  };

  let melody = null;     // {notes, tuning, range, contour}
  let notes = [];
  let tuning = 0;
  let lo = 55, hi = 79;  // padded midi range of the y axis
  let trace = [];        // [{t, md}] appended in song-time order
  let W = 0, H = 0, dpr = 1;

  function resize() {
    dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  function setMelody(m) {
    melody = m || null;
    notes = (m && m.notes) || [];
    tuning = (m && m.tuning) || 0;
    if (m && m.range) {
      lo = m.range.min_midi - 2;
      hi = m.range.max_midi + 2;
      if (hi - lo < 12) { const pad = Math.ceil((12 - (hi - lo)) / 2); lo -= pad; hi += pad; }
    }
    trace = [];
  }

  const clearTrace = () => { trace = []; };
  const pushSample = (s) => { trace.push(s); };

  const rowH = () => H / (hi - lo + 1);
  const yFor = (midi) => H - (midi - lo + 0.5) * rowH();   // center of the row
  const xFor = (t, t0) => GUTTER + ((t - t0) / SPAN) * (W - GUTTER);

  // First note index whose end is >= t (notes are sorted by start).
  function firstVisible(t) {
    let a = 0, b = notes.length;
    while (a < b) { const m = (a + b) >> 1; (notes[m].end < t) ? (a = m + 1) : (b = m); }
    return a;
  }

  // The reference note sounding at song-time t, or null.
  function noteAt(t) {
    const i = firstVisible(t);
    const n = notes[i];
    return n && n.start <= t && t < n.end ? n : null;
  }

  function traceColor(err) {
    const e = Math.abs(err);
    return e <= 20 ? COLORS.g1 : e <= 50 ? COLORS.g2 : e <= 100 ? COLORS.amber : COLORS.red;
  }

  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  function draw(t) {
    g.clearRect(0, 0, W, H);
    if (!melody) return;
    const t0 = t - SPAN * (1 - AHEAD);
    const rh = rowH();

    // Semitone grid + octave labels.
    g.font = "10px system-ui, sans-serif";
    g.textBaseline = "middle";
    for (let m = lo; m <= hi; m++) {
      const y = yFor(m);
      const isC = m % 12 === 0;
      g.fillStyle = isC ? COLORS.gridC : COLORS.grid;
      g.fillRect(GUTTER, y - 0.5, W - GUTTER, 1);
      if (isC || m % 12 === 7) {   // label Cs and Gs to keep the gutter sparse
        g.fillStyle = COLORS.label;
        g.fillText(NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1), 4, y);
      }
    }

    // Faint f0 contour (what CREPE actually heard) under the note bars.
    const c = melody.contour;
    if (c && c.midi && c.midi.length) {
      g.strokeStyle = COLORS.contour;
      g.lineWidth = 1;
      g.beginPath();
      let pen = false;
      const k0 = Math.max(0, Math.floor(t0 / c.hop));
      const k1 = Math.min(c.midi.length - 1, Math.ceil((t0 + SPAN) / c.hop));
      for (let k = k0; k <= k1; k++) {
        const v = c.midi[k];
        if (v == null || v < lo || v > hi) { pen = false; continue; }
        const x = xFor(k * c.hop, t0), y = yFor(v);
        pen ? g.lineTo(x, y) : g.moveTo(x, y);
        pen = true;
      }
      g.stroke();
    }

    // Reference note bars.
    const barH = Math.max(4, rh - 3);
    for (let i = firstVisible(t0); i < notes.length && notes[i].start <= t0 + SPAN; i++) {
      const n = notes[i];
      const x = xFor(n.start, t0);
      const w = Math.max(2, ((n.end - n.start) / SPAN) * (W - GUTTER));
      const y = yFor(n.midi) - barH / 2;
      const active = n.start <= t && t < n.end;
      g.fillStyle = active ? COLORS.barActive : COLORS.bar;
      if (active) { g.shadowColor = COLORS.barActive; g.shadowBlur = 8; }
      g.beginPath();
      g.roundRect(x, y, w, barH, 3);
      g.fill();
      g.shadowBlur = 0;
    }

    // The singer's trace (already octave-folded upstream when that option is on).
    for (let i = trace.length - 1; i >= 0; i--) {
      const s = trace[i];
      if (s.t < t0) break;
      if (s.t > t0 + SPAN || s.md < lo - 0.5 || s.md > hi + 0.5) continue;
      const ref = noteAt(s.t);
      g.fillStyle = ref ? traceColor((s.md - (ref.midi + tuning)) * 100) : COLORS.grey;
      g.beginPath();
      g.arc(xFor(s.t, t0), yFor(s.md), 2.1, 0, Math.PI * 2);
      g.fill();
    }

    // Playhead.
    const px = xFor(t, t0);
    g.fillStyle = COLORS.playhead;
    g.fillRect(px - 1, 0, 2, H);
  }

  return { setMelody, clearTrace, pushSample, draw, noteAt, resize };
}
