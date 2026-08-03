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
- **Metronome** (Phase 5): Web Audio click track that defaults to the detected tempo and
  phase-locks its clicks to the analysis beat grid while playing (free-runs otherwise). Two-way
  coupled to the speed slider — dragging the slider updates the BPM, and typing a BPM drives the
  slider (clamped to its 50–100% range). Accent on beat 1, selectable beats/bar, own click volume,
  `M` toggle.
- **Guitar tuner** (Phase 5): opened from a header **🎸 Tuner** button as a modal (not an always-on
  card). Chromatic tuner (`getUserMedia` → autocorrelation pitch detection) with a cents needle,
  tune up/down hint, and string guide. An **audio-input device picker** (`enumerateDevices`) lets you
  select an interface such as an **HX Stomp** instead of the built-in mic. The input is never routed
  to output (no feedback).
- **Ask llama** (Phase 4): a chat box backed by a local Ollama model for musical questions
  (voicings/inversions, theory), seeded with the song's detected key + chords as context
- **Vocal practice page** (Phase 6): a second page at `/vocal.html` (header link from the guitar
  page; guitar page untouched otherwise). Loads any separated song (cached library, YouTube, or
  upload), plays the stems through a normal mixer (mute/solo/volume per stem, same as the guitar
  page, all on by default) and shows a scrolling **piano roll** of the auto-extracted lead-vocal
  melody under the video. The mixer carries **two distinct vocal tracks**: "vocals (song)" is the
  recorded lead vocal stem — a plain mixer channel like any other, on by default, mute or turn it
  down to practice without the guide; "your mic (live)" is your own voice, routed live from the
  input straight to the output with its own mute/volume, **off by default** because most audio
  interfaces (e.g. an HX Stomp) already provide zero-latency hardware monitoring, and layering the
  app's own (inherently higher-latency, software) monitor on top produces an audible delayed echo —
  it's meant for a plain mic + headphones setup with no monitoring of its own. Live **mic pitch
  tracking** (same `getUserMedia` + autocorrelation pattern as the tuner, with the device picker for
  interfaces like the HX Stomp) draws your pitch trace over the reference bars, colored by cents
  error — this tap is independent of the live-mic mixer channel, so grading is unaffected by
  whether you're monitoring yourself. **Loop A/B** for phrase practice; `M` toggles the mic.
- **Take grading + coaching** (Phase 6): after each take (pause or song end) the page grades
  per-note accuracy (±50¢ hit criterion, full credit ≤20¢), rolls notes up into phrases, shows the
  worst phrases with one-click practice loops, and runs a **deterministic rule engine** (no LLM)
  that maps findings (flat sustains, scooped onsets, downward drift, passaggio trouble band, entry
  timing, non-vibrato instability, dropped notes) to advice from published voice-pedagogy research,
  with citations shown in the UI. **Octave folding** (default on) lets you sing in your own octave.
  A **click-based latency calibration** (stored per input device) makes timing feedback honest;
  uncalibrated takes get automatic lag compensation for pitch but no timing rules. Take summaries
  persist to `takes.json` beside the stems. Each fresh ▶ press also records that pass's mic audio
  (just the singer, never the mixed song) via `MediaRecorder`, uploaded alongside the grade and
  saved to `storage/stems/<hash>/takes/<id>.webm`; the just-finished take plays back inline in the
  Results card, and every "Previous takes" row with a recording gets a ▶ play / 🗑 delete control
  (`GET`/`DELETE /api/takes/{hash}/recording|{id}`) — deleting removes both the history entry and
  its audio file. Recordings live and die with the song's stems (same `purge_stems` cleanup as
  everything else), and a 30-take cap evicts both the old entry and its audio together.
- **Export** (Phase 6): **⬇ ZIP** of all stems (+ `analysis.json`/`melody.json`/`vocal.mid`) from
  both pages, and **⬇ Vocal MIDI** from the vocal page. In a browser these are direct downloads;
  inside the desktop window (WebView2 blocks downloads) the backend writes to `~/Downloads` instead
  (`POST /api/export/{hash}/save`, `POST /api/melody/{hash}/midi/save`).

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
  flat/sharp spelling so they match real charts. Also exports `tempo` and the `beats` array
  (onset times, seconds) that the frontend metronome phase-locks to. (First-ever run pays a one-time
  ~50s numba JIT compile, cached to disk thereafter; warm runs are ~5s.) Caches lacking `beats`
  (analyzed before Phase 5) are transparently recomputed on next analyze when the stems still exist.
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
- **Vocal melody extraction:** (Phase 6) `backend/melody.py` — the separated `vocals.wav` through
  **torchcrepe** (CREPE "full" on CUDA, 10 ms hop, Viterbi decoding) → periodicity-gated voicing →
  hysteresis note segmentation (a new note needs 40 ms on the new semitone, so vibrato doesn't
  flicker) → `melody.json` (note events + a 50 Hz fractional-MIDI contour + the tuning offset) and
  a tempo-aware `vocal.mid` (mido, tempo from `analysis.json`). Cached beside the stems with a
  `melody_version` staleness check, same pattern as `analysis.py`; heavy imports stay lazy.
- **ZIP export:** (Phase 6) `backend/export.py` — `ZIP_STORED` (WAVs don't compress) streamed by
  `GET /api/export/{hash}.zip` via an unseekable-sink `zipfile` writer (bounded memory, no temp
  file), or written to `~/Downloads` by the `/save` variants for the WebView2 desktop window.
- **Vocal page frontend:** (Phase 6) `static/vocal.html` + `vocal.css` + `vocal.js` (page
  controller; audio engine copied from `app.js`, fixed at 1× speed) + `vocal-roll.js` (canvas piano
  roll, 8 s window, playhead pinned at 25 %) + `vocal-grade.js` (pure grading + coaching functions,
  no DOM — testable headlessly with Deno). Grading is client-side; each pass's mic recording
  (`MediaRecorder`, singer only) uploads with the take summary as `multipart/form-data`
  (`GET/POST /api/takes/{hash}`, `GET /api/takes/{hash}/recording/{id}`,
  `DELETE /api/takes/{hash}/{id}`).

## Hardware (cross-platform: Windows/CUDA + macOS/MPS)
- The **same codebase** runs on two machines; the compute device is chosen at runtime by
  `config.device()` (`cuda` → `mps` → `cpu`, cached, torch imported lazily), and verified by
  `backend/gpu.py:verify_device()`. Windows-only vs. macOS-only code branches on `sys.platform`, so
  each OS's behavior is unchanged by the other's paths.
- **Windows dev box:** **NVIDIA RTX 5080 (CUDA)** — Blackwell, sm_120. Uses the **cu128** PyTorch
  build (the only build with sm_120 support), installed by `setup.ps1` from the cu128 index. On this
  machine a missing/broken CUDA (or a CPU-only wheel) **fails loudly** at startup — that's intended.
- **Mac mini (Apple Silicon M4):** Demucs + torchcrepe run on the M4 GPU via **Metal/MPS** using the
  default macOS PyTorch wheels (installed by `setup.sh`), with `PYTORCH_ENABLE_MPS_FALLBACK=1` for any
  op Metal lacks and an automatic CPU fallback if MPS is unusable (CPU is acceptable here, not a hard
  fail). `STEM_DEVICE=cpu` forces CPU. Launched by double-clicking `run.command` (pywebview → Cocoa/
  WKWebView); the native dialogs (startup error, keep-stems-on-close) use `osascript`.
- GPU verification runs **in a background thread at startup** so the window/page appears immediately;
  the result is exposed via `/healthz` (`gpu.ok`) and shown in the header pill. `torch` is imported
  **lazily** (only when separating) — `backend.main` imports in ~0.3s, so the app launches fast.
- On desktop-app close (`app.py`), a Keep/Delete prompt asks whether to keep the cached stems; Delete
  hits `/api/storage/clear` to wipe them (Windows `MessageBoxW`, macOS `osascript`).
- Separation takes only a few seconds per track (fastest on the 5080; still a short offline step on
  the M4); results are cached by file hash for instant replays.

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
- **Phase 5 — DONE:** metronome (beat-grid phase-locked, coupled to the speed slider) and the
  chromatic guitar tuner modal with an audio-input device picker.
- **Phase 6 — DONE:** vocal practice — a separate `/vocal.html` page (existing guitar page and
  `app.py` close-prompt behavior unchanged): lead-vocal → MIDI melody extraction (torchcrepe on
  GPU, `backend/melody.py`), scrolling piano roll under the video, live mic pitch trace, loop A/B,
  take grading with a cited rule-based coaching engine (`static/vocal-grade.js`), per-device
  latency calibration, recorded/playable/deletable take history (`takes.json` + per-take
  `takes/<id>.webm`), and stems-ZIP / vocal-MIDI export (`backend/export.py`) with a ⬇ ZIP button
  on both pages. New endpoints: `POST /api/melody/{hash}`, `GET /api/melody/{hash}/midi` (+`/save`),
  `GET /api/export/{hash}.zip`, `POST /api/export/{hash}/save`, `GET|POST /api/takes/{hash}`,
  `GET /api/takes/{hash}/recording/{id}`, `DELETE /api/takes/{hash}/{id}`.
  New deps: `torchcrepe>=0.0.24`, `mido`.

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
- The extracted vocal melody is a **guide, not ground truth** (Demucs vocal stems can contain
  harmonies/ad-libs, and CREPE can follow them) — the UI says so. Grading needs headphones: with
  speakers, the mic picks up the backing track, corrupting the take — the guide-vocal mute and the
  live mic monitor are both plain manual mixer controls (no automatic muting), and the singer is
  told to use headphones and mute the guide vocal before a graded take. The live mic monitor
  defaults off for the same latency reason it can cause an echo (see above) — enabling it doesn't
  affect the separate pitch-detection tap grading reads from, only what you hear. Timing feedback
  only activates after the click calibration, because an uncalibrated input's hardware delay is
  indistinguishable from singing late.

## Working style
- Start in **plan mode**; confirm approach before writing code.
- Ask clarifying questions before building.
- Build phase by phase; don't jump ahead to the Chrome extension before the core player works.
