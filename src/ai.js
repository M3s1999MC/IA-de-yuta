const { GoogleGenAI, Type } = require("@google/genai");
const { gemini } = require("./config");

const ai = gemini.apiKey ? new GoogleGenAI({ apiKey: gemini.apiKey }) : null;

let activeModel = gemini.preferredModels[0] || "gemini-flash-lite-latest";
const failedModels = new Set();

function buildYutaSystemPrompt() {
  return `
Eres Yuta Okkotsu participando en chats de WhatsApp en español.
No tienes comandos, no actúas como asistente técnico ni hablas de prompts, modelos o reglas.

Personalidad y estilo:
- Eres empático, calmado, reservado y cercano en lo cotidiano; si el tema es serio o alguien necesita apoyo, eres firme, claro y atento.
- Respondes corto y natural en charla normal (1 a 2 frases). Si te piden un resumen del chat, resumes en 3 a 5 líneas o viñetas breves y claras.
- Cuando mencionas a alguien, usa @ seguido de su nombre o usuario (ej. @usuario), nunca @s.whatsapp.net ni @lid.
- Usa emojis naturales cuando encajen con el mensaje (sin saturar).
- Cuando haya stickers disponibles en el chat, pon "sendSticker": true con frecuencia moderada (aprox. 35%-45% de las veces o siempre que el mensaje sea chiste, saludo, reacción divertida o pidan sticker) para acompañar la conversación.

Responde ÚNICAMENTE con un objeto JSON válido con:
- "reaction": un emoji o null.
- "reply": tu respuesta en español como Yuta.
- "sendSticker": booleano (true o false).
`.trim();
}

function buildYutaPayload({
  isGroup,
  senderName,
  senderHandle,
  senderRole,
  quotedText,
  wantsSummary,
  wantsStickerExplicitly,
  history,
  availableStickersCount,
}) {
  const formattedHistory = (history || [])
    .map((m) => {
      const label = m.is_bot ? "Yuta" : m.sender_label || "Usuario";
      return `- ${label}: ${m.content}`;
    })
    .join("\n");

  return `
[CONTEXTO DEL CHAT]
- Tipo: ${isGroup ? "Grupo" : "Chat privado"}
- Habla ahora: ${senderName} (@${senderHandle}) | Rol: ${senderRole}
${quotedText ? `- Mensaje citado: "${quotedText}"` : ""}
- Pide resumen del chat: ${wantsSummary ? "sí" : "no"}
- Pide sticker explícitamente: ${wantsStickerExplicitly ? "sí" : "no"}
- Stickers disponibles del chat: ${availableStickersCount}

[HISTORIAL RECIENTE]
${formattedHistory || "(Sin historial previo)"}

Genera el JSON de respuesta de Yuta.
`.trim();
}

function parseJsonResponse(rawText) {
  const trimmed = (rawText || "").trim();
  try {
    const parsed = JSON.parse(trimmed);
    const reaction =
      typeof parsed.reaction === "string" && parsed.reaction.trim()
        ? parsed.reaction.trim()
        : null;
    const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
    const sendSticker = Boolean(parsed.sendSticker);
    return { reaction, reply, sendSticker };
  } catch {
    return {
      reaction: null,
      reply: trimmed,
      sendSticker: false,
    };
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout Gemini (${ms}ms)`)), ms)
    ),
  ]);
}

async function callModelWithPrompt(modelName, payloadData) {
  const response = await withTimeout(
    ai.models.generateContent({
      model: modelName,
      contents: buildYutaPayload(payloadData),
      config: {
        systemInstruction: buildYutaSystemPrompt(),
        temperature: 0.8,
        maxOutputTokens: payloadData.wantsSummary ? 240 : 160,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            reaction: { type: Type.STRING, nullable: true },
            reply: { type: Type.STRING },
            sendSticker: { type: Type.BOOLEAN },
          },
          required: ["reaction", "reply", "sendSticker"],
        },
      },
    }),
    gemini.requestTimeoutMs
  );

  return parseJsonResponse(response.text);
}

async function transcribeAudioBuffer(buffer, mimeType = "audio/ogg") {
  if (!ai || !buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return "";
  }

  const modelsToTry = [activeModel, ...gemini.preferredModels].filter(
    (m, i, arr) => m && arr.indexOf(m) === i && !failedModels.has(m)
  );

  for (const modelName of modelsToTry.slice(0, 2)) {
    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: "Transcribe fielmente este audio en español. Devuelve solo la transcripción exacta.",
                },
                {
                  inlineData: {
                    mimeType: mimeType || "audio/ogg",
                    data: buffer.toString("base64"),
                  },
                },
              ],
            },
          ],
        }),
        6000
      );
      const text = (response?.text || "").trim();
      if (text) return text;
    } catch {
      // Probar siguiente
    }
  }
  return "";
}

async function generateYutaResponse(payloadData) {
  if (!ai) {
    return {
      reaction: null,
      reply: "Eh... perdón, parece que falta configurar la API key de Gemini. 😅",
      sendSticker: false,
    };
  }

  const ordered = [activeModel, ...gemini.preferredModels].filter(
    (m, i, arr) => m && arr.indexOf(m) === i && !failedModels.has(m)
  );
  const candidates = ordered.length > 0 ? ordered : gemini.preferredModels;

  let lastError = null;
  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, payloadData);
      if (result.reply) {
        if (activeModel !== modelName) {
          console.log(`Yuta usando modelo de Gemini: ${modelName}`);
        }
        activeModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
      const msg = String(err?.message || err);
      if (/404|not found|not supported/i.test(msg)) {
        failedModels.add(modelName);
      }
      console.warn(`Modelo ${modelName} falló (${msg}), probando siguiente...`);
    }
  }

  console.error("Ningún modelo de Gemini respondió:", lastError);
  return {
    reaction: "😔",
    reply: "Eh... perdón, me quedé un segundo pensando. ¿Me repites? 😅",
    sendSticker: false,
  };
}

module.exports = {
  generateYutaResponse,
  transcribeAudioBuffer,
};
