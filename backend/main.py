"""FastAPI app: upload -> Demucs separation -> serve stems + static player."""
from __future__ import annotations

import json
import threading
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import analysis, config, export, melody, separation, youtube
from .gpu import verify_device


class YouTubeRequest(BaseModel):
    url: str


# GPU readiness, filled in by a background thread so startup never blocks on the
# (slow) torch import + CUDA init. `ok` is None until the check finishes.
GPU_STATUS: dict = {"ok": None, "name": None, "error": None}


def _init_gpu() -> None:
    """Verify the compute device + cap CPU threads off the request path (see GPU_STATUS)."""
    try:
        name = verify_device()  # imports torch, runs a real kernel; fails loudly on bad CUDA
        import torch
        torch.set_num_threads(config.CPU_THREADS)  # don't peg every CPU core
        GPU_STATUS.update(ok=True, name=name)
        print(f"[cpu] torch threads capped at {config.CPU_THREADS} (of {os_cpu_count()} cores)")
    except Exception as e:
        GPU_STATUS.update(ok=False, error=str(e))
        print(f"[gpu] verification FAILED: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    config.ensure_dirs()
    # Kick GPU verification into the background so the window/page appears at once;
    # the first separation still fails loudly if the GPU turns out to be unusable.
    threading.Thread(target=_init_gpu, daemon=True).start()
    yield


def os_cpu_count() -> int:
    import os
    return os.cpu_count() or 0


app = FastAPI(title="Stem Separation Practice App", lifespan=lifespan)

# Allow the Chrome extension's content script (origin https://www.youtube.com) to
# reach this loopback-only personal server. No effect on the same-origin web app.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _find_upload(file_hash: str) -> Path | None:
    for ext in config.ALLOWED_EXTS:
        p = config.UPLOADS / f"{file_hash}{ext}"
        if p.exists():
            return p
    return None


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in config.ALLOWED_EXTS:
        raise HTTPException(400, f"Unsupported type {ext!r}. Allowed: {sorted(config.ALLOWED_EXTS)}")

    data = await file.read()
    file_hash = separation.compute_hash(data)
    dest = config.UPLOADS / f"{file_hash}{ext}"
    if not dest.exists():
        dest.write_bytes(data)

    return {
        "hash": file_hash,
        "filename": file.filename,
        "has_video": ext in config.VIDEO_EXTS,
        "cached": separation.is_cached(file_hash),
    }


# Pending "load this song" request from the Chrome extension. The app's web UI
# polls /api/queue/poll and loads it. Single local user, so a module global is fine.
_pending_url: str | None = None


@app.post("/api/queue")
async def queue(req: YouTubeRequest):
    global _pending_url
    try:
        youtube.extract_id(req.url)  # reject non-YouTube URLs up front
    except ValueError as e:
        raise HTTPException(400, str(e))
    _pending_url = req.url
    return {"ok": True}


@app.get("/api/queue/poll")
async def queue_poll():
    """Return the pending URL (if any) and consume it."""
    global _pending_url
    url, _pending_url = _pending_url, None
    return {"url": url}


@app.post("/api/youtube")
async def youtube_download(req: YouTubeRequest):
    try:
        return youtube.download(req.url)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except RuntimeError as e:
        raise HTTPException(400, str(e))


@app.post("/api/separate/{file_hash}")
async def separate(file_hash: str):
    src = _find_upload(file_hash)
    if src is None:
        raise HTTPException(404, "Upload not found; upload the file first.")
    has_video = src.suffix.lower() in config.VIDEO_EXTS
    try:
        meta = separation.separate(src, file_hash, src.name, has_video)
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    return meta


@app.get("/api/meta/{file_hash}")
async def meta(file_hash: str):
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    return separation.load_meta(file_hash)


@app.post("/api/analyze/{file_hash}")
async def analyze(file_hash: str):
    """Detect key + chord progression (computes once, then serves cached)."""
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    try:
        return analysis.analyze(file_hash)
    except RuntimeError as e:
        raise HTTPException(500, str(e))


@app.post("/api/melody/{file_hash}")
async def melody_extract(file_hash: str):
    """Extract the lead-vocal melody (computes once, then serves cached)."""
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    if "vocals" not in separation.load_meta(file_hash).get("stems", []):
        raise HTTPException(400, "No vocals stem for this source.")
    try:
        return melody.extract(file_hash)
    except RuntimeError as e:
        raise HTTPException(500, str(e))


@app.get("/api/melody/{file_hash}/midi")
async def melody_midi(file_hash: str):
    """Download the extracted lead vocal as a MIDI file."""
    if not melody.is_extracted(file_hash):
        raise HTTPException(404, "Melody not extracted yet (POST /api/melody first).")
    path = melody.ensure_midi(file_hash)
    name = export.zip_name(file_hash).replace(" - stems.zip", " - vocal.mid")
    return FileResponse(path, media_type="audio/midi", filename=name)


@app.post("/api/melody/{file_hash}/midi/save")
async def melody_midi_save(file_hash: str):
    """Write vocal.mid to ~/Downloads (for the desktop window, where WebView2
    blocks browser-style downloads)."""
    if not melody.is_extracted(file_hash):
        raise HTTPException(404, "Melody not extracted yet (POST /api/melody first).")
    name = export.zip_name(file_hash).replace(" - stems.zip", " - vocal.mid")
    dest = export.save_file_to_downloads(melody.ensure_midi(file_hash), name)
    return {"ok": True, "path": str(dest), "name": dest.name}


@app.get("/api/export/{file_hash}.zip")
async def export_zip(file_hash: str):
    """Stream all stems (+ analysis/melody artifacts) as one stored zip."""
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    headers = {
        "Content-Disposition": f'attachment; filename="{export.zip_name(file_hash)}"',
    }
    return StreamingResponse(export.iter_zip(file_hash),
                             media_type="application/zip", headers=headers)


@app.post("/api/export/{file_hash}/save")
async def export_save(file_hash: str):
    """Write the stems zip to ~/Downloads (for the desktop window, where
    WebView2 blocks browser-style downloads)."""
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    dest = export.save_to_downloads(file_hash)
    return {"ok": True, "path": str(dest), "name": dest.name}


def _takes_path(file_hash: str) -> Path:
    return separation.stem_dir(file_hash) / "takes.json"


def _recording_path(file_hash: str, take_id: str) -> Path:
    return separation.stem_dir(file_hash) / "takes" / f"{take_id}.webm"


def _load_takes(file_hash: str) -> list[dict]:
    p = _takes_path(file_hash)
    try:
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else []
    except Exception:
        return []


@app.get("/api/takes/{file_hash}")
async def takes_get(file_hash: str):
    """Practice-take history for the vocal page (lives + dies with the stems)."""
    return {"takes": _load_takes(file_hash)}


@app.post("/api/takes/{file_hash}")
async def takes_post(file_hash: str, take: str = Form(...), audio: UploadFile | None = File(None)):
    """Append one take summary (grade + per-phrase scores), with an optional
    recorded-audio clip of just the singer's mic (never the mixed song)."""
    if not separation.is_cached(file_hash):
        raise HTTPException(404, "Not separated yet.")
    try:
        take_data = json.loads(take)
    except Exception:
        raise HTTPException(400, "Invalid take payload.")

    take_id = uuid.uuid4().hex[:12]
    take_data["id"] = take_id
    take_data["hasRecording"] = False
    if audio is not None:
        data = await audio.read()
        if data:
            rec_path = _recording_path(file_hash, take_id)
            rec_path.parent.mkdir(parents=True, exist_ok=True)
            rec_path.write_bytes(data)
            take_data["hasRecording"] = True

    takes = _load_takes(file_hash) + [take_data]
    if len(takes) > 30:
        evicted, takes = takes[:-30], takes[-30:]
        for t in evicted:
            if t.get("hasRecording") and t.get("id"):
                _recording_path(file_hash, t["id"]).unlink(missing_ok=True)

    _takes_path(file_hash).write_text(json.dumps(takes), encoding="utf-8")
    return {"takes": takes}


@app.get("/api/takes/{file_hash}/recording/{take_id}")
async def take_recording(file_hash: str, take_id: str):
    """Stream back one take's recorded audio for in-app playback."""
    p = _recording_path(file_hash, take_id)
    if not p.exists():
        raise HTTPException(404, "Recording not found.")
    return FileResponse(p, media_type="audio/webm")


@app.delete("/api/takes/{file_hash}/{take_id}")
async def take_delete(file_hash: str, take_id: str):
    """Delete one take (history entry + its recording, if any)."""
    takes = _load_takes(file_hash)
    remaining = [t for t in takes if t.get("id") != take_id]
    if len(remaining) != len(takes):
        _takes_path(file_hash).write_text(json.dumps(remaining), encoding="utf-8")
    _recording_path(file_hash, take_id).unlink(missing_ok=True)
    return {"takes": remaining}




@app.get("/stems/{file_hash}/{stem}.wav")
async def stem_file(file_hash: str, stem: str):
    if stem not in config.STEM_ORDER:
        raise HTTPException(404, "Unknown stem.")
    path = separation.stem_dir(file_hash) / f"{stem}.wav"
    if not path.exists():
        raise HTTPException(404, "Stem not found.")
    return FileResponse(path, media_type="audio/wav")


@app.get("/media/{file_hash}")
async def media(file_hash: str):
    src = _find_upload(file_hash)
    if src is None:
        raise HTTPException(404, "Media not found.")
    media_type = "video/mp4" if src.suffix.lower() == ".mp4" else "audio/mpeg"
    return FileResponse(src, media_type=media_type)


def _discard_hash(file_hash: str) -> list[str]:
    """Delete a source's downloaded media, title, and stems. Idempotent."""
    deleted: list[str] = []
    src = _find_upload(file_hash)
    if src is not None:
        src.unlink(missing_ok=True)
        deleted.append(src.name)
    title = config.UPLOADS / f"{file_hash}.title"
    if title.exists():
        title.unlink(missing_ok=True)
        deleted.append(title.name)
    if separation.purge_stems(file_hash):
        deleted.append(f"stems/{file_hash}")
    return deleted


def _dir_size_bytes(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


@app.post("/api/discard/{file_hash}")
async def discard(file_hash: str):
    deleted = _discard_hash(file_hash)
    # OneDrive/AV can lock files; report whether anything survived so the UI can say so.
    remaining = separation.stem_dir(file_hash).exists() or _find_upload(file_hash) is not None
    return {"ok": not remaining, "deleted": deleted, "remaining": remaining}


@app.get("/api/storage")
async def storage():
    """List cached items (separated stem sets) and total size on disk."""
    items = []
    total = 0
    if config.STEMS.exists():
        for d in sorted(config.STEMS.iterdir()):
            if not d.is_dir():
                continue
            h = d.name
            size = _dir_size_bytes(d)
            src = _find_upload(h)
            if src is not None:
                size += src.stat().st_size
            meta = separation.load_meta(h) if separation.is_cached(h) else {}
            title_file = config.UPLOADS / f"{h}.title"
            if title_file.exists():
                title = title_file.read_text(encoding="utf-8")  # YouTube video title
            else:
                title = meta.get("filename", h)                 # uploaded filename
            items.append({
                "hash": h,
                "title": title,
                "has_video": meta.get("has_video", False),
                "size_mb": round(size / (1024 * 1024), 1),
            })
            total += size
    return {"items": items, "total_mb": round(total / (1024 * 1024), 1)}


@app.post("/api/storage/clear")
async def storage_clear():
    """Discard every cached item."""
    cleared = 0
    if config.STEMS.exists():
        for d in [p for p in config.STEMS.iterdir() if p.is_dir()]:
            _discard_hash(d.name)
            cleared += 1
    # Sweep any orphaned uploads (e.g. interrupted .part downloads or kept media).
    if config.UPLOADS.exists():
        for f in config.UPLOADS.iterdir():
            if f.is_file():
                f.unlink(missing_ok=True)
    # Remove any now-empty stem dirs left behind by a locked rmtree.
    remaining = 0
    if config.STEMS.exists():
        for d in [p for p in config.STEMS.iterdir() if p.is_dir()]:
            if separation.purge_stems(d.name):
                continue
            remaining += 1
    return {"ok": remaining == 0, "cleared": cleared, "remaining": remaining}


@app.get("/healthz")
async def healthz():
    return JSONResponse({"ok": True, "gpu": GPU_STATUS})


# Brand assets (icon) used by the web UI.
_ASSETS = config.ROOT / "assets"
if _ASSETS.is_dir():
    app.mount("/assets", StaticFiles(directory=str(_ASSETS)), name="assets")

# Static player at root. (Mounted last so /api routes take precedence.)
app.mount("/", StaticFiles(directory=str(config.STATIC), html=True), name="static")
