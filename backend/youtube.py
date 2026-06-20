"""Download a YouTube video locally so it can be separated + played back muted.

We download the actual video file (capped at 1080p, preferring H.264 mp4 for native
<video> playback) and then treat it exactly like an uploaded .mp4 — the rest of the
pipeline (separation, stem serving, muted synced video) is unchanged from Phase 1.
"""
from __future__ import annotations

import re
from pathlib import Path

from . import config

# Matches the 11-char video id from the common YouTube URL shapes.
_ID_RE = re.compile(
    r"(?:youtu\.be/|youtube\.com/(?:watch\?(?:.*&)?v=|embed/|shorts/|live/|v/))"
    r"([A-Za-z0-9_-]{11})"
)
_BARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")

# Prefer <=1080p H.264 + AAC (most compatible), then fall back to any best video+audio
# (VP9/Opus etc. — WebView2/Chromium plays those too). The final `bv*+ba/b*` always
# matches, since modern YouTube often has no single muxed ("best") format.
_FORMAT = (
    "bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]"
    "/bv*[height<=1080]+ba"
    "/b*[height<=1080]"
    "/bv*+ba/b*"
)


def extract_id(url: str) -> str:
    """Return the canonical 11-char video id, or raise ValueError."""
    url = (url or "").strip()
    if _BARE_ID_RE.match(url):
        return url
    m = _ID_RE.search(url)
    if not m:
        raise ValueError("Could not find a YouTube video id in that URL.")
    return m.group(1)


def _cookiefile_ready() -> bool:
    """True if the cookie file exists and looks like a non-empty Netscape cookies.txt."""
    p = config.YT_COOKIE_FILE
    try:
        if not p.exists() or p.stat().st_size == 0:
            return False
        head = p.read_text(encoding="utf-8", errors="replace")
        return "\t" in head or head.lstrip().startswith(("# Netscape", "# HTTP Cookie"))
    except Exception:
        return False


def _friendly_error(exc: Exception) -> str:
    msg = str(exc).lower()
    if ("sign in to confirm you" in msg or "not a bot" in msg
            or "could not copy chrome cookie" in msg or "does not look like a netscape" in msg):
        if not _cookiefile_ready():
            return ("YouTube needs a signed-in session. Your youtube_cookies.txt is empty or invalid - "
                    "export your youtube.com cookies into it in Netscape format (see README).")
        return ("YouTube rejected the saved cookies — they may have expired. Re-export your "
                "youtube.com cookies to youtube_cookies.txt (see README).")
    if "private" in msg:
        return "This video is private."
    if "age" in msg and "confirm" in msg or "sign in to confirm your age" in msg:
        return "This video is age-restricted; export your YouTube cookies (see README)."
    if "not available in your country" in msg or "geo" in msg:
        return "This video isn't available in your region."
    if "unavailable" in msg or "removed" in msg or "does not exist" in msg:
        return "This video is unavailable or has been removed."
    return f"Download failed: {exc}"


def download(url: str) -> dict:
    """Download (or reuse cached) the video. Returns upload-style meta dict."""
    video_id = extract_id(url)
    config.ensure_dirs()
    dest = config.UPLOADS / f"{video_id}.mp4"

    if dest.exists():
        title = _cached_title(video_id) or video_id
        return {"hash": video_id, "filename": title, "has_video": True, "cached": True}

    import yt_dlp

    config.ensure_jsruntime_on_path()  # Deno must be findable for YouTube's JS challenge
    opts = {
        "format": _FORMAT,
        "merge_output_format": "mp4",
        "ffmpeg_location": config.find_ffmpeg(),
        "outtmpl": str(config.UPLOADS / f"{video_id}.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "nocheckcertificate": True,
    }
    # Authenticate with YouTube if cookies are available (handles the bot check).
    if _cookiefile_ready():
        opts["cookiefile"] = str(config.YT_COOKIE_FILE)
    elif config.YT_COOKIES_BROWSER:
        opts["cookiesfrombrowser"] = (config.YT_COOKIES_BROWSER,)
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as e:  # yt_dlp.utils.DownloadError / ExtractorError, etc.
        raise RuntimeError(_friendly_error(e)) from e

    if not dest.exists():
        raise RuntimeError("Download finished but no mp4 was produced.")

    title = (info or {}).get("title", video_id)
    (config.UPLOADS / f"{video_id}.title").write_text(title, encoding="utf-8")
    return {"hash": video_id, "filename": title, "has_video": True, "cached": False}


def _cached_title(video_id: str) -> str | None:
    p = config.UPLOADS / f"{video_id}.title"
    return p.read_text(encoding="utf-8") if p.exists() else None
