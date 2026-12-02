const path = require("path");

const preferredModels = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-flash-latest",
  "gemma-4-26b-a4b-it",
];

// Reemplaza estas URLs por paquetes de stickers de Meliodas / Nanatsu no Taizai cuando los tengan
const stickerPackUrls = [
  "https://getstickerpack.com/stickers/1782866992",
  "https://www.sigstick.com/pack/iERHUIrWgfSSrQtyBArj-%E2%98%A0%EF%B8%8F-yuta-okkotsu-(",
  "https://getstickerpack.com/stickers/okkotsu-yuta-jjk",
  "https://sticker.fan/es/p/6gh8w/",
  "https://fstik.app/stickerSet/Yuta_Best",
];

module.exports = {
  authDir: path.resolve("auth_info"),
  historyFile: path.resolve("data/chat_history.json"),
  historyLimit: 12,
  triggerWord: "meliodas",
  port: Number(process.env.PORT || 3000),
  qrToken: process.env.QR_TOKEN || "",
  databaseUrl: process.env.DATABASE_URL || "",
  publicUrl:
    process.env.RENDER_EXTERNAL_URL || "https://ia-de-yuta.onrender.com",
  pingIntervalMs: 5 * 60 * 1000,
  stickerPackUrls,
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || "",
    preferredModels,
    modelCacheMs: 60 * 60 * 1000,
    requestTimeoutMs: 15000,
  },
};
