"""Loud compute-device verification.

Two supported accelerators:
- NVIDIA CUDA (the Windows RTX 5080, Blackwell / sm_120) — only works with PyTorch
  cu128 wheels. A CPU-only or older-CUDA torch either reports cuda unavailable or
  blows up at the first kernel launch, so on Windows/Linux we fail loudly.
- Apple Metal / MPS (the Mac mini M4) — shipped in the default macOS torch wheels.
  If MPS is somehow unusable we fall back to CPU rather than failing, since an
  Apple CPU still runs Demucs fine (just slower).

The device itself is chosen in config.device(); this module confirms it actually
works and returns a human-readable name for the header pill.
"""
from __future__ import annotations

import sys

from . import config

_CU128_HINT = (
    "Install the CUDA 12.8 build of PyTorch:\n"
    "    pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128\n"
    "This machine's RTX 5080 (Blackwell, sm_120) requires the cu128 wheels; the "
    "default CPU/older-CUDA wheel will not work."
)


def _run_test_op(device: str) -> None:
    """Force a real kernel launch to catch backends that report available but crash."""
    import torch

    a = torch.randn(64, 64, device=device)
    b = (a @ a).sum().item()
    assert b == b  # ran to completion (the value is incidental)


def verify_device() -> str:
    """Assert the chosen compute device works and return its name.

    Raises RuntimeError only in the cases where the user clearly has the wrong
    setup (CUDA expected but broken, or no accelerator on a non-Mac machine).
    """
    try:
        import torch
    except Exception as e:  # pragma: no cover - import failure
        raise RuntimeError(f"PyTorch is not installed. {_CU128_HINT}") from e

    dev = config.device()

    if dev == "cuda":
        if not torch.cuda.is_available():
            raise RuntimeError(
                "torch.cuda.is_available() is False — GPU not usable.\n"
                f"torch={torch.__version__}, torch.version.cuda={torch.version.cuda}\n"
                f"{_CU128_HINT}"
            )
        name = torch.cuda.get_device_name(0)
        try:
            _run_test_op("cuda")
        except Exception as e:
            raise RuntimeError(
                f"CUDA is reported available on {name!r} but a test op failed — likely a "
                f"PyTorch build without sm_120 support.\n{_CU128_HINT}\nOriginal error: {e}"
            ) from e
        print(f"[gpu] CUDA OK: {name} | torch {torch.__version__} | cuda {torch.version.cuda}")
        return name

    if dev == "mps":
        try:
            _run_test_op("mps")
        except Exception as e:
            # Metal reported available but couldn't run our op — fall back to CPU
            # rather than failing (config caches "cpu" so the rest of the app agrees).
            config._DEVICE = "cpu"
            print(f"[gpu] MPS test op failed ({e}); falling back to CPU.")
            return "CPU (MPS unavailable)"
        name = "Apple Silicon GPU (Metal / MPS)"
        print(f"[gpu] MPS OK: {name} | torch {torch.__version__}")
        return name

    # dev == "cpu"
    if sys.platform == "darwin":
        name = "CPU (no Metal GPU found)"
        print(f"[gpu] {name} | torch {torch.__version__}")
        return name

    # Windows/Linux with no CUDA is the classic "wrong wheel" situation — fail loudly.
    raise RuntimeError(
        "No CUDA GPU available — running on CPU is not supported on this machine.\n"
        f"torch={torch.__version__}, torch.version.cuda={torch.version.cuda}\n"
        f"{_CU128_HINT}"
    )
