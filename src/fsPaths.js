const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

const PATHS = {
  root: ROOT_DIR,
  public: path.join(ROOT_DIR, "public"),
  data: DATA_DIR,
  uploads: {
    files: path.join(DATA_DIR, "uploads", "files"),
    meta: path.join(DATA_DIR, "uploads", "meta")
  },
  jobs: path.join(DATA_DIR, "jobs"),
  fonts: {
    files: path.join(DATA_DIR, "fonts", "files"),
    meta: path.join(DATA_DIR, "fonts", "meta")
  }
};

function ensureDirectories() {
  const dirs = [
    PATHS.public,
    PATHS.uploads.files,
    PATHS.uploads.meta,
    PATHS.jobs,
    PATHS.fonts.files,
    PATHS.fonts.meta
  ];

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sanitizeFilename(name) {
  const base = path.basename(name || "upload.mp4");
  return base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

module.exports = {
  PATHS,
  ensureDirectories,
  sanitizeFilename,
  readJson,
  writeJson
};
