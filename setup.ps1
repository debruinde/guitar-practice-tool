# Setup for the Stem Separation Practice App (Phase 1)
# Run once from the project root:  powershell -ExecutionPolicy Bypass -File .\setup.ps1
#
# Installs Python 3.12 + ffmpeg (winget), creates a venv, and installs the
# Blackwell-compatible PyTorch (cu128) plus Demucs and FastAPI.

$ErrorActionPreference = "Stop"

Write-Host "==> Installing Python 3.12 and ffmpeg via winget..."
winget install --id Python.Python.3.12 --silent --accept-source-agreements --accept-package-agreements --scope user
winget install --id Gyan.FFmpeg --silent --accept-source-agreements --accept-package-agreements

# Resolve the Python 3.12 executable installed above.
$py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"
if (-not (Test-Path $py)) { $py = (Get-Command python).Source }

Write-Host "==> Creating virtual environment (.venv)..."
& $py -m venv .venv
$vpy = ".\.venv\Scripts\python.exe"

Write-Host "==> Upgrading pip..."
& $vpy -m pip install --upgrade pip

# IMPORTANT: torch must come from the cu128 index. The RTX 5080 is Blackwell
# (sm_120) and the default wheels will NOT use the GPU.
Write-Host "==> Installing PyTorch (cu128) — large download (~2.7GB)..."
& $vpy -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128

Write-Host "==> Installing app dependencies (FastAPI, Demucs)..."
& $vpy -m pip install -r requirements.txt

Write-Host "==> Verifying GPU..."
& $vpy -c "import torch; print('CUDA available:', torch.cuda.is_available(), '| cuda', torch.version.cuda, '|', torch.cuda.get_device_name(0))"

Write-Host ""
Write-Host "Done. Start the app with:"
Write-Host "    .\.venv\Scripts\python.exe -m uvicorn backend.main:app --reload"
Write-Host "Then open http://127.0.0.1:8000"
