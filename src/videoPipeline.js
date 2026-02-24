const fs = require("fs");
const path = require("path");
const { runCommand, probeDuration, probeHasAudio } = require("./ffmpeg");
const { transcribeAudioChunks, chooseHighlights } = require("./openaiPipeline");
const { buildCaptionCues, burnInCaptions } = require("./captions");

const DEFAULT_TARGET_DURATION = 55;
const DEFAULT_MAX_HIGHLIGHTS = 6;
const CAPTION_CUES_FILE = "caption_cues.json";

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

async function extractAudioChunks(videoPath, outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const chunkPattern = path.join(outputDir, "chunk_%03d.wav");

  await runCommand("ffmpeg", [
    "-y",
    "-i",
    videoPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "segment",
    "-segment_time",
    "600",
    "-c:a",
    "pcm_s16le",
    chunkPattern
  ]);

  return fs
    .readdirSync(outputDir)
    .filter((name) => name.endsWith(".wav"))
    .sort()
    .map((name) => path.join(outputDir, name));
}

function fallbackManualClips(duration, targetDuration, maxHighlights) {
  if (duration <= 12) {
    return [
      {
        start: 0,
        end: duration,
        reason: "Evenly sampled fallback clip"
      }
    ];
  }

  const maxTotal = clamp(targetDuration, 15, 59);
  const desiredCount = Math.max(1, Math.min(maxHighlights, Math.floor(maxTotal / 8)));
  const count = Math.max(1, Math.min(desiredCount, Math.floor(duration / 5)));
  const clipLength = clamp(Math.floor(maxTotal / count), 6, 14);
  const availableRange = Math.max(0, duration - clipLength);
  const clips = [];

  for (let i = 0; i < count; i += 1) {
    const ratio = count === 1 ? 0.5 : i / (count - 1);
    const start = Number((availableRange * ratio).toFixed(3));
    clips.push({
      start,
      end: Math.min(duration, start + clipLength),
      reason: "Evenly sampled fallback clip"
    });
  }

  return clips;
}

async function stitchVertical({ inputPath, clips, outputPath, hasAudio }) {
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error("No clips were selected for stitching.");
  }

  const filterParts = [];

  for (let i = 0; i < clips.length; i += 1) {
    const clip = clips[i];
    const start = clip.start.toFixed(3);
    const end = clip.end.toFixed(3);

    filterParts.push(
      `[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30[v${i}]`
    );

    if (hasAudio) {
      filterParts.push(
        `[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[a${i}]`
      );
    }
  }

  if (hasAudio) {
    const concatInputs = clips
      .map((_, i) => `[v${i}][a${i}]`)
      .join("");
    filterParts.push(`${concatInputs}concat=n=${clips.length}:v=1:a=1[v][a]`);
  } else {
    const concatInputs = clips.map((_, i) => `[v${i}]`).join("");
    filterParts.push(`${concatInputs}concat=n=${clips.length}:v=1:a=0[v]`);
  }

  const args = [
    "-y",
    "-i",
    inputPath,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[v]"
  ];

  if (hasAudio) {
    args.push("-map", "[a]");
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "20",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    outputPath
  );

  await runCommand("ffmpeg", args);
}

function writeCaptionCues(jobDir, cues) {
  const cuesPath = path.join(jobDir, CAPTION_CUES_FILE);
  fs.writeFileSync(cuesPath, JSON.stringify(cues, null, 2));
  return cuesPath;
}

function readCaptionCues(cuesPath) {
  const raw = fs.readFileSync(cuesPath, "utf8");
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

async function preparePreviewCut({ inputVideoPath, jobDir, options, onProgress }) {
  fs.mkdirSync(jobDir, { recursive: true });

  const targetDuration = clamp(
    Number(options?.targetDurationSeconds) || DEFAULT_TARGET_DURATION,
    15,
    59
  );
  const maxHighlights = clamp(
    Number(options?.maxHighlights) || DEFAULT_MAX_HIGHLIGHTS,
    1,
    10
  );

  onProgress?.({
    phase: "analyzing",
    message: "Analyzing source video",
    progress: 0.05
  });

  const sourceDuration = await probeDuration(inputVideoPath);
  const hasAudio = await probeHasAudio(inputVideoPath);

  let transcriptSegments = [];
  let highlights = [];
  let aiFailureReason = null;

  if (hasAudio) {
    onProgress?.({
      phase: "transcribing",
      message: "Extracting audio for AI transcription",
      progress: 0.12
    });

    try {
      const audioDir = path.join(jobDir, "audio_chunks");
      const audioChunks = await extractAudioChunks(inputVideoPath, audioDir);

      if (audioChunks.length === 0) {
        throw new Error("Audio extraction failed. Could not create chunks.");
      }

      transcriptSegments = await transcribeAudioChunks(audioChunks, ({ message, ratio }) => {
        const bounded = clamp(ratio, 0, 1);
        onProgress?.({
          phase: "transcribing",
          message,
          progress: 0.12 + bounded * 0.38
        });
      });

      onProgress?.({
        phase: "highlight-selection",
        message: "Using AI to choose the best highlights",
        progress: 0.52
      });

      highlights = await chooseHighlights({
        segments: transcriptSegments,
        videoDuration: sourceDuration,
        targetDuration,
        maxHighlights
      });
    } catch (error) {
      aiFailureReason = error.message;
      onProgress?.({
        phase: "highlight-selection",
        message: `AI analysis unavailable (${error.message}). Using fallback clip selection.`,
        progress: 0.52
      });

      transcriptSegments = [];
      highlights = fallbackManualClips(sourceDuration, targetDuration, maxHighlights);
    }
  } else {
    onProgress?.({
      phase: "highlight-selection",
      message: "No audio stream detected, using fallback clip selection",
      progress: 0.48
    });

    highlights = fallbackManualClips(sourceDuration, targetDuration, maxHighlights);
  }

  if (!Array.isArray(highlights) || highlights.length === 0) {
    highlights = fallbackManualClips(sourceDuration, targetDuration, maxHighlights);
  }

  onProgress?.({
    phase: "stitching",
    message: "Stitching selected highlights into 9:16",
    progress: 0.7
  });

  const previewPath = path.join(jobDir, "stitched_vertical.mp4");
  await stitchVertical({
    inputPath: inputVideoPath,
    clips: highlights,
    outputPath: previewPath,
    hasAudio
  });

  const captionCues = transcriptSegments.length
    ? buildCaptionCues(transcriptSegments, highlights)
    : [];

  const cuesPath = writeCaptionCues(jobDir, captionCues);
  const previewDuration = await probeDuration(previewPath);

  onProgress?.({
    phase: "awaiting-caption-approval",
    message: "Preview ready. Review caption style, then apply overlay.",
    progress: 0.92
  });

  const metadata = {
    sourceDurationSeconds: sourceDuration,
    previewDurationSeconds: previewDuration,
    clipCount: highlights.length,
    highlights,
    captionCueCount: captionCues.length,
    transcriptSegmentCount: transcriptSegments.length,
    cueStyle: "word-by-word",
    captionPlacement: {
      xPercent: 50,
      yPercent: 10
    },
    aiFailureReason,
    generatedAt: new Date().toISOString()
  };

  return {
    previewPath,
    cuesPath,
    captionCues,
    metadata
  };
}

async function applyCaptionsToPreview({
  previewVideoPath,
  cues,
  jobDir,
  fontName,
  customFontPath,
  placement,
  onProgress
}) {
  const safeFontName = (fontName || "Arial").trim() || "Arial";

  onProgress?.({
    phase: "captions",
    message: "Burning word-by-word captions",
    progress: 0.95
  });

  const outputPath = path.join(jobDir, "final_short.mp4");
  await burnInCaptions({
    inputVideoPath: previewVideoPath,
    outputVideoPath: outputPath,
    cues,
    fontName: safeFontName,
    customFontPath,
    placement,
    workDir: path.join(jobDir, "caption_layers")
  });

  const outputDuration = await probeDuration(outputPath);

  onProgress?.({
    phase: "done",
    message: "Video short is ready",
    progress: 1
  });

  return {
    outputPath,
    outputDurationSeconds: outputDuration,
    fontName: safeFontName
  };
}

async function processVideoToShort({
  inputVideoPath,
  jobDir,
  options,
  onProgress,
  customFontPath
}) {
  const preview = await preparePreviewCut({
    inputVideoPath,
    jobDir,
    options,
    onProgress
  });

  const final = await applyCaptionsToPreview({
    previewVideoPath: preview.previewPath,
    cues: preview.captionCues,
    jobDir,
    fontName: options?.fontName,
    customFontPath,
    placement: options?.captionPlacement,
    onProgress
  });

  const metadata = {
    ...preview.metadata,
    outputDurationSeconds: final.outputDurationSeconds,
    fontName: final.fontName,
    finalizedAt: new Date().toISOString()
  };

  fs.writeFileSync(path.join(jobDir, "result.json"), JSON.stringify(metadata, null, 2));

  return {
    outputPath: final.outputPath,
    metadata
  };
}

module.exports = {
  CAPTION_CUES_FILE,
  readCaptionCues,
  preparePreviewCut,
  applyCaptionsToPreview,
  processVideoToShort
};
