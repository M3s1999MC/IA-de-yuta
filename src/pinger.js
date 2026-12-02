import config from './config.js';

const log = (...a) => console.log('[pinger]', ...a);

/** Hace ping a /health cada 5 minutos para que Render no duerma el servicio. */
export function startPinger() {
  const base = config.renderExternalUrl || `http://127.0.0.1:${config.port}`;
  const url = `${base}/health`;
  let failures = 0;

  const tick = async () => {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        headers: { 'user-agent': 'meliodas-pinger/2.0' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (failures > 0) log('recuperado tras', failures, 'fallo(s)');
      failures = 0;
    } catch (err) {
      failures++;
      log(`ping falló (${failures}): ${err.message}`);
    }
  };

  const first = setTimeout(tick, 60_000);
  const interval = setInterval(tick, config.pingIntervalMs);
  first.unref?.();
  interval.unref?.();
  log(`activo: ${url} cada ${Math.round(config.pingIntervalMs / 60_000)} min`);

  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
