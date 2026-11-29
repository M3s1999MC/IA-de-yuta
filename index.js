require("dotenv").config();
const { startYutaBot } = require("./src/bot");

startYutaBot().catch((err) => {
  console.error("Error fatal iniciando Yuta AI Bot:", err);
  process.exit(1);
});
