-- Auto-applied by backend/config/database.js on first request in Neon Postgres.
CREATE TABLE IF NOT EXISTS device_config (
  device_id VARCHAR(64) PRIMARY KEY,
  dry_threshold INT NOT NULL DEFAULT 40,
  wet_threshold INT NOT NULL DEFAULT 55,
  adc_dry INT NOT NULL DEFAULT 3318,
  adc_wet INT NOT NULL DEFAULT 1149,
  max_pump_sec INT NOT NULL DEFAULT 30,
  safety_lock_enabled SMALLINT NOT NULL DEFAULT 1,
  mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO device_config (
  device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode
) VALUES (
  'esp32-irrigation-01', 40, 55, 3318, 1149, 30, 1, 'AUTO'
) ON CONFLICT (device_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS telemetry_readings (
  id BIGSERIAL PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  moisture_pct INT NOT NULL,
  adc_raw INT NOT NULL,
  soil_status VARCHAR(16) NOT NULL,
  pump_on SMALLINT NOT NULL DEFAULT 0,
  mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
  safety_locked SMALLINT NOT NULL DEFAULT 0,
  override_active SMALLINT NOT NULL DEFAULT 0,
  pump_run_sec INT,
  uptime_sec INT,
  recorded_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS irrigation_events (
  id BIGSERIAL PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(32) NOT NULL,
  moisture_pct INT NULL,
  adc_raw INT NULL,
  detail VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pump_sessions (
  id BIGSERIAL PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  trigger_mode VARCHAR(16) NOT NULL,
  start_moisture INT NULL,
  end_moisture INT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ NULL,
  duration_seconds INT NULL
);

CREATE TABLE IF NOT EXISTS telegram_users (
  chat_id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(100) NULL,
  first_name VARCHAR(120) NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'pending',
  notify_enabled SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(64) PRIMARY KEY,
  setting_value VARCHAR(255) NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO app_settings (setting_key, setting_value)
VALUES ('telegram_auto_approve_viewer', '0')
ON CONFLICT (setting_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS device_commands (
  id BIGSERIAL PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  payload_json TEXT NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'dashboard',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  delivered_at TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS dashboard_admins (
  username VARCHAR(64) PRIMARY KEY,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'superadmin',
  display_name VARCHAR(120) NULL,
  session_version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS dashboard_sessions (
  token_hash CHAR(64) PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  session_version INT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  FOREIGN KEY (username) REFERENCES dashboard_admins(username) ON DELETE CASCADE
);
