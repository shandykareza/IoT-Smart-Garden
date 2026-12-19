CREATE DATABASE IF NOT EXISTS smart_irrigation_iot
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE smart_irrigation_iot;

CREATE TABLE IF NOT EXISTS device_config (
  device_id VARCHAR(64) PRIMARY KEY,
  dry_threshold INT NOT NULL DEFAULT 40,
  wet_threshold INT NOT NULL DEFAULT 55,
  adc_dry INT NOT NULL DEFAULT 3318,
  adc_wet INT NOT NULL DEFAULT 1149,
  max_pump_sec INT NOT NULL DEFAULT 30,
  safety_lock_enabled TINYINT(1) NOT NULL DEFAULT 1,
  mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT IGNORE INTO device_config (
  device_id, dry_threshold, wet_threshold, adc_dry, adc_wet, max_pump_sec, safety_lock_enabled, mode
) VALUES (
  'esp32-irrigation-01', 40, 55, 3318, 1149, 30, 1, 'AUTO'
);

CREATE TABLE IF NOT EXISTS telemetry_readings (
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
);

CREATE TABLE IF NOT EXISTS irrigation_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(32) NOT NULL,
  moisture_pct INT NULL,
  adc_raw INT NULL,
  detail VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_events_time (created_at),
  INDEX idx_events_type (event_type)
);

CREATE TABLE IF NOT EXISTS pump_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  trigger_mode VARCHAR(16) NOT NULL,
  start_moisture INT NULL,
  end_moisture INT NULL,
  started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at TIMESTAMP NULL,
  duration_seconds INT NULL,
  INDEX idx_sessions_started (started_at)
);

CREATE TABLE IF NOT EXISTS telegram_users (
  chat_id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(100) NULL,
  first_name VARCHAR(120) NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'pending',
  notify_enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(64) PRIMARY KEY,
  setting_value VARCHAR(255) NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT IGNORE INTO app_settings (setting_key, setting_value)
VALUES ('telegram_auto_approve_viewer', '0');

CREATE TABLE IF NOT EXISTS device_commands (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  payload_json TEXT NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'dashboard',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  delivered_at TIMESTAMP NULL,
  INDEX idx_cmd_pending (device_id, status, id)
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
