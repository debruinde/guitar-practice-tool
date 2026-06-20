# Stem Separation Practice App

Local music-practice tool: upload a song, split it into instrument stems with
[Demucs](https://github.com/adefossez/demucs) on the GPU, and play the stems back in perfect
sync with per-stem **mute / solo / volume** — so you can drop out the guitar (or any part) and
play along. For `.mp4`, the video plays muted while the separated stems provide the sound.

**Built so far:** local file upload (`.wav` / `.mp3` / `.mp4`) **and YouTube URL input** →
separation → synced web player. For YouTube/`.mp4`, the video plays muted with the chosen stems
removed. Plus a **Chrome extension** that does this in-page on youtube.com.

## Requirements
- Windows with an NVIDIA **Blackwell** GPU (built/tested on an RTX 5080). The GPU is mandatory —
  the app fails loudly at startup if CUDA isn't usable.
- `winget` (for the one-time setup). Everything else is installed by `setup.ps1`.

## Setup
```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```
This installs Python 3.12 + ffmpeg, creates `.venv`, and installs **PyTorch cu128** (required for
sm_120 / Blackwell), Demucs, and FastAPI.

> Why cu128 specifically: the RTX 5080 is Blackwell (sm_120). The default `pip install torch`
> pulls a CPU/older-CUDA wheel that won't run on this GPU, so torch is installed from the
> `https://download.pytorch.org/whl/cu128` index.

## Run
**Desktop app (recommended).** First time, create the desktop icon:
```powershell
powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1
```
Then double-click **Stem Practice** on your Desktop. A native window opens **and the backend starts**;
close the window and the backend stops. Nothing runs in the background otherwise, and the status pill
in the app header shows when the backend is up. The Chrome extension talks to the same backend while
the window is open.

**Alternatives:** double-click **`serve.bat`** (console window) / **`stop.bat`**, or run from a
terminal:
```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.main:app
```
In the app, either **paste a YouTube URL** or **choose a file**. Wait a few
seconds for separation, then use the mixer: **Mute** drops a stem, **Solo** isolates it, the slider
sets its volume, and the transport keeps everything sample-accurately in sync. For YouTube/`.mp4`
the video plays muted alongside, so you watch with the chosen parts removed. Results are cached
(by file hash, or by YouTube video id), so re-loading the same source is instant.

> YouTube note: downloading is for **personal practice only**. Some videos (private, age-restricted,
> region-locked) can't be downloaded and will show a friendly error.

### YouTube "sign in to confirm you're not a bot"
YouTube increasingly requires a signed-in session to download. If you hit that error, give the app
your YouTube cookies (one-time; works while Chrome stays open):

1. In Chrome, install a cookies exporter such as **"Get cookies.txt LOCALLY"** (open-source).
2. Go to **youtube.com** (signed in), click the extension, and **Export** in the *Netscape*
   `cookies.txt` format.
3. Save the file as **`youtube_cookies.txt`** in the app folder
   (`...\Guitar Practice Tool\youtube_cookies.txt`).

The app auto-detects it and uses it for downloads. The file is gitignored (it contains your login —
keep it private). Cookies expire eventually; if downloads start failing again, just re-export.
Alternatively, set `YT_COOKIES_BROWSER` in [backend/config.py](backend/config.py) to read cookies from
a **closed** browser instead.

## Chrome extension (in-page on YouTube)
Separate + remove stems directly on the YouTube watch page — no separate tab.

1. Make sure the backend is running (`uvicorn backend.main:app`).
2. Go to `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the
   [extension/](extension/) folder.
3. Open any YouTube video and click **🎸 Remove Stems** in the player control bar. The backend
   downloads + separates the audio, then YouTube's own audio is muted and the stems play **synced to
   the video**. Use the floating mini-mixer to mute/solo/adjust each stem.

The extension talks to the local backend at `127.0.0.1:8000` (the popup shows whether it's reachable).
Ads are detected and handed back to YouTube's audio automatically, then stems re-engage afterward.

## Storage / cleanup
Separated stems are cached on disk so replays are instant. You control deletion explicitly:
- **In the extension**, closing the panel (✕ or toggling off) pops up **Delete / Keep** for that
  video. The panel can also be **minimized** (the `–` button) to stay out of the way.
- **In the app**, the **Stored files** card lists everything cached with per-item **Delete** and a
  **Clear all** button, so leftovers are easy to see and remove.

Cleanup is handled by `POST /api/discard/{id}`; the app uses `GET /api/storage` and
`POST /api/storage/clear`.

## How it works
- **Backend** (`backend/`): FastAPI. On startup `gpu.verify_cuda()` runs a real CUDA op and aborts
  if the GPU isn't usable. `POST /api/upload` stores the file (cache key = SHA-256);
  `POST /api/separate/{hash}` runs `python -m demucs -n htdemucs_6s --device cuda` and flattens the
  6 stems into `storage/stems/<hash>/`. Stems and the original media are served back to the player.
- **Frontend** (`static/`): no-build vanilla JS + the Web Audio API. Each stem is decoded into an
  `AudioBuffer` and routed through its own `GainNode`. On Play, all stems start from one shared
  `AudioContext` clock at the same time + offset, giving perfect sync. The muted `<video>` element
  is driven from the same playhead with light drift correction.

## Project layout
```
backend/     FastAPI app, GPU check, Demucs wrapper
static/      index.html, app.js (Web Audio engine), styles.css
storage/     uploads/ and stems/<hash>/  (generated, gitignore-able)
setup.ps1    one-time toolchain + venv install
```

## Notes / scope
- Everything is **local**; no cloud, no accounts. For personal practice use only.
- `htdemucs_6s` stems: vocals, guitar, piano, bass, drums, other.
- Not yet implemented: YouTube download, loop/section-repeat, background job queue.
