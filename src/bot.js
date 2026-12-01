const fs = require("fs");
const path = require("path");
const P = require("pino");
const baileysLib = require("@whiskeysockets/baileys");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = baileysLib;
const fetchLatestWaWebVersion = baileysLib.fetchLatestWaWebVersion;
const {
  authDir,
  historyLimit,
  triggerWord,
  port,
  qrToken,
  databaseUrl,
  publicUrl,
  pingIntervalMs,
  stickerPackUrls,
} = require("./config");
const { saveMessage, getRecentMessages } = require("./db");
const {
  useNeonAuthState,
  clearNeonAuthSession,
  saveStickerToDb,
  loadAllStickersFromDb,
} = require("./neonStore");
const { loadStickersFromPackUrls } = require("./stickerPacks");
const { generateYutaResponse, transcribeAudioBuffer } = require("./ai");
const { createQrApi } = require("./qrApi");
const { startKeepAlivePinger } = require("./pinger");

const stickersDir = path.resolve("data/stickers");
const COOLDOWN_MS = 3500;
const lastReplyAt = new Map();
const botSentMessageIds = new Set();
const fastHistoryCache = new Map();
const stickerPool = new Map();
const recentUsedStickers = [];

let isStarting = false;
let isConnectingSocket = false;
let reconnectTimer = null;

// --- Versión de WhatsApp Web (fix del 405 "client too old") ------------------
// WhatsApp rechaza con 405 las versiones antiguas antes de emitir el QR.
// fetchLatestBaileysVersion() lee un JSON de GitHub que puede quedar atrasado,
// así que se consulta la build real de web.whatsapp.com cuando es posible.
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
// Versión que WhatsApp aceptaba el 2026-12-01. Es solo un último recurso: puede
// caducar. Para fijar otra sin redeploy, define WA_VERSION en el entorno
// (por ejemplo 2,3000,1056665813 o 2.3000.1056665813).
const KNOWN_GOOD_WA_VERSION = [2, 3000, 1056665813];
const MAX_CONSECUTIVE_405 = 3;
const PAUSED_405_DELAY_MS = 10 * 60 * 1000;
const CORRUPT_SESSION_CODES = [
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
].filter((code) => code !== undefined);

let waVersionCache = { version: null, at: 0 };
let waVersionFailures = 0;
let waVersionBlockedUntil = 0;
let force405Refresh = false;
let consecutive405 = 0;

function parseEnvWaVersion() {
  const raw = process.env.WA_VERSION;
  if (!raw) return null;
  const parts = raw.split(/[.,\s]+/).filter(Boolean).map(Number);
  return parts.length === 3 && parts.every(Number.isInteger) ? parts : null;
}

// Nunca lanza: siempre devuelve una versión para poder abrir el socket.
// Orden: WA_VERSION (env) -> caché -> consulta en vivo -> última buena -> versión conocida.
async function getWaVersion({ force = false } = {}) {
  const pinned = parseEnvWaVersion();
  if (pinned) return pinned;

  if (!force && waVersionCache.version && Date.now() - waVersionCache.at < WA_VERSION_TTL_MS) {
    return waVersionCache.version;
  }
  // Tras un fallo (p. ej. 429) no se vuelve a consultar hasta que termine el enfriamiento.
  if (Date.now() < waVersionBlockedUntil) {
    return waVersionCache.version || KNOWN_GOOD_WA_VERSION;
  }

  try {
    if (typeof fetchLatestWaWebVersion !== "function") {
      throw new Error("esta versión de Baileys no exporta fetchLatestWaWebVersion");
    }
    const live = await fetchLatestWaWebVersion({ timeout: 10000 });
    if (!live || !Array.isArray(live.version) || live.isLatest === false) {
      throw new Error(live?.error?.message || "respuesta sin versión válida");
    }
    waVersionCache = { version: live.version, at: Date.now() };
    waVersionFailures = 0;
    waVersionBlockedUntil = 0;
    console.log(`Versión viva de WA Web: ${live.version.join(".")}`);
    return live.version;
  } catch (error) {
    waVersionFailures += 1;
    const cooldownMs = Math.min(60000 * 2 ** (waVersionFailures - 1), 30 * 60 * 1000);
    waVersionBlockedUntil = Date.now() + cooldownMs;
    const fallback = waVersionCache.version || KNOWN_GOOD_WA_VERSION;
    console.warn(
      `No se pudo consultar la versión viva de WA Web (${error.message}). Se usará ${fallback.join(".")} y no se volverá a consultar durante ${Math.round(cooldownMs / 1000)} s.`
    );
    return fallback;
  }
}

function ensureStickersDir() {
  fs.mkdirSync(stickersDir, { recursive: true });
}

async function hydrateStickers() {
  ensureStickersDir();
  for (const file of fs.readdirSync(stickersDir)) {
    if (!file.endsWith(".webp")) continue;
    const hashId = file.replace(/\.webp$/, "");
    try {
      const buf = fs.readFileSync(path.join(stickersDir, file));
      if (buf.length > 0) stickerPool.set(hashId, buf);
    } catch {
      // Ignorar archivo corrupto
    }
  }

  if (databaseUrl) {
    try {
      const rows = await loadAllStickersFromDb();
      for (const item of rows) {
        if (item.hashId && item.buffer?.length > 0) {
          stickerPool.set(item.hashId, item.buffer);
        }
      }
      console.log(`Stickers cargados en memoria: ${stickerPool.size}`);
    } catch (err) {
      console.warn("No se pudieron cargar stickers de Neon:", err?.message || err);
    }
  }

  if (Array.isArray(stickerPackUrls) && stickerPackUrls.length > 0) {
    loadStickersFromPackUrls(stickerPackUrls, 25)
      .then((packItems) => {
        let added = 0;
        for (const item of packItems) {
          if (!stickerPool.has(item.hashId) && item.buffer?.length > 0) {
            stickerPool.set(item.hashId, item.buffer);
            added++;
            if (databaseUrl) {
              saveStickerToDb(item.hashId, item.buffer).catch(() => {});
            }
          }
        }
        if (added > 0) {
          console.log(
            `Se añadieron ${added} stickers desde paquetes de Yuta (total: ${stickerPool.size})`
          );
        }
      })
      .catch(() => {});
  }
}

function pickRandomStickerBuffer() {
  const entries = Array.from(stickerPool.entries());
  if (entries.length === 0) return null;

  const unused = entries.filter(([id]) => !recentUsedStickers.includes(id));
  const candidates = unused.length > 0 ? unused : entries;
  const [chosenId, chosenBuffer] =
    candidates[Math.floor(Math.random() * candidates.length)];

  recentUsedStickers.push(chosenId);
  if (recentUsedStickers.length > 15) {
    recentUsedStickers.shift();
  }
  return chosenBuffer;
}

function trackBotSentMessage(msgKey) {
  if (msgKey?.id) {
    botSentMessageIds.add(msgKey.id);
    if (botSentMessageIds.size > 500) {
      const first = botSentMessageIds.values().next().value;
      botSentMessageIds.delete(first);
    }
  }
}

async function saveIncomingSticker(msg, sock, logger) {
  const stickerMsg = msg.message?.stickerMessage;
  if (!stickerMsg) return false;

  try {
    const buffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
    );
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
      return false;
    }

    const hashId = stickerMsg.fileSha256
      ? Buffer.from(stickerMsg.fileSha256).toString("hex").slice(0, 20)
      : `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (!stickerPool.has(hashId)) {
      stickerPool.set(hashId, buffer);
      if (stickerPool.size > 50) {
        const oldestKey = stickerPool.keys().next().value;
        stickerPool.delete(oldestKey);
      }

      ensureStickersDir();
      fs.writeFileSync(path.join(stickersDir, `${hashId}.webp`), buffer);

      if (databaseUrl) {
        saveStickerToDb(hashId, buffer).catch(() => {});
      }
      console.log(`Nuevo sticker guardado del chat (total: ${stickerPool.size})`);
    }
    return true;
  } catch (err) {
    console.warn("No se pudo guardar sticker del chat:", err?.message || err);
    return false;
  }
}

function pushFastHistory(chatId, entry) {
  const list = fastHistoryCache.get(chatId) || [];
  list.push(entry);
  if (list.length > 40) {
    list.splice(0, list.length - 40);
  }
  fastHistoryCache.set(chatId, list);
}

async function getFastHistory(chatId, limit) {
  const cached = fastHistoryCache.get(chatId);
  if (cached && cached.length > 0) {
    return cached.slice(-limit);
  }
  const fromDb = await getRecentMessages(chatId, limit);
  if (fromDb.length > 0) {
    fastHistoryCache.set(chatId, fromDb);
  }
  return fromDb;
}

function normalizeJid(jid = "") {
  return String(jid).split(":")[0].trim().toLowerCase();
}

function cleanPhoneNumber(raw = "") {
  return String(raw).replace(/\D/g, "");
}

function formatEightCharCode(code = "") {
  return String(code)
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
    .slice(0, 8);
}

function cleanDisplayHandle(name = "", fallbackJid = "") {
  const rawName = String(name || "").trim();
  if (rawName && !/^\+?\d{6,}$/.test(rawName)) {
    return rawName.replace(/\s+/g, "_");
  }
  const num = normalizeJid(fallbackJid).replace(/@.+$/, "").replace(/\D/g, "");
  return num || "usuario";
}

function classifySender(msg, sock) {
  const rawJid = normalizeJid(
    msg?.key?.participant || msg?.participant || msg?.key?.remoteJid || ""
  );
  const pushName = String(msg?.pushName || "").trim();
  const displayName = pushName || rawJid.split("@")[0] || "Usuario";
  const handle = cleanDisplayHandle(displayName, rawJid);

  const botSelfJid = normalizeJid(sock?.user?.id || "");
  const botSelfLid = normalizeJid(sock?.user?.lid || "");
  const msgId = String(msg?.key?.id || "");

  const isBot =
    Boolean(msg?.key?.fromMe) ||
    (rawJid && (rawJid === botSelfJid || rawJid === botSelfLid)) ||
    /^(BAE5|3EB0|F0E|A5)/i.test(msgId) ||
    (/\b(bot|assistant|ai\s*bot|sistema)\b/i.test(pushName) &&
      !/^meta\s*ai$/i.test(pushName));

  return {
    jid: rawJid,
    displayName,
    handle,
    role: isBot ? "bot" : "usuario_real",
  };
}

function getQuotedInfo(msg) {
  const ctx =
    msg?.message?.extendedTextMessage?.contextInfo ||
    msg?.message?.imageMessage?.contextInfo ||
    msg?.message?.videoMessage?.contextInfo ||
    msg?.message?.audioMessage?.contextInfo ||
    {};

  const quotedParticipant = normalizeJid(ctx.participant || "");
  const quotedStanzaId = ctx.stanzaId || "";
  const quotedText = String(
    ctx.quotedMessage?.conversation ||
      ctx.quotedMessage?.extendedTextMessage?.text ||
      ctx.quotedMessage?.imageMessage?.caption ||
      ctx.quotedMessage?.videoMessage?.caption ||
      ""
  ).trim();

  return { quotedParticipant, quotedStanzaId, quotedText };
}

function isReplyingToYuta(msg, sock, quotedInfo) {
  if (!quotedInfo) return false;
  if (quotedInfo.quotedStanzaId && botSentMessageIds.has(quotedInfo.quotedStanzaId)) {
    return true;
  }
  const botJid = normalizeJid(sock?.user?.id || "");
  const botLid = normalizeJid(sock?.user?.lid || "");
  const qPart = normalizeJid(quotedInfo.quotedParticipant || "");
  return Boolean(qPart && ((botJid && qPart === botJid) || (botLid && qPart === botLid)));
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return "";
  if (m.stickerMessage) return "[envió un sticker]";
  if (m.audioMessage) return "[envió un audio]";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();
}

function saysYuta(text) {
  const escaped = triggerWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

function isSummaryRequest(text = "") {
  return /\b(resumen|resume|resumir|qu[eé]\s+(pas[oó]|dijeron|hablaron)|de\s+qu[eé]\s+hablaron|ponme\s+al\s+d[ií]a)\b/i.test(
    String(text || "")
  );
}

function isStickerRequest(text = "") {
  return /\b(sticker|stickers|stiker|stikers)\b/i.test(String(text || ""));
}

function formatMentions(replyText, senderInfo) {
  let output = String(replyText || "").trim();
  output = output.replace(/@(\d{5,20})@(?:s\.whatsapp\.net|lid|g\.us)/gi, "@$1");
  output = output.replace(
    /(^|[\s([{"'¿¡])@(?:user|usuario)\b/gi,
    `$1@${senderInfo.handle}`
  );
  const mentions = senderInfo.jid ? [senderInfo.jid] : [];
  return { text: output, mentions };
}

async function startYutaBot() {
  if (isStarting) return;
  isStarting = true;

  await hydrateStickers();

  let activeSock = null;
  let pendingPhone = cleanPhoneNumber(process.env.PAIR_PHONE || "");
  let reconnectAttempts = 0;

  async function requestCodeForPhone(phoneInput) {
    const phone = cleanPhoneNumber(phoneInput);
    if (!phone || phone.length < 8) {
      throw new Error(
        "Número inválido. Escríbelo con código de país, sin + ni espacios (ej. 573001234567)."
      );
    }

    pendingPhone = phone;

    if (!activeSock || !activeSock.ws?.isOpen) {
      throw new Error(
        "La conexión con WhatsApp aún se está iniciando. Espera 3 segundos y vuelve a intentarlo."
      );
    }

    if (activeSock.authState?.creds?.registered) {
      throw new Error("El bot ya está vinculado a WhatsApp.");
    }

    const rawCode = await activeSock.requestPairingCode(phone);
    const code8 = formatEightCharCode(rawCode);

    if (!code8 || code8.length < 6) {
      throw new Error("WhatsApp no devolvió un código válido.");
    }

    qrApi.setPairingCode(code8, phone);
    console.log(`Código de vinculación para ${phone}: ${code8}`);
    return code8;
  }

  const qrApi = createQrApi({
    port,
    token: qrToken,
    onRequestPairingCode: requestCodeForPhone,
  });

  startKeepAlivePinger({
    baseUrl: publicUrl,
    intervalMs: pingIntervalMs,
  });

  function scheduleReconnect(reasonCode) {
    if (reconnectTimer) return;
    reconnectAttempts += 1;

    const isVersionRejected = reasonCode === 405;
    if (isVersionRejected) {
      // Un 405 suele indicar versión de WA Web rechazada: renovarla en el próximo intento.
      force405Refresh = true;
      consecutive405 += 1;
    } else {
      consecutive405 = 0;
    }

    // Si falla 8 veces seguidas con un error que indica sesión corrupta, limpiar la sesión de Neon.
    // Nunca se borra la sesión por un 405: ese error no tiene que ver con las credenciales.
    if (
      reconnectAttempts === 8 &&
      databaseUrl &&
      CORRUPT_SESSION_CODES.includes(reasonCode)
    ) {
      console.warn(
        "Demasiados cierres seguidos por sesión corrupta; limpiando sesión vieja de Neon para permitir vinculación limpia..."
      );
      clearNeonAuthSession("yuta-bot").catch(() => {});
    }

    let delayMs = Math.min(5000 * 2 ** Math.min(reconnectAttempts - 1, 4), 60000);
    if (isVersionRejected && consecutive405 >= MAX_CONSECUTIVE_405) {
      delayMs = PAUSED_405_DELAY_MS;
      console.error(
        `Se detectaron ${consecutive405} cierres seguidos con código 405. Se espaciarán los reintentos a ${Math.round(delayMs / 60000)} min para no saturar a WhatsApp; revisa WA_VERSION o los logs.`
      );
    }
    console.log(
      `Conexión de WhatsApp cerrada (código: ${reasonCode || "n/a"}, intento ${reconnectAttempts}). Reintentando en ${Math.round(delayMs / 1000)}s...`
    );

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectSocket().catch((err) => {
        console.error("Error al reconectar socket:", err?.message || err);
        scheduleReconnect("error");
      });
    }, delayMs);
  }

  async function connectSocket() {
    if (isConnectingSocket) return;
    isConnectingSocket = true;

    try {
      const { state, saveCreds } = databaseUrl
        ? await useNeonAuthState("yuta-bot")
        : await useMultiFileAuthState(authDir);
      const logger = P({ level: "silent" });

      const version = await getWaVersion({ force: force405Refresh });
      force405Refresh = false;
      console.log(`Iniciando socket con WA Web ${version.join(".")}`);

      if (activeSock?.ws?.close) {
        try {
          activeSock.ws.close();
        } catch {
          // Ignorar
        }
      }

      const sock = makeWASocket({
        version,
        auth: state,
        logger,
        browser: ["YutaBot", "Chrome", "124.0.0"],
        connectTimeoutMs: 25000,
        keepAliveIntervalMs: 25000,
        markOnlineOnConnect: false,
      });

      activeSock = sock;
      sock.ev.on("creds.update", saveCreds);

      sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
          consecutive405 = 0;
          qrApi.setQr(qr);
          console.log("Nuevo QR listo en la ruta /qr.");
        }

        if (
          connection === "connecting" &&
          !sock.authState.creds.registered &&
          pendingPhone
        ) {
          setTimeout(async () => {
            try {
              if (!sock.authState?.creds?.registered && pendingPhone) {
                const rawCode = await sock.requestPairingCode(pendingPhone);
                const code8 = formatEightCharCode(rawCode);
                if (code8) {
                  qrApi.setPairingCode(code8, pendingPhone);
                  console.log(`Código de 8 caracteres para ${pendingPhone}: ${code8}`);
                }
              }
            } catch (err) {
              console.warn(
                "No se pudo pedir el código automáticamente:",
                err?.message || err
              );
            }
          }, 2500);
        }

        if (connection === "open") {
          isConnectingSocket = false;
          reconnectAttempts = 0;
          consecutive405 = 0;
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          pendingPhone = "";
          qrApi.setConnected();
          console.log("Yuta AI Bot conectado a WhatsApp.");
        } else if (connection === "close") {
          isConnectingSocket = false;
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;

          if (isLoggedOut) {
            console.log("Sesión cerrada desde WhatsApp (loggedOut).");
            if (databaseUrl) {
              clearNeonAuthSession("yuta-bot").catch(() => {});
            }
            return;
          }

          scheduleReconnect(statusCode);
        }
      });

      sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (type !== "notify") return;

        const msg = messages[0];
        if (!msg?.message) return;

        if (msg.key?.fromMe && msg.key?.id && botSentMessageIds.has(msg.key.id)) {
          return;
        }
        if (msg.key?.fromMe) return;

        const chatId = msg.key.remoteJid;
        if (!chatId || chatId === "status@broadcast") return;

        const isGroup = chatId.endsWith("@g.us");
        const senderInfo = classifySender(msg, sock);

        if (msg.message.stickerMessage) {
          saveIncomingSticker(msg, sock, logger).catch(() => {});
        }

        let text = extractText(msg);
        if (!text) return;

        const quotedInfo = getQuotedInfo(msg);
        const calledYuta = saysYuta(text);
        const repliedToYuta = isReplyingToYuta(msg, sock, quotedInfo);
        const shouldRespond = calledYuta || repliedToYuta;

        if (msg.message.audioMessage && shouldRespond) {
          try {
            const audioBuffer = await downloadMediaMessage(
              msg,
              "buffer",
              {},
              {
                logger,
                reuploadRequest: sock.updateMediaMessage,
              }
            );
            const transcript = await transcribeAudioBuffer(
              audioBuffer,
              msg.message.audioMessage.mimetype || "audio/ogg"
            );
            if (transcript) {
              text = `[Audio]: "${transcript}"`;
            }
          } catch {
            // Mantener marcador básico
          }
        }

        const userEntry = {
          chat_id: chatId,
          sender_label: senderInfo.displayName,
          is_bot: 0,
          content: text,
          created_at: Date.now(),
        };
        pushFastHistory(chatId, userEntry);
        saveMessage({
          chatId,
          senderLabel: senderInfo.displayName,
          isBot: false,
          content: text,
        }).catch(() => {});

        if (!shouldRespond) {
          return;
        }

        const now = Date.now();
        if (now - (lastReplyAt.get(chatId) || 0) < COOLDOWN_MS) {
          return;
        }

        try {
          sock.sendPresenceUpdate("composing", chatId).catch(() => {});

          const history = await getFastHistory(chatId, historyLimit);
          const availableStickersCount = stickerPool.size;
          const wantsSummary = isSummaryRequest(text);
          const wantsStickerExplicitly = isStickerRequest(text);

          const aiResult = await generateYutaResponse({
            isGroup,
            senderName: senderInfo.displayName,
            senderHandle: senderInfo.handle,
            senderRole: senderInfo.role,
            quotedText: quotedInfo.quotedText,
            wantsSummary,
            wantsStickerExplicitly,
            history,
            availableStickersCount,
          });

          sock.sendPresenceUpdate("paused", chatId).catch(() => {});

          if (aiResult.reaction) {
            sock
              .sendMessage(chatId, {
                react: {
                  text: aiResult.reaction,
                  key: msg.key,
                },
              })
              .catch(() => {});
          }

          const cleanReply =
            String(aiResult.reply || "").trim() ||
            "Eh... aquí estoy, te escucho. 😅";
          const formatted = formatMentions(cleanReply, senderInfo);
          lastReplyAt.set(chatId, Date.now());

          pushFastHistory(chatId, {
            chat_id: chatId,
            sender_label: "Yuta",
            is_bot: 1,
            content: formatted.text,
            created_at: Date.now(),
          });
          saveMessage({
            chatId,
            senderLabel: "Yuta",
            isBot: true,
            content: formatted.text,
          }).catch(() => {});

          const sent = await sock.sendMessage(
            chatId,
            {
              text: formatted.text,
              mentions: formatted.mentions,
            },
            { quoted: msg }
          );
          trackBotSentMessage(sent?.key);

          const shouldSendSticker =
            availableStickersCount > 0 &&
            (Boolean(aiResult.sendSticker) || wantsStickerExplicitly);

          if (shouldSendSticker) {
            const stickerBuf = pickRandomStickerBuffer();
            if (stickerBuf) {
              const sentSticker = await sock.sendMessage(chatId, {
                sticker: stickerBuf,
              });
              trackBotSentMessage(sentSticker?.key);
            }
          }
        } catch (err) {
          console.error("Error procesando mensaje en", chatId, err);
        }
      });
    } catch (err) {
      isConnectingSocket = false;
      console.error("Error creando socket de WhatsApp:", err?.message || err);
      scheduleReconnect("init_error");
    }
  }

  await connectSocket();
}

module.exports = {
  startYutaBot,
};
