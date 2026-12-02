import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import config from './config.js';
import * as bot from './bot.js';
import { aiStatus } from './ai.js';
import { stickerStats } from './stickerPacks.js';

const log = (...a) => console.log('[api]', ...a);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

function tokenOk(req) {
  if (!config.qrToken) return true;
  const given = String(req.get('x-qr-token') || req.query.token || '');
  const a = Buffer.from(given);
  const b = Buffer.from(config.qrToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireToken(req, res, next) {
  if (tokenOk(req)) return next();
  return res.status(401).json({ ok: false, error: 'Token inválido o ausente.' });
}

function sendError(res, err) {
  const code = err?.httpStatus || 500;
  if (code >= 500) log('error:', err?.message);
  return res.status(code).json({ ok: false, error: err?.message || 'Error interno' });
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10kb' }));

  if (!config.qrToken) log('aviso: QR_TOKEN no está definido, la interfaz /qr queda abierta');

  // Siempre 200 mientras el proceso viva: así Render no reinicia el servicio si WhatsApp está desconectado.
  app.get('/health', (_req, res) => {
    const st = bot.getPublicStatus();
    res.json({ ok: true, whatsapp: st.state, registered: st.registered, uptimeSec: st.uptimeSec });
  });

  app.get('/', (_req, res) => res.redirect('/qr'));

  app.get('/qr', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(publicDir, 'qr.html'));
  });

  app.get('/api/status', requireToken, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      ...bot.getPublicStatus(),
      ai: aiStatus(),
      stickers: stickerStats(),
      botName: config.botName,
      defaultPhoneConfigured: !!config.pairPhone,
    });
  });

  const pairHandler = async (req, res) => {
    try {
      const phone = req.body?.phone || req.query.phone || config.pairPhone;
      const result = await bot.requestPairing(phone);
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        code: result.code,
        phone: result.phone,
        ageSec: result.generatedAt ? Math.round((Date.now() - result.generatedAt) / 1000) : 0,
      });
    } catch (err) {
      sendError(res, err);
    }
  };
  app.get('/api/pair-code', requireToken, pairHandler);
  app.post('/api/pair-code', requireToken, pairHandler);

  app.post('/api/restart', requireToken, async (_req, res) => {
    try {
      await bot.restart();
      res.json({ ok: true, message: 'Conexión reiniciada.' });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/reset-session', requireToken, async (_req, res) => {
    try {
      const { deleted } = await bot.resetSession();
      res.json({ ok: true, message: 'Sesión eliminada de Neon. Genera un QR o un código nuevo.', deleted });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.use((_req, res) => res.status(404).json({ ok: false, error: 'No encontrado' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => sendError(res, err));

  return app;
}
