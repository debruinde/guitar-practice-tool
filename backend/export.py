"""ZIP export of a source's separated stems (+ analysis/melody artifacts).

WAVs are already PCM and don't compress, so everything is ZIP_STORED — assembling
the archive is pure I/O. Two consumers:

- iter_zip() streams the zip in chunks for a browser download (no ~250 MB temp
  file, bounded memory: stdlib zipfile writes to an unseekable sink, which makes
  it use data descriptors — fine for Explorer/7-Zip).
- save_to_downloads() writes the zip straight into ~/Downloads for the pywebview
  desktop window, where WebView2 file downloads are disabled by default.
"""
from __future__ import annotations

import re
import zipfile
from pathlib import Path
from typing import Iterator

from . import config, separation

CHUNK = 1024 * 1024  # stream granularity


def files_for(file_hash: str) -> list[tuple[Path, str]]:
    """(path, arcname) pairs: every stem WAV plus whatever artifacts exist."""
    d = separation.stem_dir(file_hash)
    meta = separation.load_meta(file_hash)
    pairs: list[tuple[Path, str]] = []
    for name in meta.get("stems", []):
        p = d / f"{name}.wav"
        if p.exists():
            pairs.append((p, f"{name}.wav"))
    for extra in ("meta.json", "analysis.json", "melody.json", "vocal.mid"):
        p = d / extra
        if p.exists():
            pairs.append((p, extra))
    title = config.UPLOADS / f"{file_hash}.title"
    if title.exists():
        pairs.append((title, "title.txt"))
    return pairs


def _title_for(file_hash: str) -> str:
    title_file = config.UPLOADS / f"{file_hash}.title"
    if title_file.exists():
        return title_file.read_text(encoding="utf-8")
    try:
        return separation.load_meta(file_hash).get("filename") or file_hash[:8]
    except Exception:
        return file_hash[:8]


def zip_name(file_hash: str) -> str:
    """ASCII-safe archive filename (goes into a Content-Disposition header)."""
    title = Path(_title_for(file_hash)).stem
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title).encode("ascii", "ignore").decode()
    safe = re.sub(r"\s+", " ", safe).strip(" .")
    return f"{safe or file_hash[:8]} - stems.zip"


class _Sink:
    """Write-only, unseekable byte sink zipfile can address by tell()."""

    def __init__(self) -> None:
        self.buf = bytearray()
        self.pos = 0

    def write(self, b) -> int:
        self.buf += b
        self.pos += len(b)
        return len(b)

    def tell(self) -> int:
        return self.pos

    def flush(self) -> None:
        pass


def iter_zip(file_hash: str) -> Iterator[bytes]:
    """Yield the stems zip in ~CHUNK-sized pieces without materializing it."""
    pairs = files_for(file_hash)
    sink = _Sink()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED) as zf:
        for path, arcname in pairs:
            info = zipfile.ZipInfo.from_file(path, arcname)
            with zf.open(info, "w") as dst, open(path, "rb") as src:
                while chunk := src.read(CHUNK):
                    dst.write(chunk)
                    if len(sink.buf) >= CHUNK:
                        yield bytes(sink.buf)
                        sink.buf.clear()
    if sink.buf:
        yield bytes(sink.buf)


def total_bytes(file_hash: str) -> int:
    return sum(p.stat().st_size for p, _ in files_for(file_hash))


def _dedupe(downloads: Path, base: str) -> Path:
    dest = downloads / base
    k = 1
    while dest.exists():
        dest = downloads / f"{Path(base).stem} ({k}){Path(base).suffix}"
        k += 1
    return dest


def save_to_downloads(file_hash: str) -> Path:
    """Write the zip to ~/Downloads (deduplicated name); return the path."""
    downloads = Path.home() / "Downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    dest = _dedupe(downloads, zip_name(file_hash))
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_STORED) as zf:
        for path, arcname in files_for(file_hash):
            zf.write(path, arcname)
    return dest


def save_file_to_downloads(src: Path, name: str) -> Path:
    """Copy one artifact (e.g. vocal.mid) into ~/Downloads; return the path."""
    import shutil

    downloads = Path.home() / "Downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    dest = _dedupe(downloads, name)
    shutil.copyfile(src, dest)
    return dest
