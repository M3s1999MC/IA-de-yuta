const { Pool } = require("pg");
const { initAuthCreds, BufferJSON } = require("@whiskeysockets/baileys");
const { databaseUrl } = require("./config");

let pool = null;
let initializedPromise = null;

function getPool() {
  if (!databaseUrl) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
    });
  }
  return pool;
}

async function ensureTables() {
  const db = getPool();
  if (!db) return null;

  if (!initializedPromise) {
    initializedPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS whatsapp_auth (
          id TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at BIGINT NOT NULL
        );
      `);

      await db.query(`
        CREATE TABLE IF NOT EXISTS chat_messages (
          id BIGSERIAL PRIMARY KEY,
          chat_id TEXT NOT NULL,
          sender_label TEXT NOT NULL,
          is_bot SMALLINT NOT NULL DEFAULT 0,
          content TEXT NOT NULL,
          created_at BIGINT NOT NULL
        );
      `);

      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_created
        ON chat_messages (chat_id, created_at DESC);
      `);

      await db.query(`
        CREATE TABLE IF NOT EXISTS chat_stickers (
          hash_id TEXT PRIMARY KEY,
          webp_base64 TEXT NOT NULL,
          created_at BIGINT NOT NULL
        );
      `);
    })().catch((err) => {
      initializedPromise = null;
      throw err;
    });
  }

  await initializedPromise;
  return db;
}

async function clearNeonAuthSession(sessionId = "yuta-bot") {
  const db = await ensureTables();
  if (!db) return;
  await db.query("DELETE FROM whatsapp_auth WHERE id LIKE $1", [
    `${sessionId}:%`,
  ]);
}

function serialize(obj) {
  return JSON.stringify(obj, BufferJSON.replacer);
}

function deserialize(raw) {
  if (!raw) return null;
  return JSON.parse(raw, BufferJSON.reviver);
}

async function useNeonAuthState(sessionId = "yuta-bot") {
  const db = await ensureTables();
  if (!db) {
    throw new Error("DATABASE_URL de Neon no está configurada.");
  }

  const readData = async (key) => {
    const id = `${sessionId}:${key}`;
    const res = await db.query(
      "SELECT value_json FROM whatsapp_auth WHERE id = $1",
      [id]
    );
    if (res.rowCount === 0) return null;
    return deserialize(res.rows[0].value_json);
  };

  const writeData = async (key, value) => {
    const id = `${sessionId}:${key}`;
    if (value === null || value === undefined) {
      await db.query("DELETE FROM whatsapp_auth WHERE id = $1", [id]);
      return;
    }
    await db.query(
      `
      INSERT INTO whatsapp_auth (id, value_json, updated_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (id) DO UPDATE SET
        value_json = EXCLUDED.value_json,
        updated_at = EXCLUDED.updated_at
      `,
      [id, serialize(value), Date.now()]
    );
  };

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          await Promise.all(
            ids.map(async (id) => {
              const data = await readData(`${type}-${id}`);
              if (data !== null && data !== undefined) {
                result[id] = data;
              }
            })
          );
          return result;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data || {})) {
            for (const id of Object.keys(data[category] || {})) {
              const value = data[category][id];
              tasks.push(writeData(`${category}-${id}`, value));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", creds);
    },
  };
}

async function saveStickerToDb(hashId, buffer) {
  const db = await ensureTables();
  if (!db || !hashId || !buffer) return false;

  await db.query(
    `
    INSERT INTO chat_stickers (hash_id, webp_base64, created_at)
    VALUES ($1, $2, $3)
    ON CONFLICT (hash_id) DO NOTHING
    `,
    [hashId, buffer.toString("base64"), Date.now()]
  );

  await db.query(`
    DELETE FROM chat_stickers
    WHERE hash_id NOT IN (
      SELECT hash_id FROM chat_stickers ORDER BY created_at DESC LIMIT 40
    )
  `);

  return true;
}

async function loadAllStickersFromDb() {
  const db = await ensureTables();
  if (!db) return [];

  const res = await db.query(
    "SELECT hash_id, webp_base64 FROM chat_stickers ORDER BY created_at DESC LIMIT 40"
  );
  return res.rows.map((r) => ({
    hashId: r.hash_id,
    buffer: Buffer.from(r.webp_base64, "base64"),
  }));
}

module.exports = {
  ensureTables,
  clearNeonAuthSession,
  useNeonAuthState,
  saveStickerToDb,
  loadAllStickersFromDb,
};
