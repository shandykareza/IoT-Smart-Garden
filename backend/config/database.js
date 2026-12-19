const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
require("dotenv").config();

const DEFAULT_DEVICE_ID = process.env.DEVICE_ID || "esp32-irrigation-01";
const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
const isPostgres =
  databaseUrl.startsWith("postgres://") ||
  databaseUrl.startsWith("postgresql://");

let pool = null;
let neonSql = null;
let schemaPromise = null;

function convertPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function getNeonClient() {
  if (neonSql) return neonSql;
  const { neon } = require("@neondatabase/serverless");
  neonSql = neon(databaseUrl, { fullResults: true });
  return neonSql;
}

function getMysqlPool() {
  if (pool) return pool;
  const mysql = require("mysql2/promise");
  pool = mysql.createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "smart_irrigation_iot",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  });
  return pool;
}

async function runRaw(sql, params = []) {
  if (isPostgres) {
    const pgSql = convertPlaceholders(sql);
    const result = await getNeonClient().query(pgSql, params);
    return [result.rows, result];
  }
  return getMysqlPool().query(sql, params);
}

async function ensureSchema() {
  if (schemaPromise) return schemaPromise;

  schemaPromise = (async () => {
    const statements = isPostgres
      ? [
          `CREATE TABLE IF NOT EXISTS device_config (
            device_id VARCHAR(64) PRIMARY KEY,
            dry_threshold INT NOT NULL DEFAULT 40,
            wet_threshold INT NOT NULL DEFAULT 55,
            adc_dry INT NOT NULL DEFAULT 3318,
            adc_wet INT NOT NULL DEFAULT 1149,
            max_pump_sec INT NOT NULL DEFAULT 30,
            safety_lock_enabled SMALLINT NOT NULL DEFAULT 1,
            mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
            updated_at TIMESTAMPTZ DEFAULT NOW()
          )`,
          `ALTER TABLE device_config
            ADD COLUMN IF NOT EXISTS safety_lock_enabled SMALLINT NOT NULL DEFAULT 1`,
          `INSERT INTO device_config (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode)
           VALUES (?, 40, 55, 3318, 1149, 30, 1, 'AUTO')
           ON CONFLICT (device_id) DO NOTHING`,
          `CREATE TABLE IF NOT EXISTS telemetry_readings (
            id BIGSERIAL PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            moisture_pct INT NOT NULL,
            adc_raw INT NOT NULL,
            soil_status VARCHAR(16) NOT NULL,
            pump_on SMALLINT NOT NULL DEFAULT 0,
            mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
            safety_locked SMALLINT NOT NULL DEFAULT 0,
            override_active SMALLINT NOT NULL DEFAULT 0,
            recorded_at TIMESTAMPTZ DEFAULT NOW()
          )`,
          `ALTER TABLE telemetry_readings
            ADD COLUMN IF NOT EXISTS pump_run_sec INT,
            ADD COLUMN IF NOT EXISTS uptime_sec INT`,
          `CREATE INDEX IF NOT EXISTS idx_readings_device_time ON telemetry_readings (device_id, recorded_at DESC)`,
          `CREATE TABLE IF NOT EXISTS irrigation_events (
            id BIGSERIAL PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            event_type VARCHAR(32) NOT NULL,
            moisture_pct INT NULL,
            adc_raw INT NULL,
            detail VARCHAR(255) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
          )`,
          `CREATE INDEX IF NOT EXISTS idx_events_time ON irrigation_events (created_at DESC)`,
          `CREATE TABLE IF NOT EXISTS pump_sessions (
            id BIGSERIAL PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            trigger_mode VARCHAR(16) NOT NULL,
            start_moisture INT NULL,
            end_moisture INT NULL,
            started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            ended_at TIMESTAMPTZ NULL,
            duration_seconds INT NULL
          )`,
          `CREATE TABLE IF NOT EXISTS telegram_users (
            chat_id VARCHAR(64) PRIMARY KEY,
            username VARCHAR(100) NULL,
            first_name VARCHAR(120) NULL,
            role VARCHAR(20) NOT NULL DEFAULT 'pending',
            notify_enabled SMALLINT NOT NULL DEFAULT 1,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            last_seen_at TIMESTAMPTZ DEFAULT NOW()
          )`,
          `CREATE TABLE IF NOT EXISTS app_settings (
            setting_key VARCHAR(64) PRIMARY KEY,
            setting_value VARCHAR(255) NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT NOW()
          )`,
          `INSERT INTO app_settings (setting_key, setting_value)
           VALUES ('telegram_auto_approve_viewer', '0')
           ON CONFLICT (setting_key) DO NOTHING`,
          `CREATE TABLE IF NOT EXISTS device_commands (
            id BIGSERIAL PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            payload_json TEXT NOT NULL,
            source VARCHAR(32) NOT NULL DEFAULT 'dashboard',
            status VARCHAR(16) NOT NULL DEFAULT 'pending',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            delivered_at TIMESTAMPTZ NULL
          )`,
          `CREATE INDEX IF NOT EXISTS idx_cmd_pending ON device_commands (device_id, status, id)`,
        ]
      : [
          `CREATE TABLE IF NOT EXISTS device_config (
            device_id VARCHAR(64) PRIMARY KEY,
            dry_threshold INT NOT NULL DEFAULT 40,
            wet_threshold INT NOT NULL DEFAULT 55,
            adc_dry INT NOT NULL DEFAULT 3318,
            adc_wet INT NOT NULL DEFAULT 1149,
            max_pump_sec INT NOT NULL DEFAULT 30,
            safety_lock_enabled TINYINT(1) NOT NULL DEFAULT 1,
            mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
          )`,
          `INSERT IGNORE INTO device_config (device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode)
           VALUES (?, 40, 55, 3318, 1149, 30, 1, 'AUTO')`,
          `CREATE TABLE IF NOT EXISTS telemetry_readings (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            moisture_pct INT NOT NULL,
            adc_raw INT NOT NULL,
            soil_status VARCHAR(16) NOT NULL,
            pump_on TINYINT(1) NOT NULL DEFAULT 0,
            mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
            safety_locked TINYINT(1) NOT NULL DEFAULT 0,
            override_active TINYINT(1) NOT NULL DEFAULT 0,
            recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_readings_device_time (device_id, recorded_at)
          )`,
          `CREATE TABLE IF NOT EXISTS irrigation_events (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            event_type VARCHAR(32) NOT NULL,
            moisture_pct INT NULL,
            adc_raw INT NULL,
            detail VARCHAR(255) NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_events_time (created_at),
            INDEX idx_events_type (event_type)
          )`,
          `CREATE TABLE IF NOT EXISTS pump_sessions (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            trigger_mode VARCHAR(16) NOT NULL,
            start_moisture INT NULL,
            end_moisture INT NULL,
            started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            ended_at TIMESTAMP NULL,
            duration_seconds INT NULL,
            INDEX idx_sessions_started (started_at)
          )`,
          `CREATE TABLE IF NOT EXISTS telegram_users (
            chat_id VARCHAR(64) PRIMARY KEY,
            username VARCHAR(100) NULL,
            first_name VARCHAR(120) NULL,
            role VARCHAR(20) NOT NULL DEFAULT 'pending',
            notify_enabled TINYINT(1) NOT NULL DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
          )`,
          `CREATE TABLE IF NOT EXISTS app_settings (
            setting_key VARCHAR(64) PRIMARY KEY,
            setting_value VARCHAR(255) NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
          )`,
          `INSERT IGNORE INTO app_settings (setting_key, setting_value)
           VALUES ('telegram_auto_approve_viewer', '0')`,
          `CREATE TABLE IF NOT EXISTS device_commands (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            device_id VARCHAR(64) NOT NULL,
            payload_json TEXT NOT NULL,
            source VARCHAR(32) NOT NULL DEFAULT 'dashboard',
            status VARCHAR(16) NOT NULL DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            delivered_at TIMESTAMP NULL,
            INDEX idx_cmd_pending (device_id, status, id)
          )`,
        ];

    // Authentication tables stay outside the dashboard's table preview allowlist.
    statements.push(
      `CREATE TABLE IF NOT EXISTS dashboard_admins (
        username VARCHAR(64) PRIMARY KEY,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(20) NOT NULL DEFAULT 'superadmin',
        display_name VARCHAR(120) NULL,
        session_version INT NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS dashboard_sessions (
        token_hash CHAR(64) PRIMARY KEY,
        username VARCHAR(64) NOT NULL,
        session_version INT NOT NULL,
        expires_at_ms BIGINT NOT NULL,
        FOREIGN KEY (username) REFERENCES dashboard_admins(username) ON DELETE CASCADE
      )`,
    );
    if (isPostgres) {
      statements.push(
        `ALTER TABLE dashboard_admins
          ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'superadmin',
          ADD COLUMN IF NOT EXISTS display_name VARCHAR(120) NULL`,
      );
    }
    for (const stmt of statements) {
      const hasDeviceParam = stmt.includes("VALUES (?,");
      await runRaw(stmt, hasDeviceParam ? [DEFAULT_DEVICE_ID] : []);
    }
    if (!isPostgres) {
      const mysqlMigrations = [
        "ALTER TABLE device_config ADD COLUMN safety_lock_enabled TINYINT(1) NOT NULL DEFAULT 1",
        "ALTER TABLE dashboard_admins ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'superadmin'",
        "ALTER TABLE dashboard_admins ADD COLUMN display_name VARCHAR(120) NULL",
      ];
      for (const alterSql of mysqlMigrations) {
        try {
          await runRaw(alterSql);
        } catch (err) {
          if (err.code !== "ER_DUP_FIELDNAME" && err.errno !== 1060) throw err;
        }
      }
    }
  })().catch((err) => {
    schemaPromise = null;
    throw err;
  });

  return schemaPromise;
}

async function query(sql, params = []) {
  await ensureSchema();
  return runRaw(sql, params);
}

async function close() {
  if (pool) await pool.end();
  pool = null;
  neonSql = null;
  schemaPromise = null;
}

module.exports = {
  query,
  close,
  ensureSchema,
  isPostgres,
  engineName: isPostgres ? "PostgreSQL (Neon)" : "MySQL (Laragon)",
};
