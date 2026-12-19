# Panduan Deploy Manual ke Vercel (Dashboard + Multi-User Telegram + Neon Postgres)

Proyek ini sudah dikonfigurasi agar siap di-deploy ke **Vercel** secara manual melalui GitHub + Vercel Dashboard, memakai **Neon Postgres** (Vercel Marketplace) dan **Telegram Webhook** untuk multi-user.

## 1. Push Proyek ke Repository GitHub

Pastikan file rahasia (`.env`, `backend/.env`, `esp32_firmware/include/secrets.h`, `esp32_firmware/backup/`) **tidak ikut ter-commit** (sudah masuk `.gitignore`).

```powershell
cd C:\laragon\www\IoT
git init
git add .
git status
git commit -m "Smart Irrigation ESP32 dashboard, multi-user Telegram, and Vercel config"
git branch -M main
git remote add origin https://github.com/<username-github>/<nama-repo>.git
git push -u origin main
```

## 2. Import Project di Vercel Dashboard

1. Buka [Vercel Dashboard](https://vercel.com/new) dan login.
2. Klik **Add New -> Project**, lalu pilih repository GitHub yang baru kamu push.
3. Pengaturan build akan otomatis terbaca dari `vercel.json`:
   - **Framework Preset:** Other
   - **Build Command:** `npm run build`
   - **Output Directory:** `public`
   - **Root Directory:** `./` (root proyek)
4. Jangan klik Deploy dulu sebelum menambahkan Database & Environment Variables (atau klik Deploy dulu lalu tambahkan env dan redeploy).

## 3. Hubungkan Database Neon Postgres (Gratis di Vercel Marketplace)

Karena MySQL Laragon hanya berjalan di PC lokal, gunakan **Neon Postgres** untuk produksi di Vercel:

1. Di halaman proyek Vercel, buka tab **Storage** (atau **Integrations -> Browse Marketplace**).
2. Pilih **Neon (Serverless Postgres)** -> klik **Create** -> pilih region terdekat (misalnya **Singapore `sin1`**) -> hubungkan ke proyek kamu.
3. Vercel otomatis mengisi variabel **`DATABASE_URL`** ke Environment Variables proyek.
4. Tidak perlu impor SQL manual: saat API pertama kali diakses, `backend/config/database.js` otomatis membuat semua 7 tabel di Neon Postgres (`device_config`, `telemetry_readings`, `irrigation_events`, `pump_sessions`, `telegram_users`, `app_settings`, `device_commands`).

## 4. Isi Environment Variables di Vercel

Buka **Project Settings -> Environment Variables**, lalu tambahkan variabel berikut untuk lingkungan **Production** (dan Preview jika perlu):

| Nama Variabel | Contoh / Keterangan |
| :--- | :--- |
| `DATABASE_URL` | Otomatis terisi dari Neon Postgres Marketplace |
| `ADMIN_USERNAME` | `superadmin` (username login Dashboard Admin) |
| `ADMIN_PASSWORD` | Password kuat milik kamu untuk masuk Superadmin |
| `SESSION_SECRET` | String acak minimal 32 karakter untuk tanda tangan cookie |
| `DEVICE_API_KEY` | Kunci rahasia bebas (misalnya 24 karakter) agar hanya ESP32 kamu yang bisa POST ke `/api/ingest` |
| `TELEGRAM_BOT_TOKEN` | Token Bot Telegram dari `@BotFather` |
| `TELEGRAM_SUPERADMIN_CHAT_ID` | Telegram Chat ID milik kamu (otomatis terdaftar sebagai `superadmin`) |
| `TELEGRAM_WEBHOOK_SECRET` | String acak bebas untuk keamanan webhook Telegram |
| `DEVICE_ID` | `esp32-irrigation-01` |

Setelah semua variabel tersimpan, buka tab **Deployments** -> klik titik tiga pada deployment terakhir -> klik **Redeploy**.

## 5. Aktifkan Multi-User Bot Telegram (Webhook 1 Klik)

1. Buka URL Vercel kamu, misalnya `https://smart-irrigation-kamu.vercel.app`.
2. Klik **Masuk Superadmin** di pojok kanan atas dan login dengan `ADMIN_USERNAME` & `ADMIN_PASSWORD`.
3. Buka tab **Telegram**, lalu klik tombol **Pasang Webhook**.
   - Backend otomatis mendaftarkan `https://smart-irrigation-kamu.vercel.app/api/telegram/webhook` ke Telegram Bot API.
4. Pilih kebijakan pendaftaran:
   - Aktifkan sakelar **Auto-Approve /start sebagai Viewer** jika ingin semua orang yang klik `/start` langsung bisa memantau (`/status` & terima notif) tanpa tambah ID manual.
   - Matikan sakelar tersebut jika ingin setiap pendaftar baru masuk daftar **PENDING** dulu untuk disetujui Superadmin di dashboard (bisa dijadikan **Viewer**, **Operator**, atau **Blokir**).

## 6. Hubungkan ESP32 Fisik ke URL Vercel Kamu

1. Buka [esp32_firmware/include/secrets.h](file:///c:/laragon/www/IoT/esp32_firmware/include/secrets.h) dan isi dua baris di bagian bawah:
   ```cpp
   #define CLOUD_API_URL "https://smart-irrigation-kamu.vercel.app/api/ingest"
   #define DEVICE_API_KEY "kunci_sama_persis_dengan_env_vercel"
   ```
2. Upload ulang firmware ke ESP32 di `COM9`:
   ```powershell
   cd C:\laragon\www\IoT\esp32_firmware
   & "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" run -e esp32_hardware --target upload
   ```
3. ESP32 akan mengirim telemetri ke Vercel tiap 5 detik (sambil tetap mengirim ke ThingSpeak tiap 20 detik), OLED menampilkan indikator `CL`, dan perintah pompa/kalibrasi dari Dashboard Vercel maupun Bot Telegram multi-user langsung dieksekusi oleh ESP32.
