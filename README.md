# Clip Generator

Web app that converts long-form videos into captioned vertical Shorts.

## What it does

- Uploads very large videos in resumable chunks (designed for 5GB+ uploads).
- Uses AI transcription + AI highlight selection to choose the strongest moments.
- Cuts and stitches those moments into a single `9:16` vertical video.
- Builds TikTok-style word-by-word captions (one word pops at a time).
- Shows a caption preview player before final burn-in.
- Lets you edit caption text before final render.
- Lets you drag or slider-adjust caption placement on screen.
- Lets users choose a caption font and optionally upload a custom font file.

## Tech stack

- Backend: Node.js + Express
- AI: OpenAI (transcription + highlight selection)
- Video pipeline: FFmpeg
- Captions: Rendered as transparent PNG overlays with `@resvg/resvg-js`
- Frontend: Vanilla HTML/CSS/JS

## Prerequisites

- Node.js 20+
- FFmpeg + FFprobe available on `PATH`
- OpenAI API key

## Setup

```bash
npm install
cp .env.example .env
# set OPENAI_API_KEY in .env
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Notes

- Processing can take a while for large videos (transcription + rendering are heavy).
- `OPENAI_API_KEY` is required. Without it, `/api/process` is blocked because AI highlights + captions cannot run.
- If your transcribe model does not support `verbose_json`, the app automatically falls back to `json` and still generates timed caption cues.
- The app stores data under `data/`:
  - `data/uploads` for source files
  - `data/fonts` for uploaded fonts
  - `data/jobs` for processing outputs
- Current job state is in memory. Restarting the server clears active job status entries.
- Caption burn-in is processed in overlay batches to support longer videos with many caption segments.
- You can tune caption batching with `MAX_CAPTION_OVERLAYS_PER_PASS` (default `70`).

## API overview

- `POST /api/uploads/init`
- `PUT /api/uploads/:uploadId/chunk?start=...`
- `POST /api/uploads/:uploadId/complete`
- `POST /api/fonts`
- `POST /api/process`
- `POST /api/process/:jobId/apply-captions`
- `GET /api/process/:jobId`
- `GET /api/process/:jobId/cues`
- `GET /api/jobs/:jobId/preview`
- `GET /api/jobs/:jobId/output`
