const db = require("../config/database");
const telegramService = require("./telegramService");

const DEFAULT_DEVICE_ID = process.env.DEVICE_ID || "esp32-irrigation-01";
const ALLOWED_TABLES = new Map([
  ["device_config", "updated_at"],
  ["telemetry_readings", "recorded_at"],
  ["irrigation_events", "created_at"],
  ["pump_sessions", "started_at"],
  ["telegram_users", "created_at"],
  ["app_settings", "updated_at"],
  ["device_commands", "created_at"],
]);

class IrrigationService {
  constructor() {
    this.latestTelemetry = null;
    this.lastTelemetryAt = null;
    this.lastPersistedAt = 0;
    this.lastPersistedMoisture = null;
    this.prevState = null;
  }

  getLatestTelemetry() {
    if (!this.latestTelemetry) return null;
    const ageMs = Date.now() - this.lastTelemetryAt;
    return {
      ...this.latestTelemetry,
      received_at: new Date(this.lastTelemetryAt).toISOString(),
      is_stale: ageMs > 30000,
    };
  }

  async getLatestTelemetryPersisted(
    deviceId = DEFAULT_DEVICE_ID,
    preloadedConfig = null,
  ) {
    const mem = this.getLatestTelemetry();
    if (
      !process.env.VERCEL &&
      mem &&
      !mem.is_stale &&
      mem.device_id === deviceId
    )
      return mem;

    const [rows] = await db.query(
      `SELECT device_id, moisture_pct, adc_raw, soil_status, pump_on, mode,
              safety_locked, override_active, recorded_at${db.isPostgres ? ", pump_run_sec, uptime_sec" : ""}
       FROM telemetry_readings
       WHERE device_id = ?
       ORDER BY recorded_at DESC, id DESC
       LIMIT 1`,
      [deviceId],
    );
    if (rows.length === 0) return mem;

    const cfg = preloadedConfig || (await this.getConfig(deviceId));
    const r = rows[0];
    const ts = new Date(r.recorded_at).getTime();
    return {
      device_id: r.device_id,
      moisture_pct: Number(r.moisture_pct),
      adc_raw: Number(r.adc_raw),
      soil_status: r.soil_status,
      pump_on: Boolean(r.pump_on),
      mode: r.mode,
      dry_threshold: Number(cfg.dry_threshold),
      wet_threshold: Number(cfg.wet_threshold),
      adc_dry: Number(cfg.adc_dry),
      adc_wet: Number(cfg.adc_wet),
      max_pump_sec: Number(cfg.max_pump_sec),
      safety_lock_enabled: Boolean(cfg.safety_lock_enabled),
      pump_run_sec: db.isPostgres ? r.pump_run_sec : mem?.pump_run_sec,
      uptime_sec: db.isPostgres ? r.uptime_sec : mem?.uptime_sec,
      safety_locked: Boolean(r.safety_locked),
      override_active: Boolean(r.override_active),
      received_at: new Date(ts).toISOString(),
      is_stale: Date.now() - ts > 30000,
    };
  }

  async loadPreviousState(deviceId) {
    if (!process.env.VERCEL && this.prevState) return this.prevState;
    const [rows] = await db.query(
      `SELECT moisture_pct, adc_raw, soil_status, pump_on, mode, safety_locked, override_active
       FROM telemetry_readings
       WHERE device_id = ?
       ORDER BY recorded_at DESC, id DESC
       LIMIT 1`,
      [deviceId],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      moisture_pct: Number(r.moisture_pct),
      adc_raw: Number(r.adc_raw),
      soil_status: r.soil_status,
      pump_on: Boolean(r.pump_on),
      mode: r.mode,
      safety_locked: Boolean(r.safety_locked),
      override_active: Boolean(r.override_active),
    };
  }

  async processTelemetry(payload) {
    const deviceId = String(payload.device_id || DEFAULT_DEVICE_ID).slice(
      0,
      64,
    );
    const moisturePct = Math.max(
      0,
      Math.min(100, Math.round(Number(payload.moisture_pct) || 0)),
    );
    const adcRaw = Math.max(
      0,
      Math.min(4095, Math.round(Number(payload.adc_raw) || 0)),
    );
    const soilStatus = ["KERING", "OPTIMAL", "BASAH"].includes(
      payload.soil_status,
    )
      ? payload.soil_status
      : "OPTIMAL";
    const pumpOn = Boolean(payload.pump_on);
    const mode = payload.mode === "MANUAL" ? "MANUAL" : "AUTO";
    const safetyLocked = Boolean(payload.safety_locked);
    const overrideActive = Boolean(payload.override_active);

    const normalized = {
      device_id: deviceId,
      moisture_pct: moisturePct,
      adc_raw: adcRaw,
      soil_status: soilStatus,
      pump_on: pumpOn,
      mode,
      dry_threshold: Number(payload.dry_threshold ?? 40),
      wet_threshold: Number(payload.wet_threshold ?? 55),
      adc_dry: Number(payload.adc_dry ?? 3318),
      adc_wet: Number(payload.adc_wet ?? 1149),
      max_pump_sec: Number(payload.max_pump_sec ?? 30),
      safety_lock_enabled:
        payload.safety_lock_enabled !== undefined
          ? Boolean(payload.safety_lock_enabled)
          : true,
      pump_run_sec: Number(payload.pump_run_sec ?? 0),
      safety_locked: safetyLocked,
      override_active: overrideActive,
      uptime_sec: Number(payload.uptime_sec ?? 0),
    };

    const prev = await this.loadPreviousState(deviceId).catch(
      () => this.prevState,
    );
    this.latestTelemetry = normalized;
    this.lastTelemetryAt = Date.now();
    this.prevState = normalized;

    const stateChanged =
      !prev ||
      prev.pump_on !== pumpOn ||
      prev.mode !== mode ||
      prev.safety_locked !== safetyLocked ||
      prev.soil_status !== soilStatus ||
      prev.override_active !== overrideActive;

    const now = Date.now();
    const shouldPersistReading =
      Boolean(process.env.VERCEL) ||
      stateChanged ||
      this.lastPersistedMoisture === null ||
      Math.abs(moisturePct - this.lastPersistedMoisture) >= 2 ||
      now - this.lastPersistedAt >= 5000;

    let emittedEvent = null;

    try {
      if (shouldPersistReading) {
        await db.query(
          `INSERT INTO telemetry_readings
            (device_id, moisture_pct, adc_raw, soil_status, pump_on, mode, safety_locked, override_active${db.isPostgres ? ", pump_run_sec, uptime_sec" : ""})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?${db.isPostgres ? ", ?, ?" : ""})`,
          [
            deviceId,
            moisturePct,
            adcRaw,
            soilStatus,
            pumpOn ? 1 : 0,
            mode,
            safetyLocked ? 1 : 0,
            overrideActive ? 1 : 0,
            ...(db.isPostgres
              ? [normalized.pump_run_sec, normalized.uptime_sec]
              : []),
          ],
        );
        this.lastPersistedAt = now;
        this.lastPersistedMoisture = moisturePct;
      }

      if (!prev) {
        if (safetyLocked) {
          emittedEvent = await this.logEvent(
            deviceId,
            "SAFETY_CUTOFF",
            moisturePct,
            adcRaw,
            `Kunci pengaman pompa aktif pada kelembaban ${moisturePct}%.`,
          );
          await telegramService.broadcastAlert(
            `PERINGATAN Smart Irrigation: Kunci pengaman pompa aktif (${moisturePct}%, ADC ${adcRaw}).`,
          );
        } else if (pumpOn) {
          emittedEvent = await this.logEvent(
            deviceId,
            "PUMP_ON",
            moisturePct,
            adcRaw,
            `Pompa 12V aktif (${mode}) pada kelembaban ${moisturePct}%.`,
          );
          await this.startPumpSession(deviceId, mode, moisturePct);
          await telegramService.broadcastAlert(
            `Smart Irrigation: Pompa 12V NYALA (${mode}). Kelembaban ${moisturePct}% (ADC ${adcRaw}).`,
          );
        }
      } else {
        if (!prev.safety_locked && safetyLocked) {
          emittedEvent = await this.logEvent(
            deviceId,
            "SAFETY_CUTOFF",
            moisturePct,
            adcRaw,
            `Pompa dimatikan otomatis setelah mencapai batas aman ${normalized.max_pump_sec} detik.`,
          );
          await this.endPumpSession(deviceId, moisturePct);
          await telegramService.broadcastAlert(
            `PERINGATAN Smart Irrigation: Pompa 12V dihentikan otomatis (${normalized.max_pump_sec} dtk). Kelembaban ${moisturePct}%. Cek air tandon lalu ketik /reset.`,
          );
        } else if (!prev.pump_on && pumpOn) {
          emittedEvent = await this.logEvent(
            deviceId,
            "PUMP_ON",
            moisturePct,
            adcRaw,
            `Pompa 12V aktif (${mode}) pada kelembaban ${moisturePct}%.`,
          );
          await this.startPumpSession(deviceId, mode, moisturePct);
          await telegramService.broadcastAlert(
            `Smart Irrigation: Pompa 12V NYALA (${mode}). Kelembaban ${moisturePct}% (ADC ${adcRaw}).`,
          );
        } else if (prev.pump_on && !pumpOn) {
          emittedEvent = await this.logEvent(
            deviceId,
            "PUMP_OFF",
            moisturePct,
            adcRaw,
            `Pompa 12V berhenti pada kelembaban ${moisturePct}%.`,
          );
          const durationSec = await this.endPumpSession(deviceId, moisturePct);
          await telegramService.broadcastAlert(
            `Smart Irrigation: Pompa 12V MATI. Kelembaban ${moisturePct}%${durationSec !== null ? `, durasi ${durationSec} detik` : ""}.`,
          );
        }

        if (prev.mode !== mode) {
          emittedEvent = await this.logEvent(
            deviceId,
            "MODE_CHANGE",
            moisturePct,
            adcRaw,
            `Mode kontrol berubah dari ${prev.mode} ke ${mode}.`,
          );
        }
      }
    } catch (err) {
      console.error("[DB] Telemetry persistence error:", err.message);
      if (process.env.VERCEL) throw err;
    }

    return { telemetry: this.getLatestTelemetry(), event: emittedEvent };
  }

  async logEvent(deviceId, eventType, moisturePct, adcRaw, detail) {
    if (db.isPostgres) {
      const [rows] = await db.query(
        `INSERT INTO irrigation_events (device_id, event_type, moisture_pct, adc_raw, detail)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id, created_at`,
        [deviceId, eventType, moisturePct, adcRaw, detail],
      );
      return {
        id: rows[0].id,
        device_id: deviceId,
        event_type: eventType,
        moisture_pct: moisturePct,
        adc_raw: adcRaw,
        detail,
        created_at: rows[0].created_at,
      };
    }

    const [result] = await db.query(
      `INSERT INTO irrigation_events (device_id, event_type, moisture_pct, adc_raw, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [deviceId, eventType, moisturePct, adcRaw, detail],
    );
    return {
      id: result.insertId,
      device_id: deviceId,
      event_type: eventType,
      moisture_pct: moisturePct,
      adc_raw: adcRaw,
      detail,
      created_at: new Date().toISOString(),
    };
  }

  async startPumpSession(deviceId, mode, startMoisture) {
    await db.query(
      `INSERT INTO pump_sessions (device_id, trigger_mode, start_moisture, started_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
      [deviceId, mode, startMoisture],
    );
  }

  async endPumpSession(deviceId, endMoisture) {
    const [rows] = await db.query(
      `SELECT id, started_at FROM pump_sessions
       WHERE device_id = ? AND ended_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [deviceId],
    );
    if (rows.length === 0) return null;

    const sessionId = rows[0].id;
    const durationSec = Math.max(
      0,
      Math.round((Date.now() - new Date(rows[0].started_at).getTime()) / 1000),
    );
    await db.query(
      `UPDATE pump_sessions
       SET end_moisture = ?, ended_at = CURRENT_TIMESTAMP, duration_seconds = ?
       WHERE id = ?`,
      [endMoisture, durationSec, sessionId],
    );
    return durationSec;
  }

  async enqueueCommand(
    payloadObj,
    source = "dashboard",
    deviceId = DEFAULT_DEVICE_ID,
  ) {
    await db.query(
      `INSERT INTO device_commands (device_id, payload_json, source, status)
       VALUES (?, ?, ?, 'pending')`,
      [deviceId, JSON.stringify(payloadObj), source],
    );
  }

  async popPendingCommands(deviceId = DEFAULT_DEVICE_ID) {
    // On Vercel, claim rows and return the payloads in one database statement.
    // A concurrent ESP32 retry cannot claim the same pending command twice.
    const selectIds = `SELECT id FROM device_commands
      WHERE device_id = ? AND status = 'pending' ORDER BY id LIMIT 10`;
    const sql = db.isPostgres
      ? `UPDATE device_commands SET status = 'delivered', delivered_at = CURRENT_TIMESTAMP
          WHERE status = 'pending' AND id IN (${selectIds})
          RETURNING id, payload_json, created_at`
      : `SELECT id, payload_json, created_at FROM device_commands
          WHERE device_id = ? AND status = 'pending' ORDER BY id LIMIT 10`;
    const [rows] = await db.query(sql, [deviceId]);
    if (!rows.length) return {};

    // RETURNING does not guarantee order. Later commands override earlier values.
    rows.sort((a, b) => Number(a.id) - Number(b.id));
    const merged = {};
    const expired = [];
    for (const row of rows) {
      try {
        const command = JSON.parse(row.payload_json);
        const age = Date.now() - new Date(row.created_at).getTime();
        if (
          age > 60000 &&
          (command.pump_on || command.override_active || command.reset_safety)
        ) {
          expired.push(row.id);
          continue;
        }
        Object.assign(merged, command);
      } catch {
        expired.push(row.id);
      }
    }

    if (!db.isPostgres) {
      const ids = rows.map((row) => row.id);
      await db.query(
        `UPDATE device_commands SET status='delivered', delivered_at=CURRENT_TIMESTAMP
        WHERE id IN (${ids.map(() => "?").join(", ")})`,
        ids,
      );
    }
    if (expired.length) {
      await db.query(
        `UPDATE device_commands SET status='expired', delivered_at=NULL
        WHERE id IN (${expired.map(() => "?").join(", ")})`,
        expired,
      );
    }
    return merged;
  }

  normalizeConfigRow(row) {
    if (!row) return null;
    return {
      ...row,
      dry_threshold: Number(row.dry_threshold),
      wet_threshold: Number(row.wet_threshold),
      adc_dry: Number(row.adc_dry),
      adc_wet: Number(row.adc_wet),
      max_pump_sec: Number(row.max_pump_sec),
      safety_lock_enabled:
        row.safety_lock_enabled === undefined ||
        row.safety_lock_enabled === null
          ? true
          : Boolean(Number(row.safety_lock_enabled)),
    };
  }

  async getConfig(deviceId = DEFAULT_DEVICE_ID) {
    const [rows] = await db.query(
      "SELECT * FROM device_config WHERE device_id = ? LIMIT 1",
      [deviceId],
    );
    if (rows.length > 0) return this.normalizeConfigRow(rows[0]);

    const sql = db.isPostgres
      ? `INSERT INTO device_config (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode)
         VALUES (?, 40, 55, 3318, 1149, 30, 1, 'AUTO') ON CONFLICT (device_id) DO NOTHING`
      : `INSERT IGNORE INTO device_config (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode)
         VALUES (?, 40, 55, 3318, 1149, 30, 1, 'AUTO')`;
    await db.query(sql, [deviceId]);
    const [created] = await db.query(
      "SELECT * FROM device_config WHERE device_id = ? LIMIT 1",
      [deviceId],
    );
    return this.normalizeConfigRow(created[0]);
  }

  async saveConfig(nextCfg, deviceId = DEFAULT_DEVICE_ID) {
    const safetyEnabled =
      nextCfg.safety_lock_enabled === undefined
        ? true
        : Boolean(nextCfg.safety_lock_enabled);
    const safetyInt = safetyEnabled ? 1 : 0;
    const sql = db.isPostgres
      ? `INSERT INTO device_config
          (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON CONFLICT (device_id) DO UPDATE SET
           dry_threshold = EXCLUDED.dry_threshold,
           wet_threshold = EXCLUDED.wet_threshold,
           adc_dry = EXCLUDED.adc_dry,
           adc_wet = EXCLUDED.adc_wet,
           max_pump_sec = EXCLUDED.max_pump_sec,
           safety_lock_enabled = EXCLUDED.safety_lock_enabled,
           mode = EXCLUDED.mode,
           updated_at = NOW()`
      : `INSERT INTO device_config
          (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           dry_threshold = VALUES(dry_threshold),
           wet_threshold = VALUES(wet_threshold),
           adc_dry = VALUES(adc_dry),
           adc_wet = VALUES(adc_wet),
           max_pump_sec = VALUES(max_pump_sec),
           safety_lock_enabled = VALUES(safety_lock_enabled),
           mode = VALUES(mode)`;

    await db.query(sql, [
      deviceId,
      nextCfg.dry_threshold,
      nextCfg.wet_threshold,
      nextCfg.adc_dry,
      nextCfg.adc_wet,
      nextCfg.max_pump_sec,
      safetyInt,
      nextCfg.mode,
    ]);

    const safetyDetail = safetyEnabled
      ? `batas aman ${nextCfg.max_pump_sec} dtk`
      : "kunci pengaman nonaktif";
    const detail = `Ambang ${nextCfg.dry_threshold}%-${nextCfg.wet_threshold}%, ADC kering ${nextCfg.adc_dry}, basah ${nextCfg.adc_wet}, ${safetyDetail}.`;
    await this.logEvent(
      deviceId,
      "CONFIG_UPDATE",
      this.latestTelemetry ? this.latestTelemetry.moisture_pct : null,
      this.latestTelemetry ? this.latestTelemetry.adc_raw : null,
      detail,
    );

    return this.getConfig(deviceId);
  }

  async getTodayStats(deviceId = DEFAULT_DEVICE_ID) {
    const todayFilterStarted = db.isPostgres
      ? "started_at::date = CURRENT_DATE"
      : "DATE(started_at) = CURDATE()";
    const todayFilterRecorded = db.isPostgres
      ? "recorded_at::date = CURRENT_DATE"
      : "DATE(recorded_at) = CURDATE()";
    const todayFilterCreated = db.isPostgres
      ? "created_at::date = CURRENT_DATE"
      : "DATE(created_at) = CURDATE()";

    const [[cycleRows], [readingRows], [cutoffRows]] = await Promise.all([
      db.query(
        `SELECT COUNT(*) AS cycles_today,
                COALESCE(SUM(duration_seconds), 0) AS pump_seconds_today
         FROM pump_sessions
         WHERE device_id = ? AND ${todayFilterStarted}`,
        [deviceId],
      ),
      db.query(
        `SELECT COUNT(*) AS readings_today,
                ROUND(AVG(moisture_pct)) AS avg_moisture_today
         FROM telemetry_readings
         WHERE device_id = ? AND ${todayFilterRecorded}`,
        [deviceId],
      ),
      db.query(
        `SELECT COUNT(*) AS safety_cutoffs_today
         FROM irrigation_events
         WHERE device_id = ? AND event_type = 'SAFETY_CUTOFF' AND ${todayFilterCreated}`,
        [deviceId],
      ),
    ]);

    const cycleRow = cycleRows[0] || {};
    const readingRow = readingRows[0] || {};
    const cutoffRow = cutoffRows[0] || {};

    return {
      cycles_today: Number(cycleRow.cycles_today || 0),
      pump_seconds_today: Number(cycleRow.pump_seconds_today || 0),
      readings_today: Number(readingRow.readings_today || 0),
      avg_moisture_today:
        readingRow.avg_moisture_today !== null &&
        readingRow.avg_moisture_today !== undefined
          ? Number(readingRow.avg_moisture_today)
          : null,
      safety_cutoffs_today: Number(cutoffRow.safety_cutoffs_today || 0),
    };
  }

  async getReadings(limit = 60, deviceId = DEFAULT_DEVICE_ID) {
    const safeLimit = Math.max(5, Math.min(200, Number(limit) || 60));
    const [rows] = await db.query(
      `SELECT id, moisture_pct, adc_raw, soil_status, pump_on, mode, recorded_at
       FROM telemetry_readings
       WHERE device_id = ?
       ORDER BY recorded_at DESC, id DESC
       LIMIT ?`,
      [deviceId, safeLimit],
    );
    return rows.reverse();
  }

  async getReadingsForExport(limit = 500, deviceId = DEFAULT_DEVICE_ID) {
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    const [rows] = await db.query(
      `SELECT id, device_id, moisture_pct, adc_raw, soil_status, pump_on, mode,
              safety_locked, override_active, recorded_at${db.isPostgres ? ", pump_run_sec, uptime_sec" : ""}
       FROM telemetry_readings
       WHERE device_id = ?
       ORDER BY recorded_at DESC, id DESC
       LIMIT ?`,
      [deviceId, safeLimit],
    );
    return rows.reverse();
  }

  async getEvents(limit = 50, category = "all", deviceId = DEFAULT_DEVICE_ID) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    let filterSql = "";
    if (category === "pump") {
      filterSql = "AND event_type IN ('PUMP_ON', 'PUMP_OFF', 'SAFETY_CUTOFF')";
    } else if (category === "system") {
      filterSql =
        "AND event_type IN ('MODE_CHANGE', 'CONFIG_UPDATE', 'OVERRIDE_SET')";
    }

    const [rows] = await db.query(
      `SELECT id, device_id, event_type, moisture_pct, adc_raw, detail, created_at
       FROM irrigation_events
       WHERE device_id = ? ${filterSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [deviceId, safeLimit],
    );
    return rows;
  }

  async getEventBreakdown(deviceId = DEFAULT_DEVICE_ID) {
    const [rows] = await db.query(
      `SELECT event_type, COUNT(*) AS total
       FROM irrigation_events
       WHERE device_id = ?
       GROUP BY event_type
       ORDER BY total DESC`,
      [deviceId],
    );
    const grandTotal = rows.reduce((acc, r) => acc + Number(r.total), 0);
    return rows.map((r) => {
      const count = Number(r.total);
      return {
        event_type: r.event_type,
        count,
        share:
          grandTotal > 0 ? Math.round((count / grandTotal) * 1000) / 10 : 0,
      };
    });
  }

  async getSessions(limit = 30, deviceId = DEFAULT_DEVICE_ID) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const [rows] = await db.query(
      `SELECT id, device_id, trigger_mode, start_moisture, end_moisture,
              started_at, ended_at, duration_seconds
       FROM pump_sessions
       WHERE device_id = ?
       ORDER BY started_at DESC
       LIMIT ?`,
      [deviceId, safeLimit],
    );
    return rows;
  }

  async getDatabaseMonitor(selectedTable = "irrigation_events") {
    const tableName = ALLOWED_TABLES.has(selectedTable)
      ? selectedTable
      : "irrigation_events";
    const orderCol = ALLOWED_TABLES.get(tableName);

    const tables = {};
    for (const [name] of ALLOWED_TABLES) {
      const [cnt] = await db.query(`SELECT COUNT(*) AS count FROM ${name}`);
      tables[name] = Number(cnt[0].count || 0);
    }

    const [previewRows] = await db.query(
      `SELECT * FROM ${tableName} ORDER BY ${orderCol} DESC LIMIT 10`,
    );

    return {
      status: "Connected",
      engine: db.engineName,
      database: db.isPostgres
        ? "Neon PostgreSQL"
        : process.env.DB_NAME || "smart_irrigation_iot",
      selected_table: tableName,
      tables,
      preview_rows: previewRows,
    };
  }
}

module.exports = new IrrigationService();
