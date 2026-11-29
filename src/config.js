const path = require("path");

module.exports = {
  authDir: path.resolve("auth_info"),
  dbPath: path.resolve("data/yuta_memory.sqlite"),
  historyLimit: Number(process.env.HISTORY_LIMIT || 14),
  triggerWord: "yuta",
  ai: {
    apiKey: process.env.AI_API_KEY,
    baseUrl: (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: process.env.AI_MODEL || "gpt-4o-mini",
  },
};
