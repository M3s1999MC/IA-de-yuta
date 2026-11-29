const path = require("path");

const STICKERS = {
  timido_duda: path.resolve("stickers/timido_duda.webp"),
  apoyo_calma: path.resolve("stickers/apoyo_calma.webp"),
  autocritico_reflexivo: path.resolve("stickers/autocritico_reflexivo.webp"),
  firme_serio: path.resolve("stickers/firme_serio.webp"),
  alivio_sonrisa: path.resolve("stickers/alivio_sonrisa.webp"),
};

module.exports = {
  authDir: path.resolve("auth_info"),
  dbPath: path.resolve("data/yuta_memory.sqlite"),
  historyLimit: Number(process.env.HISTORY_LIMIT || 14),
  aliases: (process.env.BOT_ALIASES || "yuta,okkotsu")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  stickers: STICKERS,
  ai: {
    apiKey: process.env.AI_API_KEY,
    baseUrl: (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: process.env.AI_MODEL || "gpt-4o-mini",
  },
};
