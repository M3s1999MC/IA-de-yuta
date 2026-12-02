import pg from 'pg';
import config from './config.js';

const { Pool } = pg;
const log = (...a) => console.log('[db]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pool = null;

/** Quita parámetros de la URL que chocan con el objeto ssl explícito. */
function cleanConnectionString(raw) {
  try {
    const url = new URL(raw);
    url.searchParams.delete('sslmode');
    url.searchParams.delete('channel_binding');
    return url.toString();
  } catch {
    return raw;
  }
}

function getPool() {
  if (pool) return pool;
  if (!config.databaseUrl) throw new Error('DATABASE_URL no está definida');
  pool = new Pool({
    connectionString: cleanConnectionString(config.databaseUrl),
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 20_000,
    keepAlive: true,
  });
  pool.on('error', (err) => log('error en el pool:', err.message));
  return pool;
}

function isTransient(err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  return (
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', '57P01', '57P03', '08000', '08003', '08006'].includes(code) ||
    /Connection terminated|timeout|terminating connection/i.test(msg)
  );
}

export async function query(text, params = [], { retries = 2 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await getPool().query(text, params);
    } catch (err) {
      lastErr = err;
      if (!isTransient(err) || i === retries) break;
      await sleep(600 * 2 ** i);
    }
  }
  throw lastErr;
}

export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignorar */
    }
    throw err;
  } finally {
    client.release();
  }
}

async function safe(sql, label) {
  try {
    await query(sql, [], { retries: 1 });
  } catch (err) {
    log(`aviso (${label}):`, err.message);
  }
}

export async function initSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS whatsapp_auth (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id          BIGSERIAL PRIMARY KEY,
      chat_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      sender_id   TEXT,
      sender_name TEXT,
      text        TEXT NOT NULL,
      from_me     BOOLEAN NOT NULL DEFAULT false,
      ts          TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_stickers (
      id           BIGSERIAL PRIMARY KEY,
      chat_id      TEXT NOT NULL,
      hash         TEXT NOT NULL,
      data         BYTEA NOT NULL,
      size         INTEGER NOT NULL DEFAULT 0,
      use_count    INTEGER NOT NULL DEFAULT 1,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);

  // Compatibilidad con tablas creadas por versiones anteriores del bot.
  const alters = [
    'ALTER TABLE whatsapp_auth ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()',
    'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS message_id TEXT',
    'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS sender_id TEXT',
    'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS sender_name TEXT',
    'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS from_me BOOLEAN NOT NULL DEFAULT false',
    'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS ts TIMESTAMPTZ NOT NULL DEFAULT now()',
    'ALTER TABLE chat_stickers ADD COLUMN IF NOT EXISTS size INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE chat_stickers ADD COLUMN IF NOT EXISTS use_count INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE chat_stickers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now()',
    'ALTER TABLE chat_stickers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()',
  ];
  for (const sql of alters) await safe(sql, 'alter');

  await safe('CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_uniq ON chat_messages (chat_id, message_id)', 'índice mensajes');
  await safe('CREATE INDEX IF NOT EXISTS chat_messages_chat_ts_idx ON chat_messages (chat_id, ts DESC)', 'índice ts');
  await safe('CREATE UNIQUE INDEX IF NOT EXISTS chat_stickers_uniq ON chat_stickers (chat_id, hash)', 'índice stickers');

  log('esquema listo');
}

/** Inicializa el esquema con reintentos (Neon puede tardar en despertar). */
export async function initWithRetry(maxAttempts = 8) {
  let delay = 1500;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initSchema();
      schedulePrune();
      return;
    } catch (err) {
      log(`init falló (${attempt}/${maxAttempts}):`, err.message);
      if (attempt === maxAttempts) throw err;
      await sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

// ───────────────────────── Mensajes ─────────────────────────

export async function saveMessage({ chatId, messageId, senderId, senderName, text, fromMe, ts }) {
  if (!chatId || !messageId || !text) return;
  await query(
    `INSERT INTO chat_messages (chat_id, message_id, sender_id, sender_name, text, from_me, ts)
     VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7 / 1000.0))
     ON CONFLICT (chat_id, message_id) DO NOTHING`,
    [chatId, messageId, senderId || null, senderName || null, String(text).slice(0, 4000), !!fromMe, ts || Date.now()],
  );
}

export async function getRecentMessages(chatId, limit = 60) {
  const { rows } = await query(
    `SELECT message_id, sender_id, sender_name, text, from_me,
            (EXTRACT(EPOCH FROM ts) * 1000)::bigint AS ts
       FROM chat_messages
      WHERE chat_id = $1
      ORDER BY ts DESC, id DESC
      LIMIT $2`,
    [chatId, limit],
  );
  return rows.reverse().map((r) => ({
    id: r.message_id,
    senderId: r.sender_id,
    name: r.sender_name || 'Alguien',
    text: r.text,
    fromMe: r.from_me,
    ts: Number(r.ts),
  }));
}

// ───────────────────────── Stickers ─────────────────────────

export async function saveSticker(chatId, hash, data) {
  await query(
    `INSERT INTO chat_stickers (chat_id, hash, data, size)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (chat_id, hash)
     DO UPDATE SET last_seen_at = now(), use_count = chat_stickers.use_count + 1`,
    [chatId, hash, data, data.length],
  );
  await query(
    `DELETE FROM chat_stickers
      WHERE chat_id = $1
        AND id NOT IN (
          SELECT id FROM chat_stickers WHERE chat_id = $1
           ORDER BY last_seen_at DESC LIMIT $2
        )`,
    [chatId, config.db.stickersPerChatLimit],
  );
}

export async function loadStickers(limit = config.db.stickerLoadLimit) {
  const { rows } = await query(
    `SELECT chat_id, hash, data FROM chat_stickers ORDER BY last_seen_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

// ───────────────────────── Mantenimiento ─────────────────────────

export async function pruneOld() {
  await query(`DELETE FROM chat_messages WHERE ts < now() - ($1 || ' days')::interval`, [
    String(config.db.messageRetentionDays),
  ]);
}

let pruneTimer = null;
function schedulePrune() {
  if (pruneTimer) return;
  pruneOld().catch((e) => log('prune falló:', e.message));
  pruneTimer = setInterval(() => pruneOld().catch((e) => log('prune falló:', e.message)), 6 * 60 * 60 * 1000);
  pruneTimer.unref?.();
}

export async function closePool() {
  clearInterval(pruneTimer);
  pruneTimer = null;
  if (pool) {
    const p = pool;
    pool = null;
    await p.end().catch(() => {});
  }
}
