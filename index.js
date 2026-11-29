require("dotenv").config();
const { startYutaBot } = require("./src/bot");

process.on("unhandledRejection", (err) => {
  console.error("Promesa rechazada sin manejar:", err);
});

process.on("uncaughtException", (err) => {
  console.error("Excepción no capturada:", err);
});

startYutaBot().catch((err) => {
  console.error("Error fatal al iniciar Yuta AI Bot:", err);
  process.exit(1);
});
