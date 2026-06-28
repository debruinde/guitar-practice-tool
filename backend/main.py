"""FastAPI app: upload -> Demucs separation -> serve stems + static player."""
from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import analysis, config, llm, separation, youtube
from .gpu import verify_cuda


class YouTubeRequest(BaseModel):
    url: str


class AskRequest(BaseModel):
    prompt: str
    history: list[dict] = []
    context: dict | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    config.ensure_dirs()
    verify_cuda()  # fail loudly if the GPU isn't usable
    import torch
    torch.set_num_threads(config.CPU_THREADS)  # don't peg every CPU core
    print(f"[cpu] torch threads capped at {config.CPU_THREADS} (of {os_cpu_count()} cores)")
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


@app.get("/api/llm/health")
async def llm_health():
    """Whether the local Ollama server is reachable, and its installed models."""
    try:
        return {"ok": True, "models": llm.list_models()}
    except RuntimeError as e:
        return {"ok": False, "error": str(e), "models": []}


@app.post("/api/ask")
async def ask(req: AskRequest):
    prompt = (req.prompt or "").strip()
    if not prompt:
        raise HTTPException(400, "Empty prompt.")
    try:
        return {"answer": llm.ask(prompt, req.history, req.context)}
    except RuntimeError as e:
        raise HTTPException(502, str(e))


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
    return {"ok": True, "deleted": _discard_hash(file_hash)}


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
    return {"ok": True, "cleared": cleared}


@app.get("/healthz")
async def healthz():
    return JSONResponse({"ok": True})


# Brand assets (icon) used by the web UI.
_ASSETS = config.ROOT / "assets"
if _ASSETS.is_dir():
    app.mount("/assets", StaticFiles(directory=str(_ASSETS)), name="assets")

# Static player at root. (Mounted last so /api routes take precedence.)
app.mount("/", StaticFiles(directory=str(config.STATIC), html=True), name="static")
