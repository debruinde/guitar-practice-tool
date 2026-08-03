"""Desktop launcher: open a native window and run the backend inside it.

Double-click the desktop icon (which runs this with pythonw) -> a window opens and
the FastAPI backend starts on 127.0.0.1:8000. Close the window -> the backend stops.
The Chrome extension talks to the same 127.0.0.1:8000 while the window is open.
"""
from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HOST = "127.0.0.1"
PORT = 8000
URL = f"http://{HOST}:{PORT}"
ROOT = Path(__file__).resolve().parent
ICON = ROOT / "assets" / "icon.ico"  # Windows window icon must be .ico, not .png
IS_MAC = sys.platform == "darwin"


def _as_applescript_str(s: str) -> str:
    """Build a safe AppleScript string literal (escape \\ and ", join lines with `return`)."""
    parts = s.replace("\\", "\\\\").replace('"', '\\"').split("\n")
    return " & return & ".join(f'"{p}"' for p in parts)


def _healthz() -> dict | None:
    try:
        with urllib.request.urlopen(f"{URL}/healthz", timeout=1) as r:
            if r.status != 200:
                return None
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def _server_alive() -> bool:
    return _healthz() is not None


def _clear_stems() -> None:
    """Delete all cached stems/uploads via the running backend. Best-effort."""
    try:
        req = urllib.request.Request(f"{URL}/api/storage/clear", method="POST")
        urllib.request.urlopen(req, timeout=15).read()
    except Exception:
        pass


def _watch_gpu() -> None:
    """Surface a background GPU-verification failure without blocking the window."""
    for _ in range(240):  # ~60s: covers the one-time cold torch/CUDA init
        h = _healthz()
        gpu = h.get("gpu") if isinstance(h, dict) else None
        if isinstance(gpu, dict) and gpu.get("ok") is not None:
            if gpu.get("ok") is False:
                _error_box("GPU not usable — separation will fail:\n\n" + (gpu.get("error") or "unknown error"))
            return
        time.sleep(0.25)


def _icon_is_valid(path: Path) -> bool:
    """True only if the file loads as a Windows .NET icon (so it can't crash pywebview)."""
    try:
        import clr  # provided by pythonnet (a pywebview dependency)
        clr.AddReference("System.Drawing")
        from System.Drawing import Icon
        Icon(str(path)).Dispose()
        return True
    except Exception:
        return False


def _error_box(message: str) -> None:
    """Show a native message box (we run windowless, so there's no console)."""
    if IS_MAC:
        try:
            script = (
                'display alert "Stem Practice — startup error" message '
                + _as_applescript_str(message)
            )
            subprocess.run(["osascript", "-e", script], check=False)
        except Exception:
            pass
        return
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(0, message, "Stem Practice — startup error", 0x10)
    except Exception:
        pass


def main() -> None:
    import webview

    server = None

    # Reuse an already-running backend (e.g. serve.bat) instead of double-binding.
    if not _server_alive():
        import uvicorn

        # Start serving immediately; the backend no longer imports torch or verifies
        # CUDA at import time, so this binds in ~1s. GPU verification runs in the
        # background (see backend.main.lifespan / _watch_gpu below).
        config = uvicorn.Config("backend.main:app", host=HOST, port=PORT, log_level="warning")
        server = uvicorn.Server(config)
        threading.Thread(target=server.run, daemon=True).start()

        for _ in range(200):  # ~20s max (comes up far faster now)
            if _server_alive():
                break
            time.sleep(0.1)
        else:
            _error_box("Backend did not start in time.")
            if server:
                server.should_exit = True
            return

    # Watch for a background GPU-verification failure and warn (non-blocking).
    threading.Thread(target=_watch_gpu, daemon=True).start()

    # Give Windows a stable app identity so the taskbar shows our icon, not pythonw's.
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("StemPractice.App")
    except Exception:
        pass

    window = webview.create_window(
        "Stem Practice", URL,
        width=1180, height=820, min_size=(900, 640),
        background_color="#101218",  # no white flash while the page loads
    )

    # On close, ask whether to keep the separated stems. Choosing to delete wipes the
    # cache so nothing lingers on disk between sessions. Returning None lets the close proceed.
    def _on_closing(*_args, **_kwargs):
        if IS_MAC:
            script = (
                "display dialog "
                + _as_applescript_str(
                    "Keep your separated stems for next time?\n\n"
                    "Keep — keep them cached on disk.\n"
                    "Delete — delete all cached stems now."
                )
                + ' with title "Stem Practice — closing" with icon note '
                'buttons {"Delete", "Keep"} default button "Keep"'
            )
            try:
                res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
                if res.returncode == 0 and "Delete" in res.stdout:
                    _clear_stems()
            except Exception:
                pass
            return  # allow the window to close

        MB_YESNO, MB_ICONQUESTION = 0x04, 0x20
        IDNO = 7
        try:
            import ctypes
            res = ctypes.windll.user32.MessageBoxW(
                0,
                "Keep your separated stems for next time?\n\n"
                "Yes — keep them cached on disk.\n"
                "No — delete all cached stems now.",
                "Stem Practice — closing",
                MB_YESNO | MB_ICONQUESTION,
            )
            if res == IDNO:
                _clear_stems()
        except Exception:
            pass
        # return None -> allow the window to close

    try:
        window.events.closing += _on_closing
    except Exception:
        pass

    # Only pass the icon if it actually loads as a Windows icon — a bad icon throws
    # on pywebview's .NET GUI thread and would crash the whole app (window + backend).
    start_kwargs = {}
    if ICON.exists() and _icon_is_valid(ICON):
        start_kwargs["icon"] = str(ICON)
    try:
        webview.start(**start_kwargs)  # blocks until the window is closed
    except TypeError:
        webview.start()  # older pywebview without icon= support

    # Window closed -> stop the backend we started.
    if server is not None:
        server.should_exit = True


if __name__ == "__main__":
    main()
