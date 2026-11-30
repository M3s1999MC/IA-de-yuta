const path = require("path");

const preferredModels = (
  process.env.GEMINI_PREFERRED_MODELS ||
  "gemini-flash-lite-latest,gemini-3.5-flash-lite,gemini-3.8-flash,gemini-flash-latest,gemma-4-26b-a4b-it"
)
  .split(",")
  .map((m) => m.trim().replace(/^models\//, ""))
  .filter(Boolean);

module.exports = {
  authDir: path.resolve("auth_info"),
  historyFile: path.resolve("data/chat_history.json"),
  historyLimit: Number(process.env.HISTORY_LIMIT || 12),
  triggerWord: "yuta",
  port: Number(process.env.PORT || process.env.QR_PORT || 3000),
  qrToken: process.env.QR_TOKEN || "",
  databaseUrl: process.env.DATABASE_URL || "",
  publicUrl:
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    "https://ia-de-yuta.onrender.com",
  pingIntervalMs: Number(process.env.PING_INTERVAL_MS || 5 * 60 * 1000),
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || "",
    preferredModels,
    modelCacheMs: Number(process.env.MODEL_CACHE_MS || 1000 * 60 * 60),
    requestTimeoutMs: Number(process.env.GEMINI_TIMEOUT_MS || 15000),
  },
};
