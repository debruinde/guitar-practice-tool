# Stem Separation Practice App

Local music-practice tool: upload a song, split it into instrument stems with
[Demucs](https://github.com/adefossez/demucs) on the GPU, and play the stems back in perfect
sync with per-stem **mute / solo / volume** — so you can drop out the guitar (or any part) and
play along. For `.mp4`, the video plays muted while the separated stems provide the sound.

**Features:**
- Local file upload (`.wav` / `.mp3` / `.mp4`) **and YouTube URL input** → separation → synced web player
- For YouTube/`.mp4`, the video plays muted with the chosen stems removed
- **Auto key + chord detection**: overlay shows detected key and chord progression synchronized to playback
- **Chord diagrams with inversions**: every detected chord displays with a dropdown showing all available voicings (inversions) from a verified chord database
- **Transpose/capo control**: shift displayed key and chords to match a chart in another position
- **Pentatonic scale overlay**: toggleable full-neck scale diagram for the detected key
- **Chrome extension**: in-page stem removal directly on youtube.com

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

### Making YouTube downloads work
Downloading from YouTube needs three things (all installed by `setup.ps1` except the cookies):

1. **yt-dlp nightly** — YouTube changes often; the nightly channel keeps up. `setup.ps1` installs it;
   to update later: `.\.venv\Scripts\python.exe -m pip install -U --pre "yt-dlp[default]"`.
2. **Deno** (a JS runtime) — yt-dlp uses it to solve YouTube's player challenge; without it you get
   *"No video formats found."* `setup.ps1` installs it (`winget install DenoLand.Deno`).
3. **Your YouTube cookies** — YouTube requires a signed-in session ("confirm you're not a bot").
   Provide them as a file (works while Chrome stays open):
   - In Chrome, install **"Get cookies.txt LOCALLY"** (open-source).
   - Go to **youtube.com** (signed in), click the extension → **Export** → *Netscape* format.
   - Save it as **`youtube_cookies.txt`** in the app folder. **The file must contain the exported
     cookies** — an empty file won't work (the app will tell you if it's empty/invalid).

The cookie file is gitignored (it's your login — keep it private). Cookies expire eventually; if
downloads start failing again, just re-export. (Alternatively set `YT_COOKIES_BROWSER` in
[backend/config.py](backend/config.py) to read from a **closed** browser.)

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
  6 stems into `storage/stems/<hash>/`. `POST /api/analyze/{hash}` detects the song's key and chord
  progression using librosa's beat-synchronous CQT chroma with a bass-driven root prior, then caches
  results to `analysis.json`. Stems, analysis, and the original media are served back to the player.
- **Chord diagrams**: detected chord labels are looked up in a vendored chord-shape database
  (`static/chords-db.js`). For each chord, an "Inversions" button shows all available voicings on the
  fretboard, so you can learn different fingering positions up the neck. The database has been verified
  for accuracy and safety.
- **Frontend** (`static/`): no-build vanilla JS + the Web Audio API. Each stem is decoded into an
  `AudioBuffer` and routed through its own `GainNode`. On Play, all stems start from one shared
  `AudioContext` clock at the same time + offset, giving perfect sync. The muted `<video>` element
  is driven from the same playhead with light drift correction. Detected chords and key are overlaid
  on the video in real time, and the pentatonic scale can be toggled to show soloing positions.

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
- Chord detection and diagrams come from verified, real-world chord databases — no AI-generated shapes.
- Not yet implemented: loop/section-repeat controls, background job queue.
