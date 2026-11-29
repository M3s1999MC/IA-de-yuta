const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { dbPath } = require("./config");

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    sender_label TEXT NOT NULL,
    is_bot INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_created ON chat_messages (chat_id, id DESC);
`);

const insertStmt = db.prepare(`
  INSERT INTO chat_messages (chat_id, sender_label, is_bot, content, created_at)
  VALUES (@chat_id, @sender_label, @is_bot, @content, @created_at)
`);

const selectRecentStmt = db.prepare(`
  SELECT sender_label, is_bot, content
  FROM chat_messages
  WHERE chat_id = ?
  ORDER BY id DESC
  LIMIT ?
`);

function saveMessage({ chatId, senderLabel, isBot = false, content }) {
  if (!chatId || !content) return;
  insertStmt.run({
    chat_id: chatId,
    sender_label: senderLabel || (isBot ? "Yuta" : "Usuario"),
    is_bot: isBot ? 1 : 0,
    content,
    created_at: Date.now(),
  });
}

function getRecentMessages(chatId, limit = 14) {
  return selectRecentStmt.all(chatId, limit).reverse();
}

module.exports = {
  saveMessage,
  getRecentMessages,
};
