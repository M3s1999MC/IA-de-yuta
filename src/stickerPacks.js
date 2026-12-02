import crypto from 'node:crypto';
import config from './config.js';
import * as db from './db.js';

const log = (...a) => console.log('[stickers]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const packStickers = new Map(); // hash -> Buffer (paquetes remotos)
const chatStickers = new Map(); // chatId -> Map(hash -> Buffer) (recibidos en el chat)
const lastSent = new Map(); // chatId -> hash

const stats = { urlsTotal: 0, packsLoading: false, packsLoaded: 0, packsFailed: 0, storedLoaded: 0 };

const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 40);

export function isWebp(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  );
}

async function fetchBuffer(url) {
  const { fetchTimeoutMs, maxBytes } = config.stickers;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(fetchTimeoutMs),
    redirect: 'follow',
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; MeliodasBot/2.0)',
      accept: 'image/webp,application/json;q=0.9,*/*;q=0.5',
    },
  });
  if (res.status === 429) {
    const err = new Error('HTTP 429');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  // Los JSON pueden ser más grandes que un sticker, pero con tope razonable.
  if (declared > maxBytes * 4) throw new Error('archivo demasiado grande');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes * 4) throw new Error('archivo demasiado grande');
  return buf;
}

async function fetchWithRetry(url, attempts = 2) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetchBuffer(url);
    } catch (err) {
      lastErr = err;
      if (i < attempts) await sleep(err.rateLimited ? 3000 : 1000 * i);
    }
  }
  throw lastErr;
}

function addPackSticker(buf) {
  if (!isWebp(buf) || buf.length > config.stickers.maxBytes) return false;
  packStickers.set(hashOf(buf), buf);
  stats.packsLoaded = packStickers.size;
  return true;
}

function extractUrls(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.stickers) ? json.stickers : [];
  return list
    .map((item) => (typeof item === 'string' ? item : item?.url || item?.image || item?.file))
    .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
}

async function loadUrl(url, depth = 0) {
  const buf = await fetchWithRetry(url);
  if (isWebp(buf)) {
    addPackSticker(buf);
    return;
  }
  if (depth > 0) throw new Error('contenido no es webp');
  let json;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('la URL no es un .webp ni un JSON válido');
  }
  const urls = extractUrls(json).slice(0, config.stickers.maxPerPack);
  if (!urls.length) throw new Error('el JSON no contiene URLs de stickers');
  for (const u of urls) {
    try {
      await loadUrl(u, depth + 1);
    } catch (err) {
      stats.packsFailed++;
      log(`sticker omitido (${u}): ${err.message}`);
    }
    await sleep(250);
  }
}

/** Carga los paquetes en segundo plano: no bloquea el arranque. */
export function loadStickerPacksInBackground() {
  const urls = (config.stickerPackUrls || []).filter(Boolean);
  stats.urlsTotal = urls.length;
  if (!urls.length) {
    log('sin stickerPackUrls configuradas; se usarán solo los stickers recibidos en los chats');
    return;
  }
  stats.packsLoading = true;
  const timer = setTimeout(async () => {
    for (const url of urls) {
      try {
        await loadUrl(url);
      } catch (err) {
        stats.packsFailed++;
        log(`paquete falló (${url}): ${err.message}`);
      }
      await sleep(500);
    }
    stats.packsLoading = false;
    log(`paquetes cargados: ${packStickers.size} stickers (${stats.packsFailed} fallos)`);
  }, 2000);
  timer.unref?.();
}

/** Recupera los stickers guardados en Neon (en segundo plano). */
export async function loadStoredStickers() {
  try {
    const rows = await db.loadStickers();
    for (const row of rows) {
      const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
      if (!isWebp(buf)) continue;
      let map = chatStickers.get(row.chat_id);
      if (!map) {
        map = new Map();
        chatStickers.set(row.chat_id, map);
      }
      if (map.size < config.stickers.maxPerChat) map.set(row.hash, buf);
    }
    stats.storedLoaded = rows.length;
    log(`stickers recuperados de Neon: ${rows.length}`);
  } catch (err) {
    log('no se pudieron cargar los stickers de Neon:', err.message);
  }
}

/** Guarda un sticker recibido en un chat (memoria + Neon). */
export function rememberChatSticker(chatId, buf) {
  if (!chatId || !isWebp(buf) || buf.length > config.stickers.maxBytes) return null;
  const hash = hashOf(buf);
  let map = chatStickers.get(chatId);
  if (!map) {
    map = new Map();
    chatStickers.set(chatId, map);
  }
  if (map.has(hash)) {
    map.delete(hash); // se re-inserta para marcarlo como el más reciente
  } else if (map.size >= config.stickers.maxPerChat) {
    map.delete(map.keys().next().value);
  }
  map.set(hash, buf);
  db.saveSticker(chatId, hash, buf).catch((err) => log('no se pudo guardar sticker en Neon:', err.message));
  return hash;
}

export function hasStickers(chatId) {
  return (chatStickers.get(chatId)?.size || 0) > 0 || packStickers.size > 0;
}

/** Elige un sticker combinando los del chat y los de los paquetes. */
export function pickSticker(chatId) {
  const chatList = [...(chatStickers.get(chatId)?.entries() || [])];
  const packList = [...packStickers.entries()];
  let pool;
  if (chatList.length && packList.length) pool = Math.random() < 0.5 ? chatList : packList;
  else pool = chatList.length ? chatList : packList;
  if (!pool.length) return null;
  let candidates = pool.filter(([hash]) => hash !== lastSent.get(chatId));
  if (!candidates.length) candidates = pool;
  const [hash, buf] = candidates[Math.floor(Math.random() * candidates.length)];
  lastSent.set(chatId, hash);
  return buf;
}

export function stickerStats() {
  let chatTotal = 0;
  for (const map of chatStickers.values()) chatTotal += map.size;
  return { ...stats, packStickers: packStickers.size, chatStickers: chatTotal };
}
