const fs = require("fs");
const OpenAI = require("openai");
const { z } = require("zod");
const { probeDuration } = require("./ffmpeg");
const { getOpenAIKey, hasUsableOpenAIKey } = require("./openaiConfig");

const highlightSchema = z.object({
  clips: z
    .array(
      z.object({
        start: z.number(),
        end: z.number(),
        reason: z.string().optional()
      })
    )
    .min(1)
    .max(12)
});

function getOpenAIClient() {
  if (!hasUsableOpenAIKey()) {
    return null;
  }
  return new OpenAI({ apiKey: getOpenAIKey() });
}

function normalizeText(text) {
  return (text || "")
    .replace(/\s+/g, " ")
    .replace(/\u2019/g, "'")
    .replace(/\u201c|\u201d/g, '"')
    .trim();
}

function looksLikeVerboseJsonUnsupported(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    Number(error?.status) === 400 &&
    message.includes("response_format") &&
    message.includes("verbose_json") &&
    message.includes("not compatible")
  );
}

function splitTranscriptTextIntoCaptionParts(text) {
  const clean = normalizeText(text);
  if (!clean) {
    return [];
  }

  const sentenceCandidates = clean
    .split(/(?<=[.!?])\s+/)
    .map((part) => normalizeText(part))
    .filter(Boolean);

  const seed = sentenceCandidates.length ? sentenceCandidates : [clean];
  const parts = [];

  for (const sentence of seed) {
    const words = sentence.split(" ").filter(Boolean);
    let line = "";

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (candidate.length <= 56 && candidate.split(" ").length <= 10) {
        line = candidate;
      } else {
        if (line) {
          parts.push(line);
        }
        line = word;
      }
    }

    if (line) {
      parts.push(line);
    }
  }

  return parts.length ? parts : [clean];
}

function buildPseudoSegmentsFromText(text, chunkDuration, offset) {
  const parts = splitTranscriptTextIntoCaptionParts(text);
  if (parts.length === 0) {
    return [];
  }

  const totalWords = parts.reduce(
    (sum, part) => sum + part.split(" ").filter(Boolean).length,
    0
  );
  const minDur = 0.8;
  const usableDuration = Math.max(minDur, chunkDuration);

  let cursor = offset;
  const output = [];

  for (let i = 0; i < parts.length; i += 1) {
    const words = parts[i].split(" ").filter(Boolean).length || 1;
    const proportional = usableDuration * (words / Math.max(1, totalWords));
    const maxEnd = offset + chunkDuration;
    const isLast = i === parts.length - 1;
    const end = isLast
      ? maxEnd
      : Math.min(maxEnd, cursor + Math.max(minDur, proportional));

    output.push({
      start: cursor,
      end: Math.max(cursor + 0.25, end),
      text: parts[i]
    });

    cursor = end;
    if (cursor >= maxEnd) {
      break;
    }
  }

  if (output.length === 0) {
    output.push({
      start: offset,
      end: offset + chunkDuration,
      text: parts[0]
    });
  }

  return output;
}

async function transcribeChunk(client, chunkPath) {
  const model = process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe";

  try {
    return await client.audio.transcriptions.create({
      file: fs.createReadStream(chunkPath),
      model,
      response_format: "verbose_json"
    });
  } catch (error) {
    if (!looksLikeVerboseJsonUnsupported(error)) {
      throw error;
    }

    return client.audio.transcriptions.create({
      file: fs.createReadStream(chunkPath),
      model,
      response_format: "json"
    });
  }
}

async function transcribeAudioChunks(audioChunks, onProgress) {
  const client = getOpenAIClient();
  if (!client) {
    throw new Error(
      "OPENAI_API_KEY is required for transcription and AI highlight selection."
    );
  }

  const segments = [];
  let offset = 0;

  for (let i = 0; i < audioChunks.length; i += 1) {
    const chunkPath = audioChunks[i];

    if (onProgress) {
      onProgress({
        phase: "transcribing",
        message: `Transcribing chunk ${i + 1} of ${audioChunks.length}`,
        ratio: (i + 0.1) / audioChunks.length
      });
    }

    const transcript = await transcribeChunk(client, chunkPath);

    const chunkDuration = await probeDuration(chunkPath);
    const chunkSegments = Array.isArray(transcript.segments)
      ? transcript.segments
      : [];

    if (chunkSegments.length === 0 && normalizeText(transcript.text).length > 0) {
      segments.push(
        ...buildPseudoSegmentsFromText(
          normalizeText(transcript.text),
          chunkDuration,
          offset
        )
      );
    } else {
      for (const seg of chunkSegments) {
        const start = Number(seg.start);
        const end = Number(seg.end);
        const text = normalizeText(seg.text);
        if (!Number.isFinite(start) || !Number.isFinite(end) || !text) {
          continue;
        }

        segments.push({
          start: offset + Math.max(0, start),
          end: offset + Math.max(start + 0.2, end),
          text
        });
      }
    }

    offset += chunkDuration;

    if (onProgress) {
      onProgress({
        phase: "transcribing",
        message: `Completed transcript chunk ${i + 1} of ${audioChunks.length}`,
        ratio: (i + 1) / audioChunks.length
      });
    }
  }

  if (segments.length === 0) {
    throw new Error("Transcript came back empty. Try a file with clear speech audio.");
  }

  return segments;
}

function buildWindows(segments, duration, windowSeconds = 30) {
  const windows = [];

  for (let t = 0; t < duration; t += windowSeconds) {
    const start = t;
    const end = Math.min(duration, t + windowSeconds);
    const overlapSegments = segments.filter(
      (seg) => seg.end > start && seg.start < end
    );

    if (overlapSegments.length === 0) {
      continue;
    }

    const text = normalizeText(overlapSegments.map((seg) => seg.text).join(" "));
    if (text.length < 24) {
      continue;
    }

    windows.push({
      id: windows.length + 1,
      start,
      end,
      text: text.slice(0, 320)
    });
  }

  return windows;
}

function fallbackHighlights(windows, targetDuration, maxHighlights, videoDuration) {
  if (windows.length === 0) {
    const clipLength = Math.max(8, Math.min(15, targetDuration));
    const start = Math.max(0, (videoDuration - clipLength) / 2);
    return [{ start, end: start + clipLength, reason: "Center fallback clip" }];
  }

  const sorted = [...windows].sort((a, b) => b.text.length - a.text.length);
  const clips = [];
  let usedDuration = 0;

  for (const win of sorted) {
    if (clips.length >= maxHighlights || usedDuration >= targetDuration) {
      break;
    }

    const start = win.start + 2;
    const end = Math.min(win.end - 1, start + 14);
    if (end - start < 5) {
      continue;
    }

    clips.push({ start, end, reason: "High speech density fallback" });
    usedDuration += end - start;
  }

  return clips
    .sort((a, b) => a.start - b.start)
    .slice(0, Math.max(1, maxHighlights));
}

function normalizeClipList(clips, duration, targetDuration, maxHighlights) {
  const sorted = [...clips]
    .filter((clip) => Number.isFinite(clip.start) && Number.isFinite(clip.end))
    .map((clip) => ({
      start: Math.max(0, Math.min(duration - 0.5, clip.start)),
      end: Math.max(0.5, Math.min(duration, clip.end)),
      reason: clip.reason || "Selected highlight"
    }))
    .filter((clip) => clip.end - clip.start >= 3)
    .sort((a, b) => a.start - b.start);

  const output = [];
  let total = 0;

  for (const clip of sorted) {
    if (output.length >= maxHighlights || total >= targetDuration) {
      break;
    }

    const last = output[output.length - 1];
    if (last && clip.start < last.end + 1.5) {
      last.end = Math.max(last.end, clip.end);
      last.reason = `${last.reason}; ${clip.reason}`;
      continue;
    }

    const maxEnd = Math.min(clip.end, clip.start + 20, clip.start + (targetDuration - total));
    if (maxEnd - clip.start < 3) {
      continue;
    }

    output.push({ ...clip, end: maxEnd });
    total += maxEnd - clip.start;
  }

  if (output.length === 0 && sorted.length > 0) {
    const clip = sorted[0];
    output.push({
      start: clip.start,
      end: Math.min(clip.start + Math.min(12, targetDuration), duration),
      reason: clip.reason
    });
  }

  return output;
}

async function chooseHighlights({ segments, videoDuration, targetDuration, maxHighlights }) {
  const windows = buildWindows(segments, videoDuration, 30);
  const client = getOpenAIClient();

  if (!client) {
    const clips = fallbackHighlights(
      windows,
      targetDuration,
      maxHighlights,
      videoDuration
    );
    return normalizeClipList(clips, videoDuration, targetDuration, maxHighlights);
  }

  const prompt = {
    objective:
      "Choose the strongest moments for an engaging vertical short from a long video transcript.",
    constraints: {
      totalDurationSecondsMax: targetDuration,
      maxHighlights,
      eachClipSeconds: "5 to 20",
      includeVariety: true,
      avoidDeadAir: true,
      avoidRepeats: true
    },
    windows
  };

  let modelOutput;
  try {
    const completion = await client.chat.completions.create({
      model: process.env.OPENAI_HIGHLIGHT_MODEL || "gpt-4o-mini",
      response_format: { type: "json_object" },
      temperature: 0.3,
      messages: [
        {
          role: "system",
          content:
            "You are a short-form video editor. Return ONLY JSON with key clips: [{start, end, reason}]."
        },
        {
          role: "user",
          content: JSON.stringify(prompt)
        }
      ]
    });

    const content = completion.choices?.[0]?.message?.content || "{}";
    modelOutput = JSON.parse(content);
  } catch {
    const clips = fallbackHighlights(
      windows,
      targetDuration,
      maxHighlights,
      videoDuration
    );
    return normalizeClipList(clips, videoDuration, targetDuration, maxHighlights);
  }

  const parsed = highlightSchema.safeParse(modelOutput);
  if (!parsed.success) {
    const clips = fallbackHighlights(
      windows,
      targetDuration,
      maxHighlights,
      videoDuration
    );
    return normalizeClipList(clips, videoDuration, targetDuration, maxHighlights);
  }

  return normalizeClipList(
    parsed.data.clips,
    videoDuration,
    targetDuration,
    maxHighlights
  );
}

module.exports = {
  transcribeAudioChunks,
  chooseHighlights
};
