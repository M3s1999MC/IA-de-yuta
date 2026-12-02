import config from './src/config.js';
import * as db from './src/db.js';
import * as bot from './src/bot.js';
import { createApp } from './src/qrApi.js';
import { startPinger } from './src/pinger.js';
import { initModels } from './src/ai.js';
import { loadStickerPacksInBackground, loadStoredStickers } from './src/stickerPacks.js';

const log = (...a) => console.log('[main]', ...a);

process.on('unhandledRejection', (reason) => {
  log('promesa rechazada sin manejar:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  log('excepción no capturada:', err?.stack || err);
});

// 1) El servidor HTTP arranca primero: Render detecta el puerto y /health responde de inmediato.
const app = createApp();
const server = app.listen(config.port, '0.0.0.0', () => {
  log(`servidor HTTP escuchando en el puerto ${config.port}`);
});
const stopPinger = startPinger();

// 2) El resto se inicializa en segundo plano sin bloquear el arranque.
(async () => {
  try {
    await db.initWithRetry();
  } catch (err) {
    log('no se pudo inicializar Neon tras varios intentos:', err.message);
    process.exit(1); // Render reinicia el servicio
  }

  loadStickerPacksInBackground();
  loadStoredStickers().catch(() => {});
  initModels().catch(() => {});

  await bot.start();
})().catch((err) => log('error en el arranque:', err?.stack || err));

// 3) Apagado ordenado
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} recibido, cerrando…`);
  stopPinger();
  await bot.stop().catch(() => {});
  setTimeout(() => process.exit(0), 8000).unref(); // por si hay conexiones abiertas
  await new Promise((resolve) => server.close(resolve));
  await db.closePool().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
