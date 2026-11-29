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

  const pager = await ai.models.list();
  const discovered = [];

  for await (const item of pager) {
    if (!supportsGenerateContent(item)) continue;
    const cleanName = normalizeModelName(item.name);
    // Evitamos modelos especializados que no son de chat/texto estándar
    if (
      !cleanName ||
      cleanName.includes("embedding") ||
      cleanName.includes("imagen") ||
      cleanName.includes("veo") ||
      cleanName.includes("lyria") ||
      cleanName.includes("aqa")
    ) {
      continue;
    }
    discovered.push(cleanName);
  }

  const uniqueDiscovered = [...new Set(discovered)];

  // Ordenamos: primero el último que funcionó, luego los preferidos que existan, y luego el resto
  const ordered = [];
  const addIfAvailable = (m) => {
    if (uniqueDiscovered.includes(m) && !ordered.includes(m)) {
      ordered.push(m);
    }
  };

  if (lastWorkingModel) addIfAvailable(lastWorkingModel);
  for (const pref of gemini.preferredModels) addIfAvailable(pref);
  for (const found of uniqueDiscovered) addIfAvailable(found);

  // Si por algún motivo no se listó nada, usamos la lista preferida como respaldo
  cachedModels = ordered.length > 0 ? ordered : [...gemini.preferredModels];
  cacheExpiresAt = now + gemini.modelCacheMs;

  return cachedModels;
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
    return { reaction, reply };
  } catch {
    return {
      reaction: null,
      reply: trimmed,
    };
  }
}

async function callModelWithPrompt(modelName, { isGroup, history }) {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: buildUserPayload({ isGroup, history }),
    config: {
      systemInstruction: buildSystemPrompt(),
      temperature: 0.75,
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
              "Respuesta natural de Yuta Okkotsu en español para WhatsApp.",
          },
        },
        required: ["reaction", "reply"],
      },
    },
  });

  return parseJsonResponse(response.text);
}

async function generateYutaResponse({ isGroup, history }) {
  if (!ai) {
    return {
      reaction: null,
      reply: "Eh... perdón, parece que falta configurar la API key de Gemini.",
    };
  }

  let candidates = await discoverCompatibleModels(false);
  let lastError = null;

  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, { isGroup, history });
      if (result.reply) {
        lastWorkingModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
      console.warn(`Modelo ${modelName} no disponible o con error, probando siguiente...`);
    }
  }

  // Si todos los modelos cacheados fallaron, refrescamos la lista una vez más
  candidates = await discoverCompatibleModels(true);
  for (const modelName of candidates) {
    try {
      const result = await callModelWithPrompt(modelName, { isGroup, history });
      if (result.reply) {
        lastWorkingModel = modelName;
        return result;
      }
    } catch (err) {
      lastError = err;
    }
  }

  console.error("Ningún modelo de Gemini respondió correctamente:", lastError);
  return {
    reaction: "😔",
    reply:
      "Eh... perdón, tuve un problema para responderte ahorita. ¿Me lo repites en un momento?",
  };
}

module.exports = {
  generateYutaResponse,
};
