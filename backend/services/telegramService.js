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
      "secrets.h",
    );
    const content = fs.readFileSync(filePath, "utf8");
    const tokenMatch = content.match(
      /#define\s+TELEGRAM_BOT_TOKEN\s+"([^"]*)"/,
    );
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
  if (process.env.TELEGRAM_BOT_TOKEN)
    return process.env.TELEGRAM_BOT_TOKEN.trim();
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
      signal: AbortSignal.timeout(method === "sendMessage" ? 3000 : 8000),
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
      "SELECT setting_value FROM app_settings WHERE setting_key = 'telegram_auto_approve_viewer' LIMIT 1",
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
         created_at DESC`,
    );
    return rows.map((r) => ({
      ...r,
      notify_enabled: Boolean(r.notify_enabled),
    }));
  }

  async getUserSummary() {
    await this.ensureSuperadminSeeded();
    const [rows] = await db.query(
      "SELECT role, COUNT(*) AS total FROM telegram_users GROUP BY role",
    );
    const counts = Object.fromEntries(
      rows.map((row) => [row.role, Number(row.total)]),
    );
    const active =
      (counts.superadmin || 0) + (counts.operator || 0) + (counts.viewer || 0);
    const pending = counts.pending || 0;
    const blocked = counts.blocked || 0;
    return {
      total: active + pending + blocked,
      active,
      pending,
      blocked,
      bot_configured: this.isConfigured(),
    };
  }

  async addOrUpdateUser({
    chat_id,
    first_name,
    username,
    role,
    notify_enabled,
  }) {
    const cleanId = String(chat_id || "").trim();
    if (!/^[1-9]\d{3,19}$/.test(cleanId)) {
      throw new Error(
        "User ID Telegram harus berupa angka positif 4 sampai 20 digit.",
      );
    }
    const cleanRole = VALID_ROLES.has(role) ? role : "viewer";
    const notifyInt = notify_enabled === false ? 0 : 1;
    const cleanName = first_name ? String(first_name).slice(0, 120) : null;
    const cleanUser = username
      ? String(username).replace(/^@/, "").slice(0, 100)
      : null;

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
      [cleanId],
    );
    return rows[0];
  }

  async updateUser(chatId, patch) {
    const cleanId = String(chatId || "").trim();
    const [existing] = await db.query(
      "SELECT * FROM telegram_users WHERE chat_id = ? LIMIT 1",
      [cleanId],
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
      [nextRole, nextNotify, cleanId],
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
      [cleanId],
    );
    return { ...rows[0], notify_enabled: Boolean(rows[0].notify_enabled) };
  }

  async deleteUser(chatId) {
    await db.query("DELETE FROM telegram_users WHERE chat_id = ?", [
      String(chatId),
    ]);
  }

  async broadcastAlert(message, roles = ["superadmin", "operator", "viewer"]) {
    if (!this.isConfigured()) return { sent: 0, total: 0 };
    await this.ensureSuperadminSeeded();

    const placeholders = roles.map(() => "?").join(", ");
    const [rows] = await db.query(
      `SELECT chat_id FROM telegram_users
       WHERE notify_enabled = 1 AND role IN (${placeholders})`,
      roles,
    );

    if (rows.length === 0) return { sent: 0, total: 0 };
    const results = await Promise.allSettled(
      rows.map((r) => this.sendMessage(r.chat_id, message)),
    );
    const sent = results.filter(
      (r) => r.status === "fulfilled" && r.value === true,
    ).length;
    return { sent, total: rows.length };
  }

  async handleUpdate(update) {
    const msg = update?.message;
    const sender = msg?.from;
    if (!sender || sender.is_bot || !msg.chat || msg.sender_chat) return;
    // A group chat ID is not an identity. Never inherit a group's privileges.
    const chatId = String(sender.id);
    if (!/^[1-9]\d{0,19}$/.test(chatId)) return;
    const isPrivate =
      msg.chat.type === "private" && String(msg.chat.id) === chatId;
    const text = String(msg.text || "").trim();
    if (!isPrivate && !text.startsWith("/")) return;
    await this.ensureSuperadminSeeded();
    const username = sender.username?.slice(0, 100) || null;
    const firstName =
      [sender.first_name, sender.last_name]
        .filter(Boolean)
        .join(" ")
        .slice(0, 120) || "Pengguna Telegram";
    const [existing] = await db.query(
      "SELECT role FROM telegram_users WHERE chat_id = ? LIMIT 1",
      [chatId],
    );
    let user = existing[0];
    let created = false;
    if (!user) {
      const role = (await this.getAutoApproveSetting()) ? "viewer" : "pending";
      // A simultaneous /start must never overwrite a ban, approval or notification setting.
      const sql = db.isPostgres
        ? "INSERT INTO telegram_users (chat_id, username, first_name, role) VALUES (?, ?, ?, ?) ON CONFLICT (chat_id) DO NOTHING RETURNING chat_id"
        : "INSERT IGNORE INTO telegram_users (chat_id, username, first_name, role) VALUES (?, ?, ?, ?)";
      const [result] = await db.query(sql, [chatId, username, firstName, role]);
      created = db.isPostgres ? result.length === 1 : result.affectedRows === 1;
      const [rows] = await db.query(
        "SELECT role FROM telegram_users WHERE chat_id = ? LIMIT 1",
        [chatId],
      );
      user = rows[0];
      if (!user) return;
      if (created && user.role === "pending") {
        await this.broadcastAlert(
          `Pendaftar Telegram baru\nNama: ${firstName}\nUser ID: ${chatId}\nTinjau akses di dashboard.`,
          ["superadmin"],
        );
      }
    } else {
      await db.query(
        "UPDATE telegram_users SET username = ?, first_name = ?, last_seen_at = NOW() WHERE chat_id = ?",
        [username, firstName, chatId],
      );
    }
    if (!isPrivate || (!text && !created)) return;

    const baseCmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();

    if (baseCmd === "/start" || baseCmd === "/help" || !text) {
      if (user.role === "pending") {
        await this.sendMessage(
          chatId,
          `Pendaftaran diterima.\nUser ID kamu: ${chatId}\nStatus: Menunggu persetujuan Superadmin di dashboard.`,
        );
        return;
      }
      if (user.role === "blocked") {
        await this.sendMessage(
          chatId,
          "Akses kamu saat ini dinonaktifkan oleh Superadmin.",
        );
        return;
      }

      const controlHelp =
        user.role === "operator" || user.role === "superadmin"
          ? "\n/pompa_on - nyalakan pompa 12V\n/pompa_off - matikan pompa 12V\n/auto - kembalikan ke mode otomatis\n/reset - buka kunci pengaman pompa"
          : "\n(Role Viewer: khusus pemantauan dan notifikasi otomatis)";

      await this.sendMessage(
        chatId,
        `Smart Irrigation ESP32 aktif.\nUser ID: ${chatId}\nRole kamu: ${user.role.toUpperCase()}\n\nPerintah tersedia:\n/status - cek kelembaban, ADC, dan pompa terkini${controlHelp}`,
      );
      return;
    }

    if (user.role === "pending") {
      await this.sendMessage(
        chatId,
        `Akun kamu (ID ${chatId}) masih menunggu persetujuan Superadmin di dashboard.`,
      );
      return;
    }
    if (user.role === "blocked") {
      await this.sendMessage(
        chatId,
        "Akses kamu dinonaktifkan oleh Superadmin.",
      );
      return;
    }

    if (
      ["/pompa_on", "/pompa_off", "/auto", "/reset"].includes(baseCmd) &&
      msg.date &&
      Date.now() / 1000 - msg.date > 60
    ) {
      await this.sendMessage(
        chatId,
        "Perintah sudah kedaluwarsa. Periksa /status dan kirim ulang bila diperlukan.",
      );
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
    const payload = { url: webhookUrl, allowed_updates: ["message"] };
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
    if (process.env.VERCEL || this.pollingActive || !this.isConfigured())
      return;

    // Skip local polling if a live webhook (e.g. Vercel production) is already registered.
    const info = await this.getWebhookInfo();
    if (info && info.url) {
      console.log(
        `[TELEGRAM] Webhook aktif (${info.url}); polling lokal dinonaktifkan.`,
      );
      return;
    }

    this.pollingActive = true;
    await this.ensureSuperadminSeeded();

    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const updates = await this.callApi("getUpdates", {
          offset: this.lastUpdateId + 1,
          limit: 20,
          allowed_updates: ["message"],
          timeout: 0,
        });
        if (Array.isArray(updates)) {
          for (const upd of updates) {
            if (upd.update_id <= this.lastUpdateId) continue;
            await this.handleUpdate(upd);
            this.lastUpdateId = upd.update_id;
          }
        }
      } catch (err) {
        if (!String(err.message).includes("Conflict")) {
          console.error("[TELEGRAM] Poll error:", err.message);
        }
      } finally {
        busy = false;
      }
    };

    await tick();
    this.pollTimer = setInterval(tick, 4000);
    console.log("[TELEGRAM] Multi-user bot polling aktif (lokal)");
  }
}

module.exports = new TelegramService();
