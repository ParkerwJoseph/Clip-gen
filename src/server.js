require("dotenv").config();

const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const { z } = require("zod");
const { hasUsableOpenAIKey } = require("./openaiConfig");
const {
  PATHS,
  ensureDirectories,
  sanitizeFilename,
  readJson,
  writeJson
} = require("./fsPaths");
const {
  preparePreviewCut,
  applyCaptionsToPreview,
  readCaptionCues
} = require("./videoPipeline");

ensureDirectories();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_CHUNK_SIZE_BYTES = Number(process.env.MAX_CHUNK_SIZE_BYTES || 20 * 1024 * 1024);

const jobs = new Map();

const uploadInitSchema = z.object({
  filename: z.string().min(1),
  size: z.number().int().positive(),
  mimeType: z.string().optional()
});

const processSchema = z.object({
  uploadId: z.string().min(1),
  targetDurationSeconds: z.number().optional(),
  maxHighlights: z.number().optional(),
  fontName: z.string().optional(),
  fontId: z.string().optional()
});

const placementSchema = z.object({
  xPercent: z.number().min(0).max(100).optional(),
  yPercent: z.number().min(0).max(100).optional()
});

const cueEditSchema = z.object({
  start: z.number().min(0),
  end: z.number().min(0),
  text: z.string().max(80)
});

const applyCaptionsSchema = z.object({
  fontName: z.string().optional(),
  fontId: z.string().optional(),
  placement: placementSchema.optional(),
  cues: z.array(cueEditSchema).max(10000).optional()
});

function uploadMetaPath(uploadId) {
  return path.join(PATHS.uploads.meta, `${uploadId}.json`);
}

function fontMetaPath(fontId) {
  return path.join(PATHS.fonts.meta, `${fontId}.json`);
}

function readUploadMeta(uploadId) {
  return readJson(uploadMetaPath(uploadId), null);
}

function writeUploadMeta(meta) {
  writeJson(uploadMetaPath(meta.id), meta);
}

function readFontMeta(fontId) {
  return readJson(fontMetaPath(fontId), null);
}

function writeJob(jobId, patch) {
  const existing = jobs.get(jobId) || { id: jobId };
  const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  jobs.set(jobId, updated);
  return updated;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizePlacement(input, fallback = { xPercent: 50, yPercent: 10 }) {
  const x = Number(input?.xPercent);
  const y = Number(input?.yPercent);

  return {
    xPercent: Number.isFinite(x) ? clamp(x, 0, 100) : fallback.xPercent,
    yPercent: Number.isFinite(y) ? clamp(y, 0, 100) : fallback.yPercent
  };
}

function normalizeCueEdits(inputCues = []) {
  return inputCues
    .map((cue) => ({
      start: Number(cue.start),
      end: Number(cue.end),
      text: String(cue.text || "").replace(/\s+/g, " ").trim()
    }))
    .filter(
      (cue) =>
        Number.isFinite(cue.start) &&
        Number.isFinite(cue.end) &&
        cue.end > cue.start &&
        cue.text.length > 0
    )
    .sort((a, b) => a.start - b.start);
}

app.use(cors());
app.use(express.static(PATHS.public));
app.use(express.json({ limit: "12mb" }));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    now: new Date().toISOString(),
    openaiConfigured: hasUsableOpenAIKey()
  });
});

app.post("/api/uploads/init", (req, res) => {
  const parsed = uploadInitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { filename, size, mimeType } = parsed.data;
  const uploadId = uuidv4();
  const tempPath = path.join(PATHS.uploads.files, `${uploadId}.part`);

  fs.writeFileSync(tempPath, "");

  const meta = {
    id: uploadId,
    filename: sanitizeFilename(filename),
    size,
    mimeType: mimeType || "application/octet-stream",
    uploadedBytes: 0,
    status: "uploading",
    tempPath,
    finalPath: null,
    createdAt: new Date().toISOString()
  };

  writeUploadMeta(meta);

  return res.json({
    uploadId,
    uploadedBytes: 0,
    chunkSizeBytes: MAX_CHUNK_SIZE_BYTES
  });
});

app.get("/api/uploads/:uploadId/status", (req, res) => {
  const meta = readUploadMeta(req.params.uploadId);
  if (!meta) {
    return res.status(404).json({ error: "Upload not found" });
  }

  return res.json({
    uploadId: meta.id,
    filename: meta.filename,
    size: meta.size,
    uploadedBytes: meta.uploadedBytes,
    status: meta.status,
    progress: meta.size ? meta.uploadedBytes / meta.size : 0
  });
});

app.put(
  "/api/uploads/:uploadId/chunk",
  express.raw({ type: "application/octet-stream", limit: `${Math.ceil(MAX_CHUNK_SIZE_BYTES / (1024 * 1024)) + 2}mb` }),
  (req, res) => {
    const meta = readUploadMeta(req.params.uploadId);
    if (!meta) {
      return res.status(404).json({ error: "Upload not found" });
    }

    if (meta.status !== "uploading") {
      return res.status(409).json({ error: `Upload status is ${meta.status}` });
    }

    const start = Number(req.query.start);
    if (!Number.isFinite(start)) {
      return res.status(400).json({ error: "Missing or invalid query parameter: start" });
    }

    if (start !== meta.uploadedBytes) {
      return res.status(409).json({
        error: "Chunk start offset mismatch",
        expectedStart: meta.uploadedBytes,
        receivedStart: start
      });
    }

    const chunk = req.body;
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
      return res.status(400).json({ error: "Chunk body is empty" });
    }

    if (chunk.length > MAX_CHUNK_SIZE_BYTES) {
      return res.status(413).json({
        error: `Chunk too large. Max allowed is ${MAX_CHUNK_SIZE_BYTES} bytes.`
      });
    }

    if (meta.uploadedBytes + chunk.length > meta.size) {
      return res.status(400).json({
        error: "Uploaded bytes exceed declared file size"
      });
    }

    fs.appendFileSync(meta.tempPath, chunk);
    meta.uploadedBytes += chunk.length;
    writeUploadMeta(meta);

    return res.json({
      uploadId: meta.id,
      uploadedBytes: meta.uploadedBytes,
      progress: meta.size ? meta.uploadedBytes / meta.size : 0
    });
  }
);

app.post("/api/uploads/:uploadId/complete", (req, res) => {
  const meta = readUploadMeta(req.params.uploadId);
  if (!meta) {
    return res.status(404).json({ error: "Upload not found" });
  }

  if (meta.status !== "uploading") {
    return res.status(409).json({ error: `Upload status is ${meta.status}` });
  }

  if (meta.uploadedBytes !== meta.size) {
    return res.status(400).json({
      error: "Upload incomplete",
      expectedBytes: meta.size,
      uploadedBytes: meta.uploadedBytes
    });
  }

  const finalName = `${meta.id}-${sanitizeFilename(meta.filename)}`;
  const finalPath = path.join(PATHS.uploads.files, finalName);

  fs.renameSync(meta.tempPath, finalPath);

  meta.status = "completed";
  meta.finalPath = finalPath;
  meta.completedAt = new Date().toISOString();
  writeUploadMeta(meta);

  return res.json({
    uploadId: meta.id,
    filename: meta.filename,
    size: meta.size,
    status: meta.status
  });
});

const fontUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, PATHS.fonts.files);
    },
    filename: (req, file, cb) => {
      const fontId = uuidv4();
      const safe = sanitizeFilename(file.originalname);
      cb(null, `${fontId}-${safe}`);
    }
  }),
  limits: {
    fileSize: 15 * 1024 * 1024
  }
});

app.post("/api/fonts", fontUpload.single("fontFile"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "fontFile is required" });
  }

  const ext = path.extname(req.file.originalname).toLowerCase();
  if (![".ttf", ".otf", ".woff", ".woff2"].includes(ext)) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({
      error: "Unsupported font type. Use .ttf, .otf, .woff, or .woff2"
    });
  }

  const [fontId] = path.basename(req.file.filename).split("-");
  const meta = {
    id: fontId,
    originalName: req.file.originalname,
    path: req.file.path,
    uploadedAt: new Date().toISOString()
  };

  writeJson(fontMetaPath(fontId), meta);

  return res.json({
    fontId,
    originalName: req.file.originalname
  });
});

async function runPreviewJob(jobId) {
  try {
    const startState = writeJob(jobId, {
      status: "processing",
      phase: "starting",
      progress: 0.01,
      message: "Starting preview processing"
    });

    const upload = readUploadMeta(startState.uploadId);
    if (!upload || upload.status !== "completed" || !upload.finalPath) {
      throw new Error("Upload is not complete. Cannot process.");
    }

    const preview = await preparePreviewCut({
      inputVideoPath: upload.finalPath,
      jobDir: path.join(PATHS.jobs, jobId),
      options: {
        targetDurationSeconds: startState.targetDurationSeconds,
        maxHighlights: startState.maxHighlights
      },
      onProgress: ({ phase, message, progress }) => {
        writeJob(jobId, {
          status: "processing",
          phase,
          message,
          progress
        });
      }
    });

    writeJob(jobId, {
      status: "awaiting-caption-approval",
      phase: "awaiting-caption-approval",
      message: "Preview ready. Confirm caption styling to render final output.",
      progress: 0.92,
      previewPath: preview.previewPath,
      previewUrl: `/api/jobs/${jobId}/preview`,
      cuesPath: preview.cuesPath,
      captionPlacement: preview.metadata.captionPlacement || { xPercent: 50, yPercent: 10 },
      result: preview.metadata,
      previewReadyAt: new Date().toISOString()
    });
  } catch (error) {
    writeJob(jobId, {
      status: "failed",
      phase: "failed",
      message: error.message,
      error: error.stack,
      progress: 1,
      failedAt: new Date().toISOString()
    });
  }
}

async function runCaptionApplyJob(jobId, input) {
  try {
    const existing = jobs.get(jobId);
    if (!existing) {
      throw new Error("Job not found");
    }

    if (!existing.previewPath || !fs.existsSync(existing.previewPath)) {
      throw new Error("Preview video is missing. Re-run processing.");
    }

    if (!existing.cuesPath || !fs.existsSync(existing.cuesPath)) {
      throw new Error("Caption cues are missing. Re-run processing.");
    }

    const selectedFontId = input.fontId || existing.fontId || null;
    if (selectedFontId && !readFontMeta(selectedFontId)) {
      throw new Error("Selected font was not found.");
    }

    const customFontPath = selectedFontId ? readFontMeta(selectedFontId)?.path : null;
    const selectedFontName = (input.fontName || existing.fontName || "Arial").trim() || "Arial";
    const fallbackPlacement = existing.captionPlacement || { xPercent: 50, yPercent: 10 };
    const placement = normalizePlacement(input.placement, fallbackPlacement);

    let cues = readCaptionCues(existing.cuesPath);
    if (Array.isArray(input.cues) && input.cues.length > 0) {
      cues = normalizeCueEdits(input.cues);
      if (cues.length === 0) {
        throw new Error("Edited captions were empty after validation.");
      }
      fs.writeFileSync(existing.cuesPath, JSON.stringify(cues, null, 2));
    }

    writeJob(jobId, {
      status: "processing",
      phase: "captions",
      message: "Rendering TikTok-style word-by-word captions",
      progress: 0.94,
      fontId: selectedFontId,
      fontName: selectedFontName,
      captionPlacement: placement
    });

    const final = await applyCaptionsToPreview({
      previewVideoPath: existing.previewPath,
      cues,
      jobDir: path.join(PATHS.jobs, jobId),
      fontName: selectedFontName,
      customFontPath,
      placement,
      onProgress: ({ phase, message, progress }) => {
        writeJob(jobId, {
          status: "processing",
          phase,
          message,
          progress
        });
      }
    });

    const mergedResult = {
      ...(existing.result || {}),
      captionCueCount: cues.length,
      captionPlacement: placement,
      outputDurationSeconds: final.outputDurationSeconds,
      fontName: final.fontName,
      finalizedAt: new Date().toISOString()
    };

    writeJob(jobId, {
      status: "completed",
      phase: "done",
      message: "Short is ready",
      progress: 1,
      outputPath: final.outputPath,
      outputUrl: `/api/jobs/${jobId}/output`,
      result: mergedResult,
      completedAt: new Date().toISOString()
    });
  } catch (error) {
    writeJob(jobId, {
      status: "failed",
      phase: "failed",
      message: error.message,
      error: error.stack,
      progress: 1,
      failedAt: new Date().toISOString()
    });
  }
}

app.post("/api/process", async (req, res) => {
  const parsed = processSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  if (!hasUsableOpenAIKey()) {
    return res.status(400).json({
      error:
        "OPENAI_API_KEY is missing or still set to placeholder text. Captions/highlight AI require a real key in .env. Restart server after updating."
    });
  }

  const input = parsed.data;
  const uploadMeta = readUploadMeta(input.uploadId);

  if (!uploadMeta) {
    return res.status(404).json({ error: "Upload not found" });
  }

  if (uploadMeta.status !== "completed") {
    return res.status(409).json({ error: "Upload is not complete" });
  }

  if (input.fontId && !readFontMeta(input.fontId)) {
    return res.status(400).json({ error: "Font upload not found" });
  }

  const jobId = uuidv4();
  const job = {
    id: jobId,
    uploadId: input.uploadId,
    fontId: input.fontId || null,
    fontName: (input.fontName || "Arial").trim() || "Arial",
    targetDurationSeconds: input.targetDurationSeconds,
    maxHighlights: input.maxHighlights,
    status: "queued",
    phase: "queued",
    progress: 0,
    message: "Queued",
    createdAt: new Date().toISOString()
  };

  jobs.set(jobId, job);

  setImmediate(() => {
    runPreviewJob(jobId);
  });

  return res.json({
    jobId,
    status: "queued",
    workflow: "preview-then-apply"
  });
});

app.post("/api/process/:jobId/apply-captions", async (req, res) => {
  const parsed = applyCaptionsSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  if (job.status === "queued" || (job.status === "processing" && job.phase !== "awaiting-caption-approval")) {
    return res.status(409).json({
      error: "Preview is still processing. Wait until preview is ready before applying captions."
    });
  }

  if (job.status === "processing" && job.phase === "captions") {
    return res.status(409).json({ error: "Caption render is already in progress" });
  }

  if (parsed.data.fontId && !readFontMeta(parsed.data.fontId)) {
    return res.status(400).json({ error: "Font upload not found" });
  }

  setImmediate(() => {
    runCaptionApplyJob(req.params.jobId, parsed.data);
  });

  return res.json({
    jobId: req.params.jobId,
    status: "processing",
    phase: "captions"
  });
});

app.get("/api/process/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  return res.json({
    id: job.id,
    status: job.status,
    phase: job.phase,
    progress: job.progress,
    message: job.message,
    previewUrl: job.previewUrl || null,
    outputUrl: job.outputUrl || null,
    result: job.result || null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt || null
  });
});

app.get("/api/process/:jobId/cues", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  if (!job.cuesPath || !fs.existsSync(job.cuesPath)) {
    return res.status(409).json({ error: "Caption cues are not ready yet" });
  }

  const cues = readCaptionCues(job.cuesPath);
  return res.json({
    count: cues.length,
    placement: normalizePlacement(job.captionPlacement, { xPercent: 50, yPercent: 10 }),
    cues
  });
});

app.get("/api/jobs/:jobId/preview", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  if (!job.previewPath || !fs.existsSync(job.previewPath)) {
    return res.status(409).json({ error: "Preview is not ready" });
  }

  return res.sendFile(job.previewPath, {
    headers: {
      "Content-Type": "video/mp4",
      "Content-Disposition": `inline; filename=preview-${job.id}.mp4`
    }
  });
});

app.get("/api/jobs/:jobId/output", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  if (job.status !== "completed" || !job.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(409).json({ error: "Output is not ready" });
  }

  return res.sendFile(job.outputPath, {
    headers: {
      "Content-Type": "video/mp4",
      "Content-Disposition": `inline; filename=short-${job.id}.mp4`
    }
  });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(PATHS.public, "index.html"));
});

app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Clip generator running at http://localhost:${PORT}`);
});
