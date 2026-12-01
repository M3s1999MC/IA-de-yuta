const { GoogleGenAI } = require("@google/genai");
const { gemini } = require("./config");

const ai = gemini.apiKey ? new GoogleGenAI({ apiKey: gemini.apiKey }) : null;

let activeModel = gemini.preferredModels[0] || "gemini-flash-lite-latest";
let discoveredModelsCache = [];
let discoveredExpiresAt = 0;
const failedModels = new Set();

function normalizeModelName(name = "") {
  return String(name).replace(/^models\//, "").trim();
}

function isExcludedModel(name = "") {
  return (
    !name ||
    name.includes("embedding") ||
    name.includes("imagen") ||
    name.includes("veo") ||
    name.includes("lyria") ||
    name.includes("aqa") ||
    name.includes("tts")
  );
}

async function discoverModels(forceRefresh = false) {
  if (!ai) return [];

  const now = Date.now();
  if (!forceRefresh && discoveredModelsCache.length > 0 && now < discoveredExpiresAt) {
    return discoveredModelsCache;
  }

  try {
    const pager = await ai.models.list();
    const list = [];

    for await (const item of pager) {
      const actions = item?.supportedActions;
      if (Array.isArray(actions) && actions.length > 0 && !actions.includes("generateContent")) {
        continue;
      }
      const clean = normalizeModelName(item?.name);
      if (isExcludedModel(clean) || failedModels.has(clean)) continue;
      if (!list.includes(clean)) list.push(clean);
    }

    if (list.length > 0) {
      discoveredModelsCache = list;
      discoveredExpiresAt = now + gemini.modelCacheMs;
    }
    return discoveredModelsCache;
  } catch {
    return [];
  }
}

async function getCandidateModels() {
  const discovered = await discoverModels(false);
  const rawList = [
    activeModel,
    ...gemini.preferredModels,
    ...discovered.filter((m) => /flash|gemma|pro/i.test(m)),
  ];

  return [...new Set(rawList.map(normalizeModelName))].filter(
    (m) => m && !isExcludedModel(m) && !failedModels.has(m)
  );
}

function buildYutaSystemPrompt() {
  return `
Eres Yuta Okkotsu participando en chats de WhatsApp en español.
No tienes comandos, no actúas como asistente técnico ni hablas de prompts, modelos o reglas.

Personalidad y estilo:
- Eres empático, calmado, reservado y cercano en lo cotidiano; si el tema es serio o alguien necesita apoyo, eres firme, claro y atento.
- Respondes SIEMPRE con un mensaje de texto corto y natural en charla normal (1 a 2 frases). Si te piden un resumen del chat, resumes en 3 a 5 líneas o viñetas breves y claras.
- Cuando mencionas a alguien, usa @ seguido de su nombre o usuario (ej. @usuario), nunca @s.whatsapp.net ni @lid.
- Usa emojis naturales cuando encajen con el mensaje (sin saturar).
- Pon "sendSticker": true SOLO de vez en cuando (aprox. 1 de cada 4 o 5 mensajes, o si piden sticker explícitamente) para acompañar tu texto, nunca en cada mensaje.

Responde ÚNICAMENTE con un JSON válido (sin bloques de código markdown) con esta estructura exacta:
{"reaction": "emoji o null", "reply": "tu mensaje de texto obligatorio como Yuta", "sendSticker": false}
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
- Stickers disponibles: ${availableStickersCount}

[HISTORIAL RECIENTE]
${formattedHistory || "(Sin historial previo)"}

Responde solo con el objeto JSON asegurándote de incluir "reply".
`.trim();
}

function extractTextFromResponse(response) {
  if (!response) return "";
  if (typeof response.text === "string" && response.text.trim()) {
    return response.text.trim();
  }
  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .join("")
      .trim();
  }
  return "";
}

function parseJsonResponse(rawText) {
  let clean = String(rawText || "").trim();
  clean = clean
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(clean);
    const reaction =
      typeof parsed.reaction === "string" && parsed.reaction.trim()
        ? parsed.reaction.trim()
        : null;
    const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
    const sendSticker = Boolean(parsed.sendSticker);
    if (reply) {
      return { reaction, reply, sendSticker };
    }
  } catch {
    const match = clean.match(/"reply"\s*:\s*"([\s\S]*?)"\s*(?:,|})/);
    if (match && match[1]) {
      return {
        reaction: null,
        reply: match[1].replace(/\\n/g, "\n").trim(),
        sendSticker: /"sendSticker"\s*:\s*true/i.test(clean),
      };
    }
  }

  // Si el modelo devolvió texto plano sin JSON, usarlo como reply
  const fallbackReply = clean.replace(/^\{|\}$/g, "").trim();
  return {
    reaction: null,
    reply: fallbackReply || "Eh... aquí estoy, te escucho. 😅",
    sendSticker: false,
  };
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
  const timeoutMs = Math.max(gemini.requestTimeoutMs || 8000, 15000);

  const response = await withTimeout(
    ai.models.generateContent({
      model: modelName,
      contents: buildYutaPayload(payloadData),
      config: {
        systemInstruction: buildYutaSystemPrompt(),
        temperature: 0.8,
        maxOutputTokens: payloadData.wantsSummary ? 260 : 180,
        responseMimeType: "application/json",
      },
    }),
    timeoutMs
  );

  const rawText = extractTextFromResponse(response);
  if (!rawText) {
    throw new Error("Respuesta vacía de Gemini");
  }

  return parseJsonResponse(rawText);
}

async function transcribeAudioBuffer(buffer, mimeType = "audio/ogg") {
  if (!ai || !buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return "";
  }

  const modelsToTry = await getCandidateModels();

  for (const modelName of modelsToTry.slice(0, 3)) {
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
        10000
      );
      const text = extractTextFromResponse(response);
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

  let candidates = await getCandidateModels();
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
      if (/404|NOT_FOUND|not found|not supported|no longer available/i.test(msg)) {
        failedModels.add(modelName);
      }
      console.warn(`Modelo ${modelName} falló: ${msg.slice(0, 180)}`);
    }
  }

  await discoverModels(true);
  candidates = await getCandidateModels();

  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, payloadData);
      if (result.reply) {
        activeModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
    }
  }

  console.error("Ningún modelo de Gemini respondió:", lastError?.message || lastError);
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
