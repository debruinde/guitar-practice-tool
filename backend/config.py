"""Central configuration: paths, model, device, allowed inputs."""
from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

# On Apple Silicon (MPS) some ops aren't implemented in Metal yet; this makes torch
# fall back to CPU for just those ops instead of raising. Set before torch imports.
# No-op on Windows/CUDA. (setdefault so an explicit env value still wins.)
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

# Project root = parent of the backend/ package.
ROOT = Path(__file__).resolve().parent.parent

STORAGE = ROOT / "storage"
UPLOADS = STORAGE / "uploads"
STEMS = STORAGE / "stems"
STATIC = ROOT / "static"

# Demucs model. htdemucs_6s -> 6 stems incl. guitar + piano.
MODEL = "htdemucs_6s"

# Compute device, resolved lazily on first use (see device()). We support NVIDIA
# CUDA (the Windows RTX 5080), Apple Metal/MPS (the Mac mini M4), and a CPU fallback.
_DEVICE: str | None = None


def device() -> str:
    """Best available torch device: 'cuda' -> 'mps' -> 'cpu', cached.

    Resolved lazily (imports torch only when first called) so the web UI still
    starts in ~1s — torch import + backend init is the slow part and isn't needed
    until the first separation. An optional STEM_DEVICE env var forces a choice
    (e.g. STEM_DEVICE=cpu) for troubleshooting.
    """
    global _DEVICE
    if _DEVICE is None:
        forced = os.environ.get("STEM_DEVICE")
        if forced:
            _DEVICE = forced
        else:
            import torch

            if torch.cuda.is_available():
                _DEVICE = "cuda"
            elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                _DEVICE = "mps"
            else:
                _DEVICE = "cpu"
    return _DEVICE

# Test-time augmentation: averages predictions over N random shifts for cleaner
# separation (fewer artifacts), at ~N x the compute. Fast on the RTX 5080.
SHIFTS = 2

# Cap CPU usage so separation never pegs the whole machine. The heavy work is on
# the GPU; PyTorch otherwise grabs every core for the surrounding CPU ops. We leave
# most cores free for the system (about a quarter of them, min 2).
CPU_THREADS = max(2, (os.cpu_count() or 4) // 4)

# Stems produced by htdemucs_6s, in a sensible mixer order.
STEM_ORDER = ["vocals", "guitar", "piano", "bass", "drums", "other"]

# Accepted upload types.
AUDIO_EXTS = {".wav", ".mp3"}
VIDEO_EXTS = {".mp4"}
ALLOWED_EXTS = AUDIO_EXTS | VIDEO_EXTS

# Use the venv's python (kept for any tooling that needs the interpreter path).
PYTHON = sys.executable

# Sample rate / channels we decode everything to (matches htdemucs).
SAMPLE_RATE = 44100
CHANNELS = 2

# YouTube auth. YouTube increasingly requires a signed-in session ("confirm you're
# not a bot"). Export your youtube.com cookies to this file (see README) and yt-dlp
# will use it — this works while Chrome stays open (a static file, no DB lock).
# Optionally, set YT_COOKIES_BROWSER to read cookies from a *closed* browser instead.
YT_COOKIE_FILE = ROOT / "youtube_cookies.txt"
YT_COOKIES_BROWSER: str | None = None  # e.g. "edge", "firefox", "chrome"


# Homebrew puts CLI tools here on macOS (Apple Silicon uses /opt/homebrew; older
# Intel installs use /usr/local). We probe these because a GUI-launched app (a
# double-clicked .command / bundled app) can inherit a minimal PATH without them.
_BREW_BINS = ("/opt/homebrew/bin", "/usr/local/bin")


def find_ffmpeg() -> str:
    """Locate ffmpeg. Prefer PATH; then platform-specific install locations."""
    on_path = shutil.which("ffmpeg")
    if on_path:
        return on_path

    if sys.platform == "darwin":
        for d in _BREW_BINS:
            exe = Path(d) / "ffmpeg"
            if exe.exists():
                return str(exe)
        raise RuntimeError("ffmpeg not found. Install it with: brew install ffmpeg")

    base = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WinGet" / "Packages"
    if base.is_dir():
        for exe in base.glob("Gyan.FFmpeg*/**/bin/ffmpeg.exe"):
            return str(exe)
    raise RuntimeError(
        "ffmpeg not found. Install it with: winget install --id Gyan.FFmpeg"
    )


def find_deno() -> str | None:
    """Locate the Deno JS runtime (yt-dlp needs it to solve YouTube's JS challenge)."""
    on_path = shutil.which("deno")
    if on_path:
        return on_path

    if sys.platform == "darwin":
        for d in _BREW_BINS:
            exe = Path(d) / "deno"
            if exe.exists():
                return str(exe)
        p = Path.home() / ".deno" / "bin" / "deno"
        return str(p) if p.exists() else None

    base = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WinGet" / "Packages"
    if base.is_dir():
        for exe in base.glob("DenoLand.Deno*/**/deno.exe"):
            return str(exe)
    p = Path(os.environ.get("USERPROFILE", "")) / ".deno" / "bin" / "deno.exe"
    return str(p) if p.exists() else None


def ensure_jsruntime_on_path() -> None:
    """Make sure Deno is on PATH so yt-dlp can find it (handles un-refreshed PATH)."""
    deno = find_deno()
    if deno:
        d = str(Path(deno).parent)
        if d not in os.environ.get("PATH", ""):
            os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")


def ensure_dirs() -> None:
    for d in (STORAGE, UPLOADS, STEMS):
        d.mkdir(parents=True, exist_ok=True)
