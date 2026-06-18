"""Loud GPU verification.

The RTX 5080 is Blackwell (sm_120) and only works with PyTorch cu128 wheels.
A CPU-only or older-CUDA torch will either report cuda unavailable or blow up at
the first kernel launch. We check both, early, and fail with a clear message.
"""
from __future__ import annotations


_CU128_HINT = (
    "Install the CUDA 12.8 build of PyTorch:\n"
    "    pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128\n"
    "This machine's RTX 5080 (Blackwell, sm_120) requires the cu128 wheels; the "
    "default CPU/older-CUDA wheel will not work."
)


def verify_cuda() -> str:
    """Assert a usable CUDA GPU and return its name. Raises RuntimeError otherwise."""
    try:
        import torch
    except Exception as e:  # pragma: no cover - import failure
        raise RuntimeError(f"PyTorch is not installed. {_CU128_HINT}") from e

    if not torch.cuda.is_available():
        raise RuntimeError(
            "torch.cuda.is_available() is False — GPU not usable.\n"
            f"torch={torch.__version__}, torch.version.cuda={torch.version.cuda}\n"
            f"{_CU128_HINT}"
        )

    name = torch.cuda.get_device_name(0)
    # Force a real kernel launch to catch sm_120-incompatible builds that report
    # cuda available but crash on first use.
    try:
        a = torch.randn(64, 64, device="cuda")
        b = (a @ a).sum().item()
        assert b == b  # not NaN check is incidental; the point is the op ran
    except Exception as e:
        raise RuntimeError(
            f"CUDA is reported available on {name!r} but a test op failed — likely a "
            f"PyTorch build without sm_120 support.\n{_CU128_HINT}\nOriginal error: {e}"
        ) from e

    print(f"[gpu] CUDA OK: {name} | torch {torch.__version__} | cuda {torch.version.cuda}")
    return name
