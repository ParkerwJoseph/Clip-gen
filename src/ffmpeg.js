const { spawn } = require("child_process");

function runCommand(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (typeof options.onStderr === "function") {
        options.onStderr(chunk.toString());
      }
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `${bin} exited with code ${code}\n${stderr || stdout || "No output"}`
        )
      );
    });
  });
}

async function probeDuration(inputPath) {
  const args = [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    inputPath
  ];

  const { stdout } = await runCommand("ffprobe", args);
  const value = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Unable to determine duration for ${inputPath}`);
  }
  return value;
}

async function probeHasAudio(inputPath) {
  const args = [
    "-v",
    "error",
    "-select_streams",
    "a",
    "-show_entries",
    "stream=index",
    "-of",
    "csv=p=0",
    inputPath
  ];

  const { stdout } = await runCommand("ffprobe", args);
  return stdout.trim().length > 0;
}

module.exports = {
  runCommand,
  probeDuration,
  probeHasAudio
};
