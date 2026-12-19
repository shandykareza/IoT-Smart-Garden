const db = require("../config/database");
const authService = require("../services/authService");
const irrigationService = require("../services/irrigationService");
const mqttBridge = require("../services/mqttBridge");
const telegramService = require("../services/telegramService");
const streamHub = require("../services/streamHub");
const { buildXlsx } = require("../services/xlsxBuilder");

const DEVICE_ID = process.env.DEVICE_ID || "esp32-irrigation-01";
const WIB_FORMATTER = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function splitWibTimestamp(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    return { tanggal: "", jam: "", iso: String(value ?? "") };
  }
  const formatted = WIB_FORMATTER.format(d);
  const [tanggal, jam] = formatted.split(" ");
  return { tanggal: tanggal || "", jam: jam || "", iso: d.toISOString() };
}

function csvEscape(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function dispatchDeviceCommand(command, source = "dashboard") {
  await irrigationService.enqueueCommand(command, source, DEVICE_ID);
  const pub = await mqttBridge
    .publishControl(command)
    .catch(() => ({ via: "queued" }));
  return pub;
}

telegramService.registerCommandHandler(async (baseCmd, user) => {
  if (baseCmd === "/status") {
    const t = await irrigationService.getLatestTelemetryPersisted(DEVICE_ID);
    const cfg = await irrigationService.getConfig(DEVICE_ID);
    if (!t) {
      return "Belum ada data telemetri dari ESP32. Pastikan perangkat menyala dan terhubung WiFi.";
    }
    return [
      "Status Smart Irrigation ESP32",
      `Kelembaban: ${t.moisture_pct}% (${t.soil_status})`,
      `Sensor ADC: ${t.adc_raw}`,
      `Pompa 12V: ${t.safety_locked ? "TERKUNCI (MAX)" : t.pump_on ? "NYALA" : "MATI"}`,
      `Mode: ${t.mode}`,
      `Ambang: ON < ${cfg.dry_threshold}%, OFF >= ${cfg.wet_threshold}%`,
      `Update terakhir: ${new Date(t.received_at).toLocaleString("id-ID")}`,
    ].join("\n");
  }

  const canControl = user.role === "operator" || user.role === "superadmin";
  if (
    ["/pompa_on", "/pompa_off", "/auto", "/reset"].includes(baseCmd) &&
    !canControl
  ) {
    return "Role kamu adalah Viewer (khusus pemantauan). Hubungi Superadmin untuk akses Operator.";
  }

  if (baseCmd === "/pompa_on") {
    await dispatchDeviceCommand({ mode: "MANUAL", pump_on: true }, "telegram");
    return "Perintah NYALAKAN pompa 12V (Manual) dikirim ke ESP32.";
  }
  if (baseCmd === "/pompa_off") {
    await dispatchDeviceCommand({ mode: "MANUAL", pump_on: false }, "telegram");
    return "Perintah MATIKAN pompa 12V (Manual) dikirim ke ESP32.";
  }
  if (baseCmd === "/auto") {
    await dispatchDeviceCommand({ mode: "AUTO" }, "telegram");
    return "Perintah mode OTOMATIS dikirim ke ESP32.";
  }
  if (baseCmd === "/reset") {
    await dispatchDeviceCommand({ reset_safety: true }, "telegram");
    return "Perintah reset kunci pengaman dikirim ke ESP32.";
  }
  return "Perintah tidak dikenali. Ketik /help untuk melihat daftar perintah.";
});

class IrrigationController {
  getAuthMe(req, res) {
    const session = req.adminSession;
    res.json({
      authenticated: Boolean(session),
      user: session,
      is_vercel: Boolean(process.env.VERCEL),
    });
  }

  async login(req, res) {
    try {
      const user = await authService.login(req, res);
      if (!user) {
        return res
          .status(401)
          .json({ error: "Username atau password Superadmin salah." });
      }
      res.json({ ok: true, user });
    } catch (err) {
      console.error("[AUTH] Login failed:", err.message);
      res
        .status(503)
        .json({ error: "Login tidak tersedia. Periksa koneksi database." });
    }
  }

  async logout(req, res) {
    try {
      await authService.logout(req, res);
      res.json({ ok: true });
    } catch (err) {
      console.error("[AUTH] Logout failed:", err.message);
      res.status(503).json({ error: "Gagal mengakhiri sesi. Coba lagi." });
    }
  }

  async changeOwnPassword(req, res) {
    const { current_password, new_password } = req.body || {};
    try {
      const user = await authService.changeOwnPassword(
        req,
        res,
        current_password,
        new_password,
      );
      res.json({ ok: true, user });
    } catch (err) {
      const status =
        err instanceof authService.AuthError
          ? err.status
          : err instanceof RangeError
            ? 400
            : 503;
      if (status >= 500) {
        console.error("[AUTH] Change password failed:", err.message);
      }
      res.status(status).json({
        error:
          status >= 500
            ? "Gagal mengganti password. Periksa koneksi database."
            : err.message,
      });
    }
  }

  async listAccounts(req, res) {
    try {
      const data = await authService.listAccounts();
      res.json(data);
    } catch (err) {
      console.error("[AUTH] List accounts failed:", err.message);
      res.status(500).json({ error: "Gagal memuat daftar akun." });
    }
  }

  async createAccount(req, res) {
    try {
      const account = await authService.createAccount(req.body || {});
      res.status(201).json({ ok: true, account });
    } catch (err) {
      const status =
        err instanceof authService.AuthError
          ? err.status
          : err instanceof RangeError
            ? 400
            : 500;
      if (status >= 500) {
        console.error("[AUTH] Create account failed:", err.message);
      }
      res.status(status).json({
        error: status >= 500 ? "Gagal membuat akun." : err.message,
      });
    }
  }

  async updateAccount(req, res) {
    try {
      const account = await authService.updateAccount(
        req.params.username,
        req.body || {},
        req.adminSession?.username,
      );
      res.json({ ok: true, account });
    } catch (err) {
      const status =
        err instanceof authService.AuthError
          ? err.status
          : err instanceof RangeError
            ? 400
            : 500;
      if (status >= 500) {
        console.error("[AUTH] Update account failed:", err.message);
      }
      res.status(status).json({
        error: status >= 500 ? "Gagal memperbarui akun." : err.message,
      });
    }
  }

  async deleteAccount(req, res) {
    try {
      const result = await authService.deleteAccount(
        req.params.username,
        req.adminSession?.username,
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      const status =
        err instanceof authService.AuthError
          ? err.status
          : err instanceof RangeError
            ? 400
            : 500;
      if (status >= 500) {
        console.error("[AUTH] Delete account failed:", err.message);
      }
      res.status(status).json({
        error: status >= 500 ? "Gagal menghapus akun." : err.message,
      });
    }
  }

  async getStatus(req, res) {
    let dbConnected = false;
    let config = null;
    let stats = null;
    let telemetry = null;
    let telegramSummary = null;
    let dbError = null;

    try {
      const isSuperadmin = req.adminSession?.role === "superadmin";
      config = await irrigationService.getConfig(DEVICE_ID);
      const [statsRes, telRes, tgRes] = await Promise.all([
        irrigationService.getTodayStats(DEVICE_ID),
        irrigationService.getLatestTelemetryPersisted(DEVICE_ID, config),
        isSuperadmin
          ? telegramService.getUserSummary()
          : Promise.resolve({ total: 0, active: 0, pending: 0, blocked: 0 }),
      ]);
      stats = statsRes;
      telemetry = telRes;
      telegramSummary = tgRes;
      dbConnected = true;
    } catch (err) {
      dbError = process.env.VERCEL
        ? "Periksa koneksi DATABASE_URL."
        : err.message;
      telemetry = irrigationService.getLatestTelemetry();
    }

    res.json({
      device_id: DEVICE_ID,
      runtime: process.env.VERCEL ? "vercel" : "local",
      database_engine: db.engineName,
      database_connected: dbConnected,
      database_error: dbError,
      mqtt: mqttBridge.getMqttState(),
      telemetry,
      config,
      stats,
      telegram: telegramSummary,
      authenticated: Boolean(req.adminSession),
      user: req.adminSession || null,
      server_time: new Date().toISOString(),
    });
  }

  streamTelemetry(req, res) {
    if (process.env.VERCEL) {
      res.status(204).end();
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    streamHub.addClient(res);
    res.write(
      `event: mqtt_status\ndata: ${JSON.stringify(mqttBridge.getMqttState())}\n\n`,
    );
    const latest = irrigationService.getLatestTelemetry();
    if (latest) {
      res.write(`event: telemetry\ndata: ${JSON.stringify(latest)}\n\n`);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(": keep-alive\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 20000);

    req.on("close", () => clearInterval(heartbeat));
  }

  async ingestTelemetry(req, res) {
    const requiredKey = (process.env.DEVICE_API_KEY || "").trim();
    const providedKey = String(
      req.headers["x-device-key"] || req.query.key || "",
    ).trim();
    if (process.env.VERCEL && !requiredKey)
      return res.status(503).json({ error: "DEVICE_API_KEY belum disetel." });
    if (requiredKey && providedKey !== requiredKey) {
      res.status(401).json({ error: "x-device-key tidak valid." });
      return;
    }

    try {
      const payload = req.body || {};
      const { telemetry, event } =
        await irrigationService.processTelemetry(payload);
      streamHub.broadcast("telemetry", telemetry);
      if (event) streamHub.broadcast("event", event);

      const deviceId = String(payload.device_id || DEVICE_ID);
      const [pendingCommand, config] = await Promise.all([
        irrigationService.popPendingCommands(deviceId),
        irrigationService.getConfig(deviceId),
      ]);

      res.json({
        ok: true,
        command: Object.keys(pendingCommand).length > 0 ? pendingCommand : null,
        config: {
          dry_threshold: Number(config.dry_threshold),
          wet_threshold: Number(config.wet_threshold),
          adc_dry: Number(config.adc_dry),
          adc_wet: Number(config.adc_wet),
          max_pump_sec: Number(config.max_pump_sec),
          safety_lock_enabled: Boolean(config.safety_lock_enabled),
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getReadings(req, res) {
    try {
      const limit = Number(req.query.limit || 60);
      const rows = await irrigationService.getReadings(limit, DEVICE_ID);
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async exportReadings(req, res) {
    const format = String(req.query.format || "csv").toLowerCase();
    if (!["csv", "xlsx"].includes(format)) {
      return res
        .status(400)
        .json({ error: "Format ekspor harus csv atau xlsx." });
    }
    try {
      const limit = Number(req.query.limit || 500);
      const [rows, cfg, events] = await Promise.all([
        irrigationService.getReadingsForExport(limit, DEVICE_ID),
        irrigationService.getConfig(DEVICE_ID),
        format === "xlsx"
          ? irrigationService.getEvents(200, "all", DEVICE_ID)
          : Promise.resolve([]),
      ]);

      const dryThr = Number(cfg?.dry_threshold ?? 40);
      const columns = [
        { key: "no", header: "No", width: 6 },
        { key: "tanggal", header: "Tanggal (WIB)", width: 14 },
        { key: "jam", header: "Jam (WIB)", width: 12 },
        { key: "timestamp_iso", header: "Timestamp UTC", width: 25 },
        { key: "device_id", header: "Device ID", width: 20 },
        {
          key: "kelembapan_tanah_pct",
          header: "Kelembapan Tanah (%) [Field 1]",
          width: 24,
        },
        { key: "adc_raw", header: "Nilai ADC (0-4095) [Field 2]", width: 22 },
        { key: "status_tanah", header: "Status Tanah", width: 14 },
        { key: "status_pompa", header: "Status Pompa [Field 3]", width: 18 },
        {
          key: "indikator_cukup_air",
          header: "Indikator Cukup Air [Field 4]",
          width: 22,
        },
        { key: "mode", header: "Mode", width: 10 },
        { key: "durasi_pompa_dtk", header: "Durasi Pompa (dtk)", width: 18 },
        { key: "kunci_pengaman", header: "Kunci Pengaman", width: 16 },
        { key: "override_uji", header: "Mode Uji Override", width: 17 },
        { key: "uptime_dtk", header: "Uptime (dtk)", width: 14 },
        { key: "keterangan", header: "Keterangan", width: 30 },
      ];

      const mapped = rows.map((row, idx) => {
        const ts = splitWibTimestamp(row.recorded_at);
        const pct = Number(row.moisture_pct);
        const adc = Number(row.adc_raw);
        const pumpOn = Boolean(Number(row.pump_on));
        const locked = Boolean(Number(row.safety_locked));
        const overrideOn = Boolean(Number(row.override_active));
        const noteParts = [];
        if (overrideOn) noteParts.push("Uji override ADC");
        if (locked) noteParts.push("Pompa terkunci (batas pengaman)");
        else if (pumpOn) noteParts.push(`Penyiraman aktif (${row.mode})`);
        else noteParts.push("Pemantauan normal");

        return {
          no: idx + 1,
          tanggal: ts.tanggal,
          jam: ts.jam,
          timestamp_iso: ts.iso,
          device_id: row.device_id || DEVICE_ID,
          kelembapan_tanah_pct: pct,
          adc_raw: adc,
          status_tanah: row.soil_status,
          status_pompa: pumpOn ? "ON" : "OFF",
          indikator_cukup_air: pct >= dryThr ? 1 : 0,
          mode: row.mode,
          durasi_pompa_dtk:
            row.pump_run_sec !== undefined && row.pump_run_sec !== null
              ? Number(row.pump_run_sec)
              : 0,
          kunci_pengaman: locked ? "TERKUNCI" : "NORMAL",
          override_uji: overrideOn ? "YA" : "TIDAK",
          uptime_dtk:
            row.uptime_sec !== undefined && row.uptime_sec !== null
              ? Number(row.uptime_sec)
              : "",
          keterangan: noteParts.join("; "),
        };
      });

      if (format === "csv") {
        const headerLine = columns.map((c) => csvEscape(c.key)).join(",");
        const bodyLines = mapped.map((r) =>
          columns.map((c) => csvEscape(r[c.key])).join(","),
        );
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="smart-irrigation-pengukuran.csv"',
        );
        res.send("\uFEFF" + [headerLine, ...bodyLines].join("\r\n"));
        return;
      }

      const sheetRows = [...mapped];
      if (mapped.length > 0) {
        const pcts = mapped.map((r) => r.kelembapan_tanah_pct);
        const adcs = mapped.map((r) => r.adc_raw);
        const avg = (arr) =>
          Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
        sheetRows.push(
          {
            __summary: true,
            tanggal: "Rata-rata",
            kelembapan_tanah_pct: avg(pcts),
            adc_raw: avg(adcs),
            keterangan: `Ringkasan dari ${mapped.length} sampel`,
          },
          {
            __summary: true,
            tanggal: "Minimum",
            kelembapan_tanah_pct: Math.min(...pcts),
            adc_raw: Math.min(...adcs),
          },
          {
            __summary: true,
            tanggal: "Maksimum",
            kelembapan_tanah_pct: Math.max(...pcts),
            adc_raw: Math.max(...adcs),
          },
        );
      }

      const calSheetRows = [
        {
          no: 1,
          parameter: "Kalibrasi Kering (Udara / 0%)",
          nilai: Number(cfg?.adc_dry ?? 3318),
          satuan: "ADC (0-4095)",
          keterangan: "Acuan kelembapan tanah 0%",
        },
        {
          no: 2,
          parameter: "Kalibrasi Basah (Jenuh Air / 100%)",
          nilai: Number(cfg?.adc_wet ?? 1149),
          satuan: "ADC (0-4095)",
          keterangan: "Acuan kelembapan tanah 100%",
        },
        {
          no: 3,
          parameter: "Ambang Kering (Pompa ON)",
          nilai: dryThr,
          satuan: "%",
          keterangan: "Pompa menyala otomatis bila < ambang kering",
        },
        {
          no: 4,
          parameter: "Ambang Basah (Pompa OFF)",
          nilai: Number(cfg?.wet_threshold ?? 55),
          satuan: "%",
          keterangan: "Pompa mati otomatis bila >= ambang basah",
        },
        {
          no: 5,
          parameter: "Kunci Pengaman Pompa",
          nilai: cfg?.safety_lock_enabled !== false ? "AKTIF" : "NONAKTIF",
          satuan: "Boolean",
          keterangan: `Batas durasi ${Number(cfg?.max_pump_sec ?? 30)} detik`,
        },
        {
          no: 6,
          parameter: "Mode Operasi Aktif",
          nilai: cfg?.mode || "AUTO",
          satuan: "Mode",
          keterangan: `Device ${DEVICE_ID}`,
        },
      ];

      const eventRows = events.map((row, idx) => {
        const ts = splitWibTimestamp(row.created_at);
        return {
          no: idx + 1,
          tanggal: ts.tanggal,
          jam: ts.jam,
          event_type: row.event_type,
          moisture_pct:
            row.moisture_pct !== null && row.moisture_pct !== undefined
              ? Number(row.moisture_pct)
              : "",
          adc_raw:
            row.adc_raw !== null && row.adc_raw !== undefined
              ? Number(row.adc_raw)
              : "",
          detail: row.detail,
        };
      });

      const xlsxBuf = buildXlsx([
        { name: "Data_Pengukuran", columns, rows: sheetRows },
        {
          name: "Kalibrasi_Konfigurasi",
          columns: [
            { key: "no", header: "No", width: 6 },
            { key: "parameter", header: "Parameter Kalibrasi", width: 32 },
            { key: "nilai", header: "Nilai", width: 14 },
            { key: "satuan", header: "Satuan", width: 16 },
            { key: "keterangan", header: "Keterangan", width: 42 },
          ],
          rows: calSheetRows,
        },
        {
          name: "Riwayat_Kejadian",
          columns: [
            { key: "no", header: "No", width: 6 },
            { key: "tanggal", header: "Tanggal (WIB)", width: 14 },
            { key: "jam", header: "Jam (WIB)", width: 12 },
            { key: "event_type", header: "Jenis Kejadian", width: 18 },
            { key: "moisture_pct", header: "Kelembapan (%)", width: 16 },
            { key: "adc_raw", header: "Nilai ADC", width: 12 },
            { key: "detail", header: "Detail Kejadian", width: 46 },
          ],
          rows: eventRows,
        },
      ]);

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="smart-irrigation-laporan-pengujian.xlsx"',
      );
      res.send(xlsxBuf);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getEvents(req, res) {
    try {
      const limit = Number(req.query.limit || 50);
      const category = String(req.query.category || "all");
      const [rows, breakdown] = await Promise.all([
        irrigationService.getEvents(limit, category, DEVICE_ID),
        irrigationService.getEventBreakdown(DEVICE_ID),
      ]);
      res.json({ rows, breakdown });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async exportEventsCsv(req, res) {
    const format = String(req.query.format || "csv").toLowerCase();
    if (!["csv", "xlsx"].includes(format)) {
      return res
        .status(400)
        .json({ error: "Format ekspor harus csv atau xlsx." });
    }
    try {
      const category = String(req.query.category || "all");
      const rows = await irrigationService.getEvents(200, category, DEVICE_ID);
      if (format === "xlsx") {
        const columns = [
          { key: "no", header: "No", width: 6 },
          { key: "tanggal", header: "Tanggal (WIB)", width: 14 },
          { key: "jam", header: "Jam (WIB)", width: 12 },
          { key: "device_id", header: "Device ID", width: 20 },
          { key: "event_type", header: "Jenis Kejadian", width: 18 },
          { key: "moisture_pct", header: "Kelembapan (%)", width: 16 },
          { key: "adc_raw", header: "Nilai ADC", width: 12 },
          { key: "detail", header: "Detail Kejadian", width: 46 },
        ];
        const sheetRows = rows.map((row, idx) => {
          const ts = splitWibTimestamp(row.created_at);
          return {
            no: idx + 1,
            tanggal: ts.tanggal,
            jam: ts.jam,
            device_id: row.device_id,
            event_type: row.event_type,
            moisture_pct:
              row.moisture_pct !== null && row.moisture_pct !== undefined
                ? Number(row.moisture_pct)
                : "",
            adc_raw:
              row.adc_raw !== null && row.adc_raw !== undefined
                ? Number(row.adc_raw)
                : "",
            detail: row.detail,
          };
        });
        const buf = buildXlsx([
          { name: "Riwayat_Kejadian", columns, rows: sheetRows },
        ]);
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="smart-irrigation-events-${category}.xlsx"`,
        );
        res.send(buf);
        return;
      }

      const headers = [
        "id",
        "created_at",
        "device_id",
        "event_type",
        "moisture_pct",
        "adc_raw",
        "detail",
      ];
      const lines = [headers.join(",")];
      for (const row of rows) {
        lines.push(
          [
            row.id,
            row.created_at instanceof Date
              ? row.created_at.toISOString()
              : row.created_at,
            row.device_id,
            row.event_type,
            row.moisture_pct,
            row.adc_raw,
            row.detail,
          ]
            .map(csvEscape)
            .join(","),
        );
      }

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="smart-irrigation-events-${category}.csv"`,
      );
      res.send("\uFEFF" + lines.join("\r\n"));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getSessions(req, res) {
    try {
      const rows = await irrigationService.getSessions(
        Number(req.query.limit || 30),
        DEVICE_ID,
      );
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getConfig(req, res) {
    try {
      const cfg = await irrigationService.getConfig(DEVICE_ID);
      res.json(cfg);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async updateConfig(req, res) {
    const dryThreshold = Number(req.body.dry_threshold);
    const wetThreshold = Number(req.body.wet_threshold);
    const adcDry = Number(req.body.adc_dry);
    const adcWet = Number(req.body.adc_wet);
    const maxPumpSec = Number(req.body.max_pump_sec);
    const rawSafetyEnabled =
      req.body.safety_lock_enabled !== undefined
        ? req.body.safety_lock_enabled
        : req.body.is_active;
    const safetyLockEnabled =
      rawSafetyEnabled === undefined ? true : Boolean(rawSafetyEnabled);
    const mode = req.body.mode === "MANUAL" ? "MANUAL" : "AUTO";

    const errors = [];
    if (
      rawSafetyEnabled !== undefined &&
      typeof rawSafetyEnabled !== "boolean"
    ) {
      errors.push("safety_lock_enabled harus bernilai true atau false.");
    }
    if (
      !Number.isInteger(dryThreshold) ||
      dryThreshold < 5 ||
      dryThreshold > 90
    ) {
      errors.push("Batas kering harus 5 sampai 90%.");
    }
    if (
      !Number.isInteger(wetThreshold) ||
      wetThreshold < 10 ||
      wetThreshold > 95
    ) {
      errors.push("Batas basah harus 10 sampai 95%.");
    }
    if (
      Number.isInteger(dryThreshold) &&
      Number.isInteger(wetThreshold) &&
      wetThreshold < dryThreshold + 5
    ) {
      errors.push("Batas basah harus minimal 5% di atas batas kering.");
    }
    if (!Number.isInteger(adcDry) || adcDry < 0 || adcDry > 4095) {
      errors.push("ADC kering harus 0 sampai 4095.");
    }
    if (!Number.isInteger(adcWet) || adcWet < 0 || adcWet > 4095) {
      errors.push("ADC basah harus 0 sampai 4095.");
    }
    if (
      Number.isInteger(adcDry) &&
      Number.isInteger(adcWet) &&
      adcDry === adcWet
    ) {
      errors.push("ADC kering dan basah tidak boleh sama.");
    }
    if (!Number.isInteger(maxPumpSec) || maxPumpSec < 5 || maxPumpSec > 3600) {
      errors.push("Batas aman pompa harus 5 sampai 3600 detik.");
    }

    if (errors.length > 0) {
      res.status(400).json({ error: errors.join(" "), errors });
      return;
    }

    try {
      const saved = await irrigationService.saveConfig(
        {
          dry_threshold: dryThreshold,
          wet_threshold: wetThreshold,
          adc_dry: adcDry,
          adc_wet: adcWet,
          max_pump_sec: maxPumpSec,
          safety_lock_enabled: safetyLockEnabled,
          mode,
        },
        DEVICE_ID,
      );

      const devicePayload = {
        dry_threshold: dryThreshold,
        wet_threshold: wetThreshold,
        adc_dry: adcDry,
        adc_wet: adcWet,
        max_pump_sec: maxPumpSec,
        safety_lock_enabled: safetyLockEnabled,
      };
      if (!safetyLockEnabled) devicePayload.reset_safety = true;

      const dispatch = await dispatchDeviceCommand(devicePayload, "dashboard");

      res.json({
        saved,
        delivery: dispatch.via,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async sendControl(req, res) {
    const command = {};
    const body = req.body || {};

    if (body.mode !== undefined) {
      const normalized = String(body.mode).toUpperCase();
      if (normalized !== "AUTO" && normalized !== "MANUAL") {
        res.status(400).json({ error: "Mode harus AUTO atau MANUAL." });
        return;
      }
      command.mode = normalized;
    }

    for (const key of [
      "pump_on",
      "reset_safety",
      "override_active",
      "safety_lock_enabled",
      "is_active",
    ]) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") {
        return res
          .status(400)
          .json({ error: `${key} harus bernilai true atau false.` });
      }
    }
    if (body.pump_on !== undefined) command.pump_on = body.pump_on;
    if (body.reset_safety === true) command.reset_safety = true;

    const nextSafetyEnabled =
      body.safety_lock_enabled !== undefined
        ? body.safety_lock_enabled
        : body.is_active;
    if (nextSafetyEnabled !== undefined) {
      command.safety_lock_enabled = nextSafetyEnabled;
      if (!nextSafetyEnabled) command.reset_safety = true;
    }
    if (body.max_pump_sec !== undefined) {
      const maxSec = Number(body.max_pump_sec);
      if (!Number.isInteger(maxSec) || maxSec < 5 || maxSec > 3600) {
        return res.status(400).json({
          error: "max_pump_sec harus bilangan bulat 5 sampai 3600 detik.",
        });
      }
      command.max_pump_sec = maxSec;
    }

    if (body.override_active !== undefined) {
      command.override_active = Boolean(body.override_active);
      if (body.override_adc !== undefined) {
        const adc = Math.round(Number(body.override_adc));
        if (!Number.isFinite(adc) || adc < 0 || adc > 4095) {
          res.status(400).json({ error: "override_adc harus 0 sampai 4095." });
          return;
        }
        command.override_adc = adc;
      }
    }

    if (Object.keys(command).length === 0) {
      res.status(400).json({ error: "Tidak ada perintah yang dikirim." });
      return;
    }

    try {
      const dispatch = await dispatchDeviceCommand(command, "dashboard");

      if (command.override_active !== undefined) {
        const detail = command.override_active
          ? `Override sensor aktif (ADC=${command.override_adc ?? 2200}).`
          : "Override sensor dimatikan.";
        const ev = await irrigationService.logEvent(
          DEVICE_ID,
          "OVERRIDE_SET",
          null,
          command.override_adc ?? null,
          detail,
        );
        streamHub.broadcast("event", ev);
      }

      if (command.mode) {
        await db.query(
          "UPDATE device_config SET mode = ? WHERE device_id = ?",
          [command.mode, DEVICE_ID],
        );
      }

      let savedConfig = null;
      if (
        command.safety_lock_enabled !== undefined ||
        command.max_pump_sec !== undefined
      ) {
        const currentCfg = await irrigationService.getConfig(DEVICE_ID);
        savedConfig = await irrigationService.saveConfig(
          {
            dry_threshold: currentCfg.dry_threshold,
            wet_threshold: currentCfg.wet_threshold,
            adc_dry: currentCfg.adc_dry,
            adc_wet: currentCfg.adc_wet,
            max_pump_sec:
              command.max_pump_sec !== undefined
                ? command.max_pump_sec
                : currentCfg.max_pump_sec,
            safety_lock_enabled:
              command.safety_lock_enabled !== undefined
                ? command.safety_lock_enabled
                : currentCfg.safety_lock_enabled,
            mode: command.mode || currentCfg.mode,
          },
          DEVICE_ID,
        );
      }

      res.json({
        ok: true,
        delivery: dispatch.via,
        command,
        ...(savedConfig ? { config: savedConfig } : {}),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async getTelegramAdmin(req, res) {
    try {
      const [users, autoApprove, webhookInfo] = await Promise.all([
        telegramService.listUsers(),
        telegramService.getAutoApproveSetting(),
        req.query.brief === "1" ? null : telegramService.getWebhookInfo(),
      ]);
      res.json({
        bot_configured: telegramService.isConfigured(),
        auto_approve_viewer: autoApprove,
        webhook_url: webhookInfo ? webhookInfo.url || "" : "",
        users,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async addTelegramUser(req, res) {
    try {
      const user = await telegramService.addOrUpdateUser(req.body || {});
      res.status(201).json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async updateTelegramUser(req, res) {
    try {
      const user = await telegramService.updateUser(
        req.params.chatId,
        req.body || {},
      );
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async deleteTelegramUser(req, res) {
    try {
      await telegramService.deleteUser(req.params.chatId);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async updateTelegramSettings(req, res) {
    try {
      const enabled = Boolean(req.body && req.body.auto_approve_viewer);
      await telegramService.setAutoApproveSetting(enabled);
      res.json({ ok: true, auto_approve_viewer: enabled });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async broadcastTelegramTest(req, res) {
    try {
      const customText =
        req.body && req.body.message
          ? String(req.body.message).slice(0, 400)
          : "Tes siaran dari Dashboard Superadmin Smart Irrigation ESP32.";
      const result = await telegramService.broadcastAlert(customText);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  async setTelegramWebhook(req, res) {
    try {
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const proto = req.headers["x-forwarded-proto"] || "https";
      const targetUrl =
        (req.body && req.body.webhook_url) ||
        `${proto}://${host}/api/telegram/webhook`;

      if (!targetUrl.startsWith("https://")) {
        res.status(400).json({
          error:
            "Webhook Telegram wajib HTTPS publik (jalankan setelah deploy ke Vercel).",
        });
        return;
      }

      const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret))
        return res.status(503).json({
          error: "Atur TELEGRAM_WEBHOOK_SECRET sebelum memasang webhook.",
        });
      const result = await telegramService.setWebhook(targetUrl, secret);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }

  async handleTelegramWebhook(req, res) {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
    const providedSecret = req.headers["x-telegram-bot-api-secret-token"] || "";
    if (!expectedSecret || providedSecret !== expectedSecret) {
      res.status(401).json({ error: "Invalid webhook secret" });
      return;
    }

    try {
      await telegramService.handleUpdate(req.body);
      res.json({ ok: true });
    } catch (err) {
      console.error("[TELEGRAM WEBHOOK] Error:", err.message);
      res.status(503).json({ ok: false });
    }
  }

  async getDatabaseStatus(req, res) {
    try {
      const table = String(req.query.table || "irrigation_events");
      if (table === "telegram_users") {
        if (!req.adminSession) {
          return res.status(401).json({
            error: "Masuk sebagai Superadmin untuk melihat pengguna Telegram.",
          });
        }
        if (req.adminSession.role !== "superadmin") {
          return res.status(403).json({
            error: "Akses ditolak. Tabel pengguna Telegram khusus Superadmin.",
          });
        }
      }
      const monitor = await irrigationService.getDatabaseMonitor(table);
      res.json(monitor);
    } catch (err) {
      res.status(500).json({ status: "Disconnected", error: err.message });
    }
  }

  async getSystemFlow(req, res) {
    try {
      await db.query("SELECT 1");
      res.json({
        test_name: "Smart Irrigation System Flow",
        runtime: process.env.VERCEL ? "vercel" : "local",
        database_engine: db.engineName,
        mqtt: mqttBridge.getMqttState(),
        last_telemetry:
          await irrigationService.getLatestTelemetryPersisted(DEVICE_ID),
      });
    } catch (err) {
      res.status(500).json({
        test_name: "Smart Irrigation System Flow",
        database_status: `Error: ${err.message}`,
      });
    }
  }
}

module.exports = new IrrigationController();
