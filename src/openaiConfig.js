function getOpenAIKey() {
  return String(process.env.OPENAI_API_KEY || "").trim();
}

function hasUsableOpenAIKey() {
  const key = getOpenAIKey();
  if (!key) {
    return false;
  }

  const lower = key.toLowerCase();
  if (
    lower === "your_openai_api_key" ||
    lower === "replace_me" ||
    lower === "changeme"
  ) {
    return false;
  }

  return true;
}

module.exports = {
  getOpenAIKey,
  hasUsableOpenAIKey
};
