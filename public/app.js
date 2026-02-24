const form = document.getElementById("generator-form");
const videoFileInput = document.getElementById("video-file");
const fontFileInput = document.getElementById("font-file");
const fontNameInput = document.getElementById("font-name");
const targetDurationInput = document.getElementById("target-duration");
const maxHighlightsInput = document.getElementById("max-highlights");
const startButton = document.getElementById("start-button");

const uploadProgress = document.getElementById("upload-progress");
const uploadPercent = document.getElementById("upload-percent");
const jobProgress = document.getElementById("job-progress");
const jobPercent = document.getElementById("job-percent");
const statusText = document.getElementById("status-text");

const previewSection = document.getElementById("preview");
const previewPlayer = previewSection.querySelector(".preview-player");
const previewVideo = document.getElementById("preview-video");
const previewCaption = document.getElementById("preview-caption");
const previewMeta = document.getElementById("preview-meta");
const applyCaptionsButton = document.getElementById("apply-captions-button");
const cueEditor = document.getElementById("cue-editor");
const captionXInput = document.getElementById("caption-x");
const captionYInput = document.getElementById("caption-y");
const captionXValue = document.getElementById("caption-x-value");
const captionYValue = document.getElementById("caption-y-value");

const resultSection = document.getElementById("result");
const resultVideo = document.getElementById("result-video");
const downloadLink = document.getElementById("download-link");
const resultMeta = document.getElementById("result-meta");

const MAX_EDITABLE_CUES = 700;

let openaiConfigured = true;
let activeJobId = null;
let activeFontId = null;
let previewCues = [];
let previewCueIndex = -1;
let previewFrameHandle = null;
let dragActive = false;
let captionPlacement = {
  xPercent: 50,
  yPercent: 10
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function setStatus(text) {
  statusText.textContent = text;
}

function setUpload(percent) {
  const safe = Math.max(0, Math.min(100, Math.round(percent)));
  uploadProgress.value = safe;
  uploadPercent.textContent = `${safe}%`;
}

function setJob(percent) {
  const safe = Math.max(0, Math.min(100, Math.round(percent)));
  jobProgress.value = safe;
  jobPercent.textContent = `${safe}%`;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(body.error || `Request failed: ${response.status}`);
  }

  return body;
}

async function loadHealth() {
  try {
    const health = await requestJson("/api/health");
    openaiConfigured = Boolean(health.openaiConfigured);
    if (!openaiConfigured) {
      setStatus(
        "AI is not configured. Set a real OPENAI_API_KEY in .env (not placeholder text), restart the server, then run again."
      );
    }
  } catch {
    openaiConfigured = true;
  }
}

async function uploadVideoInChunks(file) {
  const init = await requestJson("/api/uploads/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream"
    })
  });

  const uploadId = init.uploadId;
  const chunkSize = Math.min(init.chunkSizeBytes || 20 * 1024 * 1024, 20 * 1024 * 1024);

  let uploadedBytes = 0;
  let chunkIndex = 0;

  while (uploadedBytes < file.size) {
    const end = Math.min(uploadedBytes + chunkSize, file.size);
    const chunk = file.slice(uploadedBytes, end);

    setStatus(
      `Uploading chunk ${chunkIndex + 1} (${(end / (1024 * 1024)).toFixed(1)} MB / ${(file.size / (1024 * 1024)).toFixed(1)} MB)`
    );

    let success = false;
    let attempt = 0;

    while (!success && attempt < 4) {
      attempt += 1;
      try {
        const result = await requestJson(
          `/api/uploads/${uploadId}/chunk?start=${uploadedBytes}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/octet-stream"
            },
            body: chunk
          }
        );

        uploadedBytes = result.uploadedBytes;
        setUpload((uploadedBytes / file.size) * 100);
        success = true;
      } catch (error) {
        if (attempt >= 4) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
      }
    }

    chunkIndex += 1;
  }

  await requestJson(`/api/uploads/${uploadId}/complete`, {
    method: "POST"
  });

  setUpload(100);
  return uploadId;
}

async function uploadFontIfNeeded() {
  const file = fontFileInput.files?.[0];
  if (!file) {
    return null;
  }

  const data = new FormData();
  data.append("fontFile", file);

  setStatus("Uploading custom font file");
  const result = await requestJson("/api/fonts", {
    method: "POST",
    body: data
  });

  return result.fontId;
}

async function startPreviewProcess(uploadId, fontId) {
  const payload = {
    uploadId,
    targetDurationSeconds: Number(targetDurationInput.value),
    maxHighlights: Number(maxHighlightsInput.value),
    fontName: fontNameInput.value
  };

  if (fontId) {
    payload.fontId = fontId;
  }

  const response = await requestJson("/api/process", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  return response.jobId;
}

async function pollForPreview(jobId) {
  for (;;) {
    const status = await requestJson(`/api/process/${jobId}`);
    setStatus(status.message || status.phase || status.status);
    setJob((status.progress || 0) * 100);

    if (status.status === "awaiting-caption-approval") {
      return status;
    }

    if (status.status === "completed") {
      return status;
    }

    if (status.status === "failed") {
      throw new Error(status.message || "Processing failed");
    }

    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

async function pollForFinal(jobId) {
  for (;;) {
    const status = await requestJson(`/api/process/${jobId}`);
    setStatus(status.message || status.phase || status.status);
    setJob((status.progress || 0) * 100);

    if (status.status === "completed") {
      return status;
    }

    if (status.status === "failed") {
      throw new Error(status.message || "Caption rendering failed");
    }

    await new Promise((resolve) => setTimeout(resolve, 2200));
  }
}

function formatSeconds(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = (safe % 60).toFixed(2).padStart(5, "0");
  return `${String(mins).padStart(2, "0")}:${secs}`;
}

function findCueIndexAtTime(cues, time) {
  let left = 0;
  let right = cues.length - 1;
  let best = -1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const cue = cues[mid];

    if (time < cue.start) {
      right = mid - 1;
    } else if (time >= cue.end) {
      left = mid + 1;
    } else {
      best = mid;
      break;
    }
  }

  return best;
}

function updatePlacementLabels() {
  captionXValue.textContent = `${Math.round(captionPlacement.xPercent)}%`;
  captionYValue.textContent = `${Math.round(captionPlacement.yPercent)}%`;
}

function applyPreviewCaptionStyle() {
  previewCaption.style.fontFamily = `'${fontNameInput.value}', sans-serif`;
  previewCaption.style.left = `${captionPlacement.xPercent}%`;
  previewCaption.style.top = `${captionPlacement.yPercent}%`;
}

function syncPlacementInputs() {
  captionXInput.value = String(Math.round(captionPlacement.xPercent));
  captionYInput.value = String(Math.round(captionPlacement.yPercent));
  updatePlacementLabels();
  applyPreviewCaptionStyle();
}

function setPreviewCaptionText(text) {
  previewCaption.textContent = text || "";
  previewCaption.classList.remove("pop");
  // Force reflow so the pop animation retriggers on every cue.
  // eslint-disable-next-line no-unused-expressions
  previewCaption.offsetWidth;
  if (text) {
    previewCaption.classList.add("pop");
  }
}

function refreshPreviewCaptionByTime() {
  if (!previewCues.length) {
    if (previewCueIndex !== -1) {
      previewCueIndex = -1;
      setPreviewCaptionText("");
    }
    return;
  }

  const index = findCueIndexAtTime(previewCues, previewVideo.currentTime || 0);
  if (index !== previewCueIndex) {
    previewCueIndex = index;
    setPreviewCaptionText(index >= 0 ? previewCues[index].text : "");
  }
}

function stopPreviewLoop() {
  if (previewFrameHandle) {
    cancelAnimationFrame(previewFrameHandle);
    previewFrameHandle = null;
  }
}

function startPreviewLoop() {
  stopPreviewLoop();
  const step = () => {
    refreshPreviewCaptionByTime();
    if (!previewVideo.paused && !previewVideo.ended) {
      previewFrameHandle = requestAnimationFrame(step);
    }
  };
  previewFrameHandle = requestAnimationFrame(step);
}

function renderCueEditor(cues) {
  cueEditor.innerHTML = "";

  if (!cues.length) {
    const note = document.createElement("div");
    note.className = "cue-limit-note";
    note.textContent = "No caption cues to edit.";
    cueEditor.appendChild(note);
    return;
  }

  const editableCount = Math.min(cues.length, MAX_EDITABLE_CUES);
  for (let i = 0; i < editableCount; i += 1) {
    const cue = cues[i];
    const row = document.createElement("div");
    row.className = "cue-row";

    const time = document.createElement("div");
    time.className = "cue-time";
    time.textContent = formatSeconds(cue.start);

    const input = document.createElement("input");
    input.className = "cue-input";
    input.type = "text";
    input.maxLength = 80;
    input.value = cue.text;
    input.dataset.index = String(i);

    input.addEventListener("input", () => {
      const idx = Number(input.dataset.index);
      const clean = input.value.replace(/\s+/g, " ").trim();
      previewCues[idx].text = clean;
      if (idx === previewCueIndex) {
        setPreviewCaptionText(clean);
      }
    });

    row.appendChild(time);
    row.appendChild(input);
    cueEditor.appendChild(row);
  }

  if (cues.length > editableCount) {
    const note = document.createElement("div");
    note.className = "cue-limit-note";
    note.textContent = `Showing first ${editableCount} of ${cues.length} cues for editing.`;
    cueEditor.appendChild(note);
  }
}

function screenPointToPlacement(clientX, clientY) {
  const rect = previewPlayer.getBoundingClientRect();
  const x = clamp(((clientX - rect.left) / rect.width) * 100, 0, 100);
  const y = clamp(((clientY - rect.top) / rect.height) * 100, 0, 100);
  return { xPercent: x, yPercent: y };
}

function onDragMove(event) {
  if (!dragActive) {
    return;
  }

  const point = screenPointToPlacement(event.clientX, event.clientY);
  captionPlacement = point;
  syncPlacementInputs();
}

function onDragEnd() {
  if (!dragActive) {
    return;
  }
  dragActive = false;
  previewCaption.classList.remove("dragging");
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
}

function showPreview(status, cues, placement) {
  previewSection.classList.remove("hidden");
  resultSection.classList.add("hidden");

  previewVideo.src = status.previewUrl || "";
  previewMeta.textContent = JSON.stringify(status.result || {}, null, 2);

  previewCues = cues;
  previewCueIndex = -1;
  setPreviewCaptionText("");

  captionPlacement = {
    xPercent: clamp(Number(placement?.xPercent ?? 50), 0, 100),
    yPercent: clamp(Number(placement?.yPercent ?? 10), 0, 100)
  };

  syncPlacementInputs();
  renderCueEditor(previewCues);

  applyCaptionsButton.disabled = !previewCues.length;
}

function showResult(jobStatus) {
  resultSection.classList.remove("hidden");
  resultVideo.src = jobStatus.outputUrl;
  downloadLink.href = jobStatus.outputUrl;
  resultMeta.textContent = JSON.stringify(jobStatus.result || {}, null, 2);
}

async function loadCues(jobId) {
  const data = await requestJson(`/api/process/${jobId}/cues`);
  return {
    cues: Array.isArray(data.cues) ? data.cues : [],
    placement: data.placement || { xPercent: 50, yPercent: 10 }
  };
}

async function requestCaptionApply(jobId, fontId) {
  const payload = {
    fontName: fontNameInput.value,
    placement: {
      xPercent: captionPlacement.xPercent,
      yPercent: captionPlacement.yPercent
    },
    cues: previewCues
      .filter((cue) => cue.text && cue.text.trim())
      .map((cue) => ({
        start: cue.start,
        end: cue.end,
        text: cue.text
      }))
  };

  if (fontId) {
    payload.fontId = fontId;
  }

  await requestJson(`/api/process/${jobId}/apply-captions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
}

previewVideo.addEventListener("play", startPreviewLoop);
previewVideo.addEventListener("pause", stopPreviewLoop);
previewVideo.addEventListener("ended", stopPreviewLoop);
previewVideo.addEventListener("seeked", refreshPreviewCaptionByTime);
previewVideo.addEventListener("timeupdate", refreshPreviewCaptionByTime);
fontNameInput.addEventListener("change", applyPreviewCaptionStyle);

captionXInput.addEventListener("input", () => {
  captionPlacement.xPercent = clamp(Number(captionXInput.value), 0, 100);
  syncPlacementInputs();
});

captionYInput.addEventListener("input", () => {
  captionPlacement.yPercent = clamp(Number(captionYInput.value), 0, 100);
  syncPlacementInputs();
});

previewCaption.addEventListener("pointerdown", (event) => {
  if (previewSection.classList.contains("hidden")) {
    return;
  }

  dragActive = true;
  previewCaption.classList.add("dragging");
  const point = screenPointToPlacement(event.clientX, event.clientY);
  captionPlacement = point;
  syncPlacementInputs();

  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd);
  event.preventDefault();
});

applyCaptionsButton.addEventListener("click", async () => {
  if (!activeJobId) {
    setStatus("No active preview job found.");
    return;
  }

  if (!previewCues.length) {
    setStatus("No caption cues to apply.");
    return;
  }

  applyCaptionsButton.disabled = true;
  startButton.disabled = true;

  try {
    setStatus("Applying your caption edits and placement to final video...");
    await requestCaptionApply(activeJobId, activeFontId);

    const finalStatus = await pollForFinal(activeJobId);
    showResult(finalStatus);
    setJob(100);
    setStatus("Done. Final video rendered with your edited caption overlay.");
  } catch (error) {
    console.error(error);
    setStatus(`Error: ${error.message}`);
  } finally {
    startButton.disabled = false;
    applyCaptionsButton.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!openaiConfigured) {
    setStatus(
      "Cannot process yet: OPENAI_API_KEY is missing. Configure .env and restart server."
    );
    return;
  }

  const video = videoFileInput.files?.[0];
  if (!video) {
    setStatus("Please choose a video file.");
    return;
  }

  startButton.disabled = true;
  applyCaptionsButton.disabled = true;
  previewSection.classList.add("hidden");
  resultSection.classList.add("hidden");
  stopPreviewLoop();
  setUpload(0);
  setJob(0);

  try {
    const sizeGb = video.size / 1024 ** 3;
    setStatus(`Starting upload (${sizeGb.toFixed(2)} GB)`);

    const uploadId = await uploadVideoInChunks(video);
    activeFontId = await uploadFontIfNeeded();

    setStatus("Upload complete. Building preview edit.");
    activeJobId = await startPreviewProcess(uploadId, activeFontId);

    const previewStatus = await pollForPreview(activeJobId);

    if (previewStatus.status === "completed") {
      showResult(previewStatus);
      setStatus("Done. Final video is already ready.");
      setJob(100);
      return;
    }

    const cueData = await loadCues(activeJobId);
    showPreview(previewStatus, cueData.cues, cueData.placement);

    if (cueData.cues.length > 0) {
      setStatus(
        `Preview ready with ${cueData.cues.length} word cues. Edit text/placement, then click Apply Captions.`
      );
      applyCaptionsButton.disabled = false;
    } else {
      const aiReason = previewStatus.result?.aiFailureReason;
      setStatus(
        aiReason
          ? `Preview ready but no captions found. AI error: ${aiReason}`
          : "Preview ready but no caption cues were generated."
      );
    }
  } catch (error) {
    console.error(error);
    setStatus(`Error: ${error.message}`);
  } finally {
    startButton.disabled = false;
  }
});

loadHealth();
