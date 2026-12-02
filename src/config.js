import 'dotenv/config';

const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const clean = (value) => (typeof value === 'string' ? value.trim() : '');

export const config = {
  // ───────── Variables de entorno (no se añade ninguna nueva) ─────────
  port: toInt(process.env.PORT, 3000),
  geminiApiKey: clean(process.env.GEMINI_API_KEY),
  databaseUrl: clean(process.env.DATABASE_URL),
  qrToken: clean(process.env.QR_TOKEN),
  pairPhone: clean(process.env.PAIR_PHONE).replace(/\D/g, ''),
  renderExternalUrl: clean(process.env.RENDER_EXTERNAL_URL).replace(/\/+$/, ''),

  // ───────── Identidad ─────────
  botName: 'Meliodas',
  triggerWord: 'meliodas',
  timezone: 'America/Bogota',

  // ───────── Mensajes de respaldo (si Gemini no responde) ─────────
  fallbackMessages: [
    'Jeje, se me cruzaron los cables un segundo. Repítemelo y esta vez sí te contesto como se debe.',
    'Estaba distraído atendiendo la taberna. ¿Qué decías? Dímelo otra vez.',
    'Mi cabeza anda en otra parte ahora mismo. Insiste en un momento y te respondo.',
    'Hasta el capitán de los Siete Pecados tiene sus tropiezos. Dame un momento y vuelve a preguntar.',
    'No te alcancé a responder bien. No te preocupes, inténtalo de nuevo y te atiendo.',
    'Algo falló de mi lado y no es excusa, pero pregúntamelo otra vez y lo resolvemos.',
  ],
  audioFallbackMessage:
    'No logré escuchar bien ese audio. Mándalo otra vez o escríbeme lo importante, y yo me encargo.',

  // ───────── IA (Gemini) ─────────
  ai: {
    // Orden de preferencia. Los modelos 2.5 se evitan (dan 404).
    modelPriority: [
      'gemini-flash-lite-latest',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-flash-latest',
    ],
    // Modelos que el auto-descubrimiento nunca debe usar.
    excludePattern:
      /(?:^|[^\d.])(?:1\.0|1\.5|2\.0|2\.5)(?:[^\d]|$)|image|tts|embed|live|audio|imagen|veo|robotics|computer|learnlm|aqa|vision|thinking-exp|native|customtools/i,
    discoveryTimeoutMs: 10_000,
    discoveryTtlMs: 6 * 60 * 60 * 1000,
    requestTimeoutMs: 20_000,
    audioTimeoutMs: 45_000,
    maxModelAttempts: 4,
    maxOutputTokens: 700,
    temperature: 0.95,
  },

  // ───────── Chat ─────────
  chat: {
    memorySize: 80,
    hydrateSize: 60,
    contextSize: 20,
    summarySize: 60,
    maxMessageAgeMs: 90_000,
    maxTextLength: 1800,
    maxMentions: 3,
    cooldown: {
      perChatMs: 2_500,
      perUserMs: 6_000,
      maxPerMinutePerChat: 10,
    },
    maxAudioSeconds: 180,
    maxAudioBytes: 12 * 1024 * 1024,
  },

  // ───────── Stickers ─────────
  // Paquetes cargados en segundo plano. Cada URL puede ser:
  //   - una imagen .webp directa, o
  //   - un JSON con un arreglo de URLs .webp (["https://…/a.webp", …]) o { "stickers": [...] }.
  // Si queda vacío, el bot usa solo los stickers recibidos en cada chat.
  stickerPackUrls: [],
  stickers: {
    maxBytes: 1024 * 1024,
    maxPerPack: 60,
    maxPerChat: 60,
    fetchTimeoutMs: 15_000,
    chance: 0.2, // probabilidad de enviar sticker si el modelo lo sugiere
    minIntervalMs: 3 * 60 * 1000, // separación mínima entre stickers espontáneos por chat
  },

  // ───────── Conexión de WhatsApp ─────────
  whatsapp: {
    versionUrls: [
      'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json',
      'https://cdn.jsdelivr.net/gh/WhiskeySockets/Baileys@master/src/Defaults/baileys-version.json',
    ],
    versionTtlMs: 6 * 60 * 60 * 1000,
    versionFetchTimeoutMs: 8_000,
    version429CooldownMs: 15 * 60 * 1000,
    versionErrorCooldownMs: 2 * 60 * 1000,
    connectTimeoutMs: 60_000,
    keepAliveIntervalMs: 25_000,
    queryTimeoutMs: 60_000,
  },
  reconnect: {
    baseMs: 3_000,
    maxMs: 5 * 60 * 1000,
    minMsOn405: 20_000,
    stableAfterMs: 45_000,
    maxAttemptsUnpaired: 6, // sin sesión vinculada se detiene y espera acción manual
    max405BeforeWipe: 4,
    restartBurstLimit: 4,
    restartBurstWindowMs: 60_000,
  },
  pair: {
    timeoutMs: 45_000,
    reuseMs: 50_000,
    defaultCountryCode: '57', // si escriben 10 dígitos empezando en 3 (Colombia)
  },

  // ───────── Varios ─────────
  pingIntervalMs: 5 * 60 * 1000,
  db: {
    messageRetentionDays: 14,
    stickerLoadLimit: 300,
    stickersPerChatLimit: 60,
  },
};

export default config;
