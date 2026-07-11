"use strict";

// Grading + coaching for the vocal-practice page. Pure functions, no DOM.
//
// gradeTake(melody, samples, opts) compares a take's pitch trace against the
// extracted melody: per-note accuracy stats -> phrase scores -> overall grade.
// coachAdvice(report) runs deterministic rules over those stats and returns
// advice grounded in published voice-pedagogy research (citations included).
const VocalGrade = (() => {
  const BIN = 0.01;          // grading resolution, seconds
  const HIT_CENTS = 50;      // note-accuracy criterion (Hutchins & Peretz 2012)
  const FULL_CENTS = 20;     // perceptual in-tune band -> full credit
  const ZERO_CENTS = 100;    // no credit beyond this

  // ---------- helpers ----------

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const median = (a) => {
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  function centsErr(m, target, fold) {
    let mm = m;
    if (fold) mm = m + 12 * Math.round((target - m) / 12);
    return (mm - target) * 100;
  }

  // Least-squares fit y = a + b*x -> [a, b].
  function linFit(xs, ys) {
    const n = xs.length;
    const mx = mean(xs), my = mean(ys);
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    const b = den > 1e-9 ? num / den : 0;
    return [my - b * mx, b];
  }

  // ---------- lag estimation (uncalibrated mics) ----------
  // Cross-correlate the take's voiced mask against the reference notes' mask over
  // ±400 ms. Removes hardware/OS input delay from PITCH grading; behavioral timing
  // can't be separated from hardware delay this way, so timing rules stay off
  // unless the user ran the click calibration.
  function estimateLagBins(notes, bins) {
    if (bins.size < 100 || !notes.length) return 0;
    const ref = new Set();
    for (const n of notes) {
      for (let b = Math.round(n.start / BIN); b < Math.round(n.end / BIN); b++) ref.add(b);
    }
    const keys = [...bins.keys()];
    let best = 0, bestScore = -1;
    for (let abs = 0; abs <= 40; abs++) {
      for (const shift of abs === 0 ? [0] : [-abs, abs]) {
        let score = 0;
        for (const b of keys) if (ref.has(b + shift)) score++;
        if (score > bestScore) { bestScore = score; best = shift; }
      }
    }
    return best;
  }

  // ---------- per-note analysis ----------

  function analyzeNote(note, bins, tuning, fold, prevEnd) {
    const dur = note.end - note.start;
    const pad = dur >= 0.2 ? 0.05 : 0;                 // skip onset/offset transients
    const b0 = Math.round((note.start + pad) / BIN);
    const b1 = Math.round((note.end - pad) / BIN);
    const target = note.midi + tuning;

    const errs = [], ts = [];
    let total = 0;
    for (let b = b0; b < b1; b++) {
      total++;
      const m = bins.get(b);
      if (m == null) continue;
      errs.push(centsErr(m, target, fold));
      ts.push(b * BIN);
    }
    const voiced = errs.length;
    const coverage = total ? voiced / total : 0;

    const r = {
      start: note.start, end: note.end, midi: note.midi, dur,
      coverage, hit50: 0, score: 0, meanSigned: null, onsetMean: null, bodyMean: null,
      slope: null, sigma: null, vibrato: false, onsetDelta: null, hit: false,
    };
    if (!voiced) return r;

    r.meanSigned = mean(errs);
    r.hit50 = errs.filter((e) => Math.abs(e) <= HIT_CENTS).length / voiced;
    const credit = errs.map((e) =>
      Math.max(0, Math.min(1, 1 - (Math.abs(e) - FULL_CENTS) / (ZERO_CENTS - FULL_CENTS))));
    r.score = mean(credit) * Math.min(1, coverage / 0.5);
    r.hit = coverage >= 0.5 && r.hit50 >= 0.6;

    // Onset vs body (scoop detection) — onset window includes the padded region.
    const onset = [], body = [];
    for (let b = Math.round(note.start / BIN); b < Math.round(note.end / BIN); b++) {
      const m = bins.get(b);
      if (m == null) continue;
      const e = centsErr(m, target, fold);
      (b * BIN < note.start + 0.15 ? onset : body).push(e);
    }
    if (onset.length >= 3) r.onsetMean = mean(onset);
    if (body.length >= 3) r.bodyMean = mean(body);

    // Drift + stability on sustained notes.
    if (voiced >= 20) {
      const [a, b] = linFit(ts, errs);
      if (dur >= 1.0 && voiced >= 30) r.slope = b;      // cents/second
      const det = errs.map((e, i) => e - (a + b * ts[i]));
      r.sigma = Math.sqrt(mean(det.map((d) => d * d)));

      // Vibrato: periodic modulation at 4–8 Hz with a healthy extent is not
      // instability (Prame 1994/1997). Autocorrelation over the detrended errors.
      if (voiced >= 40) {
        let maxR = 0;
        const denom = mean(det.map((d) => d * d)) || 1e-9;
        for (let lag = 12; lag <= 25; lag++) {          // 0.12–0.25 s -> 4–8.3 Hz
          if (lag >= det.length) break;
          let s = 0;
          for (let i = 0; i + lag < det.length; i++) s += det[i] * det[i + lag];
          maxR = Math.max(maxR, s / ((det.length - lag) * denom));
        }
        const extent = r.sigma * Math.SQRT2;
        r.vibrato = maxR > 0.35 && extent >= 20 && extent <= 150;
      }
    }

    // Entry timing: first voiced bin near the note start. Never look back into
    // the previous note's tail, or close notes all read as "early".
    const from = prevEnd != null ? Math.max(note.start - 0.3, prevEnd + 0.03) : note.start - 0.3;
    for (let b = Math.round(from / BIN); b < Math.round((note.start + 0.3) / BIN); b++) {
      if (bins.get(b) != null) { r.onsetDelta = b * BIN - note.start; break; }
    }
    return r;
  }

  // ---------- take grading ----------

  function gradeTake(melody, samples, opts) {
    const fold = !!(opts && opts.ignoreOctave);
    const calibrated = !!(opts && opts.calibrated);
    const tuning = (melody && melody.tuning) || 0;
    const allNotes = (melody && melody.notes) || [];
    if (!allNotes.length || samples.length < 50) return null;

    // 10 ms bins, last sample wins (loop passes overwrite earlier attempts).
    const bins = new Map();
    for (const s of samples) bins.set(Math.round(s.t / BIN), s.m);

    let lagBins = 0;
    if (!calibrated) {
      lagBins = estimateLagBins(allNotes, bins);
      if (lagBins) {
        const shifted = new Map();
        for (const [b, m] of bins) shifted.set(b + lagBins, m);
        bins.clear();
        for (const [b, m] of shifted) bins.set(b, m);
      }
    }

    // Only grade notes the take actually reached.
    const tMin = samples[0].t + lagBins * BIN - 0.25;
    const tMax = samples[samples.length - 1].t + lagBins * BIN + 0.25;
    const attempted = allNotes.filter((n) => n.end > tMin && n.start < tMax);
    const notes = attempted.map((n, i) =>
      analyzeNote(n, bins, tuning, fold, i > 0 ? attempted[i - 1].end : null));
    if (!notes.length) return null;

    // Phrases: reference notes grouped where the gap is under a second.
    const phrases = [];
    let cur = null;
    for (const n of notes) {
      if (!cur || n.start - cur.end >= 1.0) {
        cur = { start: n.start, end: n.end, notes: [], score: 0, missShare: 0, worst: false };
        phrases.push(cur);
      }
      cur.end = n.end;
      cur.notes.push(n);
    }
    for (const p of phrases) {
      const wsum = p.notes.reduce((s, n) => s + n.dur, 0);
      p.score = 100 * p.notes.reduce((s, n) => s + n.score * n.dur, 0) / wsum;
      p.missShare = p.notes.filter((n) => n.coverage < 0.3).length / p.notes.length;
    }
    [...phrases].sort((a, b) => a.score - b.score).slice(0, 3)
      .forEach((p) => { if (p.score < 85) p.worst = true; });

    const wsum = phrases.reduce((s, p) => s + (p.end - p.start), 0);
    const overall = phrases.reduce((s, p) => s + p.score * (p.end - p.start), 0) / wsum;

    return {
      overall, letter: letterFor(overall),
      lagMs: Math.round(-lagBins * BIN * 1000), calibrated, fold,
      notesTotal: notes.length,
      notesHit: notes.filter((n) => n.hit).length,
      notes, phrases,
    };
  }

  function letterFor(score) {
    return score >= 93 ? "A" : score >= 88 ? "A−" : score >= 80 ? "B"
         : score >= 70 ? "C" : score >= 55 ? "D" : "—";
  }

  // ---------- coaching rules ----------

  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const noteName = (m) => NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);

  const CITES = {
    titze89: "Titze 1989, J. Acoust. Soc. Am. 85:901–906",
    sundberg: "Sundberg 1987, The Science of the Singing Voice",
    titze06: "Titze 2006, J. Speech Lang. Hear. Res. 49:448–459",
    murbe: "Mürbe et al. 2002, J. Voice 16:44–51",
    miller: "Miller 1986, The Structure of Singing",
    vurma: "Vurma & Ross 2006, Music Perception 23:331–344",
    echternach: "Echternach et al. 2010, J. Voice 24:133–139",
    rasch: "Rasch 1979, Acustica 43:121–131",
    prame: "Prame 1994, JASA 96:1979–1984; Prame 1997, JASA 102:616–621",
    hutchins: "Hutchins & Peretz 2012, J. Exp. Psychol. Gen. 141:76–97",
    pfordresher: "Pfordresher & Brown 2007, Music Perception 25:95–115",
  };

  // Phrases (by index) containing at least one of the given notes.
  function phrasesOf(report, notesSubset) {
    const set = new Set(notesSubset);
    const out = [];
    report.phrases.forEach((p, i) => { if (p.notes.some((n) => set.has(n))) out.push(i); });
    return out.slice(0, 4);
  }

  function coachAdvice(report) {
    if (!report) return [];
    const N = report.notes.filter((n) => n.coverage >= 0.3);   // notes actually sung
    const hits = [];

    // R1 — flat on sustained notes: F0 sags when breath energy drops (subglottal
    // pressure moves pitch ~2–6 Hz per cm H2O).
    const sus = N.filter((n) => n.dur >= 0.6 && n.meanSigned != null);
    const flat = sus.filter((n) => n.meanSigned <= -25);
    if (sus.length >= 4 && flat.length / sus.length >= 0.5) {
      hits.push({
        id: "R1", severity: flat.reduce((s, n) => s + n.dur, 0) * 1.2,
        title: "Sustained notes land flat",
        msg: "Most of your long notes sit 25¢ or more under pitch. Pitch tracks breath pressure — when support fades mid-note, the note sags. Keep breath energy steady through the *end* of each long note (think of crescendo-ing slightly into the tail), and check the flagged phrases slowly.",
        notes: flat, cite: [CITES.titze89, CITES.sundberg],
      });
    }

    // R2 — consistently sharp: over-pressurizing raises F0 the same way.
    const signed = N.map((n) => n.meanSigned).filter((e) => e != null);
    if (signed.length >= 6 && median(signed) >= 25) {
      hits.push({
        id: "R2", severity: N.length * 0.3,
        title: "Running sharp",
        msg: "You're consistently 25¢+ above the target. Pushing too much breath pressure (or jaw/neck tension) raises pitch. Try the passage at half volume with a relaxed jaw — if the sharpness disappears, it's effort, not ears.",
        notes: N.filter((n) => (n.meanSigned || 0) >= 25), cite: [CITES.titze89, CITES.sundberg],
      });
    }

    // R3 — downward drift within sustains.
    const drifty = N.filter((n) => n.slope != null);
    const falling = drifty.filter((n) => n.slope <= -40);
    if (drifty.length >= 3 && falling.length / drifty.length >= 0.5) {
      hits.push({
        id: "R3", severity: falling.reduce((s, n) => s + n.dur, 0),
        title: "Long notes drift downward",
        msg: "Notes start in tune but slide down 40¢/s or more. Two common causes: running out of breath pacing, and not hearing yourself over the track. Practice long tones on a lip trill or straw (semi-occluded exercises), and raise your monitor/headphone volume — pitch control measurably degrades when auditory feedback is masked.",
        notes: falling, cite: [CITES.titze06, CITES.murbe],
      });
    }

    // R4 — scooped onsets: sliding up into notes instead of starting on pitch.
    const scoopable = N.filter((n) => n.onsetMean != null && n.bodyMean != null);
    const scooped = scoopable.filter((n) => n.onsetMean <= -60 && Math.abs(n.bodyMean) <= 30);
    if (scoopable.length >= 5 && scooped.length / scoopable.length >= 0.4) {
      hits.push({
        id: "R4", severity: scooped.length * 0.5,
        title: "Scooping into notes",
        msg: "You reach the right pitch, but start well under it and slide up. Audiate (hear internally) the target before the onset, then start the note *on* pitch — practice the flagged phrases staccato first, then legato keeping the clean onsets.",
        notes: scooped, cite: [CITES.miller, CITES.vurma],
      });
    }

    // R5 — trouble concentrated in one pitch band (often a register transition).
    const graded = N.filter((n) => n.meanSigned != null);
    if (graded.length >= 12) {
      const lo = Math.min(...graded.map((n) => n.midi));
      const hi = Math.max(...graded.map((n) => n.midi));
      let worst = null;
      for (let b = lo; b + 3 <= hi; b++) {
        const inB = graded.filter((n) => n.midi >= b && n.midi <= b + 3);
        const outB = graded.filter((n) => n.midi < b || n.midi > b + 3);
        if (inB.length < 5 || outB.length < 5) continue;
        const mi = inB.filter((n) => !n.hit).length / inB.length;
        const mo = outB.filter((n) => !n.hit).length / outB.length;
        if (mo > 0.02 && mi / mo >= 1.8 && (!worst || mi / mo > worst.ratio)) {
          worst = { b, ratio: mi / mo, notes: inB.filter((n) => !n.hit) };
        }
      }
      if (worst) {
        hits.push({
          id: "R5", severity: worst.notes.length * 0.8,
          title: `Trouble zone around ${noteName(worst.b)}–${noteName(worst.b + 3)}`,
          msg: "Your misses cluster in this band — for many singers that's a register transition (passaggio), where laryngeal muscle balance flips. Siren smoothly through the zone on a lip trill or \"ng\", and practice messa di voce (soft→loud→soft) on the notes just below and above it.",
          notes: worst.notes, cite: [CITES.echternach, CITES.titze06],
        });
      }
    }

    // R6 — entry timing (only meaningful after click calibration).
    if (report.calibrated) {
      const deltas = N.map((n) => n.onsetDelta).filter((d) => d != null);
      if (deltas.length >= Math.max(6, N.length * 0.5)) {
        const md = median(deltas) * 1000;
        if (Math.abs(md) >= 60) {
          hits.push({
            id: "R6", severity: Math.abs(md) / 40,
            title: md > 0 ? "Entering late" : "Entering early",
            msg: `Your note entries are ~${Math.round(Math.abs(md))} ms ${md > 0 ? "behind" : "ahead of"} the track — ensemble sync tolerance is only ~30–50 ms. Loop a phrase, speak-then-sing the entries on the beat, and plan the breath one beat earlier than feels natural.`,
            notes: [], cite: [CITES.rasch],
          });
        }
      }
    }

    // R7 — unstable pitch that is NOT vibrato.
    const stab = N.filter((n) => n.dur >= 0.4 && n.sigma != null);
    const wobbly = stab.filter((n) => n.sigma >= 60 && !n.vibrato);
    if (stab.length >= 4 && wobbly.length / stab.length >= 0.4) {
      hits.push({
        id: "R7", severity: wobbly.reduce((s, n) => s + n.dur, 0),
        title: "Wavering pitch (not vibrato)",
        msg: "Your pitch wanders ±60¢ within notes without the regular 5.5–7.5 Hz pattern of vibrato (which is healthy and never penalized here). Practice dead-straight tones on one vowel at moderate volume, then reintroduce vibrato deliberately.",
        notes: wobbly, cite: [CITES.prame],
      });
    }

    // R8 — skipped/dropped notes clustering in phrases.
    const skippy = report.phrases.filter((p) => p.notes.length >= 3 && p.missShare >= 0.25);
    if (skippy.length) {
      hits.push({
        id: "R8", severity: skippy.reduce((s, p) => s + (p.end - p.start), 0) * 0.6,
        title: "Dropped notes in some phrases",
        msg: "Whole chunks of the flagged phrases went unsung — usually a breath-planning problem (or the line sits outside a comfortable range; \"Ignore octave\" lets you take it down or up an octave). Mark breaths at the phrase gaps and try each flagged phrase alone at low volume first.",
        notes: skippy.flatMap((p) => p.notes.filter((n) => n.coverage < 0.3)),
        cite: [CITES.hutchins, CITES.pfordresher],
      });
    }

    hits.sort((a, b) => b.severity - a.severity);
    const top = hits.slice(0, 3);
    for (const h of top) h.phrases = phrasesOf(report, h.notes);
    return top;
  }

  return { gradeTake, coachAdvice, letterFor };
})();
