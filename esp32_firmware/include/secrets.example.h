#pragma once

// Copy this file to include/secrets.h and fill in your real credentials.
#define WIFI_SSID "NAMA_WIFI_2_4GHZ"
#define WIFI_PASS "PASSWORD_WIFI"

#define THINGSPEAK_WRITE_API_KEY "WRITE_API_KEY_THINGSPEAK"

// Telegram multi-user bot now runs in backend / Vercel webhook.
// Keeping these in local secrets.h lets local backend auto-load them during development.
#define TELEGRAM_BOT_TOKEN ""
#define TELEGRAM_CHAT_ID ""

// Fill after deploying to Vercel manually (example: "https://smart-irrigation.vercel.app/api/ingest")
#define CLOUD_API_URL ""
#define DEVICE_API_KEY ""
