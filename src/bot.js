const P = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} = require("@whiskeysockets/baileys");
const { authDir, historyLimit, triggerWord } = require("./config");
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

function saysYuta(text) {
  const escaped = triggerWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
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

    // Guarda siempre el mensaje para conservar el contexto del chat
    saveMessage({
      chatId,
      senderLabel,
      isBot: false,
      content: text,
    });

    // Solo responde si el mensaje dice "Yuta"
    if (!saysYuta(text)) {
      return;
    }

    try {
      await sock.sendPresenceUpdate("composing", chatId);

      const history = getRecentMessages(chatId, historyLimit);
      const aiResult = await generateYutaResponse({
        isGroup,
        history,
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
    } catch (err) {
      console.error("Error procesando mensaje en", chatId, err);
    }
  });
}

module.exports = {
  startYutaBot,
};
