# videocreator

AI Video Studio — an Electron + React desktop app for image-to-video generation
using user-supplied provider API keys (bring-your-own-key; no credentials ship
with the app).

## Setup

```bash
npm install          # installs Electron, Vite, React, zustand, ffmpeg-static
npm run dev          # Vite dev server on http://localhost:5173 (renderer only)
npm run dev:electron # launch the Electron shell against the dev server
npm start            # run the packaged-style app (loads dist/ after npm run build)
```

Both an `npm run dev` server and `npm run dev:electron` must be running together
during development; Electron loads `http://localhost:5173` when unpackaged.

## Architecture

- `electron/main.js` — app lifecycle; creates the context-isolated
  `BrowserWindow` and registers the IPC handlers once the app is ready.
- `electron/preload.js` — `contextBridge` exposing `window.api`
  (`settingsGet`, `settingsSetKey`, `generationSubmit`, `generationPoll`,
  `jobsList`, `modelsList`).
- `src/main/` — main-process services:
  - `settingsService` — persists provider API keys + model ids to
    `<userData>/settings.json` (electron-store). Raw keys never cross the IPC
    boundary; the renderer only ever sees masked values.
  - `videoGenerationService` — provider adapters for Replicate, fal.ai and
    NVIDIA NIM (submit + poll). Prompts are forwarded verbatim. openrouter is
    listed in settings but is text-only and cannot generate video.
  - `jobQueueService` — in-memory job map with durable history at
    `<userData>/jobs.json` (last 100 jobs). Stale queued/running jobs from a
    previous session are marked errored on load.
  - `ffmpegService` — normalizes finished provider output (32 fps, H.264,
    ~0.6 MB/s target bitrate) into a local MP4 under `<userData>/videos/`,
    powered by `ffmpeg-static`.
  - `ipcHandlers.js` — one place owns the IPC channel names and the
    serialization boundary. Finished provider outputs are downloaded and
    ffmpeg-normalized before the job record is persisted; if download or
    normalization fails, the downloaded source (or original URL) is kept so
    the result is never lost.
- `src/renderer/` — React UI (Vite): Studio page (prompt panel, job list,
  video preview) and Settings page (provider, API key, model selection).
  State lives in two zustand stores; without `window.api` (plain browser
  build) every IPC-backed action degrades to a logged no-op.

## Supported providers

| Provider  | Video generation | Notes                                  |
| --------- | ---------------- | -------------------------------------- |
| Replicate | yes              | predictions API; `owner/name` or 40-char version hash |
| fal.ai    | yes              | queue API (`queue.fal.run`)            |
| NVIDIA    | yes              | NIM endpoints on `ai.api.nvidia.com`   |
| OpenRouter| no               | text-only; selectable but generation rejects it |

## Privacy & security

- API keys are stored locally by the main process and are never displayed in
  full, logged, or sent anywhere except the chosen provider's API.
- Job records persisted to `jobs.json` contain no secrets and are safe to sync
  or inspect.
- The renderer runs with `contextIsolation: true` and `nodeIntegration: false`.
