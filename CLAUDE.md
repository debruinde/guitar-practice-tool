# Stem Separation Practice App

## Goal
A local app for music practice that separates a song into instrument stems and plays it back with
any stem removed (e.g. mute the guitar to play along).

## Inputs
- A YouTube URL
- An uploaded file: `.wav`, `.mp3`, or `.mp4`

## Core features
- Separate audio into stems: vocals, drums, bass, guitar, piano/keys, and "other"
- Toggle each stem on/off (mute/solo) and adjust per-stem volume
- Play back the remaining stems mixed together, perfectly in sync
- For YouTube/mp4 inputs, show the video alongside playback with the video's OWN audio muted, so
  the separated stems provide the sound
- Loop / section-repeat control for practice (nice-to-have)

## Stack (as built in Phase 1)
- **Stem separation:** Demucs, `htdemucs_6s` model (6 stems), Python / PyTorch
- **Download / convert:** `yt-dlp` + `ffmpeg` (yt-dlp arrives in Phase 2; ffmpeg used now for decode)
- **Backend:** Python (FastAPI) — handles upload, runs Demucs, caches results, serves stem files
- **Frontend:** no-build vanilla JS web app using the Web Audio API to play multiple stem tracks in
  sync with per-stem mute/solo/volume, plus a muted HTML5 video element for video
- **YouTube video display:** (Phase 2) embed via IFrame API, or download with `yt-dlp`

## Hardware
- Machine has an **NVIDIA RTX 5080 (CUDA)** — Blackwell, sm_120. Demucs uses the GPU.
- Uses the **cu128** CUDA build of PyTorch (the only build with sm_120 support). Startup verifies
  `torch.cuda.is_available()` and runs a real CUDA op, failing loudly if the GPU isn't used.
- Separation takes only a few seconds per track; results are cached by file hash for instant replays.

## Build plan (phased)
- **Phase 1 (MVP) — DONE:** file upload (wav/mp3/mp4) → Demucs separation → web player with
  per-stem mute/solo and synced playback
- **Phase 2 — DONE:** YouTube URL input (download + separate + play synced to the video)
- **Phase 3 — DONE:** Manifest V3 Chrome extension (`extension/`) — in-page on youtube.com: mutes
  YouTube audio and plays chosen stems synced to the page video. Storage is ephemeral by default
  (downloaded media + stems deleted when done; opt-in Keep), via `POST /api/discard/{id}`.

## Important constraints
- **Demucs is NOT real-time.** Separation runs offline (fast on this GPU, but a discrete step). The
  future Chrome extension must use **"pre-processed playback"** — send the video to the backend to
  download + separate + cache, then play remixed stems synced to the muted YouTube video. No live DSP.
- Keep everything **local** — no cloud deployment.
- Downloading YouTube audio is a gray area under YouTube's ToS. Personal practice only; no
  distribution/sharing features.

## Working style
- Start in **plan mode**; confirm approach before writing code.
- Ask clarifying questions before building.
- Build phase by phase; don't jump ahead to the Chrome extension before the core player works.
