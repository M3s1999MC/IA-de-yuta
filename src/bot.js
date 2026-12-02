import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  downloadMediaMessage,
  getContentType,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
} from '@whiskeysockets/baileys';
import config from './config.js';
import * as db from './db.js';
import { useNeonAuthState, clearAuthState, isRegisteredCreds } from './neonStore.js';
import { generateReply, transcribeAudio } from './ai.js';
import { rememberChatSticker, pickSticker, hasStickers } from './stickerPacks.js';

const log = (...a) => console.log('[bot]', ...a);
const logger = pino({ level: 'silent' });

// ═════════════════════════════ Estado ═════════════════════════════

const status = {
  state: 'idle', // idle | connecting | waiting-auth | open | reconnecting | closed | replaced | forbidden | stopped
  registered: false,
  me: null,
  qrDataUrl: null,
  qrAt: null,
  pairCode: null,
  pairPhone: null,
  pairCodeAt: null,
  attempts: 0,
  nextRetryAt: null,
  lastDisconnect: null,
  version: null,
  versionSource: 'librería',
  startedAt: Date.now(),
};

let sock = null;
let generation = 0;
let starting = false;
let stopped = false;
let authCtx = null; // { state, saveCreds }
let reconnectTimer = null;
let stableTimer = null;
let count405 = 0;
let restartBursts = [];
let pending = null; // solicitud de código de emparejamiento en curso

// ═════════════════════════════ Utilidades ═════════════════════════════

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const userOf = (jid) => String(jid || '').split('@')[0].split(':')[0];
const sameUser = (a, b) => !!a && !!b && userOf(a) === userOf(b);
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
const toNumber = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v));
const httpError = (httpStatus, message) => Object.assign(new Error(message), { httpStatus });

function capSet(set, max) {
  while (set.size > max) set.delete(set.values().next().value);
}

const REASONS = {
  401: 'sesión cerrada desde el teléfono',
  403: 'cuenta restringida',
  405: 'conexión rechazada (versión o bloqueo temporal)',
  408: 'tiempo de espera agotado',
  411: 'multi-dispositivo incompatible',
  428: 'conexión cerrada',
  440: 'sesión reemplazada por otro dispositivo',
  500: 'sesión corrupta',
  503: 'servicio no disponible',
  515: 'reinicio requerido tras vincular',
};

function disconnectCode(lastDisconnect) {
  const e = lastDisconnect?.error;
  return e?.output?.statusCode ?? e?.output?.payload?.statusCode ?? e?.data?.statusCode ?? null;
}

// ═════════════════════════════ Versión de WhatsApp Web ═════════════════════════════

const versionCache = { version: null, source: 'librería', at: 0, blockedUntil: 0 };

function validVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
}

/**
 * Devuelve la versión cacheada o la consulta con tolerancia a 429/errores.
 * Si no hay ninguna disponible devuelve null y Baileys usa la versión incluida en la librería.
 */
async function resolveVersion() {
  const now = Date.now();
  const fresh = versionCache.version && now - versionCache.at < config.whatsapp.versionTtlMs;
  if (fresh || now < versionCache.blockedUntil) return versionCache.version;

  for (const url of config.whatsapp.versionUrls) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(config.whatsapp.versionFetchTimeoutMs),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; MeliodasBot/2.0)' },
      });
      if (res.status === 429) {
        log(`versión de WhatsApp Web: 429 en ${new URL(url).host}`);
        versionCache.blockedUntil = Math.max(versionCache.blockedUntil, now + config.whatsapp.version429CooldownMs);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!validVersion(json?.version)) throw new Error('formato de versión inválido');
      versionCache.version = json.version;
      versionCache.source = new URL(url).host;
      versionCache.at = Date.now();
      versionCache.blockedUntil = 0;
      log('versión de WhatsApp Web:', json.version.join('.'), `(${versionCache.source})`);
      return versionCache.version;
    } catch (err) {
      log(`no se pudo leer la versión en ${new URL(url).host}: ${err.message}`);
    }
  }
  versionCache.blockedUntil = Math.max(versionCache.blockedUntil, Date.now() + config.whatsapp.versionErrorCooldownMs);
  if (!versionCache.version) log('usando la versión incluida en Baileys como respaldo');
  return versionCache.version;
}

// ═════════════════════════════ Reconexión ═════════════════════════════

function backoffDelay(attempt) {
  const { baseMs, maxMs } = config.reconnect;
  const raw = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(raw * (0.85 + Math.random() * 0.3));
}

function clearTimers() {
  clearTimeout(reconnectTimer);
  clearTimeout(stableTimer);
  reconnectTimer = null;
  stableTimer = null;
  status.nextRetryAt = null;
}

function scheduleReconnect(reason, { delayMs = null, countAttempt = true, minDelayMs = 0 } = {}) {
  if (stopped) return;
  clearTimeout(reconnectTimer);

  if (countAttempt && !status.registered && status.attempts >= config.reconnect.maxAttemptsUnpaired) {
    status.state = 'idle';
    status.nextRetryAt = null;
    log(`sin dispositivo vinculado tras ${status.attempts} intentos: en espera. Usa /qr para reiniciar la conexión.`);
    return;
  }

  let delay = delayMs ?? backoffDelay(status.attempts);
  delay = Math.max(delay, minDelayMs);
  if (countAttempt) status.attempts++;

  status.state = 'reconnecting';
  status.nextRetryAt = Date.now() + delay;
  log(`reconectando en ${Math.round(delay / 1000)}s (${reason}; intento ${status.attempts})`);
  reconnectTimer = setTimeout(() => {
    status.nextRetryAt = null;
    startSocket().catch((err) => log('error al iniciar socket:', err.message));
  }, delay);
}

async function wipeSessionAndRestart(reason) {
  log(`limpiando sesión en Neon (${reason})`);
  try {
    await clearAuthState();
  } catch (err) {
    log('no se pudo limpiar la sesión:', err.message);
  }
  status.registered = false;
  status.me = null;
  status.attempts = 0;
  count405 = 0;
  scheduleReconnect(`sesión limpiada: ${reason}`, { delayMs: 3000, countAttempt: false });
}

function teardownSocket() {
  if (!sock) return;
  const old = sock;
  sock = null;
  try {
    for (const event of ['connection.update', 'creds.update', 'messages.upsert']) old.ev.removeAllListeners(event);
  } catch {
    /* ignorar */
  }
  try {
    old.end(undefined);
  } catch {
    /* ignorar */
  }
}

async function handleClose(gen, lastDisconnect) {
  clearTimeout(stableTimer);
  const code = disconnectCode(lastDisconnect);
  const reason = REASONS[code] || lastDisconnect?.error?.message || 'desconocido';
  status.lastDisconnect = { code, reason, at: Date.now() };
  status.qrDataUrl = null;
  status.pairCode = null;
  status.state = 'closed';
  log(`conexión cerrada: código ${code ?? '?'} (${reason})`);

  if (stopped || gen !== generation) return;
  teardownSocket();

  switch (code) {
    case 515: {
      // Reinicio normal tras vincular. Se limita para evitar ráfagas.
      const now = Date.now();
      restartBursts = restartBursts.filter((t) => now - t < config.reconnect.restartBurstWindowMs);
      restartBursts.push(now);
      if (restartBursts.length <= config.reconnect.restartBurstLimit) {
        scheduleReconnect('reinicio requerido', { delayMs: 800, countAttempt: false });
      } else {
        scheduleReconnect('demasiados reinicios seguidos');
      }
      return;
    }
    case 401:
      return wipeSessionAndRestart('sesión cerrada (401)');
    case 500:
    case 411:
      return wipeSessionAndRestart(`sesión inválida (${code})`);
    case 440:
      status.state = 'replaced';
      log('sesión reemplazada por otro dispositivo: no se reconecta automáticamente');
      return;
    case 403:
      status.state = 'forbidden';
      log('WhatsApp rechazó la cuenta (403): no se reconecta automáticamente');
      return;
    case 405: {
      count405++;
      versionCache.at = 0; // fuerza releer la versión en el siguiente intento (respeta el cooldown de 429)
      if (count405 >= config.reconnect.max405BeforeWipe && status.registered) {
        return wipeSessionAndRestart(`${count405} rechazos 405 seguidos`);
      }
      return scheduleReconnect('rechazo 405', { minDelayMs: config.reconnect.minMsOn405 });
    }
    default:
      return scheduleReconnect(`código ${code ?? '?'}`);
  }
}

// ═════════════════════════════ Emparejamiento por código ═════════════════════════════

export function sanitizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  digits = digits.replace(/^00/, '');
  if (digits.length === 10 && digits.startsWith('3')) digits = config.pair.defaultCountryCode + digits;
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function formatPairCode(raw) {
  const code = String(raw || '').toUpperCase();
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function currentPair() {
  return { code: status.pairCode, phone: status.pairPhone, generatedAt: status.pairCodeAt };
}

function settlePending(fn, value) {
  if (!pending) return;
  const p = pending;
  pending = null;
  clearTimeout(p.timer);
  fn === 'resolve' ? p.resolve(value) : p.reject(value);
}

async function issuePairing(s, gen) {
  if (!pending || pending.issuing || gen !== generation || s !== sock) return;
  pending.issuing = true;
  const { phone } = pending;
  try {
    const raw = await s.requestPairingCode(phone);
    if (gen !== generation) throw new Error('el socket cambió mientras se generaba el código');
    status.pairCode = formatPairCode(raw);
    status.pairPhone = phone;
    status.pairCodeAt = Date.now();
    log(`código de emparejamiento generado para +${phone}: ${status.pairCode}`);
    settlePending('resolve', currentPair());
  } catch (err) {
    log('no se pudo generar el código:', err.message);
    settlePending('reject', httpError(502, `WhatsApp no aceptó la solicitud: ${err.message}`));
  }
}

/**
 * Solicita un código de 8 caracteres sin reiniciar un socket que ya está esperando vinculación.
 */
export async function requestPairing(phoneRaw) {
  const phone = sanitizePhone(phoneRaw || config.pairPhone);
  if (!phone) {
    throw httpError(400, 'Número inválido. Usa el formato internacional solo con dígitos, por ejemplo 573001234567.');
  }
  if (status.registered && status.state !== 'waiting-auth') {
    throw httpError(409, 'Ya hay un dispositivo vinculado. Usa «Limpiar sesión» para vincular otro número.');
  }

  // Reutiliza un código reciente del mismo número (evita invalidarlo con otra solicitud).
  if (
    status.pairCode &&
    status.pairPhone === phone &&
    sock &&
    Date.now() - status.pairCodeAt < config.pair.reuseMs
  ) {
    return currentPair();
  }
  if (pending) {
    if (pending.phone !== phone) throw httpError(409, 'Ya hay una solicitud de código en curso con otro número. Espera unos segundos.');
    return pending.promise;
  }

  stopped = false;
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  pending = { phone, issuing: false, resolve, reject, promise, timer: null };
  pending.timer = setTimeout(() => {
    settlePending(
      'reject',
      httpError(504, 'WhatsApp no respondió a tiempo. Espera unos segundos y vuelve a intentarlo.'),
    );
  }, config.pair.timeoutMs);

  if (sock && status.state === 'waiting-auth') {
    // El socket ya completó el handshake: se pide el código sin reiniciarlo.
    issuePairing(sock, generation);
  } else if (!sock && !starting) {
    clearTimeout(reconnectTimer);
    status.attempts = 0;
    startSocket().catch((err) => settlePending('reject', httpError(500, err.message)));
  }
  // Si el socket está conectando, el evento `qr` disparará issuePairing.
  return promise;
}

// ═════════════════════════════ Ciclo de vida del socket ═════════════════════════════

async function startSocket() {
  if (stopped || starting) return;
  starting = true;
  try {
    clearTimeout(reconnectTimer);
    teardownSocket();
    status.state = 'connecting';
    status.qrDataUrl = null;
    status.pairCode = null;

    const gen = ++generation;
    const { state, saveCreds } = await useNeonAuthState();
    authCtx = { state, saveCreds };
    status.registered = isRegisteredCreds(state.creds);

    const version = await resolveVersion();
    status.version = version ? version.join('.') : null;
    status.versionSource = version ? versionCache.source : 'librería';

    // Si hubo otro arranque mientras se leía la sesión, se descarta este.
    if (gen !== generation || stopped) return;

    const socketConfig = {
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
      emitOwnEvents: false,
      connectTimeoutMs: config.whatsapp.connectTimeoutMs,
      keepAliveIntervalMs: config.whatsapp.keepAliveIntervalMs,
      defaultQueryTimeoutMs: config.whatsapp.queryTimeoutMs,
      getMessage: async () => undefined,
    };
    // Importante: si `version` fuese undefined sobrescribiría el valor por defecto de Baileys.
    if (version) socketConfig.version = version;

    const s = makeWASocket(socketConfig);
    sock = s;

    s.ev.on('creds.update', () => {
      authCtx?.saveCreds().catch((err) => log('no se pudieron guardar las credenciales:', err.message));
      status.registered = isRegisteredCreds(state.creds);
    });
    s.ev.on('connection.update', (update) => {
      onConnectionUpdate(gen, s, update).catch((err) => log('error en connection.update:', err.message));
    });
    s.ev.on('messages.upsert', (event) => onMessages(gen, s, event));
  } catch (err) {
    log('fallo al crear el socket:', err.message);
    scheduleReconnect('error al crear el socket');
  } finally {
    starting = false;
  }
}

async function onConnectionUpdate(gen, s, update) {
  if (gen !== generation || s !== sock) return;
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    status.state = 'waiting-auth';
    status.qrAt = Date.now();
    try {
      status.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 320, errorCorrectionLevel: 'M' });
    } catch (err) {
      log('no se pudo renderizar el QR:', err.message);
    }
    if (!status.registered) {
      // El primer `qr` confirma que el handshake terminó: es el momento correcto para pedir el código.
      if (pending && !pending.issuing) {
        await issuePairing(s, gen);
      } else if (!pending && !status.pairCode && config.pairPhone) {
        pending = { phone: config.pairPhone, issuing: false, resolve() {}, reject() {}, promise: null, timer: null };
        await issuePairing(s, gen);
      }
    }
  }

  if (connection === 'connecting' && status.state !== 'waiting-auth') status.state = 'connecting';

  if (connection === 'open') {
    status.state = 'open';
    status.registered = true;
    status.qrDataUrl = null;
    status.pairCode = null;
    status.pairPhone = null;
    status.me = s.user?.id ? jidNormalizedUser(s.user.id) : null;
    status.lastDisconnect = null;
    settlePending('reject', httpError(409, 'El dispositivo ya quedó vinculado.'));
    log(`conectado como ${status.me}`);
    clearTimeout(stableTimer);
    stableTimer = setTimeout(() => {
      status.attempts = 0;
      count405 = 0;
      restartBursts = [];
    }, config.reconnect.stableAfterMs);
  }

  if (connection === 'close') await handleClose(gen, lastDisconnect);
}

// ═════════════════════════════ Mensajes ═════════════════════════════

const chatMemory = new Map(); // chatId -> entradas recientes
const hydrated = new Set();
const seenIds = new Set();
const sentIds = new Set();
const lastReplyAt = new Map();
const userLastAt = new Map();
const replyTimes = new Map();
const lastStickerAt = new Map();
const chatQueues = new Map();

async function hydrate(chatId) {
  if (hydrated.has(chatId)) return;
  hydrated.add(chatId);
  try {
    const rows = await db.getRecentMessages(chatId, config.chat.hydrateSize);
    const mem = chatMemory.get(chatId) || [];
    chatMemory.set(chatId, [...rows, ...mem].slice(-config.chat.memorySize));
  } catch (err) {
    log('no se pudo cargar el historial:', err.message);
  }
}

function pushHistory(chatId, entry) {
  const list = chatMemory.get(chatId) || [];
  list.push(entry);
  while (list.length > config.chat.memorySize) list.shift();
  chatMemory.set(chatId, list);
  db.saveMessage({
    chatId,
    messageId: entry.id,
    senderId: entry.senderId,
    senderName: entry.name,
    text: entry.text,
    fromMe: entry.fromMe,
    ts: entry.ts,
  }).catch((err) => log('no se pudo guardar el mensaje:', err.message));
}

function extractText(c) {
  return (
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    c.documentMessage?.caption ||
    ''
  ).trim();
}

function enqueue(chatId, task) {
  const prev = chatQueues.get(chatId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .catch((err) => log('error procesando mensaje:', err.message))
    .finally(() => {
      if (chatQueues.get(chatId) === next) chatQueues.delete(chatId);
    });
  chatQueues.set(chatId, next);
}

function onMessages(gen, s, { messages, type }) {
  if (gen !== generation || s !== sock || type !== 'notify') return;
  for (const msg of messages) {
    const chatId = msg?.key?.remoteJid;
    if (!chatId) continue;
    enqueue(chatId, () => processMessage(s, msg));
  }
}

const RE_STICKER = /\b(sticker|stickers|stiker|stikers|pegatina|pegatinas)\b/;
const RE_SUMMARY = /\b(resumen|resume|resumir|resumeme|resumenes|que (me )?(perdi|paso|pasaron)|ponme al dia|ponme al corriente)\b/;
const RE_TRANSCRIBE = /\b(transcrib\w*|pasa(lo|la)? a texto|que dice (el|ese|este|esa|esta) (audio|nota)|que dijo (el|ese|este) audio)\b/;

function buildParticipants(chatId, senderJid, senderName) {
  const list = [{ jid: senderJid, name: senderName }];
  const seen = new Set([userOf(senderJid)]);
  const mem = chatMemory.get(chatId) || [];
  for (let i = mem.length - 1; i >= 0 && list.length < 8; i--) {
    const m = mem[i];
    if (m.fromMe || !m.senderId || seen.has(userOf(m.senderId))) continue;
    seen.add(userOf(m.senderId));
    list.push({ jid: m.senderId, name: m.name });
  }
  return list;
}

/** Convierte marcadores {@N} en menciones limpias (@numero + array mentions). */
function resolveMentions(text, participants) {
  const mentioned = new Set();
  let count = 0;
  let out = text.replace(/\{@(\d+)\}/g, (_, d) => {
    const p = participants[Number(d) - 1];
    if (!p) return '';
    if (count >= config.chat.maxMentions) return p.name;
    count++;
    mentioned.add(p.jid);
    return `@${userOf(p.jid)}`;
  });
  out = out.replace(/\{@[^}]*\}/g, '').replace(/[ \t]{2,}/g, ' ').trim();
  return { text: out, mentions: [...mentioned] };
}

function randomFallback() {
  const list = config.fallbackMessages;
  return list[Math.floor(Math.random() * list.length)];
}

async function fetchAudio(s, msg, info) {
  const audio = info.audio;
  if ((audio.seconds || 0) > config.chat.maxAudioSeconds) {
    throw new Error(`audio demasiado largo (${audio.seconds}s)`);
  }
  const target =
    info.type === 'audioMessage'
      ? msg
      : {
          key: {
            remoteJid: info.chatId,
            id: info.ctx.stanzaId,
            participant: info.ctx.participant,
            fromMe: false,
          },
          message: info.ctx.quotedMessage,
        };
  const buffer = await downloadMediaMessage(target, 'buffer', {}, { logger, reuploadRequest: s.updateMediaMessage });
  if (buffer.length > config.chat.maxAudioBytes) throw new Error('audio demasiado pesado');
  return buffer;
}

async function downloadSticker(s, msg, chatId) {
  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: s.updateMediaMessage });
    rememberChatSticker(chatId, buffer);
  } catch (err) {
    log('no se pudo descargar el sticker:', err.message);
  }
}

async function processMessage(s, msg) {
  const key = msg.key;
  const chatId = key.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) return;
  if (!msg.message || key.fromMe) return;
  if (sentIds.has(key.id)) return;

  const dedupeKey = `${chatId}:${key.id}`;
  if (seenIds.has(dedupeKey)) return;
  seenIds.add(dedupeKey);
  capSet(seenIds, 1000);

  const isGroup = chatId.endsWith('@g.us');
  const ts = (toNumber(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000;
  if (Date.now() - ts > config.chat.maxMessageAgeMs) return;
  // Anti-bucle: ignora mensajes de otros bots hechos con Baileys dentro de grupos.
  if (isGroup && String(key.id || '').startsWith('BAE5')) return;

  const content = normalizeMessageContent(msg.message);
  if (!content) return;
  const type = getContentType(content);
  const senderJid = isGroup ? key.participant || msg.participant : chatId;
  if (!senderJid) return;
  const senderName = (msg.pushName || '').trim() || userOf(senderJid);
  const text = extractText(content);
  const ctx = content[type]?.contextInfo;

  await hydrate(chatId);

  // Stickers recibidos: se guardan para reutilizarlos; no generan respuesta.
  if (type === 'stickerMessage') {
    pushHistory(chatId, { id: key.id, senderId: senderJid, name: senderName, text: '[sticker]', fromMe: false, ts });
    await downloadSticker(s, msg, chatId);
    return;
  }

  const label = text || (type === 'audioMessage' ? '[audio]' : type === 'imageMessage' ? '[imagen]' : type === 'videoMessage' ? '[video]' : '');
  if (!label) return;
  pushHistory(chatId, { id: key.id, senderId: senderJid, name: senderName, text: label, fromMe: false, ts });

  // ¿Debe responder el bot?
  const botJid = s.user?.id ? jidNormalizedUser(s.user.id) : null;
  const botLid = s.user?.lid ? jidNormalizedUser(s.user.lid) : null;
  const mentionedList = ctx?.mentionedJid || [];
  const isMentioned = mentionedList.some((j) => sameUser(j, botJid) || sameUser(j, botLid));
  const isReplyToBot = !!ctx?.participant && (sameUser(ctx.participant, botJid) || sameUser(ctx.participant, botLid));
  const nt = norm(text);
  const hasTrigger = nt.includes(config.triggerWord);

  const quoted = ctx?.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : null;
  const quotedAudio = quoted?.audioMessage || null;
  const directAudio = type === 'audioMessage' ? content.audioMessage : null;

  const addressed = !isGroup || hasTrigger || isMentioned || isReplyToBot;
  if (!addressed) return;

  // En grupos solo se transcribe un audio si lo citan y llaman al bot.
  const audio = isGroup ? (hasTrigger || isMentioned ? quotedAudio : null) : directAudio || quotedAudio;
  if (!text && !audio) return;

  await respond(s, msg, {
    chatId,
    isGroup,
    senderJid,
    senderName,
    text,
    nt,
    type,
    ctx,
    audio,
    ts,
  });
}

function passesCooldown(chatId, senderJid) {
  const now = Date.now();
  const cd = config.chat.cooldown;
  if (now - (lastReplyAt.get(chatId) || 0) < cd.perChatMs) return false;
  if (now - (userLastAt.get(`${chatId}:${senderJid}`) || 0) < cd.perUserMs) return false;
  const times = (replyTimes.get(chatId) || []).filter((t) => now - t < 60_000);
  if (times.length >= cd.maxPerMinutePerChat) {
    replyTimes.set(chatId, times);
    return false;
  }
  times.push(now);
  replyTimes.set(chatId, times);
  lastReplyAt.set(chatId, now);
  userLastAt.set(`${chatId}:${senderJid}`, now);
  return true;
}

async function sendText(s, chatId, text, mentions, quotedMsg) {
  const content = mentions?.length ? { text, mentions } : { text };
  const sent = await s.sendMessage(chatId, content, { quoted: quotedMsg });
  if (sent?.key?.id) {
    sentIds.add(sent.key.id);
    capSet(sentIds, 500);
  }
  return sent;
}

function recordOwnReply(chatId, sent, text) {
  pushHistory(chatId, {
    id: sent?.key?.id || `own-${Date.now()}`,
    senderId: status.me,
    name: config.botName,
    text,
    fromMe: true,
    ts: Date.now(),
  });
}

async function respond(s, msg, info) {
  const { chatId, isGroup, senderJid, senderName, text, nt, audio } = info;
  if (!passesCooldown(chatId, senderJid)) return;

  const wantsSticker = RE_STICKER.test(nt);
  const wantsSummary = RE_SUMMARY.test(nt);
  const wantsTranscribe = RE_TRANSCRIBE.test(nt);

  s.sendPresenceUpdate('composing', chatId).catch(() => {});

  try {
    // 1) Audio → transcripción
    let transcript = null;
    if (audio) {
      try {
        const buffer = await fetchAudio(s, msg, { ...info, audio });
        transcript = await transcribeAudio(buffer, audio.mimetype);
      } catch (err) {
        log('transcripción falló:', err.message);
        const sent = await sendText(s, chatId, config.audioFallbackMessage, [], msg);
        recordOwnReply(chatId, sent, config.audioFallbackMessage);
        return;
      }
      if (wantsTranscribe && transcript) {
        const out = `🎙️ *Transcripción del audio:*\n${transcript.slice(0, 3500)}`;
        const sent = await sendText(s, chatId, out, [], msg);
        recordOwnReply(chatId, sent, out);
        return;
      }
    }

    // 2) Respuesta de Meliodas
    const participants = buildParticipants(chatId, senderJid, senderName);
    const mem = chatMemory.get(chatId) || [];
    const n = wantsSummary ? config.chat.summarySize : config.chat.contextSize;
    const history = mem.slice(-(n + 1), -1);
    const stickersAvailable = hasStickers(chatId);

    let replyText = '';
    let modelWantsSticker = false;
    try {
      const result = await generateReply({
        userName: senderName,
        userText: text,
        transcript,
        isGroup,
        history,
        participants,
        wantsSummary,
        wantsSticker,
        stickersAvailable,
      });
      replyText = result.reply;
      modelWantsSticker = result.sticker;
    } catch (err) {
      log('Gemini falló:', err.message);
    }

    let mentions = [];
    if (replyText) {
      const resolved = resolveMentions(replyText, participants);
      replyText = resolved.text;
      mentions = resolved.mentions;
    }
    // Regla: SIEMPRE se responde con texto, nunca solo con sticker.
    if (!replyText) {
      replyText = randomFallback();
      mentions = [];
      modelWantsSticker = false;
    }
    if (transcript && !text && !isGroup) replyText = `🎙️ _${transcript.slice(0, 600)}_\n\n${replyText}`;

    const sent = await sendText(s, chatId, replyText, mentions, msg);
    recordOwnReply(chatId, sent, replyText);

    // 3) Sticker (opcional y moderado), siempre después del texto
    const now = Date.now();
    const spontaneous =
      modelWantsSticker &&
      Math.random() < config.stickers.chance &&
      now - (lastStickerAt.get(chatId) || 0) > config.stickers.minIntervalMs;
    if ((wantsSticker || spontaneous) && stickersAvailable) {
      const buf = pickSticker(chatId);
      if (buf) {
        await sleep(600);
        const stickerSent = await s.sendMessage(chatId, { sticker: buf });
        if (stickerSent?.key?.id) {
          sentIds.add(stickerSent.key.id);
          capSet(sentIds, 500);
        }
        lastStickerAt.set(chatId, Date.now());
      }
    }
  } finally {
    s.sendPresenceUpdate('paused', chatId).catch(() => {});
  }
}

// ═════════════════════════════ API pública ═════════════════════════════

export async function start() {
  stopped = false;
  await startSocket();
}

export async function restart() {
  stopped = false;
  clearTimers();
  settlePending('reject', httpError(409, 'Conexión reiniciada manualmente.'));
  status.attempts = 0;
  count405 = 0;
  restartBursts = [];
  await startSocket();
}

/** Elimina la sesión guardada en Neon y arranca una vinculación limpia. */
export async function resetSession() {
  stopped = false;
  clearTimers();
  settlePending('reject', httpError(409, 'Sesión reiniciada manualmente.'));
  generation++; // invalida cualquier evento pendiente del socket anterior
  teardownSocket();
  const deleted = await clearAuthState();
  status.registered = false;
  status.me = null;
  status.qrDataUrl = null;
  status.pairCode = null;
  status.pairPhone = null;
  status.lastDisconnect = null;
  status.attempts = 0;
  count405 = 0;
  restartBursts = [];
  await sleep(1000);
  await startSocket();
  return { deleted };
}

export async function stop() {
  stopped = true;
  clearTimers();
  settlePending('reject', httpError(503, 'El servicio se está deteniendo.'));
  generation++;
  teardownSocket();
  status.state = 'stopped';
}

export function getPublicStatus() {
  const now = Date.now();
  return {
    state: status.state,
    registered: status.registered,
    me: status.me,
    qr: status.qrDataUrl,
    qrAgeSec: status.qrAt && status.qrDataUrl ? Math.round((now - status.qrAt) / 1000) : null,
    pairCode: status.pairCode,
    pairPhone: status.pairPhone,
    pairCodeAgeSec: status.pairCodeAt && status.pairCode ? Math.round((now - status.pairCodeAt) / 1000) : null,
    pairPending: !!pending,
    attempts: status.attempts,
    nextRetryInSec: status.nextRetryAt ? Math.max(0, Math.round((status.nextRetryAt - now) / 1000)) : null,
    lastDisconnect: status.lastDisconnect,
    whatsappVersion: status.version,
    versionSource: status.versionSource,
    uptimeSec: Math.round((now - status.startedAt) / 1000),
  };
}
