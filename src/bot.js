const fs = require("fs");
const path = require("path");
const P = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");
const {
  authDir,
  historyLimit,
  triggerWord,
  port,
  qrToken,
  databaseUrl,
  publicUrl,
  pingIntervalMs,
} = require("./config");
const { saveMessage, getRecentMessages } = require("./db");
const { useNeonAuthState } = require("./neonStore");
const { generateYutaResponse, transcribeAudioBuffer } = require("./ai");
const { createQrApi } = require("./qrApi");
const { startKeepAlivePinger } = require("./pinger");

const stickersDir = path.resolve("data/stickers");
const COOLDOWN_MS = 5000;
const lastReplyAt = new Map();
const botSentMessageIds = new Set();
const recentStickerFiles = [];

let isStarting = false;

function ensureStickersDir() {
  fs.mkdirSync(stickersDir, { recursive: true });
}

function getSavedStickers() {
  ensureStickersDir();
  return fs
    .readdirSync(stickersDir)
    .filter((f) => f.endsWith(".webp"))
    .map((f) => path.join(stickersDir, f));
}

function pickRandomSticker() {
  const files = getSavedStickers();
  if (files.length === 0) return null;

  const unused = files.filter((f) => !recentStickerFiles.includes(f));
  const pool = unused.length > 0 ? unused : files;
  const chosen = pool[Math.floor(Math.random() * pool.length)];

  recentStickerFiles.push(chosen);
  if (recentStickerFiles.length > 12) {
    recentStickerFiles.shift();
  }
  return chosen;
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

async function saveIncomingSticker(msg, logger) {
  const stickerMsg = msg.message?.stickerMessage;
  if (!stickerMsg) return false;

  try {
    ensureStickersDir();
    const buffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      {
        logger,
        reuploadRequest: async () => msg,
      }
    );
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
      return false;
    }

    const hashHex = stickerMsg.fileSha256
      ? Buffer.from(stickerMsg.fileSha256).toString("hex").slice(0, 16)
      : `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const filePath = path.join(stickersDir, `${hashHex}.webp`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buffer);
    }
    return true;
  } catch (err) {
    console.warn("No se pudo guardar sticker del chat:", err?.message || err);
    return false;
  }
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

  let activeSock = null;
  let pendingPhone = cleanPhoneNumber(process.env.PAIR_PHONE || "");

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

  async function connectSocket() {
    const { state, saveCreds } = databaseUrl
      ? await useNeonAuthState("yuta-bot")
      : await useMultiFileAuthState(authDir);
    const logger = P({ level: "silent" });

    const sock = makeWASocket({
      auth: state,
      logger,
    });

    activeSock = sock;
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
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
        }, 2000);
      }

      if (connection === "open") {
        pendingPhone = "";
        qrApi.setConnected();
        console.log("Yuta AI Bot conectado a WhatsApp.");
      } else if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = code !== DisconnectReason.loggedOut;
        console.log(
          "Conexión de WhatsApp cerrada. Reconectando:",
          shouldReconnect
        );
        if (shouldReconnect) {
          setTimeout(() => {
            connectSocket().catch((err) =>
              console.error("Error al reconectar socket:", err)
            );
          }, 3000);
        }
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
        await saveIncomingSticker(msg, logger);
      }

      let text = extractText(msg);

      if (msg.message.audioMessage) {
        try {
          const audioBuffer = await downloadMediaMessage(
            msg,
            "buffer",
            {},
            {
              logger,
              reuploadRequest: async () => msg,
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
          // Si no se puede descargar el audio, conserva el marcador básico
        }
      }

      if (!text) return;

      await saveMessage({
        chatId,
        senderLabel: senderInfo.displayName,
        isBot: false,
        content: text,
      });

      const quotedInfo = getQuotedInfo(msg);
      const calledYuta = saysYuta(text);
      const repliedToYuta = isReplyingToYuta(msg, sock, quotedInfo);

      if (!calledYuta && !repliedToYuta) {
        return;
      }

      const now = Date.now();
      if (now - (lastReplyAt.get(chatId) || 0) < COOLDOWN_MS) {
        return;
      }

      try {
        await sock.sendPresenceUpdate("composing", chatId);

        const history = await getRecentMessages(chatId, historyLimit);
        const availableStickersCount = getSavedStickers().length;
        const wantsSummary = isSummaryRequest(text);

        const aiResult = await generateYutaResponse({
          isGroup,
          senderName: senderInfo.displayName,
          senderHandle: senderInfo.handle,
          senderRole: senderInfo.role,
          quotedText: quotedInfo.quotedText,
          wantsSummary,
          history,
          availableStickersCount,
        });

        await sock.sendPresenceUpdate("paused", chatId);

        if (aiResult.reaction) {
          await sock.sendMessage(chatId, {
            react: {
              text: aiResult.reaction,
              key: msg.key,
            },
          });
        }

        if (aiResult.reply) {
          const formatted = formatMentions(aiResult.reply, senderInfo);
          lastReplyAt.set(chatId, Date.now());

          await saveMessage({
            chatId,
            senderLabel: "Yuta",
            isBot: true,
            content: formatted.text,
          });

          const sent = await sock.sendMessage(
            chatId,
            {
              text: formatted.text,
              mentions: formatted.mentions,
            },
            { quoted: msg }
          );
          trackBotSentMessage(sent?.key);
        }

        if (aiResult.sendSticker) {
          const stickerPath = pickRandomSticker();
          if (stickerPath) {
            const sentSticker = await sock.sendMessage(chatId, {
              sticker: fs.readFileSync(stickerPath),
            });
            trackBotSentMessage(sentSticker?.key);
          }
        }
      } catch (err) {
        console.error("Error procesando mensaje en", chatId, err);
      }
    });
  }

  await connectSocket();
}

module.exports = {
  startYutaBot,
};
