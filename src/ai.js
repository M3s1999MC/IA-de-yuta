const { ai } = require("./config");
const { buildSystemPrompt, buildUserPayload } = require("./prompt");

function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  const trimmed = rawText.trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function generateYutaResponse({ isGroup, history, availableStickers }) {
  if (!ai.apiKey) {
    return {
      reaction: null,
      reply: "Eh... perdón, parece que no tengo conexión configurada ahora mismo.",
      stickerKey: "timido_duda",
    };
  }

  const endpoint = `${ai.baseUrl}/chat/completions`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ai.apiKey}`,
    },
    body: JSON.stringify({
      model: ai.model,
      temperature: 0.75,
      messages: [
        { role: "system", content: buildSystemPrompt(availableStickers) },
        {
          role: "user",
          content: buildUserPayload({ isGroup, history, availableStickers }),
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Error en API de IA (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content || "";
  const parsed = extractJsonObject(content);

  if (!parsed || typeof parsed !== "object") {
    return {
      reaction: null,
      reply: content.trim(),
      stickerKey: null,
    };
  }

  const reaction =
    typeof parsed.reaction === "string" && parsed.reaction.trim()
      ? parsed.reaction.trim()
      : null;

  const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";

  const stickerKey =
    typeof parsed.stickerKey === "string" &&
    availableStickers.includes(parsed.stickerKey)
      ? parsed.stickerKey
      : null;

  return { reaction, reply, stickerKey };
}

module.exports = {
  generateYutaResponse,
};
