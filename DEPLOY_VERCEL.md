# Smart Irrigation ESP32 di Vercel

Dashboard dan API Express dipasang dalam satu proyek Vercel. Gunakan satu database Neon untuk produksi. Untuk pengembangan lokal, gunakan database terpisah dan bot uji agar webhook produksi tetap aktif.

## 1. Periksa paket sebelum push

Dari root repositori, jalankan dengan Node.js 22.16 atau lebih baru.

```powershell
npm ci
node --test tests/dashboard.test.js
npm run build
git status --short
```

Build membuat ulang `public/` dari `web_dashboard/`. Pastikan `index.html`, `styles.css`, `app.js`, `station.svg`, dan `wiring.svg` ikut. Versikan kedua SVG di direktori sumber. Periksa perubahan yang akan dipush dengan `git diff --cached --stat`. Jangan masukkan `.env`, `secrets.h`, cadangan firmware, atau berkas tugas pribadi.

## 2. Siapkan proyek produksi

Impor repositori di [Vercel](https://vercel.com/new) dari root proyek dengan preset **Other**. Biarkan `vercel.json` mengatur build `npm run build`, keluaran `public`, serta rute `/api/*` dan `/health` ke `api/index.js`. Pilih versi Node.js yang sama dengan pengujian lokal.

Hubungkan Neon Postgres melalui Marketplace atau gunakan URL koneksi Neon yang sudah ada. Akun database perlu izin membuat tabel dan indeks serta menambahkan kolom. API menyiapkan tujuh tabel operasional dan dua tabel privat untuk akun serta sesi saat pertama diakses, termasuk penambahan kolom durasi pompa dan uptime untuk instalasi lama.

Di **Settings → Environment Variables**, isi nilai berikut untuk **Production**. Gunakan nilai acak yang berbeda untuk setiap rahasia. Simpan semua rahasia di server dan pada perangkat yang membutuhkannya.

| Variabel                      | Isi                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                | URL koneksi PostgreSQL dari Neon                                                                                                                                    |
| `DEVICE_ID`                   | `esp32-irrigation-01` sesuai firmware bawaan                                                                                                                        |
| `DEVICE_API_KEY`              | Kunci acak yang juga disalin ke ESP32                                                                                                                               |
| `TELEGRAM_BOT_TOKEN`          | Token bot dari BotFather                                                                                                                                            |
| `TELEGRAM_SUPERADMIN_CHAT_ID` | ID akun Telegram pribadi pemilik. Saat pertama didaftarkan, akun ini mendapat peran Superadmin                                                                      |
| `TELEGRAM_WEBHOOK_SECRET`     | Rahasia acak untuk [webhook Telegram](https://core.telegram.org/bots/api#setwebhook). Gunakan 32–64 karakter dari huruf Latin, angka, garis bawah atau tanda hubung |

Deploy setelah nilai tersimpan. Redeploy setiap kali nilai produksi diganti. Gunakan domain produksi HTTPS yang stabil. ESP32 dan Telegram perlu bisa menjangkau endpoint masing-masing tanpa login Vercel. Jangan arahkan perangkat atau webhook produksi ke deployment pratinjau.

## Buat akun dashboard

Di komputer lokal, isi `DATABASE_URL` pada `backend/.env` dengan koneksi ke database yang sama dengan deployment. Jika tersedia, sertakan `DATABASE_URL_UNPOOLED` untuk koneksi langsung ke database yang sama. Jalankan dari root repositori di terminal pribadi.

```powershell
npm run admin:create -- superadmin
```

Skrip membuat akun lalu menampilkan password acak sekali. Simpan di pengelola password. Pembuatan ulang akun yang sama akan ditolak. Untuk mengganti password dan mencabut semua sesi akun tersebut, jalankan `npm run admin:reset -- superadmin`. Anda juga bisa menentukan peran lewat `--role superadmin|operator|viewer`, atau menambahkan `--password-stdin` untuk menyalurkan password 8–256 karakter lewat input standar. Jangan memasukkan password sebagai argumen, variabel lingkungan, atau bagian dari perintah build.

Setelah login di dashboard, semua akun (`Superadmin`, `Operator`, dan `Viewer`) dapat mengganti password sendiri di menu **Akun**. Khusus **Superadmin**, menu **Akun** juga menyediakan penambahan akun `Operator` (kendali pompa & kalibrasi), `Viewer` (pantau), atau `Superadmin` baru, ubah peran, reset password, dan hapus akun.

Akun dan sesi disimpan di `dashboard_admins` serta `dashboard_sessions`. Kedua tabel tidak tersedia di pratinjau database. Login memakai nama akun dan password dari skrip atau menu Akun. Akun Telegram dikelola terpisah.

## 3. Periksa dashboard dan daftarkan bot

1. Buka `https://<domain-produksi>/health`. Pastikan `runtime` bernilai `vercel` dan `status` bernilai `ok`. Cek juga `/api/status` untuk memastikan `database_connected` bernilai `true`. Status menunggu ESP32 wajar sebelum perangkat tersambung.
2. Klik **Masuk** dan gunakan akun dashboard. Sesi berlaku 24 jam. Pengunjung tetap bisa memantau. Kendali pompa, penyimpanan kalibrasi dan pengelolaan pengguna memerlukan login.
3. Di **Telegram → Pasang Webhook**, periksa alamat tujuan `https://<domain-produksi>/api/telegram/webhook` sebelum konfirmasi. Pasang ulang setelah mengubah domain, token atau rahasia webhook. Satu bot memakai satu webhook aktif.
4. Kirim `/start` dalam chat pribadi dengan bot dari akun pemilik, lalu dari akun kedua. Pesan pertama mencatat User ID pengirim. Membuka profil bot saja belum menghasilkan pesan. Pengiriman ulang memperbarui profil tanpa menggandakan akun atau mengubah perannya.
5. Bawaan untuk pengguna baru adalah **Menunggu**. Setujui sebagai **Viewer** untuk `/status` dan notifikasi atau pilih **Operator** untuk kendali pompa. Sakelar **Setujui otomatis sebagai Viewer** berlaku untuk pendaftar berikutnya. Perintah kendali hanya diproses dalam chat pribadi.
6. Untuk menambahkan beberapa anggota secara manual, masukkan setiap ID pribadi di **Tambah pengguna**. Minta masing-masing anggota mengirim `/start` agar bot dapat mengirim pesan. Gunakan **Blokir** untuk menolak akses seterusnya. Akun yang dihapus dapat mendaftar lagi.

## 4. Sambungkan ESP32 sekali

Gunakan `esp32_firmware/include/secrets.example.h` sebagai acuan untuk `esp32_firmware/include/secrets.h` lokal. Pertahankan konfigurasi Wi-Fi dan kalibrasi yang sudah dipakai. Sesuaikan dua nilai berikut jika belum cocok.

```cpp
#define CLOUD_API_URL "https://<domain-produksi>/api/ingest"
#define DEVICE_API_KEY "<nilai-yang-sama-dengan-DEVICE_API_KEY-di-vercel>"
```

Jika nilai berubah, unggah ulang firmware dengan perangkat yang sesuai terhubung melalui USB.

```powershell
Set-Location esp32_firmware
& "$env:USERPROFILE\.platformio\penv\Scripts\pio.exe" run -e esp32_hardware --target upload
```

Setelah konfigurasi tersimpan, cukup beri daya pada ESP32 dalam jangkauan Wi-Fi. Firmware mengirim telemetri sekitar setiap lima detik. Vercel mengambil data secara berkala, sedangkan server lokal mendukung streaming. Perintah cloud dikirim bersama respons ingest berikutnya. Pastikan waktu pembaruan, ADC, dan nilai kelembapan berubah di dashboard dan periksa `/status` dari Telegram. Tidak perlu menyalakan pompa untuk pengujian koneksi.

Perintah antrean untuk menyalakan pompa, mengaktifkan override atau membuka kunci pengaman kedaluwarsa setelah 60 detik. Jika ESP32 lama terputus, cek kondisi perangkat sebelum mengirim perintah lagi.

## Diagnosis cepat

- **Login ditolak** — pastikan akun sudah dibuat pada database yang sama dengan API. Untuk lokal, isi `backend/.env` berdasarkan `backend/.env.example` dan buka `http://localhost:3001` setelah `npm start`.
- **Bot tidak merespons** — periksa domain produksi, token, rahasia dan status webhook. Hentikan polling lain untuk bot yang sama.
- **Data tertunda** — periksa koneksi Wi-Fi, URL ingest dan kecocokan kunci perangkat. Setelah 30 detik tanpa data baru, animasi aliran berhenti dan dashboard menandai data terakhir sebagai tertunda.
- **Database putus** — periksa `DATABASE_URL`, koneksi Neon dan izin skema. Tes lokal memakai database sementara dan simulasi Telegram. Periksa kembali layanan nyata setelah deploy.
