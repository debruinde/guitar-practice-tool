"""Lead-vocal melody extraction: vocals stem -> f0 -> note events -> MIDI.

The vocals stem Demucs already produced is run through CREPE (torchcrepe, on the
GPU) for a frame-level f0 + periodicity contour. Voiced frames are segmented into
quantized note events with hysteresis (so vibrato doesn't flicker across semitone
boundaries), cleaned up, and written both as melody.json (for the vocal-practice
page's piano roll + grading) and as a tempo-aware vocal.mid (for DAWs).

Results are cached to storage/stems/<hash>/melody.json so replays are instant.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import soundfile as sf

from . import config, separation

# CREPE operates at 16 kHz; hop of 160 samples = 10 ms frames.
SR = 16000
HOP = 160

# Bump when the extraction method changes so older cached melodies recompute.
MELODY_VERSION = 1

FMIN, FMAX = 50.0, 1100.0     # G1..C6-ish, covers all voice types
PERIODICITY_THRESHOLD = 0.21  # torchcrepe's canonical voiced/unvoiced cut
SILENCE_DB = -50.0            # frame RMS below this (dBFS) is never voiced
GAP_FILL = 3                  # fill unvoiced gaps <= 30 ms (consonants)
MIN_ISLAND = 6                # drop voiced islands < 60 ms
MEDIAN_WIN = 7                # 70 ms pitch median filter, per voiced run
SWITCH_FRAMES = 4             # new note only after 40 ms on the new semitone
MIN_NOTE = 0.09               # drop notes shorter than this (seconds)
MERGE_GAP = 0.05              # merge same-pitch notes with gaps below this
MIDI_LO, MIDI_HI = 36, 86     # clamp to a sane vocal range (C2..D6)
CONTOUR_HOP = 0.02            # 50 Hz display contour in melody.json


def melody_path(file_hash: str) -> Path:
    return separation.stem_dir(file_hash) / "melody.json"


def midi_path(file_hash: str) -> Path:
    return separation.stem_dir(file_hash) / "vocal.mid"


def is_extracted(file_hash: str) -> bool:
    return melody_path(file_hash).exists()


def load_melody(file_hash: str) -> dict:
    return json.loads(melody_path(file_hash).read_text(encoding="utf-8"))


def _load_vocals_16k(file_hash: str) -> np.ndarray:
    """Return the vocals stem downmixed to mono at SR, as float32."""
    import librosa

    p = separation.stem_dir(file_hash) / "vocals.wav"
    if not p.exists():
        raise RuntimeError("No vocals stem available.")
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    y = y.mean(axis=1)
    if sr != SR:
        y = librosa.resample(y, orig_sr=sr, target_sr=SR)
    return np.ascontiguousarray(y, dtype=np.float32)


def _run_crepe(y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Frame-level (f0_hz, periodicity) via CREPE. Isolated so a pyin fallback
    could drop in behind the same contract."""
    import torch
    import torchcrepe

    # torchcrepe takes a torch device string; "cuda" wants an index, "mps"/"cpu" don't.
    d = config.device()
    device = "cuda:0" if d == "cuda" else d
    audio = torch.from_numpy(y)[None]
    f0, periodicity = torchcrepe.predict(
        audio, SR, hop_length=HOP, fmin=FMIN, fmax=FMAX, model="full",
        decoder=torchcrepe.decode.viterbi, return_periodicity=True,
        batch_size=2048, device=device)
    return f0[0].cpu().numpy(), periodicity[0].cpu().numpy()


def _frame_rms_db(y: np.ndarray, n_frames: int) -> np.ndarray:
    """Per-frame RMS in dBFS, aligned with CREPE's centered 10 ms frames."""
    half = HOP  # +/-10 ms window around each frame center
    out = np.empty(n_frames, dtype=np.float32)
    for i in range(n_frames):
        c = i * HOP
        seg = y[max(0, c - half): c + half]
        r = float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0
        out[i] = 20.0 * np.log10(r + 1e-9)
    return out


def _voiced_mask(periodicity: np.ndarray, rms_db: np.ndarray) -> np.ndarray:
    """Threshold periodicity, then tidy the mask morphologically."""
    from scipy.ndimage import median_filter

    per = median_filter(periodicity, size=3)
    voiced = (per >= PERIODICITY_THRESHOLD) & (rms_db >= SILENCE_DB)

    # Fill short unvoiced gaps (consonants split notes otherwise).
    n = len(voiced)
    i = 0
    while i < n:
        if not voiced[i]:
            j = i
            while j < n and not voiced[j]:
                j += 1
            if 0 < i and j < n and (j - i) <= GAP_FILL:
                voiced[i:j] = True
            i = j
        else:
            i += 1
    # Drop tiny voiced islands (fry/noise blips).
    i = 0
    while i < n:
        if voiced[i]:
            j = i
            while j < n and voiced[j]:
                j += 1
            if (j - i) < MIN_ISLAND:
                voiced[i:j] = False
            i = j
        else:
            i += 1
    return voiced


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """Contiguous True runs of a boolean mask as [start, end) frame pairs."""
    runs, i, n = [], 0, len(mask)
    while i < n:
        if mask[i]:
            j = i
            while j < n and mask[j]:
                j += 1
            runs.append((i, j))
            i = j
        else:
            i += 1
    return runs


def _segment_notes(midi_f: np.ndarray, voiced: np.ndarray) -> list[dict]:
    """Quantized note events from the fractional-MIDI contour.

    Within each voiced run, a new note opens only when the rounded pitch stays on
    a different semitone for SWITCH_FRAMES straight — hysteresis that survives
    vibrato flickering at a semitone boundary.
    """
    from scipy.ndimage import median_filter

    notes: list[dict] = []
    for a, b in _runs(voiced):
        seg = median_filter(midi_f[a:b], size=min(MEDIAN_WIN, b - a))
        start = 0
        cur = int(round(seg[0]))
        pend = -1  # frame where a run of some different semitone began
        bounds: list[tuple[int, int]] = []
        for i in range(1, len(seg)):
            p = int(round(seg[i]))
            if p == cur:
                pend = -1
                continue
            if pend < 0 or int(round(seg[pend])) != p:
                pend = i
            if i - pend + 1 >= SWITCH_FRAMES:
                bounds.append((start, pend))
                start, cur, pend = pend, p, -1
        bounds.append((start, len(seg)))
        for s, e in bounds:
            notes.append({
                "start": round((a + s) * HOP / SR, 3),
                "end": round((a + e) * HOP / SR, 3),
                "midi": int(round(float(np.median(seg[s:e])))),
                "_frames": (a + s, a + e),
            })
    return notes


def _cleanup_notes(notes: list[dict]) -> list[dict]:
    notes = [n for n in notes if n["end"] - n["start"] >= MIN_NOTE]

    # Merge adjacent same-pitch notes separated by tiny gaps.
    merged: list[dict] = []
    for n in notes:
        if (merged and merged[-1]["midi"] == n["midi"]
                and n["start"] - merged[-1]["end"] < MERGE_GAP):
            merged[-1]["end"] = n["end"]
            merged[-1]["_frames"] = (merged[-1]["_frames"][0], n["_frames"][1])
        else:
            merged.append(n)

    # Octave sanity: a short note ~an octave from BOTH neighbors is almost always
    # a tracking flip — snap it to the neighbors' octave.
    for k in range(1, len(merged) - 1):
        n = merged[k]
        if n["end"] - n["start"] >= 0.15:
            continue
        p, q = merged[k - 1]["midi"], merged[k + 1]["midi"]
        for shift in (12, -12):
            if (min(abs(n["midi"] - p), abs(n["midi"] - q)) >= 10
                    and abs(n["midi"] - shift - p) <= 2
                    and abs(n["midi"] - shift - q) <= 2):
                n["midi"] -= shift
                break

    for n in merged:
        n["midi"] = int(np.clip(n["midi"], MIDI_LO, MIDI_HI))
    return merged


def _velocities(notes: list[dict], y: np.ndarray) -> None:
    """Per-note velocity (40..110) from the note's RMS in the vocals stem."""
    rms = []
    for n in notes:
        a, b = int(n["start"] * SR), int(n["end"] * SR)
        seg = y[a:b]
        rms.append(float(np.sqrt(np.mean(seg * seg))) if seg.size else 0.0)
    top = max(rms) if rms else 1.0
    for n, r in zip(notes, rms):
        n["vel"] = int(np.clip(40 + 70 * np.sqrt(r / top) if top > 0 else 40, 40, 110))


def _contour(midi_f: np.ndarray, voiced: np.ndarray, duration: float) -> dict:
    """Fractional-MIDI display contour downsampled to CONTOUR_HOP (null=unvoiced)."""
    vals: list[float | None] = []
    step = CONTOUR_HOP * SR / HOP  # frames per contour sample (2.0)
    for k in range(int(duration / CONTOUR_HOP)):
        i = int(round(k * step))
        if i < len(voiced) and voiced[i]:
            vals.append(round(float(midi_f[i]), 2))
        else:
            vals.append(None)
    return {"hop": CONTOUR_HOP, "midi": vals}


def _song_tempo(file_hash: str) -> float:
    """Tempo from analysis.json when it exists, else a neutral 120."""
    from . import analysis

    try:
        if analysis.is_analyzed(file_hash):
            return float(analysis.load_analysis(file_hash).get("tempo") or 120.0)
    except Exception:
        pass
    return 120.0


def write_midi(file_hash: str, notes: list[dict], bpm: float) -> Path:
    """Write vocal.mid (single track, constant tempo, GM 'Voice Oohs')."""
    import mido

    mid = mido.MidiFile(ticks_per_beat=480)
    track = mido.MidiTrack()
    mid.tracks.append(track)
    tempo = mido.bpm2tempo(bpm)
    track.append(mido.MetaMessage("set_tempo", tempo=tempo, time=0))
    track.append(mido.Message("program_change", program=53, time=0))  # Voice Oohs
    cursor = 0
    for n in notes:
        on = round(mido.second2tick(n["start"], 480, tempo))
        off = round(mido.second2tick(n["end"], 480, tempo))
        track.append(mido.Message("note_on", note=n["midi"],
                                  velocity=n.get("vel", 90), time=on - cursor))
        track.append(mido.Message("note_off", note=n["midi"], velocity=0,
                                  time=max(1, off - on)))
        cursor = max(on + 1, off)
    p = midi_path(file_hash)
    mid.save(str(p))
    return p


def ensure_midi(file_hash: str) -> Path:
    """Return vocal.mid, regenerating it from melody.json if it went missing."""
    p = midi_path(file_hash)
    if not p.exists():
        cached = load_melody(file_hash)
        write_midi(file_hash, cached.get("notes", []), _song_tempo(file_hash))
    return p


def extract(file_hash: str) -> dict:
    """Extract the lead-vocal melody for a separated source (cached)."""
    if is_extracted(file_hash):
        cached = load_melody(file_hash)
        # Recompute when stale (older method) as long as the stems are still
        # around; otherwise just return whatever we have.
        if cached.get("melody_version") == MELODY_VERSION or not separation.is_cached(file_hash):
            return cached
    if not separation.is_cached(file_hash):
        raise RuntimeError("Source is not separated yet.")
    if "vocals" not in separation.load_meta(file_hash).get("stems", []):
        raise RuntimeError("No vocals stem for this source.")

    import librosa

    y = _load_vocals_16k(file_hash)
    duration = len(y) / SR
    f0, periodicity = _run_crepe(y)
    rms_db = _frame_rms_db(y, len(f0))
    voiced = _voiced_mask(periodicity, rms_db)

    # Global tuning offset (semitones): reuse the chord analysis' estimate when we
    # have it so the piano roll and the chord overlay agree on what "in tune" is.
    from . import analysis

    if analysis.is_analyzed(file_hash):
        tuning = float(analysis.load_analysis(file_hash).get("tuning") or 0.0)
    else:
        tuning = float(librosa.estimate_tuning(y=y, sr=SR)) if voiced.any() else 0.0

    with np.errstate(divide="ignore", invalid="ignore"):
        midi_f = 69.0 + 12.0 * np.log2(np.maximum(f0, 1e-6) / 440.0) - tuning

    notes = _cleanup_notes(_segment_notes(midi_f, voiced)) if voiced.any() else []
    _velocities(notes, y)
    for n in notes:
        n.pop("_frames", None)

    result = {
        "hash": file_hash,
        "melody_version": MELODY_VERSION,
        "tuning": round(tuning, 3),
        "duration": round(duration, 3),
        "range": ({"min_midi": min(n["midi"] for n in notes),
                   "max_midi": max(n["midi"] for n in notes)} if notes else None),
        "notes": notes,
        # Fractional-MIDI f0 for the piano roll's faint contour line (null=unvoiced).
        "contour": _contour(midi_f, voiced, duration),
    }
    melody_path(file_hash).write_text(json.dumps(result), encoding="utf-8")
    write_midi(file_hash, notes, _song_tempo(file_hash))
    return result
