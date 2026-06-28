"use strict";

// Shared guitar-fretboard rendering + a compact chord-shape library.
// Exposes window.Fretboard, used for: the detected song chord diagrams, the
// pentatonic scale neck overlay, and any chord voicing returned by llama.
(function () {
  const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

  // Detected-chord suffix -> internal quality name.
  const SUFFIX_Q = {
    "": "maj", m: "min", "7": "dom7", maj7: "maj7", m7: "min7", sus2: "sus2", sus4: "sus4",
  };

  // Movable barre templates, relative to the nut (low-E .. high-e). The root sits
  // on the low-E string (E-form) or A string (A-form, low-E muted). Transpose by
  // adding the root's fret on that string.
  const EFORMS = {
    maj: [0, 2, 2, 1, 0, 0], min: [0, 2, 2, 0, 0, 0], dom7: [0, 2, 0, 1, 0, 0],
    maj7: [0, 2, 1, 1, 0, 0], min7: [0, 2, 0, 2, 0, 0], sus4: [0, 2, 2, 2, 0, 0],
  };
  const AFORMS = {
    maj: [-1, 0, 2, 2, 2, 0], min: [-1, 0, 2, 2, 1, 0], dom7: [-1, 0, 2, 0, 2, 0],
    maj7: [-1, 0, 2, 1, 2, 0], min7: [-1, 0, 2, 0, 1, 0], sus2: [-1, 0, 2, 2, 0, 0],
    sus4: [-1, 0, 2, 2, 3, 0],
  };

  // Preferred open-position voicings (nicer than barres when available).
  const OPEN = {
    C: [-1, 3, 2, 0, 1, 0], A: [-1, 0, 2, 2, 2, 0], G: [3, 2, 0, 0, 0, 3],
    E: [0, 2, 2, 1, 0, 0], D: [-1, -1, 0, 2, 3, 2],
    Am: [-1, 0, 2, 2, 1, 0], Em: [0, 2, 2, 0, 0, 0], Dm: [-1, -1, 0, 2, 3, 1],
    C7: [-1, 3, 2, 3, 1, 0], A7: [-1, 0, 2, 0, 2, 0], G7: [3, 2, 0, 0, 0, 1],
    E7: [0, 2, 0, 1, 0, 0], D7: [-1, -1, 0, 2, 1, 2], B7: [-1, 2, 1, 2, 0, 2],
    Cmaj7: [-1, 3, 2, 0, 0, 0], Amaj7: [-1, 0, 2, 1, 2, 0], Dmaj7: [-1, -1, 0, 2, 2, 2],
    Fmaj7: [-1, -1, 3, 2, 1, 0], Gmaj7: [3, 2, 0, 0, 0, 2],
    Em7: [0, 2, 0, 0, 0, 0], Am7: [-1, 0, 2, 0, 1, 0], Dm7: [-1, -1, 0, 2, 1, 1],
    Asus2: [-1, 0, 2, 2, 0, 0], Dsus2: [-1, -1, 0, 2, 3, 0],
    Asus4: [-1, 0, 2, 2, 3, 0], Dsus4: [-1, -1, 0, 2, 3, 3], Esus4: [0, 2, 2, 2, 0, 0],
  };

  function escapeXml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function parseLabel(label) {
    const m = /^([A-G])([#b]?)(.*)$/.exec(String(label || "").trim());
    if (!m) return null;
    let pc = BASE[m[1]];
    if (m[2] === "#") pc = (pc + 1) % 12;
    if (m[2] === "b") pc = (pc + 11) % 12;
    const quality = SUFFIX_Q[m[3]];
    if (quality === undefined) return null;
    return { rootPc: pc, quality };
  }

  const move = (form, k) => form.map((v) => (v < 0 ? -1 : v + k));

  // ----- Chord shapes: prefer the vendored CHORDS_DB; fall back to generated forms -----
  const DB_ROOTS = ["C", "Csharp", "D", "Eb", "E", "F", "Fsharp", "G", "Ab", "A", "Bb", "B"];
  const SUF2DB = {
    "": "major", m: "minor", 7: "7", maj7: "maj7", m7: "m7", sus2: "sus2", sus4: "sus4",
    dim: "dim", dim7: "dim7", aug: "aug", 6: "6", m6: "m6", 9: "9", maj9: "maj9",
    m9: "m9", add9: "add9", sus: "sus", 5: "5", 11: "11", 13: "13", m7b5: "m7b5",
  };
  // Recognized suffixes, longest-first so the token regex matches greedily-correctly.
  const SUFFIXES = ["maj13", "maj11", "maj9", "maj7", "m7b5", "mmaj7", "madd9", "m11", "m9",
    "m7", "m6", "min7", "min", "maj", "sus2", "sus4", "sus", "add9", "dim7", "dim", "aug7",
    "aug", "13", "11", "9b5", "9", "7b9", "7#9", "7b5", "7", "6", "5", "m"];
  const CHORD_RE = new RegExp("\\b([A-G])(#|b)?(" + SUFFIXES.join("|") + ")?\\b", "g");

  function rootAndSuffix(label) {
    const m = /^([A-G])([#b]?)(.*)$/.exec(String(label || "").trim());
    if (!m) return null;
    let pc = BASE[m[1]];
    if (m[2] === "#") pc = (pc + 1) % 12;
    if (m[2] === "b") pc = (pc + 11) % 12;
    return { pc, suffix: m[3] };
  }

  // All verified voicings for a chord from CHORDS_DB, as absolute-fret shapes; or [].
  function chordVoicings(label) {
    const db = window.CHORDS_DB;
    const rs = rootAndSuffix(label);
    if (!db || !rs) return [];
    const entries = db.chords && db.chords[DB_ROOTS[rs.pc]];
    if (!entries) return [];
    const dbSuf = rs.suffix in SUF2DB ? SUF2DB[rs.suffix] : rs.suffix;
    const entry = entries.find((e) => e.suffix === dbSuf);
    if (!entry) return [];
    return entry.positions
      .map((pos) => ({
        name: label,
        baseFret: pos.baseFret,
        frets: pos.frets.map((f) => (f <= 0 ? f : pos.baseFret + f - 1)),
      }))
      .sort((a, b) => a.baseFret - b.baseFret);  // most accessible first
  }

  // Generated fallback (open dict + movable E/A barre forms) for labels not in the DB.
  function generatedShape(label) {
    if (OPEN[label]) return { name: label, frets: OPEN[label].slice(), baseFret: 1 };
    const p = parseLabel(label);
    if (!p) return null;
    const cands = [];
    if (EFORMS[p.quality]) cands.push({ frets: move(EFORMS[p.quality], (p.rootPc - 4 + 12) % 12 || 12) });
    if (AFORMS[p.quality]) cands.push({ frets: move(AFORMS[p.quality], (p.rootPc - 9 + 12) % 12 || 12) });
    if (!cands.length) return null;
    for (const c of cands) c.base = Math.min(...c.frets.filter((f) => f > 0));
    cands.sort((a, b) => a.base - b.base);
    return { name: label, frets: cands[0].frets, baseFret: cands[0].base };
  }

  // Primary (most accessible) voicing for a chord label.
  function chordShape(label) {
    const v = chordVoicings(label);
    return v.length ? v[0] : generatedShape(label);
  }

  // Find chord names in free text (to draw diagrams under llama answers). Bare single
  // letters (e.g. "A") are only accepted when in `known` so prose like "A" isn't matched.
  function parseChordTokens(text, known) {
    const out = [], seen = new Set();
    let m;
    CHORD_RE.lastIndex = 0;
    while ((m = CHORD_RE.exec(text))) {
      const label = m[1] + (m[2] || "") + (m[3] || "");
      const bare = !m[2] && !m[3];
      if (bare && !(known && known.has(label))) continue;
      if (seen.has(label)) continue;
      seen.add(label);
      out.push(label);
    }
    return out;
  }

  // True if a shape can be safely drawn (used to vet llama-supplied voicings).
  // baseFret is intentionally not checked: renderChordDiagram computes its own
  // display window from the frets, so a missing/zero baseFret is harmless.
  function validateShape(s) {
    if (!s || !Array.isArray(s.frets) || s.frets.length !== 6) return false;
    let sounded = 0;
    for (const f of s.frets) {
      if (!Number.isInteger(f) || f < -1 || f > 24) return false;
      if (f >= 0) sounded++;
    }
    return sounded > 0;
  }

  // Vertical chord-box diagram (Ultimate-Guitar style) -> SVG string.
  function renderChordDiagram(shape) {
    const frets = shape.frets;
    const ROWS = 5;
    const sounded = frets.filter((f) => f > 0);
    const maxF = sounded.length ? Math.max(...sounded) : 0;
    const minF = sounded.length ? Math.min(...sounded) : 0;
    const baseFret = maxF > ROWS ? minF : 1;
    const showNut = baseFret === 1;

    const W = 92, H = 122, left = 16, right = 10, top = 28, bottom = 14;
    const gw = W - left - right, gh = H - top - bottom;
    const dx = gw / 5, dy = gh / ROWS;
    const xs = (i) => left + i * dx;
    const p = [];

    p.push(`<text x="${W / 2}" y="15" text-anchor="middle" class="cd-name">${escapeXml(shape.name || "")}</text>`);
    if (!showNut) p.push(`<text x="${left - 5}" y="${top + dy * 0.72}" text-anchor="end" class="cd-fr">${baseFret}fr</text>`);

    for (let r = 0; r <= ROWS; r++) {
      const y = top + r * dy;
      p.push(`<line x1="${left}" y1="${y}" x2="${left + gw}" y2="${y}" class="cd-line" stroke-width="${showNut && r === 0 ? 3 : 1}"/>`);
    }
    for (let i = 0; i < 6; i++) p.push(`<line x1="${xs(i)}" y1="${top}" x2="${xs(i)}" y2="${top + gh}" class="cd-line"/>`);

    for (let i = 0; i < 6; i++) {
      const f = frets[i];
      if (f === -1) p.push(`<text x="${xs(i)}" y="${top - 6}" text-anchor="middle" class="cd-x">✕</text>`);
      else if (f === 0) p.push(`<circle cx="${xs(i)}" cy="${top - 10}" r="3.2" class="cd-open"/>`);
      else p.push(`<circle cx="${xs(i)}" cy="${top + (f - baseFret) * dy + dy / 2}" r="${Math.min(dx, dy) / 2 - 1.5}" class="cd-dot"/>`);
    }
    return `<svg viewBox="0 0 ${W} ${H}" class="chord-diagram" role="img" aria-label="${escapeXml(shape.name || "chord")}">${p.join("")}</svg>`;
  }

  // Full-neck horizontal fretboard with a scale's notes -> SVG string.
  // rootPc highlighted; `pcs` is a Set of pitch classes in the scale.
  function renderScaleNeck(rootPc, pcs, frets) {
    frets = frets || 15;
    const open = [4, 11, 7, 2, 9, 4];       // e B G D A E (top -> bottom)
    const names = ["e", "B", "G", "D", "A", "E"];
    const left = 30, right = 14, top = 16, bottom = 24, cell = 30, row = 22;
    const W = left + frets * cell + right;
    const H = top + 5 * row + bottom;
    const ys = (s) => top + s * row;
    const fx = (f) => left + f * cell;
    const p = [];

    for (let f = 0; f <= frets; f++)
      p.push(`<line x1="${fx(f)}" y1="${ys(0)}" x2="${fx(f)}" y2="${ys(5)}" class="fb-line" stroke-width="${f === 0 ? 3 : 1}"/>`);
    for (let s = 0; s < 6; s++) {
      p.push(`<line x1="${left}" y1="${ys(s)}" x2="${fx(frets)}" y2="${ys(s)}" class="fb-line"/>`);
      p.push(`<text x="${left - 8}" y="${ys(s) + 3}" text-anchor="end" class="fb-strlabel">${names[s]}</text>`);
    }
    for (const m of [3, 5, 7, 9, 12, 15])
      if (m <= frets) p.push(`<text x="${fx(m) - cell / 2}" y="${H - 8}" text-anchor="middle" class="fb-fretnum">${m}</text>`);

    for (let s = 0; s < 6; s++) {
      for (let f = 0; f <= frets; f++) {
        const pc = (open[s] + f) % 12;
        if (!pcs.has(pc)) continue;
        const cx = f === 0 ? left - 13 : fx(f) - cell / 2;
        const cy = ys(s);
        const isRoot = pc === rootPc;
        p.push(`<circle cx="${cx}" cy="${cy}" r="8.5" class="${isRoot ? "fb-root" : "fb-note"}"/>`);
        if (isRoot) p.push(`<text x="${cx}" y="${cy + 3}" text-anchor="middle" class="fb-rootlabel">${PITCHES[pc]}</text>`);
      }
    }
    return `<svg viewBox="0 0 ${W} ${H}" class="scale-neck" preserveAspectRatio="xMinYMid meet">${p.join("")}</svg>`;
  }

  // Recommended soloing pentatonic for a key label ("A major" / "F# minor").
  function pentatonicForKey(keyLabel) {
    const m = /^([A-G])([#b]?)\s+(major|minor)$/.exec(String(keyLabel || "").trim());
    if (!m) return null;
    let pc = BASE[m[1]];
    if (m[2] === "#") pc = (pc + 1) % 12;
    if (m[2] === "b") pc = (pc + 11) % 12;
    const major = m[3] === "major";
    const intervals = major ? [0, 2, 4, 7, 9] : [0, 3, 5, 7, 10];
    return { rootPc: pc, pcs: new Set(intervals.map((i) => (pc + i) % 12)), major };
  }

  // ----- Transpose + key-aware spelling (mirrors backend analysis.py) -----
  const FLAT_PITCHES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  const FLAT_MAJOR = new Set([1, 3, 5, 8, 10]);
  const FLAT_MINOR = new Set([0, 2, 5, 7, 10]);
  const Q2SUF = { maj: "", min: "m", dom7: "7", maj7: "maj7", min7: "m7", sus2: "sus2", sus4: "sus4" };
  const wrap12 = (n) => ((n % 12) + 12) % 12;
  const preferFlats = (tonic, major) => (major ? FLAT_MAJOR : FLAT_MINOR).has(wrap12(tonic));
  const spellPc = (pc, flats) => (flats ? FLAT_PITCHES : PITCHES)[wrap12(pc)];

  // Transpose a detected chord (root pitch-class + quality) by `semis`, spelled for
  // the resulting key (so flat keys read Eb/Ab, not D#/G#).
  function transposeLabel(rootPc, quality, semis, keyTonic, keyMajor) {
    const flats = preferFlats(keyTonic + semis, keyMajor);
    return spellPc(rootPc + semis, flats) + (Q2SUF[quality] ?? "");
  }
  function transposeKey(keyTonic, keyMajor, semis) {
    const t = wrap12(keyTonic + semis);
    return spellPc(t, preferFlats(t, keyMajor)) + (keyMajor ? " major" : " minor");
  }

  window.Fretboard = { renderChordDiagram, renderScaleNeck, chordShape, chordVoicings, parseChordTokens, validateShape, pentatonicForKey, transposeLabel, transposeKey, PITCHES };
})();
