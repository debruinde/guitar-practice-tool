#!/usr/bin/env bash
# Setup for the Stem Separation Practice App on macOS (Apple Silicon).
# Run once from the project root:  bash setup.sh
#
# Installs ffmpeg + Deno (Homebrew), creates a venv, and installs PyTorch (with
# Apple Metal/MPS support from the default wheels), Demucs, FastAPI, and the
# pywebview Cocoa backend. The Windows setup lives in setup.ps1 — this is its
# macOS counterpart; the app code itself is shared and cross-platform.
set -euo pipefail

cd "$(dirname "$0")"

echo "==> Checking for Homebrew..."
if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew is required but not installed."
  echo "Install it from https://brew.sh then re-run this script:"
  echo '  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  exit 1
fi

echo "==> Installing ffmpeg, Deno, and Python 3.12 via Homebrew..."
# Deno is a JavaScript runtime yt-dlp uses to solve YouTube's player challenge
# (without it, YouTube can return "No video formats found"). brew install is
# idempotent — already-installed formulae are left as-is.
brew install ffmpeg deno python@3.12

# Resolve the Homebrew Python 3.12 interpreter (fall back to whatever python3 exists).
PY="$(brew --prefix python@3.12 2>/dev/null)/bin/python3.12"
if [ ! -x "$PY" ]; then PY="$(command -v python3.12 || command -v python3)"; fi
echo "==> Using Python: $PY"

echo "==> Creating virtual environment (.venv)..."
"$PY" -m venv .venv
VPY=".venv/bin/python"

echo "==> Upgrading pip..."
"$VPY" -m pip install --upgrade pip

# On Apple Silicon the DEFAULT PyPI torch wheels already include Metal/MPS support —
# do NOT use the CUDA (cu128) index that setup.ps1 uses for the Windows RTX 5080.
echo "==> Installing PyTorch (with Apple MPS support)..."
"$VPY" -m pip install torch torchaudio

echo "==> Installing app dependencies (FastAPI, Demucs, torchcrepe, ...)..."
"$VPY" -m pip install -r requirements.txt

# yt-dlp must track YouTube closely; use the nightly channel so downloads keep working.
echo "==> Installing yt-dlp (nightly) for current YouTube compatibility..."
"$VPY" -m pip install -U --pre "yt-dlp[default]"

# pywebview uses the Cocoa/WKWebView backend on macOS, which needs these pyobjc
# bindings. (They're macOS-only, so they live here rather than in requirements.txt.)
echo "==> Installing the pywebview macOS (Cocoa) backend..."
"$VPY" -m pip install pyobjc-core pyobjc-framework-Cocoa pyobjc-framework-WebKit

echo "==> Verifying PyTorch device..."
"$VPY" -c "import torch; print('MPS available:', torch.backends.mps.is_available(), '| torch', torch.__version__)"

# Make the double-click launcher executable (git on Windows may not set the bit).
chmod +x run.command 2>/dev/null || true

echo ""
echo "Done. Launch the app by double-clicking run.command in Finder,"
echo "or from a terminal:"
echo "    .venv/bin/python app.py"
