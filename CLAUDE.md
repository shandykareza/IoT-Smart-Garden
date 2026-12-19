# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Smart Irrigation ESP32: an ESP32 reads a capacitive soil sensor (HW-390) and drives a 12V pump via MOSFET; a Node.js/Express backend stores telemetry and exposes a REST/SSE API plus a static dashboard and a multi-user Telegram bot. User-facing text (UI, docs, README) is in Indonesian. Not a git repo.

## Commands

There is no test suite or linter configured. Prettier/ESLint per the global rules apply to JS edits.

```powershell
# Backend + dashboard locally (http://localhost:3001); either of these works
cd C:\laragon\www\IoT ; npm start          # node backend/server.js
cd C:\laragon\www\IoT ; npm run dev        # node --watch
npm run build                              # scripts/build-public.js: copies web_dashboard/ -> public/ (Vercel output)

# MySQL schema for local Laragon (cloud Postgres creates its own tables at runtime)
& "C:\laragon\bin\mysql\mysql-8.0.30-winx64\bin\mysql.exe" -u root -e "SOURCE c:/laragon/www/IoT/backend/database/schema.sql;"

# Firmware (from esp32_firmware/); two PlatformIO envs
pio run                                    # env esp32dev: Wokwi simulation build (src/main.cpp, SSD1306, MQTT)
pio run -e esp32_hardware --target upload  # real board on COM9 (src_hardware/main.cpp, SH110X OLED)
```

Config comes from `backend/.env` (copy `backend/.env.example`; also loads root `.env`). `public/` is a generated build artifact (gitignored): edit `web_dashboard/`, never `public/`.

## Architecture

**Two ingest paths into one service layer.** `backend/services/irrigationService.js` (singleton) is the core: `processTelemetry()` persists readings/events/pump sessions, tracks state transitions, and notifies Telegram. It is fed by:
- **Local**: `mqttBridge.initMqttIfLocal()` subscribes to the HiveMQ telemetry topic (started in `app.js` only when `!process.env.VERCEL`); commands go out via `publishControl()` on the control topic.
- **Vercel/serverless**: no MQTT. The ESP32 `POST /api/ingest` (authenticated by `DEVICE_API_KEY`) every 5s; the response carries any queued command, taken from the `device_commands` table via `popPendingCommands()`. `publishControl()` returns `via: "queued"` in this mode.

`process.env.VERCEL` is the switch for runtime behaviour: it disables MQTT, static serving (Vercel serves `public/`), and Telegram long-polling (replaced by the `/api/telegram/webhook` route). Entry points: `backend/server.js` (local listen) and `api/index.js` (exports the Express app for Vercel; `vercel.json` rewrites `/api/*` and `/health` to it).

**Dual database.** `backend/config/database.js` picks MySQL (Laragon, default) or Neon Postgres when `DATABASE_URL` starts with `postgres(ql)://`. Code writes MySQL-style SQL with `?` placeholders; `convertPlaceholders` rewrites them to `$n` for Postgres. `ensureSchema()` creates all tables at first use, with separate DDL per dialect, so schema changes must be made in **three** places: `ensureSchema()` (both dialect branches), `database/schema.sql`, and `database/schema.postgres.sql`. Also update `ALLOWED_TABLES` in `irrigationService.js` if a table should be inspectable via `/api/database/status`.

**Layering**: `routes/api.js` -> `controllers/irrigationController.js` -> `services/*`. Write endpoints (`PUT /config`, `POST /control`, `/telegram/*` admin) are guarded by `authService.requireSuperadmin` (signed cookie `sarden_admin`, credentials from `ADMIN_USERNAME`/`ADMIN_PASSWORD`/`SESSION_SECRET`); reads, `/ingest`, and the Telegram webhook are open (ingest and webhook are checked by their own secrets). `streamHub.js` fans events out to dashboard clients over SSE (`/api/stream`).

**Telegram** (`telegramService.js`): role-based multi-user (`superadmin`, `operator`, `viewer`, `pending`, `blocked`) stored in `telegram_users`; registration policy in `app_settings`. Locally it falls back to reading `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` from `esp32_firmware/include/secrets.h` if env vars are unset.

**Dashboard** (`web_dashboard/`): dependency-free static HTML/CSS/vanilla JS (`app.js` ~1300 lines), consumes the REST API and `EventSource`. Follow `DESIGN.md` (tokens, light/dark, typography, wordless-UI rules, produced with the `dashboard-design` skill) for any UI change; it overrides generic styling choices.

**Firmware** (`esp32_firmware/`): two separate sources sharing the same pin map and hysteresis/safety logic, selected by `build_src_filter` in `platformio.ini`:
- `src/main.cpp` — Wokwi sim (`diagram.json`, `wokwi.toml`), MQTT only.
- `src_hardware/main.cpp` — real device: cloud HTTPS sync to `/api/ingest`, ThingSpeak upload, Telegram, plus MQTT. Needs `include/secrets.h` (gitignored; template in `secrets.example.h`, includes `CLOUD_API_URL` and `DEVICE_API_KEY`).
Behavior changes to pump logic, calibration, or the telemetry/command JSON shape usually need to be mirrored in both firmware files and in `irrigationService.js`. Sensor must stay on GPIO 34 (ADC1; ADC2 is unusable with WiFi).

## Gotchas

- `backend/package.json` has a self-referencing dependency (`"smart-irrigation-esp32": "file:.."`) and its own `node_modules`; the root `package.json` is what Vercel uses. Keep dependency changes in sync in both.
- `readme.md` partly predates the Vercel/Neon/Telegram work (it describes the MQTT+MySQL flow only); `DEPLOY_VERCEL.md` covers the cloud deployment and env vars.
- `esp32_firmware/.pio/`, `backup/`, `include/secrets.h`, and `backend/.env` hold secrets or build output; never print or commit them.
