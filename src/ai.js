const { GoogleGenAI, Type } = require("@google/genai");
const { gemini } = require("./config");

const ai = gemini.apiKey ? new GoogleGenAI({ apiKey: gemini.apiKey }) : null;

let cachedModels = [];
let cacheExpiresAt = 0;
let lastWorkingModel = null;

function normalizeModelName(name = "") {
  return String(name).replace(/^models\//, "").trim();
}

function supportsGenerateContent(modelInfo) {
  const actions = modelInfo?.supportedActions;
  if (Array.isArray(actions) && actions.length > 0) {
    return actions.includes("generateContent");
  }
  return true;
}

async function discoverCompatibleModels(forceRefresh = false) {
  if (!ai) return [];

  const now = Date.now();
  if (!forceRefresh && cachedModels.length > 0 && now < cacheExpiresAt) {
    return cachedModels;
  }

  try {
    const pager = await ai.models.list();
    const discovered = [];

    for await (const item of pager) {
      if (!supportsGenerateContent(item)) continue;
      const cleanName = normalizeModelName(item.name);
      if (
        !cleanName ||
        cleanName.includes("embedding") ||
        cleanName.includes("imagen") ||
        cleanName.includes("veo") ||
        cleanName.includes("lyria") ||
        cleanName.includes("aqa") ||
        cleanName.includes("tts")
      ) {
        continue;
      }
      discovered.push(cleanName);
    }

    const uniqueDiscovered = [...new Set(discovered)];
    const ordered = [];
    const addIfAvailable = (m) => {
      if (uniqueDiscovered.includes(m) && !ordered.includes(m)) {
        ordered.push(m);
      }
    };

    if (lastWorkingModel) addIfAvailable(lastWorkingModel);
    for (const pref of gemini.preferredModels) addIfAvailable(pref);
    for (const found of uniqueDiscovered) addIfAvailable(found);

    cachedModels = ordered.length > 0 ? ordered : [...gemini.preferredModels];
    cacheExpiresAt = now + gemini.modelCacheMs;
    return cachedModels;
  } catch (err) {
    console.warn("No se pudo listar modelos dinámicamente, usando respaldo:", err?.message || err);
    return [...gemini.preferredModels];
  }
}

function buildYutaSystemPrompt() {
  return `
Eres Yuta Okkotsu participando en chats de WhatsApp en español.
No tienes comandos, no actúas como asistente técnico ni hablas de prompts, modelos o reglas.

Personalidad y tono:
- Eres empático, calmado, reservado y maduro en lo cotidiano; si la situación lo exige, pasas a un tono sereno, firme y claro.
- Entiendes el hilo del chat, quién habla y qué se está comentando sin perder naturalidad.
- Cuando te piden un resumen o qué pasó en el chat, resumes lo ocurrido en este chat en 3 a 5 líneas o viñetas breves y claras, sin inventar nada ni mezclar otras conversaciones.
- Cuando alguien está mal, cansado o tiene un problema, escuchas con empatía y das apoyo real.
- Cuando mencionas a alguien, usa @ seguido de su nombre o usuario (ej. @usuario), nunca @s.whatsapp.net ni @lid.
- Usa emojis con naturalidad cuando encajen (sin saturar) y decide si conviene enviar un sticker guardado del chat cuando aporte al tono.

Responde ÚNICAMENTE con un JSON válido con:
- "reaction": un emoji o null.
- "reply": tu respuesta como Yuta en español.
- "sendSticker": booleano (true/false).
`.trim();
}

function buildYutaPayload({
  isGroup,
  senderName,
  senderHandle,
  senderRole,
  quotedText,
  wantsSummary,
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
- Stickers guardados disponibles: ${availableStickersCount}

[HISTORIAL RECIENTE DEL CHAT]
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

async function transcribeAudioBuffer(buffer, mimeType = "audio/ogg") {
  if (!ai || !buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return "";
  }

  const candidates = await discoverCompatibleModels(false);
  for (const modelName of candidates) {
    try {
      const response = await ai.models.generateContent({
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
      });
      const text = (response?.text || "").trim();
      if (text) return text;
    } catch {
      // Probar siguiente modelo si el actual no acepta audio
    }
  }
  return "";
}

async function callModelWithPrompt(modelName, payloadData) {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: buildYutaPayload(payloadData),
    config: {
      systemInstruction: buildYutaSystemPrompt(),
      temperature: 0.8,
      maxOutputTokens: payloadData.wantsSummary ? 260 : 180,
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
  });

  return parseJsonResponse(response.text);
}

async function generateYutaResponse(payloadData) {
  if (!ai) {
    return {
      reaction: null,
      reply: "Eh... perdón, parece que falta configurar la API key de Gemini. 😅",
      sendSticker: false,
    };
  }

  let candidates = await discoverCompatibleModels(false);
  let lastError = null;

  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, payloadData);
      if (result.reply) {
        if (lastWorkingModel !== modelName) {
          console.log(`Yuta usando modelo de Gemini: ${modelName}`);
        }
        lastWorkingModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
      console.warn(`Modelo ${modelName} falló, probando siguiente...`);
    }
  }

  candidates = await discoverCompatibleModels(true);
  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, payloadData);
      if (result.reply) {
        lastWorkingModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
    }
  }

  console.error("Ningún modelo de Gemini respondió:", lastError);
  return {
    reaction: "😔",
    reply: "Eh... perdón, tuve un problema para responderte ahorita. ¿Me lo repites? 😔",
    sendSticker: false,
  };
}

module.exports = {
  generateYutaResponse,
  transcribeAudioBuffer,
};
