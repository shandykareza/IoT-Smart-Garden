const fs = require("fs");
const path = require("path");
const db = require("../config/database");

const VALID_ROLES = new Set([
  "superadmin",
  "operator",
  "viewer",
  "pending",
  "blocked",
]);

function readLocalSecretsFallback() {
  if (process.env.VERCEL) return { token: "", chatId: "" };
  try {
    const filePath = path.join(
      __dirname,
      "..",
      "..",
      "esp32_firmware",
      "include",
      "secrets.h"
    );
    const content = fs.readFileSync(filePath, "utf8");
    const tokenMatch = content.match(/#define\s+TELEGRAM_BOT_TOKEN\s+"([^"]*)"/);
    const chatMatch = content.match(/#define\s+TELEGRAM_CHAT_ID\s+"([^"]*)"/);
    return {
      token: tokenMatch ? tokenMatch[1].trim() : "",
      chatId: chatMatch ? chatMatch[1].trim() : "",
    };
  } catch {
    return { token: "", chatId: "" };
  }
}

function getBotToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN.trim();
  return readLocalSecretsFallback().token;
}

function getInitialSuperadminChatId() {
  if (process.env.TELEGRAM_SUPERADMIN_CHAT_ID) {
    return process.env.TELEGRAM_SUPERADMIN_CHAT_ID.trim();
  }
  return readLocalSecretsFallback().chatId;
}

class TelegramService {
  constructor() {
    this.pollTimer = null;
    this.lastUpdateId = 0;
    this.seededSuperadmin = false;
    this.pollingActive = false;
    this.commandHandler = null;
  }

  registerCommandHandler(handler) {
    this.commandHandler = handler;
  }

  isConfigured() {
    return Boolean(getBotToken());
  }

  async ensureSuperadminSeeded() {
    if (this.seededSuperadmin) return;
    const chatId = getInitialSuperadminChatId();
    if (!chatId) {
      this.seededSuperadmin = true;
      return;
    }
    try {
      const sql = db.isPostgres
        ? `INSERT INTO telegram_users (chat_id, first_name, role, notify_enabled)
           VALUES (?, 'Superadmin Utama', 'superadmin', 1)
           ON CONFLICT (chat_id) DO NOTHING`
        : `INSERT IGNORE INTO telegram_users (chat_id, first_name, role, notify_enabled)
           VALUES (?, 'Superadmin Utama', 'superadmin', 1)`;
      await db.query(sql, [chatId]);
      this.seededSuperadmin = true;
    } catch (err) {
      console.error("[TELEGRAM] Seed superadmin failed:", err.message);
    }
  }

  async callApi(method, body = null) {
    const token = getBotToken();
    if (!token) {
      throw new Error("TELEGRAM_BOT_TOKEN belum dikonfigurasi.");
    }
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.description || `Telegram HTTP ${res.status}`);
    }
    return data.result;
  }

  async sendMessage(chatId, text) {
    if (!this.isConfigured() || !chatId) return false;
    try {
      await this.callApi("sendMessage", {
        chat_id: String(chatId),
        text: String(text),
      });
      return true;
    } catch (err) {
      console.error(`[TELEGRAM] sendMessage(${chatId}) error:`, err.message);
      return false;
    }
  }

  async getAutoApproveSetting() {
    const [rows] = await db.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'telegram_auto_approve_viewer' LIMIT 1"
    );
    return rows.length > 0 && rows[0].setting_value === "1";
  }

  async setAutoApproveSetting(enabled) {
    const val = enabled ? "1" : "0";
    const sql = db.isPostgres
      ? `INSERT INTO app_settings (setting_key, setting_value, updated_at)
         VALUES ('telegram_auto_approve_viewer', ?, NOW())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`
      : `INSERT INTO app_settings (setting_key, setting_value)
         VALUES ('telegram_auto_approve_viewer', ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`;
    await db.query(sql, [val]);
    return enabled;
  }

  async listUsers() {
    await this.ensureSuperadminSeeded();
    const [rows] = await db.query(
      `SELECT chat_id, username, first_name, role, notify_enabled, created_at, last_seen_at
       FROM telegram_users
       ORDER BY
         CASE role
           WHEN 'pending' THEN 0
           WHEN 'superadmin' THEN 1
           WHEN 'operator' THEN 2
           WHEN 'viewer' THEN 3
           ELSE 4
         END,
         created_at DESC`
    );
    return rows.map((r) => ({
      ...r,
      notify_enabled: Boolean(r.notify_enabled),
    }));
  }

  async getUserSummary() {
    await this.ensureSuperadminSeeded();
    const users = await this.listUsers();
    let active = 0;
    let pending = 0;
    let blocked = 0;
    for (const u of users) {
      if (u.role === "pending") pending++;
      else if (u.role === "blocked") blocked++;
      else active++;
    }
    return {
      total: users.length,
      active,
      pending,
      blocked,
      bot_configured: this.isConfigured(),
    };
  }

  async addOrUpdateUser({ chat_id, first_name, username, role, notify_enabled }) {
    const cleanId = String(chat_id || "").trim();
    if (!/^-?\d{4,20}$/.test(cleanId)) {
      throw new Error("Telegram Chat ID harus berupa angka 4 sampai 20 digit.");
    }
    const cleanRole = VALID_ROLES.has(role) ? role : "viewer";
    const notifyInt = notify_enabled === false ? 0 : 1;
    const cleanName = first_name ? String(first_name).slice(0, 120) : null;
    const cleanUser = username ? String(username).replace(/^@/, "").slice(0, 100) : null;

    const sql = db.isPostgres
      ? `INSERT INTO telegram_users (chat_id, username, first_name, role, notify_enabled, last_seen_at)
         VALUES (?, ?, ?, ?, ?, NOW())
         ON CONFLICT (chat_id) DO UPDATE SET
           username = COALESCE(EXCLUDED.username, telegram_users.username),
           first_name = COALESCE(EXCLUDED.first_name, telegram_users.first_name),
           role = EXCLUDED.role,
           notify_enabled = EXCLUDED.notify_enabled,
           last_seen_at = NOW()`
      : `INSERT INTO telegram_users (chat_id, username, first_name, role, notify_enabled)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           username = COALESCE(VALUES(username), username),
           first_name = COALESCE(VALUES(first_name), first_name),
           role = VALUES(role),
           notify_enabled = VALUES(notify_enabled)`;
    await db.query(sql, [cleanId, cleanUser, cleanName, cleanRole, notifyInt]);

    const [rows] = await db.query(
      "SELECT chat_id, username, first_name, role, notify_enabled, created_at, last_seen_at FROM telegram_users WHERE chat_id = ?",
      [cleanId]
    );
    return rows[0];
  }

  async updateUser(chatId, patch) {
    const cleanId = String(chatId || "").trim();
    const [existing] = await db.query(
      "SELECT * FROM telegram_users WHERE chat_id = ? LIMIT 1",
      [cleanId]
    );
    if (existing.length === 0) {
      throw new Error("Pengguna Telegram tidak ditemukan.");
    }

    const prevRole = existing[0].role;
    const nextRole =
      patch.role && VALID_ROLES.has(patch.role) ? patch.role : prevRole;
    const nextNotify =
      patch.notify_enabled !== undefined
        ? patch.notify_enabled
          ? 1
          : 0
        : existing[0].notify_enabled;

    await db.query(
      "UPDATE telegram_users SET role = ?, notify_enabled = ? WHERE chat_id = ?",
      [nextRole, nextNotify, cleanId]
    );

    if (prevRole !== nextRole) {
      const roleNotes = {
        viewer:
          "Akses kamu disetujui Superadmin sebagai Viewer. Ketik /status untuk memantau kelembaban tanah.",
        operator:
          "Akses kamu disetujui Superadmin sebagai Operator. Kamu bisa memantau (/status) dan mengontrol pompa (/pompa_on, /pompa_off, /auto).",
        superadmin: "Role kamu ditingkatkan menjadi Superadmin.",
        blocked: "Akses bot kamu dinonaktifkan oleh Superadmin.",
      };
      if (roleNotes[nextRole]) {
        await this.sendMessage(cleanId, roleNotes[nextRole]);
      }
    }

    const [rows] = await db.query(
      "SELECT chat_id, username, first_name, role, notify_enabled, created_at, last_seen_at FROM telegram_users WHERE chat_id = ?",
      [cleanId]
    );
    return { ...rows[0], notify_enabled: Boolean(rows[0].notify_enabled) };
  }

  async deleteUser(chatId) {
    await db.query("DELETE FROM telegram_users WHERE chat_id = ?", [String(chatId)]);
  }

  async broadcastAlert(message, roles = ["superadmin", "operator", "viewer"]) {
    if (!this.isConfigured()) return { sent: 0, total: 0 };
    await this.ensureSuperadminSeeded();

    const placeholders = roles.map(() => "?").join(", ");
    const [rows] = await db.query(
      `SELECT chat_id FROM telegram_users
       WHERE notify_enabled = 1 AND role IN (${placeholders})`,
      roles
    );

    if (rows.length === 0) return { sent: 0, total: 0 };
    const results = await Promise.allSettled(
      rows.map((r) => this.sendMessage(r.chat_id, message))
    );
    const sent = results.filter(
      (r) => r.status === "fulfilled" && r.value === true
    ).length;
    return { sent, total: rows.length };
  }

  async handleUpdate(update) {
    if (!update || !update.message) return;
    const msg = update.message;
    const chatId = String(msg.chat && msg.chat.id ? msg.chat.id : "");
    const text = String(msg.text || "").trim();
    if (!chatId || !text) return;

    await this.ensureSuperadminSeeded();

    const username = msg.from && msg.from.username ? msg.from.username : null;
    const firstName =
      msg.from && msg.from.first_name
        ? `${msg.from.first_name}${msg.from.last_name ? " " + msg.from.last_name : ""}`
        : "Pengguna Telegram";

    const [existingRows] = await db.query(
      "SELECT * FROM telegram_users WHERE chat_id = ? LIMIT 1",
      [chatId]
    );

    let user = existingRows[0] || null;
    const isNew = !user;

    if (isNew) {
      const autoViewer = await this.getAutoApproveSetting();
      const initialRole = autoViewer ? "viewer" : "pending";
      user = await this.addOrUpdateUser({
        chat_id: chatId,
        username,
        first_name: firstName,
        role: initialRole,
        notify_enabled: true,
      });

      if (initialRole === "pending") {
        await this.broadcastAlert(
          `Permintaan akses bot baru:\nNama: ${firstName}${username ? ` (@${username})` : ""}\nChat ID: ${chatId}\nSetujui di tab Telegram pada Dashboard Superadmin.`,
          ["superadmin"]
        );
      }
    } else {
      const updateSql = db.isPostgres
        ? "UPDATE telegram_users SET username = COALESCE(?, username), first_name = COALESCE(?, first_name), last_seen_at = NOW() WHERE chat_id = ?"
        : "UPDATE telegram_users SET username = COALESCE(?, username), first_name = COALESCE(?, first_name) WHERE chat_id = ?";
      await db.query(updateSql, [username, firstName, chatId]);
    }

    const baseCmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();

    if (baseCmd === "/start" || baseCmd === "/help") {
      if (user.role === "pending") {
        await this.sendMessage(
          chatId,
          `Pendaftaran diterima.\nChat ID kamu: ${chatId}\nStatus: Menunggu persetujuan Superadmin di dashboard.`
        );
        return;
      }
      if (user.role === "blocked") {
        await this.sendMessage(chatId, "Akses kamu saat ini dinonaktifkan oleh Superadmin.");
        return;
      }

      const controlHelp =
        user.role === "operator" || user.role === "superadmin"
          ? "\n/pompa_on - nyalakan pompa 12V\n/pompa_off - matikan pompa 12V\n/auto - kembalikan ke mode otomatis\n/reset - buka kunci pengaman pompa"
          : "\n(Role Viewer: khusus pemantauan dan notifikasi otomatis)";

      await this.sendMessage(
        chatId,
        `Smart Irrigation ESP32 aktif.\nRole kamu: ${user.role.toUpperCase()}\n\nPerintah tersedia:\n/status - cek kelembaban, ADC, dan pompa terkini${controlHelp}`
      );
      return;
    }

    if (user.role === "pending") {
      await this.sendMessage(
        chatId,
        `Akun kamu (ID ${chatId}) masih menunggu persetujuan Superadmin di dashboard.`
      );
      return;
    }
    if (user.role === "blocked") {
      await this.sendMessage(chatId, "Akses kamu dinonaktifkan oleh Superadmin.");
      return;
    }

    if (this.commandHandler) {
      const reply = await this.commandHandler(baseCmd, user);
      if (reply) {
        await this.sendMessage(chatId, reply);
      }
    }
  }

  async setWebhook(webhookUrl, secretToken = "") {
    const payload = { url: webhookUrl };
    if (secretToken) payload.secret_token = secretToken;
    await this.callApi("setWebhook", payload);
    return { url: webhookUrl };
  }

  async getWebhookInfo() {
    if (!this.isConfigured()) return null;
    try {
      return await this.callApi("getWebhookInfo");
    } catch {
      return null;
    }
  }

  async startLocalPolling() {
    if (process.env.VERCEL || this.pollingActive || !this.isConfigured()) return;

    // Skip local polling if a live webhook (e.g. Vercel production) is already registered.
    const info = await this.getWebhookInfo();
    if (info && info.url) {
      console.log(`[TELEGRAM] Webhook aktif (${info.url}); polling lokal dinonaktifkan.`);
      return;
    }

    this.pollingActive = true;
    await this.ensureSuperadminSeeded();

    try {
      const initial = await this.callApi("getUpdates", { offset: -1, limit: 1, timeout: 0 });
      if (Array.isArray(initial) && initial.length > 0) {
        this.lastUpdateId = initial[initial.length - 1].update_id;
      }
    } catch {
      // Continue polling on next tick.
    }

    const tick = async () => {
      try {
        const updates = await this.callApi("getUpdates", {
          offset: this.lastUpdateId + 1,
          limit: 5,
          timeout: 0,
        });
        if (Array.isArray(updates)) {
          for (const upd of updates) {
            if (upd.update_id > this.lastUpdateId) {
              this.lastUpdateId = upd.update_id;
            }
            await this.handleUpdate(upd);
          }
        }
      } catch (err) {
        if (!String(err.message).includes("Conflict")) {
          console.error("[TELEGRAM] Poll error:", err.message);
        }
      }
    };

    this.pollTimer = setInterval(tick, 4000);
    console.log("[TELEGRAM] Multi-user bot polling aktif (lokal)");
  }
}

module.exports = new TelegramService();
