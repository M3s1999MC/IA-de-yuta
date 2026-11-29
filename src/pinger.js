function startKeepAlivePinger({ baseUrl, intervalMs = 5 * 60 * 1000 }) {
  if (!baseUrl) return null;

  const cleanBase = String(baseUrl).replace(/\/+$/, "");
  const healthUrl = `${cleanBase}/health`;

  const pingOnce = async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(healthUrl, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(`Keep-alive ping respondió con estado ${res.status}`);
      }
    } catch (err) {
      console.warn("Keep-alive ping falló:", err?.message || err);
    } finally {
      clearTimeout(timeout);
    }
  };

  const initialTimer = setTimeout(() => {
    pingOnce();
  }, 30000);

  const timer = setInterval(pingOnce, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  if (typeof initialTimer.unref === "function") initialTimer.unref();

  console.log(
    `Pinger activo hacia ${healthUrl} cada ${Math.round(intervalMs / 1000)}s.`
  );

  return timer;
}

module.exports = { startKeepAlivePinger };
