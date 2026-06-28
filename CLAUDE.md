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
- **Auto key + chord detection** (Phase 4): overlay the detected key (top-left) and the current
  chord + next 3 changes (top-center) on the video, advancing with playback
- **Chord diagrams** (Phase 4): show a verified fingering diagram for every detected chord
  (Ultimate-Guitar style) from a real chord database, with multiple voicings/inversions on tap
- **Transpose / capo** (Phase 4): shift the displayed key, chords, and scale by semitones to match a
  chart written in another position
- **Pentatonic scale overlay** (Phase 4): a toggleable full-neck fretboard of the recommended
  soloing pentatonic for the detected key (off by default; `S` key / button)
- **Ask llama** (Phase 4): a chat box backed by a local Ollama model for musical questions
  (voicings/inversions, theory), seeded with the song's detected key + chords as context

## Stack (as built in Phase 1)
- **Stem separation:** Demucs, `htdemucs_6s` model (6 stems), Python / PyTorch
- **Download / convert:** `yt-dlp` + `ffmpeg` (yt-dlp arrives in Phase 2; ffmpeg used now for decode)
- **Backend:** Python (FastAPI) — handles upload, runs Demucs, caches results, serves stem files
- **Frontend:** no-build vanilla JS web app using the Web Audio API to play multiple stem tracks in
  sync with per-stem mute/solo/volume, plus a muted HTML5 video element for video
- **YouTube video display:** (Phase 2) embed via IFrame API, or download with `yt-dlp`
- **Key/chord analysis:** (Phase 4) `librosa`, pure-CPU, over the already-separated harmonic stems,
  cached to `analysis.json`. See `backend/analysis.py`. Tuning-corrected beat-synchronous CQT chroma;
  chords scored with a **bass-stem root prior** (the isolated bass is the strongest cue), a **soft
  key constraint** (Krumhansl-Schmuckler key, then bias toward diatonic chords), a bias toward simple
  triads, and Viterbi smoothing + short-segment merge + `N.C.` for silence. Labels use key-aware
  flat/sharp spelling so they match real charts. (First-ever run pays a one-time ~50s numba JIT
  compile, cached to disk thereafter; warm runs are ~5s.)
- **Chord shapes:** (Phase 4) verified voicings come from the vendored **`static/chords-db.js`**
  (MIT, github.com/tombatossals/chords-db) — multiple real positions per chord. `static/fretboard.js`
  is the shared SVG renderer + DB lookup (`chordVoicings`/`chordShape`, converting the DB's
  relative frets to absolute); a generated E/A-barre form is only a fallback for labels missing from
  the DB. The detector's **absolute** chords can be shifted by a **transpose/capo** control in the UI
  to line up with a chart in another position.
- **Local LLM:** (Phase 4) **Ollama** at `http://localhost:11434`, proxied through FastAPI
  (`backend/llm.py`, stdlib `urllib`, no new Python deps). Model auto-detected via `/api/tags`,
  overridable with `OLLAMA_URL` / `OLLAMA_MODEL` env vars. The chat is **theory-only**: llama
  explains and *names* chords; the app draws every diagram from the DB, so llama can never produce a
  wrong shape.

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
- **Phase 4 — DONE:** music-theory assist — auto key + chord detection (librosa) shown as an
  on-video overlay, a chord-diagram panel, a toggleable full-neck pentatonic scale, and an
  "Ask llama" chat (local Ollama) for voicings/inversions/theory. New backend modules
  `analysis.py` + `llm.py`; endpoints `POST /api/analyze/{hash}`, `POST /api/ask`,
  `GET /api/llm/health`. Analysis is cached per file hash (`analysis.json`) alongside the stems.
  Accuracy pass: bass-driven + key-constrained detection, chord diagrams from the vendored
  chords-db, a transpose/capo control, and a theory-only llama chat (no model-drawn shapes).

## Important constraints
- **Demucs is NOT real-time.** Separation runs offline (fast on this GPU, but a discrete step). The
  future Chrome extension must use **"pre-processed playback"** — send the video to the backend to
  download + separate + cache, then play remixed stems synced to the muted YouTube video. No live DSP.
- Keep everything **local** — no cloud deployment. The "Ask llama" chat needs a local Ollama
  server running; the rest of the app (including analysis/overlay/diagrams) works without it and
  the chat degrades gracefully with a clear "Ollama not reachable" hint.
- Chord detection from audio is inherently imperfect; treat the overlay as a strong guide, not
  ground truth. The auto-detected song chords always render from the reliable built-in shape
  library — only llama-suggested voicings depend on the model (validated before drawing).
- Downloading YouTube audio is a gray area under YouTube's ToS. Personal practice only; no
  distribution/sharing features.

## Working style
- Start in **plan mode**; confirm approach before writing code.
- Ask clarifying questions before building.
- Build phase by phase; don't jump ahead to the Chrome extension before the core player works.
