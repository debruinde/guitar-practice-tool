"""Desktop launcher: open a native window and run the backend inside it.

Double-click the desktop icon (which runs this with pythonw) -> a window opens and
the FastAPI backend starts on 127.0.0.1:8000. Close the window -> the backend stops.
The Chrome extension talks to the same 127.0.0.1:8000 while the window is open.
"""
from __future__ import annotations

import threading
import time
import urllib.request

HOST = "127.0.0.1"
PORT = 8000
URL = f"http://{HOST}:{PORT}"


def _server_alive() -> bool:
    try:
        with urllib.request.urlopen(f"{URL}/healthz", timeout=1) as r:
            return r.status == 200
    except Exception:
        return False


def _error_box(message: str) -> None:
    """Show a native message box (we run under pythonw, so there's no console)."""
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

        try:
            from backend.gpu import verify_cuda  # fail fast with a clear dialog
            verify_cuda()
        except Exception as e:
            _error_box(str(e))
            return

        config = uvicorn.Config("backend.main:app", host=HOST, port=PORT, log_level="warning")
        server = uvicorn.Server(config)
        threading.Thread(target=server.run, daemon=True).start()

        # Wait for the server to come up.
        for _ in range(120):  # ~30s max
            if _server_alive():
                break
            time.sleep(0.25)
        else:
            _error_box("Backend did not start within 30 seconds.")
            if server:
                server.should_exit = True
            return

    webview.create_window("Stem Practice", URL, width=1180, height=820, min_size=(900, 640))
    webview.start()  # blocks until the window is closed

    # Window closed -> stop the backend we started.
    if server is not None:
        server.should_exit = True


if __name__ == "__main__":
    main()
