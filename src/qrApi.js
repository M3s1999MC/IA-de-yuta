const path = require("path");
const express = require("express");

function createQrApi({ port = 3000, token = "" }) {
  const app = express();
  let latestQr = null;
  let isConnected = false;

  const htmlFile = path.resolve("public/qr.html");

  function checkToken(req, res, next) {
    const providedToken = req.headers["x-qr-token"] || req.query.token || "";
    if (token && providedToken !== token) {
      return res.status(401).json({ error: "No autorizado" });
    }
    next();
  }

  app.get("/qr", checkToken, (req, res) => {
    res.sendFile(htmlFile);
  });

  app.get("/api/qr", checkToken, (req, res) => {
    res.json({
      connected: isConnected,
      qr: isConnected ? null : latestQr,
    });
  });

  app.listen(port, "0.0.0.0", () => {
    console.log(`Servidor QR activo en puerto ${port} (ruta /qr)`);
  });

  return {
    setQr(qr) {
      latestQr = qr;
      isConnected = false;
    },
    setConnected() {
      latestQr = null;
      isConnected = true;
    },
  };
}

module.exports = { createQrApi };
