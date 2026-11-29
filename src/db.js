const fs = require("fs");
const path = require("path");
const { historyFile } = require("./config");
const { ensureTables } = require("./neonStore");

const memoryCache = {};

function loadLocalStore() {
  try {
    if (!fs.existsSync(historyFile)) return {};
    const raw = fs.readFileSync(historyFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveLocalStore(store) {
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.writeFileSync(historyFile, JSON.stringify(store, null, 2), "utf8");
  } catch {
    // Ignorar si el sistema de archivos es efímero o de solo lectura
  }
}

async function saveMessage({ chatId, senderLabel, isBot = false, content }) {
  if (!chatId || !content) return;

  const entry = {
    chat_id: chatId,
    sender_label: senderLabel || (isBot ? "Yuta" : "Usuario"),
    is_bot: isBot ? 1 : 0,
    content,
    created_at: Date.now(),
  };

  if (!Array.isArray(memoryCache[chatId])) {
    memoryCache[chatId] = [];
  }
  memoryCache[chatId].push(entry);
  if (memoryCache[chatId].length > 100) {
    memoryCache[chatId] = memoryCache[chatId].slice(-100);
  }

  try {
    const db = await ensureTables();
    if (db) {
      await db.query(
        `
        INSERT INTO chat_messages (chat_id, sender_label, is_bot, content, created_at)
        VALUES ($1, $2, $3, $4, $5)
        `,
        [
          entry.chat_id,
          entry.sender_label,
          entry.is_bot,
          entry.content,
          entry.created_at,
        ]
      );
      return;
    }
  } catch (err) {
    console.warn("Error guardando mensaje en Neon, usando respaldo:", err?.message || err);
  }

  const store = loadLocalStore();
  if (!Array.isArray(store[chatId])) store[chatId] = [];
  store[chatId].push(entry);
  if (store[chatId].length > 100) {
    store[chatId] = store[chatId].slice(-100);
  }
  saveLocalStore(store);
}

async function getRecentMessages(chatId, limit = 14) {
  try {
    const db = await ensureTables();
    if (db) {
      const res = await db.query(
        `
        SELECT sender_label, is_bot, content, created_at
        FROM chat_messages
        WHERE chat_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2
        `,
        [chatId, limit]
      );
      return res.rows.reverse();
    }
  } catch (err) {
    console.warn("Error leyendo historial desde Neon:", err?.message || err);
  }

  if (Array.isArray(memoryCache[chatId]) && memoryCache[chatId].length > 0) {
    return memoryCache[chatId].slice(-limit);
  }

  const store = loadLocalStore();
  const list = Array.isArray(store[chatId]) ? store[chatId] : [];
  return list.slice(-limit);
}

module.exports = {
  saveMessage,
  getRecentMessages,
};
