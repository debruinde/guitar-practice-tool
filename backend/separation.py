"""Demucs separation with on-disk caching keyed by file SHA-256.

Audio I/O is kept self-contained: we decode any input (wav/mp3/mp4) to PCM with
ffmpeg and load it via soundfile, then drive Demucs through its Python API. This
avoids torchaudio 2.11's torchcodec/ffmpeg-shared-lib dependency, which is awkward
to satisfy on Windows.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import wave
from functools import lru_cache
from pathlib import Path

import numpy as np
import soundfile as sf

from . import config

# NOTE: torch is imported lazily (inside _decode/separate) so the web UI can start
# serving immediately — importing torch + initializing CUDA is the slowest part of
# startup, and it isn't needed until the first separation actually runs.


def compute_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def stem_dir(file_hash: str) -> Path:
    return config.STEMS / file_hash


def meta_path(file_hash: str) -> Path:
    return stem_dir(file_hash) / "meta.json"


def is_cached(file_hash: str) -> bool:
    """True when meta and every stem WAV the model produces already exist."""
    if not meta_path(file_hash).exists():
        return False
    try:
        meta = load_meta(file_hash)
    except Exception:
        return False
    d = stem_dir(file_hash)
    return all((d / f"{name}.wav").exists() for name in meta.get("stems", []))


def load_meta(file_hash: str) -> dict:
    return json.loads(meta_path(file_hash).read_text(encoding="utf-8"))


def purge_stems(file_hash: str) -> bool:
    """Delete the stem directory for a hash, robustly. Returns True if removed.

    Windows (esp. under OneDrive/AV) can briefly lock files, so we clear the
    read-only bit on failure and retry a few times before giving up.
    """
    d = stem_dir(file_hash)
    if not d.exists():
        return False

    def _on_error(func, path, _exc):
        import os
        import stat
        try:
            os.chmod(path, stat.S_IWRITE)
            func(path)
        except Exception:
            pass

    import time
    for _ in range(5):
        shutil.rmtree(d, onerror=_on_error)
        if not d.exists():
            return True
        time.sleep(0.2)
    return not d.exists()


def _wav_duration_seconds(path: Path) -> float:
    with wave.open(str(path), "rb") as w:
        frames, rate = w.getnframes(), w.getframerate()
    return round(frames / float(rate), 3) if rate else 0.0


@lru_cache(maxsize=1)
def _get_model():
    """Load and cache the Demucs model on the GPU."""
    from demucs.pretrained import get_model

    model = get_model(config.MODEL)
    model.to(config.device())
    model.eval()
    return model


def _decode(input_path: Path) -> "torch.Tensor":
    """Decode any supported input to a float32 tensor [channels, samples] @ 44.1k stereo."""
    import torch

    ffmpeg = config.find_ffmpeg()
    cmd = [
        ffmpeg, "-nostdin", "-loglevel", "error",
        "-threads", str(config.CPU_THREADS),
        "-i", str(input_path),
        "-ac", str(config.CHANNELS), "-ar", str(config.SAMPLE_RATE),
        "-f", "f32le", "-acodec", "pcm_f32le", "-",
    ]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg decode failed:\n{proc.stderr.decode(errors='replace')[-2000:]}")
    arr = np.frombuffer(proc.stdout, dtype=np.float32)
    if arr.size == 0:
        raise RuntimeError("ffmpeg produced no audio (empty or unreadable input).")
    arr = arr.reshape(-1, config.CHANNELS).T  # -> [channels, samples]
    return torch.from_numpy(np.ascontiguousarray(arr))


def separate(input_path: Path, file_hash: str, original_name: str, has_video: bool) -> dict:
    """Run Demucs (or reuse cache) and return meta. Stems land flat in stem_dir."""
    if is_cached(file_hash):
        return load_meta(file_hash)

    out_dir = stem_dir(file_hash)
    out_dir.mkdir(parents=True, exist_ok=True)

    import torch
    from demucs.apply import apply_model

    wav = _decode(input_path)

    # Demucs-style per-track normalization (mean/std over channels), restored after.
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std()
    wav_n = (wav - mean) / (std + 1e-8)

    model = _get_model()
    with torch.no_grad():
        sources = apply_model(
            model, wav_n[None], device=config.device(), shifts=config.SHIFTS, progress=False
        )[0]
    sources = sources * std + mean  # [n_sources, channels, samples]
    sources = sources.cpu().numpy()

    # Write each stem; order the meta list by our preferred display order.
    by_name = {name: sources[i] for i, name in enumerate(model.sources)}
    stems: list[str] = []
    for name in config.STEM_ORDER:
        if name not in by_name:
            continue
        data = np.clip(by_name[name].T, -1.0, 1.0)  # soundfile wants [samples, channels]
        sf.write(str(out_dir / f"{name}.wav"), data, config.SAMPLE_RATE, subtype="PCM_16")
        stems.append(name)

    if not stems:
        raise RuntimeError("Demucs produced no stems.")

    meta = {
        "hash": file_hash,
        "filename": original_name,
        "has_video": has_video,
        "model": config.MODEL,
        "stems": stems,
        "duration": _wav_duration_seconds(out_dir / f"{stems[0]}.wav"),
    }
    meta_path(file_hash).write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta
