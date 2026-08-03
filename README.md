# Stem Separation Practice App

Local music-practice tool: upload a song, split it into instrument stems with
[Demucs](https://github.com/adefossez/demucs) on the GPU, and play the stems back in perfect
sync with per-stem **mute / solo / volume** — so you can drop out the guitar (or any part) and
play along. For `.mp4`, the video plays muted while the separated stems provide the sound.

**Runs on Windows (NVIDIA CUDA) and macOS (Apple Silicon / Metal) from one codebase** — the app
detects the right GPU at startup, so there's nothing to configure. See [Quick start](#quick-start).

**Features:**
- Local file upload (`.wav` / `.mp3` / `.mp4`) **and YouTube URL input** → separation → synced web player
- For YouTube/`.mp4`, the video plays muted with the chosen stems removed
- **Auto key + chord detection**: overlay shows detected key and chord progression synchronized to playback
- **Chord diagrams**: each detected chord shows its basic shape; a compact **+ more** button expands the other voicings from a verified chord database
- **Transpose/capo control**: shift displayed key and chords to match a chart in another position
- **Pentatonic scale overlay**: toggleable full-neck scale diagram for the detected key
- **Metronome**: defaults to the detected tempo, phase-locks its clicks to the song's beats, and
  stays coupled to the speed slider — drag the slider and the BPM follows, or type a BPM and the
  slider moves to match (`M` to toggle)
- **Guitar tuner**: a **🎸 Tuner** button (top-right) pops up a chromatic tuner with a cents needle,
  tune-up/down hint, and standard-tuning string guide. Pick any **audio input** (built-in mic or an
  interface like an **HX Stomp**) from the device dropdown
- **Vocal practice page** (🎤 top-right): sing the lead over the other stems — see below
- **Stems ZIP export**: a **⬇ ZIP** button next to each stored song downloads all its stems
  (plus the analysis/melody files) as one archive
- **Chrome extension**: in-page stem removal directly on youtube.com

## Quick start
Same repo on either machine — clone it, run the one-time setup for your OS, then launch. The app
auto-selects the GPU (NVIDIA CUDA on Windows, Apple Metal/MPS on a Mac), so no config is needed.

**Windows (NVIDIA GPU):**
```powershell
git clone https://github.com/debruinde/guitar-practice-tool.git
cd guitar-practice-tool
powershell -ExecutionPolicy Bypass -File .\setup.ps1     # one-time: Python, ffmpeg, PyTorch cu128, Demucs
.\.venv\Scripts\python.exe app.py                        # launch (or double-click serve.bat)
```

**macOS (Apple Silicon — M1/M2/M3/M4):**
```bash
git clone https://github.com/debruinde/guitar-practice-tool.git
cd guitar-practice-tool
bash setup.sh                # one-time: Homebrew deps, Python, PyTorch (Metal/MPS), Demucs
open run.command             # launch — or just double-click run.command in Finder
```
> First launch takes a moment while the GPU is verified; the header pill goes green when ready.
> On macOS, if the Mac GPU ever misbehaves on a song, launch with `STEM_DEVICE=cpu open run.command`
> to force CPU. YouTube downloads need a cookies file on both platforms — see
> [Making YouTube downloads work](#making-youtube-downloads-work).

## Requirements
The same codebase runs on two setups; it picks the right compute device automatically at startup.
- **Windows** with an NVIDIA **Blackwell** GPU (built/tested on an RTX 5080). The GPU is mandatory
  here — the app fails loudly at startup if CUDA isn't usable. Needs `winget` for the one-time setup.
- **macOS on Apple Silicon** (built/tested on a Mac mini M4). Separation runs on the M4 GPU via
  Apple **Metal/MPS** (with an automatic CPU fallback). Needs [Homebrew](https://brew.sh) for the
  one-time setup.

## Setup

### Windows (NVIDIA)
```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```
This installs Python 3.12 + ffmpeg, creates `.venv`, and installs **PyTorch cu128** (required for
sm_120 / Blackwell), Demucs, and FastAPI.

> Why cu128 specifically: the RTX 5080 is Blackwell (sm_120). The default `pip install torch`
> pulls a CPU/older-CUDA wheel that won't run on this GPU, so torch is installed from the
> `https://download.pytorch.org/whl/cu128` index.

### macOS (Apple Silicon)
```bash
bash setup.sh
```
This uses Homebrew to install ffmpeg + Deno + Python 3.12, creates `.venv`, and installs **PyTorch
with Metal/MPS support** (the default macOS wheels — *not* the cu128 index), Demucs, FastAPI, and the
pywebview Cocoa backend. It prints `MPS available: True` when the M4 GPU is ready. If MPS ever
misbehaves, set `STEM_DEVICE=cpu` in the environment to force CPU.

## Run

### macOS
Double-click **`run.command`** in Finder (drag it to the Dock to keep it handy). The native window
opens at `127.0.0.1:8000`; the header pill shows *Starting GPU… → Backend running*. Closing the
window stops the backend, and **on close you're asked whether to keep your separated stems** (Keep /
Delete). Or run from a terminal: `.venv/bin/python app.py`.

### Windows
**Desktop app (recommended).** First time, create the desktop icon:
```powershell
powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1
```
Then double-click **Stem Practice** on your Desktop. The window opens **right away** — the backend
serves immediately and the GPU is verified in the background (the header pill shows *Starting GPU… →
Backend running*, or *GPU error* if the CUDA build is wrong). Close the window and the backend stops.
**On close you're asked whether to keep your separated stems** — choose **No** to wipe the cache so
nothing lingers on disk. The Chrome extension talks to the same backend while the window is open.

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

## Vocal practice (🎤)
The **🎤 Vocal practice** button (top-right) opens a second page built for singing:

- Pick any already-separated song (or load a new one) — it plays with the **lead vocal muted**,
  so the backing stems are your karaoke track. Unmute "vocals (you)" in the mixer to hear the
  guide vocal while learning.
- The app extracts the **lead-vocal melody** with a neural pitch tracker (CREPE on the GPU, a few
  seconds once per song, then cached) and shows it as a **scrolling piano roll** under the video.
  **⬇ Vocal MIDI** downloads that melody as a `.mid` file; **⬇ Stems ZIP** grabs the audio.
- Turn on the **🎙 Mic** (any input device — built-in mic or an audio interface), press play, and
  sing: your pitch is drawn live over the reference notes, green when you're within 20¢, red when
  you're off. **Use headphones** — with speakers the mic hears the song instead of you (the guide
  vocal auto-mutes while you sing a take).
- When you pause (or the song ends) you get a **grade**: per-phrase scores, the worst phrases with
  one-click **practice loops** (or set your own **A/B loop**), and **coaching advice** from a
  rule-based engine grounded in published voice-science research (flat sustains → breath support,
  scooped onsets, register-transition trouble spots, and so on — citations shown in the app).
- **Ignore octave** (on by default) grades you against the nearest octave, so you can sing in
  whatever octave fits your voice. **Calibrate delay** runs a 3-click loopback test and stores your
  input's latency per device; timing feedback (early/late entries) only activates once calibrated.
- Takes are saved (summaries only) next to the song's stems, so your history survives restarts and
  is wiped when you delete the song — the on-close "keep your stems?" prompt behaves exactly as before.

The extracted melody is a *guide*, not ground truth — separated vocal stems can contain harmonies
and ad-libs, and no pitch tracker is perfect.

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
- **On closing the desktop app**, a prompt asks whether to **keep** your stems; choosing **No**
  clears the whole cache so nothing is left behind.
- **In the extension**, closing the panel (✕ or toggling off) pops up **Delete / Keep** for that
  video. The panel can also be **minimized** (the `–` button) to stay out of the way.
- **In the app**, the **Stored files** card lists everything cached with per-item **Delete** and a
  **Clear all** button (with a confirm). Deletes report if a file can't be removed because it's
  locked by OneDrive/antivirus — close the player and retry if so.

Cleanup is handled by `POST /api/discard/{id}`; the app uses `GET /api/storage` and
`POST /api/storage/clear`.

## How it works
- **Backend** (`backend/`): FastAPI. On startup `gpu.verify_device()` runs a real op on the chosen
  device (`config.device()` → CUDA on Windows, Metal/MPS on Apple Silicon, else CPU) and — on a
  machine that should have CUDA — aborts if the GPU isn't usable. `POST /api/upload` stores the file
  (cache key = SHA-256); `POST /api/separate/{hash}` runs Demucs (`htdemucs_6s`) on that device and
  flattens the 6 stems into `storage/stems/<hash>/`. `POST /api/analyze/{hash}` detects the song's key and chord
  progression using librosa's beat-synchronous CQT chroma with a bass-driven root prior, then caches
  results (including the detected tempo and beat times used by the metronome) to `analysis.json`.
  Stems, analysis, and the original media are served back to the player.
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
backend/       FastAPI app, device check, Demucs wrapper, analysis, melody extraction, ZIP export
static/        index.html + app.js (guitar page), vocal.html + vocal*.js (vocal page), styles.css
storage/       uploads/ and stems/<hash>/  (generated, gitignore-able)
setup.ps1      one-time toolchain + venv install (Windows / NVIDIA)
setup.sh       one-time toolchain + venv install (macOS / Apple Silicon)
run.command    double-click launcher (macOS)
```

## Notes / scope
- Everything is **local**; no cloud, no accounts. For personal practice use only.
- `htdemucs_6s` stems: vocals, guitar, piano, bass, drums, other.
- Chord detection and diagrams come from verified, real-world chord databases — no AI-generated shapes.
- Vocal grading is client-side and deterministic (no LLM); the coaching rules cite their sources
  (Titze, Sundberg, Hutchins & Peretz, Prame, and others) right in the UI.
- Loop/section-repeat exists on the vocal page (A/B + per-phrase loops); the guitar page doesn't
  have it yet. No background job queue.
