const fs = require("fs");
const path = require("path");
const { Resvg } = require("@resvg/resvg-js");
const { runCommand } = require("./ffmpeg");
const MAX_OVERLAYS_PER_PASS = Math.max(
  1,
  Number(process.env.MAX_CAPTION_OVERLAYS_PER_PASS || 70)
);

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeCaptionText(text) {
  return (text || "").replace(/\s+/g, " ").trim();
}

function tokenizeCaptionWords(text) {
  return normalizeCaptionText(text)
    .replace(/[^\p{L}\p{N}'’-]+/gu, " ")
    .split(" ")
    .map((word) => word.trim())
    .filter(Boolean);
}

function wrapText(text, maxChars = 24, maxLines = 2) {
  const words = normalizeCaptionText(text).split(" ").filter(Boolean);
  if (words.length === 0) {
    return [];
  }

  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(current);
    }
    current = word;

    if (lines.length >= maxLines - 1) {
      break;
    }
  }

  if (lines.length < maxLines && current) {
    lines.push(current);
  }

  if (lines.length === 0) {
    lines.push(text.slice(0, maxChars));
  }

  return lines.slice(0, maxLines);
}

function buildCaptionCues(transcriptSegments, clips) {
  const cues = [];
  let timelineOffset = 0;

  for (const clip of clips) {
    const clipDuration = clip.end - clip.start;
    if (clipDuration <= 0) {
      continue;
    }

    const overlapping = transcriptSegments.filter(
      (seg) => seg.end > clip.start && seg.start < clip.end
    );

    for (const seg of overlapping) {
      const start = Math.max(seg.start, clip.start) - clip.start + timelineOffset;
      const end = Math.min(seg.end, clip.end) - clip.start + timelineOffset;
      const text = normalizeCaptionText(seg.text);
      const words = tokenizeCaptionWords(text);

      if (!text || words.length === 0 || end - start < 0.05) {
        continue;
      }

      const totalDuration = end - start;
      const weights = words.map((word) => Math.max(1, Math.min(10, word.length)));
      const sumWeights = weights.reduce((sum, value) => sum + value, 0) || words.length;

      let durations = weights.map((weight) => {
        const raw = totalDuration * (weight / sumWeights);
        return Math.max(0.12, Math.min(0.8, raw));
      });

      const sumDurations = durations.reduce((sum, value) => sum + value, 0);
      if (sumDurations > totalDuration) {
        const scale = totalDuration / sumDurations;
        durations = durations.map((value) => Math.max(0.08, value * scale));
      }

      const afterScaleSum = durations.reduce((sum, value) => sum + value, 0);
      if (durations.length > 0) {
        durations[durations.length - 1] += totalDuration - afterScaleSum;
      }

      let cursor = start;
      for (let i = 0; i < words.length; i += 1) {
        const dur = Math.max(0.08, durations[i] || 0.08);
        const wordEnd = i === words.length - 1 ? end : Math.min(end, cursor + dur);
        cues.push({
          start: cursor,
          end: Math.max(cursor + 0.05, wordEnd),
          text: words[i].toUpperCase()
        });
        cursor = wordEnd;
        if (cursor >= end) {
          break;
        }
      }
    }

    timelineOffset += clipDuration;
  }

  cues.sort((a, b) => a.start - b.start);

  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    cue.end = Math.max(cue.end, cue.start + 0.08);
    const next = cues[i + 1];
    if (next && cue.end > next.start) {
      cue.end = Math.max(cue.start + 0.05, next.start);
    }
  }

  return cues.map((cue) => {
    const lines = wrapText(cue.text);
    return {
      ...cue,
      text: lines.join("\n")
    };
  });
}

function buildCaptionSvg(text, fontName, placement = {}) {
  const lines = text.split("\n").map((line) => escapeXml(line.trim())).filter(Boolean);
  const fontSize = 66;
  const lineHeight = 78;
  const width = 1080;
  const height = 1920;
  const xPercent = clamp(Number(placement.xPercent ?? 50), 0, 100);
  const yPercent = clamp(Number(placement.yPercent ?? 10), 0, 100);
  const xPosition = Math.round((width * xPercent) / 100);
  const topY = Math.round((height * yPercent) / 100);

  const tspans = lines
    .map((line, idx) => {
      const dy = idx === 0 ? 0 : lineHeight;
      return `<tspan x=\"${xPosition}\" dy=\"${dy}\">${line}</tspan>`;
    })
    .join("");

  return `
  <svg width="1080" height="1920" viewBox="0 0 1080 1920" xmlns="http://www.w3.org/2000/svg">
    <rect width="1080" height="1920" fill="rgba(0,0,0,0)"/>
    <text
      x="${xPosition}"
      y="${topY}"
      text-anchor="middle"
      fill="#FFFFFF"
      stroke="#000000"
      stroke-width="10"
      paint-order="stroke"
      style="font-family:'${escapeXml(fontName)}'; font-size:${fontSize}px; font-weight:800; letter-spacing:1px;">
      ${tspans}
    </text>
  </svg>
  `;
}

async function renderCaptionImages(cues, outputDir, options = {}) {
  fs.mkdirSync(outputDir, { recursive: true });
  const imagePaths = [];
  const fontFiles = [];

  if (options.customFontPath) {
    fontFiles.push(options.customFontPath);
  }

  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    const svg = buildCaptionSvg(cue.text, options.fontName || "Arial", options.placement);
    const resvg = new Resvg(svg, {
      fitTo: {
        mode: "width",
        value: 1080
      },
      font: {
        loadSystemFonts: true,
        fontFiles
      }
    });

    const pngData = resvg.render().asPng();
    const fileName = `caption_${String(i).padStart(4, "0")}.png`;
    const filePath = path.join(outputDir, fileName);
    fs.writeFileSync(filePath, pngData);
    imagePaths.push(filePath);
  }

  return imagePaths;
}

async function burnInCaptions({
  inputVideoPath,
  outputVideoPath,
  cues,
  fontName,
  customFontPath,
  placement,
  workDir
}) {
  if (!Array.isArray(cues) || cues.length === 0) {
    fs.copyFileSync(inputVideoPath, outputVideoPath);
    return;
  }

  const imagePaths = await renderCaptionImages(cues, workDir, {
    fontName,
    customFontPath,
    placement
  });

  const tempPassOutputs = [];
  let passInputPath = inputVideoPath;

  for (let start = 0; start < cues.length; start += MAX_OVERLAYS_PER_PASS) {
    const end = Math.min(cues.length, start + MAX_OVERLAYS_PER_PASS);
    const cueBatch = cues.slice(start, end);
    const imageBatch = imagePaths.slice(start, end);

    const isFinalPass = end >= cues.length;
    const passOutputPath = isFinalPass
      ? outputVideoPath
      : path.join(
          workDir,
          `caption_pass_${String(tempPassOutputs.length).padStart(3, "0")}.mp4`
        );

    const args = ["-y", "-i", passInputPath];
    for (const imagePath of imageBatch) {
      args.push("-i", imagePath);
    }

    const filterParts = ["[0:v]format=yuv420p[v0]"];
    let lastLabel = "v0";

    for (let i = 0; i < cueBatch.length; i += 1) {
      const cue = cueBatch[i];
      const inputLabel = `${i + 1}:v`;
      const outLabel = `v${i + 1}`;
      const startTime = cue.start.toFixed(3);
      const endTime = cue.end.toFixed(3);

      filterParts.push(
        `[${lastLabel}][${inputLabel}]overlay=0:0:enable='between(t,${startTime},${endTime})'[${outLabel}]`
      );
      lastLabel = outLabel;
    }

    args.push(
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      `[${lastLabel}]`,
      "-map",
      "0:a?",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "21",
      "-c:a",
      "copy",
      "-movflags",
      "+faststart",
      passOutputPath
    );

    await runCommand("ffmpeg", args);

    if (passInputPath !== inputVideoPath && fs.existsSync(passInputPath)) {
      fs.unlinkSync(passInputPath);
    }
    if (!isFinalPass) {
      tempPassOutputs.push(passOutputPath);
      passInputPath = passOutputPath;
    }
  }

  for (const imagePath of imagePaths) {
    if (fs.existsSync(imagePath)) {
      fs.unlinkSync(imagePath);
    }
  }

  for (const tempFile of tempPassOutputs) {
    if (fs.existsSync(tempFile)) {
      fs.unlinkSync(tempFile);
    }
  }

  if (!fs.existsSync(outputVideoPath)) {
    throw new Error("Caption render finished without producing output video.");
  }

  return;
}

module.exports = {
  buildCaptionCues,
  burnInCaptions
};
