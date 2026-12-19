# Smart Irrigation ESP32 (Simulasi Wokwi + MQTT + Node.js + MySQL)

Sistem penyiraman tanah otomatis dan monitoring jarak jauh berbasis ESP32 dengan arsitektur empat lapis yang selaras dengan referensi `SmartParking_IoT`:

1. **Edge / Firmware (`esp32_firmware/`)**: ESP32 (PlatformIO + Wokwi) membaca sensor kelembaban tanah kapasitif v2.0 (HW-390), menampilkan status di OLED SSD1306 128x64 I2C, mengendalikan modul MOSFET untuk mini pump 12V dengan logika histeresis dan pengaman durasi maksimal, serta berkomunikasi dua arah melalui MQTT (`broker.hivemq.com:1883`).
2. **Broker MQTT**: Publik HiveMQ (`mqtt://broker.hivemq.com:1883`), topik telemetri `iot/smartirrigation/esp32-01/telemetry` dan topik kontrol `iot/smartirrigation/esp32-01/control`.
3. **Backend & Basis Data (`backend/`)**: Node.js + Express sebagai jembatan MQTT, penyimpanan permanen MySQL (`smart_irrigation_iot`), REST API, ekspor CSV, dan aliran real-time Server-Sent Events (`/api/stream`).
4. **Web Dashboard (`web_dashboard/`)**: Antarmuka Botanical Field Lab (mode Terang dan Gelap) dengan gauge kelembaban berpenanda histeresis, cermin layar OLED SSD1306, kontrol pompa Manual/Otomatis, uji sensor override via MQTT, grafik riwayat, log kejadian, form kalibrasi HW-390, dan inspeksi tabel MySQL.

## Pemetaan Pin Perangkat Fisik & Simulasi Wokwi

Pin pada `esp32_firmware/src/main.cpp` identik antara perangkat keras fisik (ESP32 + Terminal Adapter) dan simulasi Wokwi (`esp32_firmware/diagram.json`).

| Perangkat Fisik | Pin Modul | Pin ESP32 Terminal Adapter | Padanan di Wokwi (`diagram.json`) |
| :--- | :--- | :--- | :--- |
| Capacitive Soil Moisture Sensor v2.0 (HW-390) | `VCC`, `GND`, `AOUT` | `3V3`, `GND`, `GPIO 34` (ADC1_CH6) | `wokwi-slide-potentiometer` (`soil_sensor`) |
| OLED SSD1306 128x64 I2C (`0x3C`) | `VCC`, `GND`, `SDA`, `SCL` | `3V3`, `GND`, `GPIO 21`, `GPIO 22` | `board-ssd1306` (`oled`) |
| Modul MOSFET Driver (IRF520 / D4184) | `SIG`, `GND` | `GPIO 26`, `GND` | `wokwi-relay-module` (`mosfet_driver`) |
| Mini Pump 12V DC + Adaptor 12V | `+` dan `-` pada terminal load MOSFET | Catu daya 12V eksternal + common `GND` ke ESP32 | `wokwi-led` biru (`pump_led`) + resistor `220` Ohm |

Catatan wiring fisik 12V:
- Jangan mengambil daya 12V pompa dari pin `5V` atau `3V3` ESP32. Hubungkan adaptor 12V khusus ke input daya modul MOSFET (`VIN+`/`VIN-`) dan mini pump 12V ke output beban (`V+`/`V-`).
- Satukan jalur ground (`GND`) adaptor 12V dengan `GND` pada ESP32 Terminal Adapter agar sinyal gate `GPIO 26` memiliki referensi tegangan yang sama.
- Gunakan `GPIO 34` (ADC1) untuk sensor tanah karena pin ADC2 pada ESP32 tidak bisa dibaca bersamaan saat WiFi aktif.

## Cara Menjalankan Sistem

### 1. Siapkan MySQL Laragon

Pastikan layanan MySQL di Laragon aktif, lalu impor skema jika belum ada:

```powershell
& "C:\laragon\bin\mysql\mysql-8.0.30-winx64\bin\mysql.exe" -u root -e "SOURCE c:/laragon/www/IoT/backend/database/schema.sql;"
```

### 2. Jalankan Backend Node.js + Web Dashboard

```powershell
cd c:\laragon\www\IoT\backend
npm install
npm start
```

Server berjalan di `http://localhost:3001` dan langsung menyajikan Web Dashboard di alamat yang sama (bisa juga dibuka melalui Laragon di `http://localhost/IoT/web_dashboard/`).

### 3. Jalankan Simulasi Wokwi (VS Code)

1. Buka folder `c:\laragon\www\IoT\esp32_firmware` (atau file `SmartIrrigation_IoT.code-workspace`) di VS Code yang memiliki ekstensi **PlatformIO** dan **Wokwi Simulator**.
2. Jika ada perubahan kode C++, kompilasi ulang dengan `pio run` (berkas `.pio/build/esp32dev/firmware.elf` dan `firmware.bin` sudah dikompilasi dan siap dipakai).
3. Buka `esp32_firmware/diagram.json` lalu klik tombol **Start Simulation** pada Wokwi.
4. Geser slider `soil_sensor` ke kanan (kering) atau kiri (basah) dan amati:
   - Layar OLED `board-ssd1306` di Wokwi berubah real-time.
   - Relay (`mosfet_driver`) dan LED biru (`Mini Pump 12V`) menyala otomatis saat kelembaban <= 35% dan mati saat >= 65%.
   - Web Dashboard di `http://localhost:3001` menerima data langsung via MQTT dan mencatat riwayat ke MySQL.

### 4. Pindah ke Perangkat ESP32 Fisik

Untuk mengunggah firmware yang sama ke ESP32 fisik:
1. Ganti `WIFI_SSID` dan `WIFI_PASS` pada `esp32_firmware/src/main.cpp` sesuai WiFi lokal kamu.
2. Sambungkan ESP32 lewat USB, lalu jalankan `pio run --target upload` di folder `esp32_firmware`.
3. Buka tab **Kalibrasi & Skema** di dashboard dan pilih **Profil HW-390 Fisik (3100 / 1200)** atau masukkan bacaan ADC aktual saat probe kering di udara dan basah di air.

## Daftar Endpoint API Backend

- `GET /api/status`: Status koneksi MQTT dan MySQL, telemetri terakhir, konfigurasi aktif, dan ringkasan harian.
- `GET /api/stream`: Aliran real-time Server-Sent Events (`telemetry`, `mqtt_status`, `event`).
- `GET /api/readings?limit=60`: Riwayat kelembaban dari tabel `telemetry_readings`.
- `GET /api/events?limit=50&category=all|pump|system`: Log kejadian tersaring dari tabel `irrigation_events`.
- `GET /api/events/export?category=all|pump|system`: Unduhan berkas CSV asli dari log kejadian.
- `GET /api/sessions?limit=30`: Riwayat sesi nyala-mati pompa dari tabel `pump_sessions`.
- `GET /api/config` dan `PUT /api/config`: Baca dan simpan kalibrasi/histeresis ke MySQL sekaligus kirim ke ESP32 via MQTT.
- `POST /api/control`: Kirim perintah mode (`AUTO`/`MANUAL`), pompa (`pump_on`), `reset_safety`, atau uji `override_active`/`override_adc`.
- `GET /api/database/status?table=...`: Jumlah baris empat tabel dan 10 baris terbaru dari tabel yang dipilih.
- `GET /api/testing/system-flow`: Ringkasan kesehatan alur MQTT + MySQL + telemetri terakhir.
