# Yuta AI Bot

Bot de WhatsApp con la personalidad de **Yuta Okkotsu**, desarrollado en Node.js con `@whiskeysockets/baileys`, impulsado por la API de Gemini (`gemini-flash-lite-latest` como modelo principal) y persistencia en **Neon PostgreSQL**, desplegado en **Render**.

## Características

* **Personalidad y contexto:** Responde en español con el tono calmado, empático y cercano de Yuta Okkotsu, detectando menciones (`yuta`), citas a sus mensajes y solicitudes de resumen del chat.
* **Transcripción de audios:** Transcribe notas de voz con Gemini cuando le hablan o le citan con un audio.
* **Gestión inteligente de stickers:** Importa paquetes de stickers de Yuta al iniciar en segundo plano y guarda los stickers recibidos en el chat en memoria y en Neon (`chat_stickers`), enviándolos con criterio sin dejar de acompañar con texto.
* **Persistencia en Neon PostgreSQL:** Guarda credenciales de sesión (`whatsapp_auth`), historial de mensajes (`chat_messages`) y stickers (`chat_stickers`).
* **Vinculación web y keep-alive:** Servidor Express en `/qr` con soporte de QR y código de emparejamiento de 8 caracteres, más endpoint `/health` y pinger automático cada 5 minutos para mantener activo el servicio en Render.

## Estructura del proyecto

```text
├── index.js
├── package.json
├── public/
│   └── qr.html
└── src/
    ├── ai.js
    ├── bot.js
    ├── config.js
    ├── db.js
    ├── neonStore.js
    ├── pinger.js
    ├── qrApi.js
    └── stickerPacks.js
