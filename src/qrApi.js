const path = require("path");
const express = require("express");

function createQrApi({ port = 3000, token = "", onRequestPairingCode = null }) {
  const app = express();
  let latestQr = null;
  let pairingCode = null;
  let pairedPhone = null;
  let isConnected = false;

  const htmlFile = path.resolve("public/qr.html");

  app.use(express.json());

  function checkToken(req, res, next) {
    const providedToken =
      req.headers["x-qr-token"] || req.query.token || req.body?.token || "";
    if (token && providedToken !== token) {
      return res.status(401).json({ error: "No autorizado" });
    }
    next();
  }

  app.get("/", (req, res) => {
    const query = req.query.token
      ? `?token=${encodeURIComponent(req.query.token)}`
      : "";
    res.redirect(`/qr${query}`);
  });

  app.get("/health", (req, res) => {
    res.status(200).json({ ok: true, connected: isConnected });
  });

  app.get("/qr", checkToken, (req, res) => {
    res.sendFile(htmlFile);
  });

  app.get("/api/qr", checkToken, (req, res) => {
    res.json({
      connected: isConnected,
      qr: isConnected ? null : latestQr,
      pairingCode: isConnected ? null : pairingCode,
      phone: isConnected ? null : pairedPhone,
    });
  });

  app.post("/api/pair-code", checkToken, async (req, res) => {
    if (typeof onRequestPairingCode !== "function") {
      return res
        .status(501)
        .json({ error: "Vinculación por código no disponible." });
    }

    const phone = String(req.body?.phone || "").trim();

    try {
      const code = await Promise.race([
        onRequestPairingCode(phone),
        new Promise((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  "WhatsApp tardó demasiado en responder. Revisa los logs en Render e inténtalo de nuevo."
                )
              ),
            20000
          )
        ),
      ]);

      return res.json({
        ok: true,
        pairingCode: code,
        phone,
      });
    } catch (err) {
      console.error("Error en /api/pair-code:", err);
      return res.status(400).json({
        error: err?.message || "No se pudo generar el código de 8 caracteres.",
      });
    }
  });

  app.listen(port, "0.0.0.0", () => {
    console.log(`Servidor QR activo en puerto ${port} (ruta /qr)`);
  });

  return {
    setQr(qr) {
      latestQr = qr;
      isConnected = false;
    },
    setPairingCode(code, phone = "") {
      pairingCode = code;
      pairedPhone = phone;
      isConnected = false;
    },
    setConnected() {
      latestQr = null;
      pairingCode = null;
      pairedPhone = null;
      isConnected = true;
    },
  };
}

module.exports = { createQrApi };
