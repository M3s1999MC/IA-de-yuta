const path = require("path");

const preferredModels = (
  process.env.GEMINI_PREFERRED_MODELS ||
  "gemini-2.5-flash,gemini-2.5-flash-lite,gemini-2.5-pro,gemini-2.0-flash"
)
  .split(",")
  .map((m) => m.trim().replace(/^models\//, ""))
  .filter(Boolean);

module.exports = {
  authDir: path.resolve("auth_info"),
  dbPath: path.resolve("data/yuta_memory.sqlite"),
  historyLimit: Number(process.env.HISTORY_LIMIT || 14),
  triggerWord: "yuta",
  qrPort: Number(process.env.QR_PORT || 3000),
  qrToken: process.env.QR_TOKEN || "",
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    preferredModels,
    modelCacheMs: Number(process.env.MODEL_CACHE_MS || 1000 * 60 * 60), // 1 hora
  },
};
