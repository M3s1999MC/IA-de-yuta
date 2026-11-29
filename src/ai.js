const { GoogleGenAI, Type } = require("@google/genai");
const { gemini } = require("./config");
const { buildSystemPrompt, buildUserPayload } = require("./prompt");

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

async function callModelWithPrompt(modelName, { isGroup, history, availableStickersCount }) {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: buildUserPayload({ isGroup, history, availableStickersCount }),
    config: {
      systemInstruction: buildSystemPrompt(),
      temperature: 0.8,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          reaction: {
            type: Type.STRING,
            nullable: true,
            description:
              "Un solo emoji si encaja con el tono o emoción del mensaje, o null si no hace falta reaccionar.",
          },
          reply: {
            type: Type.STRING,
            description:
              "Respuesta natural de Yuta Okkotsu en español para WhatsApp, usando emojis cuando encaje.",
          },
          sendSticker: {
            type: Type.BOOLEAN,
            description:
              "True si conviene mandar un sticker guardado del chat en esta respuesta, false si no.",
          },
        },
        required: ["reaction", "reply", "sendSticker"],
      },
    },
  });

  return parseJsonResponse(response.text);
}

async function generateYutaResponse({ isGroup, history, availableStickersCount = 0 }) {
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
      const result = await callModelWithPrompt(modelName, {
        isGroup,
        history,
        availableStickersCount,
      });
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
      const result = await callModelWithPrompt(modelName, {
        isGroup,
        history,
        availableStickersCount,
      });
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
    reply:
      "Eh... perdón, tuve un problema para responderte ahorita. ¿Me lo repites en un momento? 😔",
    sendSticker: false,
  };
}

module.exports = {
  generateYutaResponse,
};
