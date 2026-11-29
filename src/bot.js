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
const { generateYutaResponse } = require("./ai");
const { createQrApi } = require("./qrApi");
const { startKeepAlivePinger } = require("./pinger");

const stickersDir = path.resolve("data/stickers");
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
  const idx = Math.floor(Math.random() * files.length);
  return files[idx];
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

function cleanPhoneNumber(raw = "") {
  return String(raw).replace(/\D/g, "");
}

function formatEightCharCode(code = "") {
  return String(code)
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
    .slice(0, 8);
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return "";
  if (m.stickerMessage) return "[envió un sticker]";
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
      if (!msg?.message || msg.key.fromMe) return;

      const chatId = msg.key.remoteJid;
      if (!chatId || chatId === "status@broadcast") return;

      const isGroup = chatId.endsWith("@g.us");
      const senderLabel =
        msg.pushName || (msg.key.participant || chatId).split("@")[0];

      if (msg.message.stickerMessage) {
        await saveIncomingSticker(msg, logger);
      }

      const text = extractText(msg);
      if (!text) return;

      await saveMessage({
        chatId,
        senderLabel,
        isBot: false,
        content: text,
      });

      if (!saysYuta(text)) {
        return;
      }

      try {
        await sock.sendPresenceUpdate("composing", chatId);

        const history = await getRecentMessages(chatId, historyLimit);
        const availableStickersCount = getSavedStickers().length;
        const aiResult = await generateYutaResponse({
          isGroup,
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
          await saveMessage({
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

        if (aiResult.sendSticker) {
          const stickerPath = pickRandomSticker();
          if (stickerPath) {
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

  await connectSocket();
}

module.exports = {
  startYutaBot,
};
