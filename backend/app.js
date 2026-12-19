const path = require("path");
const express = require("express");
const cors = require("cors");
require("dotenv").config({ path: path.join(__dirname, ".env") });
require("dotenv").config();

const mqttBridge = require("./services/mqttBridge");
const telegramService = require("./services/telegramService");
const apiRoutes = require("./routes/api");

const app = express();
const dashboardDir = path.join(__dirname, "..", "web_dashboard");

app.set("trust proxy", 1);
if (!process.env.VERCEL)
  app.use(
    cors({
      origin: /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
      credentials: true,
    }),
  );
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
app.use(express.json({ limit: "256kb" }));
app.use("/api", apiRoutes);

if (!process.env.VERCEL) {
  app.use(express.static(dashboardDir));
}

app.get("/health", (req, res) => {
  res.json({
    service: "Smart Irrigation ESP32 API",
    runtime: process.env.VERCEL ? "vercel" : "local",
    status: "ok",
  });
});

if (!process.env.VERCEL) {
  mqttBridge.initMqttIfLocal();
  telegramService.startLocalPolling().catch((err) => {
    console.error("[TELEGRAM] Startup error:", err.message);
  });
}

module.exports = app;
