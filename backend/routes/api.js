const express = require("express");
const authService = require("../services/authService");
const controller = require("../controllers/irrigationController");

const router = express.Router();

// Auth
router.get("/auth/me", authService.readSession, (req, res) =>
  controller.getAuthMe(req, res),
);
router.post("/auth/login", (req, res) => controller.login(req, res));
router.post("/auth/logout", (req, res) => controller.logout(req, res));
router.put("/auth/password", authService.requireAuth, (req, res) =>
  controller.changeOwnPassword(req, res),
);

// Public monitoring & device ingest
router.get("/status", authService.readSession, (req, res) =>
  controller.getStatus(req, res),
);
router.get("/stream", (req, res) => controller.streamTelemetry(req, res));
router.get("/readings", (req, res) => controller.getReadings(req, res));
router.get("/readings/export", (req, res) =>
  controller.exportReadings(req, res),
);
router.get("/events", (req, res) => controller.getEvents(req, res));
router.get("/events/export", (req, res) =>
  controller.exportEventsCsv(req, res),
);
router.get("/sessions", (req, res) => controller.getSessions(req, res));
router.get("/config", (req, res) => controller.getConfig(req, res));
router.get("/database/status", authService.readSession, (req, res) =>
  controller.getDatabaseStatus(req, res),
);
router.get("/testing/system-flow", (req, res) =>
  controller.getSystemFlow(req, res),
);
router.post("/ingest", (req, res) => controller.ingestTelemetry(req, res));
router.post("/telegram/webhook", (req, res) =>
  controller.handleTelegramWebhook(req, res),
);

// Operator & Superadmin protected device controls
router.put("/config", authService.requireOperator, (req, res) =>
  controller.updateConfig(req, res),
);
router.post("/control", authService.requireOperator, (req, res) =>
  controller.sendControl(req, res),
);

// Superadmin protected dashboard accounts & multi-user Telegram management
router.get("/accounts", authService.requireSuperadmin, (req, res) =>
  controller.listAccounts(req, res),
);
router.post("/accounts", authService.requireSuperadmin, (req, res) =>
  controller.createAccount(req, res),
);
router.patch("/accounts/:username", authService.requireSuperadmin, (req, res) =>
  controller.updateAccount(req, res),
);
router.delete(
  "/accounts/:username",
  authService.requireSuperadmin,
  (req, res) => controller.deleteAccount(req, res),
);
router.get("/telegram/users", authService.requireSuperadmin, (req, res) =>
  controller.getTelegramAdmin(req, res),
);
router.post("/telegram/users", authService.requireSuperadmin, (req, res) =>
  controller.addTelegramUser(req, res),
);
router.patch(
  "/telegram/users/:chatId",
  authService.requireSuperadmin,
  (req, res) => controller.updateTelegramUser(req, res),
);
router.delete(
  "/telegram/users/:chatId",
  authService.requireSuperadmin,
  (req, res) => controller.deleteTelegramUser(req, res),
);
router.put("/telegram/settings", authService.requireSuperadmin, (req, res) =>
  controller.updateTelegramSettings(req, res),
);
router.post("/telegram/broadcast", authService.requireSuperadmin, (req, res) =>
  controller.broadcastTelegramTest(req, res),
);
router.post(
  "/telegram/set-webhook",
  authService.requireSuperadmin,
  (req, res) => controller.setTelegramWebhook(req, res),
);

module.exports = router;
