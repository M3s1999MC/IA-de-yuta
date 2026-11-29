const fs = require("fs");
const P = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  jidNormalizedUser,
} = require("@whiskeysockets/baileys");
const { authDir, historyLimit, aliases, stickers } = require("./config");
const { saveMessage, getRecentMessages } = require("./db");
const { generateYutaResponse } = require("./ai");

function extractText(msg) {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();
}

function getQuotedSender(msg) {
  return (
    msg.message?.extendedTextMessage?.contextInfo?.participant || null
  );
}

function isBotMentioned(msg, botJid) {
  const mentioned =
    msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  if (!botJid) return false;
  const normalizedBot = jidNormalizedUser(botJid);
  return mentioned.some((j) => jidNormalizedUser(j) === normalizedBot);
}

function isReplyingToBot(msg, botJid) {
  const quotedParticipant = getQuotedSender(msg);
  if (!quotedParticipant || !botJid) return false;
  return jidNormalizedUser(quotedParticipant) === jidNormalizedUser(botJid);
}

function mentionsAlias(text) {
  const lower = text.toLowerCase();
  return aliases.some((alias) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(lower);
  });
}

function shouldRespondInChat({ isGroup, msg, text, botJid }) {
  if (!isGroup) return true;
  return (
    isBotMentioned(msg, botJid) ||
    isReplyingToBot(msg, botJid) ||
    mentionsAlias(text)
  );
}

async function startYutaBot() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const logger = P({ level: "silent" });

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: true,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("Yuta AI Bot conectado a WhatsApp.");
    } else if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("Conexión cerrada. Reconectando:", shouldReconnect);
      if (shouldReconnect) {
        startYutaBot();
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    const msg = messages[0];
    if (!msg?.message || msg.key.fromMe) return;

    const chatId = msg.key.remoteJid;
    if (!chatId || chatId === "status@broadcast") return;

    const text = extractText(msg);
    if (!text) return;

    const isGroup = chatId.endsWith("@g.us");
    const senderLabel =
      msg.pushName ||
      (msg.key.participant || chatId).split("@")[0];

    // Siempre guardamos contexto del chat para que Yuta entienda la conversación
    saveMessage({
      chatId,
      senderLabel,
      isBot: false,
      content: text,
    });

    const botJid = sock.user?.id || sock.user?.lid;
    if (!shouldRespondInChat({ isGroup, msg, text, botJid })) {
      return;
    }

    try {
      await sock.sendPresenceUpdate("composing", chatId);

      const history = getRecentMessages(chatId, historyLimit);
      const availableStickers = Object.entries(stickers)
        .filter(([, filePath]) => fs.existsSync(filePath))
        .map(([key]) => key);

      const aiResult = await generateYutaResponse({
        isGroup,
        history,
        availableStickers,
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
        saveMessage({
          chatId,
          senderLabel: "Yuta",
          isBot: true,
          content: aiResult.reply,
        });

        await sock.sendMessage(
          chatId,
          { text: aiResult.reply },
          { quoted: msg }
        );
      }

      if (aiResult.stickerKey && stickers[aiResult.stickerKey]) {
        const stickerPath = stickers[aiResult.stickerKey];
        if (fs.existsSync(stickerPath)) {
          await sock.sendMessage(chatId, {
            sticker: fs.readFileSync(stickerPath),
          });
        }
      }
    } catch (err) {
      console.error("Error procesando mensaje en", chatId, err);
    }
  });
}

module.exports = {
  startYutaBot,
};
