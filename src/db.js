const fs = require("fs");
const path = require("path");

const historyFile = path.resolve("data/chat_history.json");

function loadStore() {
  try {
    if (!fs.existsSync(historyFile)) return {};
    const raw = fs.readFileSync(historyFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveStore(store) {
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.writeFileSync(historyFile, JSON.stringify(store, null, 2), "utf8");
}

function saveMessage({ chatId, senderLabel, isBot = false, content }) {
  if (!chatId || !content) return;
  const store = loadStore();
  if (!Array.isArray(store[chatId])) {
    store[chatId] = [];
  }

  store[chatId].push({
    sender_label: senderLabel || (isBot ? "Yuta" : "Usuario"),
    is_bot: isBot ? 1 : 0,
    content,
    created_at: Date.now(),
  });

  // Conserva los últimos 100 mensajes por chat para que el archivo no crezca sin control
  if (store[chatId].length > 100) {
    store[chatId] = store[chatId].slice(-100);
  }

  saveStore(store);
}

function getRecentMessages(chatId, limit = 14) {
  const store = loadStore();
  const list = Array.isArray(store[chatId]) ? store[chatId] : [];
  return list.slice(-limit);
}

module.exports = {
  saveMessage,
  getRecentMessages,
};
