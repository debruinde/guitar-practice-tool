"""Key + chord-progression detection from the separated stems.

We reuse the harmonic stems Demucs already produced (bass/guitar/piano/other) to
build a clean chromagram — far less noisy than the raw mix, since drums and vocals
are removed. The isolated bass stem is the key lever: its note gives a strong prior
on each chord's root, which a generic chroma template match gets wrong a lot.

Pipeline: tuning-corrected, beat-synchronous CQT chroma over a harmonic mix ->
per-beat chord scoring (bass-root prior + soft key constraint + a bias toward
simple triads) -> Viterbi smoothing -> merge short/again-identical segments, with
low-energy beats marked N.C. Key is Krumhansl-Schmuckler, disambiguated for the
relative major/minor flip using the bass histogram.

Results are cached to storage/stems/<hash>/analysis.json so replays are instant.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import soundfile as sf

from . import config, separation

# Analysis sample rate / STFT hop (librosa defaults that keep beat + chroma aligned).
SR = 22050
HOP = 512

# Bump when the beat-tracking method changes so older cached analyses recompute.
# v2: beats tracked on the FULL stem mix (drums included), not the harmonic mix.
BEATS_VERSION = 2

PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
FLAT_PITCHES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
# Tonic pitch-classes whose key is conventionally spelled with flats.
FLAT_MAJOR_PCS = {1, 3, 5, 8, 10}   # Db, Eb, F, Ab, Bb
FLAT_MINOR_PCS = {0, 2, 5, 7, 10}   # Cm, Dm, Fm, Gm, Bbm


def _prefer_flats(tonic: int, is_major: bool) -> bool:
    return tonic in (FLAT_MAJOR_PCS if is_major else FLAT_MINOR_PCS)


def _spell(pc: int, flats: bool) -> str:
    return (FLAT_PITCHES if flats else PITCHES)[pc]

# Stems mixed for the chroma, with weights — drums/vocals excluded; "other" carries
# cymbal/noise bleed so it's down-weighted. The bass stem is also used on its own.
MIX_WEIGHTS = {"bass": 1.0, "guitar": 1.0, "piano": 1.0, "other": 0.5}

# Chord qualities: chord-tone offsets from the root + the label suffix.
QUALITIES: list[tuple[str, tuple[int, ...], str]] = [
    ("maj", (0, 4, 7), ""),
    ("min", (0, 3, 7), "m"),
    ("dom7", (0, 4, 7, 10), "7"),
    ("maj7", (0, 4, 7, 11), "maj7"),
    ("min7", (0, 3, 7, 10), "m7"),
    ("sus2", (0, 2, 7), "sus2"),
    ("sus4", (0, 5, 7), "sus4"),
]

# Krumhansl-Schmuckler key profiles (major / minor).
KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Scoring weights (all on the same scale as the cosine chord score, ~0..1).
BASS_BONUS = 0.25          # chord root matches the segment's bass note
ROOT_IN_KEY_BONUS = 0.10   # chord root is a scale degree of the detected key
EXPECTED_BONUS = 0.06      # chord is the expected diatonic chord on that degree
SUS_THIRD_PENALTY = 0.35   # discourage sus when a 3rd is clearly sounding
COMPLEXITY = {"maj": 0.0, "min": 0.0, "dom7": 0.06, "maj7": 0.06,
              "min7": 0.06, "sus2": 0.10, "sus4": 0.10}
SWITCH_PENALTY = 0.20      # Viterbi penalty for changing chord between beats
MIN_DUR = 0.8              # merge chord segments shorter than this (seconds)
NC_RMS_FACTOR = 0.12       # below this * median RMS -> no-chord (silence/breakdown)
BASS_PRESENT_FACTOR = 0.15  # bass note only trusted above this * median bass RMS


def analysis_path(file_hash: str) -> Path:
    return separation.stem_dir(file_hash) / "analysis.json"


def is_analyzed(file_hash: str) -> bool:
    return analysis_path(file_hash).exists()


def load_analysis(file_hash: str) -> dict:
    return json.loads(analysis_path(file_hash).read_text(encoding="utf-8"))


def _load_harmonic(file_hash: str) -> tuple[np.ndarray, np.ndarray]:
    """Return (harmonic_mix_mono, bass_mono) resampled to SR, as float32."""
    import librosa

    d = separation.stem_dir(file_hash)
    available = separation.load_meta(file_hash).get("stems", [])

    def read_mono(name: str) -> np.ndarray | None:
        p = d / f"{name}.wav"
        if name not in available or not p.exists():
            return None
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        y = y.mean(axis=1)  # downmix to mono
        if sr != SR:
            y = librosa.resample(y, orig_sr=sr, target_sr=SR)
        return y

    loaded = {name: y for name in MIX_WEIGHTS if (y := read_mono(name)) is not None}
    if not loaded:
        raise RuntimeError("No harmonic stems available to analyze.")
    n = max(len(y) for y in loaded.values())
    mix = np.zeros(n, dtype=np.float32)
    for name, y in loaded.items():
        mix[: len(y)] += MIX_WEIGHTS[name] * y

    bass = loaded.get("bass")
    if bass is None:
        bass = np.zeros(n, dtype=np.float32)
    elif len(bass) < n:
        bass = np.pad(bass, (0, n - len(bass)))

    return mix, bass


def _load_full_mono(file_hash: str) -> np.ndarray:
    """Sum ALL separated stems to mono @ SR — approximates the original mix.

    Beat tracking needs drums: the harmonic chroma mix has them removed, and
    beat_track on a drumless signal locks to a noisy, irregular grid (wrong phase).
    Summing every stem back gives clean percussive onsets, so the beats line up with
    the song and the metronome can phase-lock exactly.
    """
    import librosa

    d = separation.stem_dir(file_hash)
    available = separation.load_meta(file_hash).get("stems", [])
    total: np.ndarray | None = None
    for name in available:
        p = d / f"{name}.wav"
        if not p.exists():
            continue
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        y = y.mean(axis=1)
        if sr != SR:
            y = librosa.resample(y, orig_sr=sr, target_sr=SR)
        if total is None:
            total = y
        elif len(y) == len(total):
            total = total + y
        else:
            m = max(len(total), len(y))
            total = np.pad(total, (0, m - len(total))) + np.pad(y, (0, m - len(y)))
    return total if total is not None else np.zeros(1, dtype=np.float32)


def _chord_templates() -> tuple[np.ndarray, list[tuple[int, str, str]]]:
    """Build the (C, 12) normalized template matrix + a parallel chord list."""
    templates, chords = [], []
    for root in range(12):
        for name, offsets, suffix in QUALITIES:
            vec = np.zeros(12)
            for off in offsets:
                vec[(root + off) % 12] = 1.0
            templates.append(vec / np.linalg.norm(vec))
            chords.append((root, name, suffix))
    return np.asarray(templates), chords


def _ks(chroma_vec: np.ndarray) -> tuple[float, int, bool]:
    """Best (corr, tonic, is_major) by Krumhansl-Schmuckler correlation."""
    x = chroma_vec - chroma_vec.mean()
    xn = np.linalg.norm(x) + 1e-9
    best = (-2.0, 0, True)
    for is_major, profile in ((True, KS_MAJOR), (False, KS_MINOR)):
        p = profile - profile.mean()
        pn = np.linalg.norm(p) + 1e-9
        for tonic in range(12):
            corr = float(np.dot(x, np.roll(p, tonic)) / (xn * pn))
            if corr > best[0]:
                best = (corr, tonic, is_major)
    return best


def _diatonic(tonic: int, is_major: bool) -> tuple[set[int], set[tuple[int, str]]]:
    """Scale pitch-classes + the expected diatonic (root, quality) chords for a key."""
    def at(*degrees):
        return [(tonic + d) % 12 for d in degrees]

    if is_major:
        scale = set(at(0, 2, 4, 5, 7, 9, 11))
        expected = {
            (at(0)[0], "maj"), (at(0)[0], "maj7"),
            (at(2)[0], "min"), (at(2)[0], "min7"),
            (at(4)[0], "min"), (at(4)[0], "min7"),
            (at(5)[0], "maj"), (at(5)[0], "maj7"),
            (at(7)[0], "maj"), (at(7)[0], "dom7"),
            (at(9)[0], "min"), (at(9)[0], "min7"),
        }
    else:
        scale = set(at(0, 2, 3, 5, 7, 8, 10))
        expected = {
            (at(0)[0], "min"), (at(0)[0], "min7"),
            (at(3)[0], "maj"), (at(3)[0], "maj7"),
            (at(5)[0], "min"), (at(5)[0], "min7"),
            (at(7)[0], "min"), (at(7)[0], "min7"), (at(7)[0], "maj"), (at(7)[0], "dom7"),
            (at(8)[0], "maj"), (at(8)[0], "maj7"),
            (at(10)[0], "maj"), (at(10)[0], "dom7"),
        }
    return scale, expected


def _smooth(scores: np.ndarray) -> np.ndarray:
    """Viterbi-lite: maximize emission scores minus a per-change penalty."""
    n, c = scores.shape
    if n == 1:
        return np.array([int(scores[0].argmax())])
    dp = scores[0].copy()
    back = np.zeros((n, c), dtype=np.int32)
    idx = np.arange(c)
    for t in range(1, n):
        m, am = dp.max(), int(dp.argmax())
        switch = m - SWITCH_PENALTY
        take_stay = dp >= switch
        back[t] = np.where(take_stay, idx, am)
        dp = scores[t] + np.where(take_stay, dp, switch)
    path = np.zeros(n, dtype=np.int32)
    path[-1] = int(dp.argmax())
    for t in range(n - 1, 0, -1):
        path[t - 1] = back[t][path[t]]
    return path


def _segment_rms(sig: np.ndarray, t0: float, t1: float) -> float:
    a, b = int(t0 * SR), int(t1 * SR)
    seg = sig[a:b]
    return float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0


def analyze(file_hash: str) -> dict:
    """Detect key + chord progression for a separated source (cached)."""
    if is_analyzed(file_hash):
        cached = load_analysis(file_hash)
        # Recompute when the beats are stale (older method / missing) as long as the
        # stems are still around; otherwise just return whatever we have.
        if cached.get("beats_version") == BEATS_VERSION or not separation.is_cached(file_hash):
            return cached
    if not separation.is_cached(file_hash):
        raise RuntimeError("Source is not separated yet.")

    import librosa

    mix, bass = _load_harmonic(file_hash)
    duration = len(mix) / SR

    try:
        tuning = float(librosa.estimate_tuning(y=mix, sr=SR))
    except Exception:
        tuning = 0.0

    chroma = librosa.feature.chroma_cqt(y=mix, sr=SR, hop_length=HOP, tuning=tuning)
    bass_chroma = librosa.feature.chroma_cqt(y=bass, sr=SR, hop_length=HOP, tuning=tuning)
    n_frames = chroma.shape[1]

    # Beats/tempo come from the FULL mix (drums included) so they lock to the song;
    # the drumless harmonic `mix` above is only for the chroma/chord work.
    beat_sig = _load_full_mono(file_hash)
    tempo_arr, beats = librosa.beat.beat_track(y=beat_sig, sr=SR, hop_length=HOP)
    tempo = float(np.atleast_1d(tempo_arr)[0])
    beat_times = librosa.frames_to_time(beats, sr=SR, hop_length=HOP)

    bounds = np.unique(np.clip(np.concatenate(([0.0], beat_times, [duration])), 0, duration))
    if len(bounds) < 2:
        bounds = np.array([0.0, duration])

    def frame_at(t: float) -> int:
        return int(min(max(round(t * SR / HOP), 0), n_frames - 1))

    # Per-segment features.
    n_seg = len(bounds) - 1
    seg_chroma = np.zeros((n_seg, 12))
    seg_rms = np.zeros(n_seg)
    bass_rms = np.zeros(n_seg)
    bass_pc = np.full(n_seg, -1, dtype=int)
    for i in range(n_seg):
        c0, c1 = frame_at(bounds[i]), frame_at(bounds[i + 1])
        if c1 <= c0:
            c1 = c0 + 1
        v = np.median(chroma[:, c0:c1], axis=1)
        seg_chroma[i] = v / (np.linalg.norm(v) + 1e-9)
        seg_rms[i] = _segment_rms(mix, bounds[i], bounds[i + 1])
        bass_rms[i] = _segment_rms(bass, bounds[i], bounds[i + 1])
        bv = bass_chroma[:, c0:c1].mean(axis=1)
        if bv.sum() > 1e-6:
            bass_pc[i] = int(bv.argmax())

    med_rms = float(np.median(seg_rms[seg_rms > 0])) if np.any(seg_rms > 0) else 0.0
    med_bass = float(np.median(bass_rms[bass_rms > 0])) if np.any(bass_rms > 0) else 0.0
    silent = seg_rms < NC_RMS_FACTOR * med_rms
    bass_pc[bass_rms < BASS_PRESENT_FACTOR * med_bass] = -1

    # Key from the average of non-silent segment chroma, disambiguated via the bass.
    voiced = seg_chroma[~silent] if np.any(~silent) else seg_chroma
    corr, tonic, is_major = _ks(voiced.mean(axis=0))
    bass_hist = np.bincount(bass_pc[bass_pc >= 0], minlength=12)
    rel_t = (tonic + 9) % 12 if is_major else (tonic + 3) % 12
    if bass_hist[rel_t] > bass_hist[tonic] * 1.2:
        tonic, is_major = rel_t, (not is_major)
    flats = _prefer_flats(tonic, is_major)
    key_label = f"{_spell(tonic, flats)} {'major' if is_major else 'minor'}"
    key_conf = round((corr + 1) / 2, 3)

    # Chord scoring.
    templates, chord_list = _chord_templates()
    roots = np.array([c[0] for c in chord_list])
    quals = [c[1] for c in chord_list]
    complexity = np.array([COMPLEXITY[q] for q in quals])
    is_sus = np.array([q in ("sus2", "sus4") for q in quals], dtype=float)

    scale_set, expected = _diatonic(tonic, is_major)
    root_in_key = np.array([1.0 if r in scale_set else 0.0 for r in roots])
    expected_mask = np.array([1.0 if (roots[i], quals[i]) in expected else 0.0
                              for i in range(len(roots))])

    scores = seg_chroma @ templates.T            # (n_seg, C) cosine
    scores -= complexity[None, :]
    scores += ROOT_IN_KEY_BONUS * root_in_key[None, :]
    scores += EXPECTED_BONUS * expected_mask[None, :]
    third = np.maximum(seg_chroma[:, (roots + 3) % 12], seg_chroma[:, (roots + 4) % 12])
    scores -= SUS_THIRD_PENALTY * is_sus[None, :] * third
    bass_match = (roots[None, :] == bass_pc[:, None]) & (bass_pc[:, None] >= 0)
    scores += BASS_BONUS * bass_match

    path = _smooth(scores)

    # Build labelled per-segment runs (silence -> N.C.), then clean up.
    labels = []
    for i in range(n_seg):
        if silent[i]:
            labels.append(("N.C.", -1, ""))
        else:
            r, q, suf = chord_list[int(path[i])]
            labels.append((_spell(r, flats) + suf, r, q))

    runs: list[dict] = []
    for i, lab in enumerate(labels):
        if runs and runs[-1]["label"] == lab[0]:
            runs[-1]["end"] = float(bounds[i + 1])
        else:
            runs.append({"label": lab[0], "root": lab[1], "quality": lab[2],
                         "start": float(bounds[i]), "end": float(bounds[i + 1])})

    # Absorb too-short runs into the previous run (flicker removal).
    j = 1
    while j < len(runs):
        if runs[j]["end"] - runs[j]["start"] < MIN_DUR and len(runs) > 1:
            prev = runs[j - 1]
            prev["end"] = runs[j]["end"]
            del runs[j]
        else:
            j += 1
    # Re-merge any now-adjacent identical labels.
    merged: list[dict] = []
    for r in runs:
        if merged and merged[-1]["label"] == r["label"]:
            merged[-1]["end"] = r["end"]
        else:
            merged.append(r)

    chords = [{"start": round(r["start"], 3), "end": round(r["end"], 3),
               "label": r["label"], "root": r["root"], "quality": r["quality"]}
              for r in merged]

    seen, unique = set(), []
    for ch in chords:
        if ch["label"] != "N.C." and ch["label"] not in seen:
            seen.add(ch["label"])
            unique.append(ch["label"])

    result = {
        "hash": file_hash,
        "key": key_label,
        "key_confidence": key_conf,
        "tempo": round(tempo, 1),
        "tuning": round(tuning, 3),
        "duration": round(duration, 3),
        # Beat onsets (seconds, at original speed) so the UI metronome can phase-lock
        # its clicks to the song's own beat grid rather than free-run.
        "beats": [round(float(t), 3) for t in beat_times],
        "beats_version": BEATS_VERSION,
        "chords": chords,
        "unique_chords": unique,
    }
    analysis_path(file_hash).write_text(json.dumps(result, indent=2), encoding="utf-8")
    return result
