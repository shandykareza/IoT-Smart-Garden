#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SH110X.h>
#include "secrets.h"

#ifndef CLOUD_API_URL
#define CLOUD_API_URL ""
#endif

#ifndef DEVICE_API_KEY
#define DEVICE_API_KEY ""
#endif

// Verified hardware pinout from the physical terminal adapter.
constexpr int SOIL_ADC_PIN = 34;
constexpr int PUMP_MOSFET_PIN = 26;
constexpr int OLED_SDA_PIN = 21;
constexpr int OLED_SCL_PIN = 22;
constexpr uint8_t OLED_ADDR = 0x3C;
constexpr int OLED_WIDTH = 128;
constexpr int OLED_HEIGHT = 64;

const char* MQTT_BROKER = "broker.hivemq.com";
constexpr int MQTT_PORT = 1883;
const char* DEVICE_ID = "esp32-irrigation-01";
const char* TOPIC_TELEMETRY = "iot/smartirrigation/esp32-01/telemetry";
const char* TOPIC_CONTROL = "iot/smartirrigation/esp32-01/control";

constexpr unsigned long SENSOR_INTERVAL_MS = 250;
constexpr unsigned long TELEMETRY_INTERVAL_MS = 500;
constexpr unsigned long CLOUD_SYNC_INTERVAL_MS = 1500;
constexpr unsigned long SERIAL_LOG_INTERVAL_MS = 3000;
constexpr unsigned long THINGSPEAK_INTERVAL_MS = 20000;
constexpr unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
constexpr unsigned long MQTT_RETRY_INTERVAL_MS = 3000;
constexpr int ADC_SAMPLE_COUNT = 16;
constexpr int ADC_TRIM_EACH_SIDE = 3;

Adafruit_SH1106G oled(OLED_WIDTH, OLED_HEIGHT, &Wire, -1);
Preferences prefs;
WiFiClient mqttNetClient;
PubSubClient mqtt(mqttNetClient);
WiFiClientSecure cloudTlsClient;
WiFiClient cloudPlainClient;
HTTPClient cloudHttp;
bool cloudHttpReady = false;
int lastSentMoisturePct = -1;
bool lastSentPumpOn = false;
bool lastSentLocked = false;

bool oledReady = false;
bool calibrationMode = false;
bool manualMode = false;
bool pumpOn = false;
bool safetyLocked = false;
bool overrideActive = false;
bool forceSync = false;

int cfgAdcDry = 3318;
int cfgAdcWet = 1149;
int cfgDryThreshold = 40;
int cfgWetThreshold = 55;
int cfgMaxPumpSec = 30;
bool cfgSafetyLockEnabled = true;
int overrideAdc = 2200;

int currentAdc = 0;
int currentMv = 0;
int currentMoisturePct = 0;
float filteredAdc = -1.0f;

unsigned long pumpStartMs = 0;
unsigned long lastSensorMs = 0;
unsigned long lastTelemetryMs = 0;
unsigned long lastCloudSyncMs = 0;
unsigned long lastSerialLogMs = 0;
unsigned long lastThingSpeakMs = 0;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastMqttAttemptMs = 0;
int lastThingSpeakCode = 0;
int lastCloudCode = 0;

void loadSettings() {
  prefs.begin("sarden_cal", true);
  cfgAdcDry = prefs.getInt("adc_dry", 3318);
  cfgAdcWet = prefs.getInt("adc_wet", 1149);
  cfgDryThreshold = prefs.getInt("dry_thr", 40);
  cfgWetThreshold = prefs.getInt("wet_thr", 55);
  cfgMaxPumpSec = prefs.getInt("max_pump", 30);
  cfgSafetyLockEnabled = prefs.getBool("safety_en", true);
  prefs.end();
}

void saveSettings() {
  prefs.begin("sarden_cal", false);
  prefs.putInt("adc_dry", cfgAdcDry);
  prefs.putInt("adc_wet", cfgAdcWet);
  prefs.putInt("dry_thr", cfgDryThreshold);
  prefs.putInt("wet_thr", cfgWetThreshold);
  prefs.putInt("max_pump", cfgMaxPumpSec);
  prefs.putBool("safety_en", cfgSafetyLockEnabled);
  prefs.end();
}

void readSensorFiltered(int& outAdc, int& outMv) {
  int samples[ADC_SAMPLE_COUNT];
  long mvSum = 0;

  for (int i = 0; i < ADC_SAMPLE_COUNT; i++) {
    samples[i] = analogRead(SOIL_ADC_PIN);
    mvSum += analogReadMilliVolts(SOIL_ADC_PIN);
    delay(1);
  }

  for (int i = 1; i < ADC_SAMPLE_COUNT; i++) {
    int key = samples[i];
    int j = i - 1;
    while (j >= 0 && samples[j] > key) {
      samples[j + 1] = samples[j];
      j--;
    }
    samples[j + 1] = key;
  }

  long sum = 0;
  int count = ADC_SAMPLE_COUNT - (ADC_TRIM_EACH_SIDE * 2);
  for (int i = ADC_TRIM_EACH_SIDE; i < ADC_SAMPLE_COUNT - ADC_TRIM_EACH_SIDE; i++) {
    sum += samples[i];
  }

  int trimmedAdc = static_cast<int>(sum / count);
  if (filteredAdc < 0.0f) {
    filteredAdc = static_cast<float>(trimmedAdc);
  } else {
    filteredAdc = (0.55f * trimmedAdc) + (0.45f * filteredAdc);
  }

  outAdc = static_cast<int>(filteredAdc + 0.5f);
  outMv = static_cast<int>(mvSum / ADC_SAMPLE_COUNT);
}

int computeMoisturePercent(int adcValue) {
  if (cfgAdcDry == cfgAdcWet) return 0;
  long mapped = map(adcValue, cfgAdcDry, cfgAdcWet, 0, 100);
  return constrain(static_cast<int>(mapped), 0, 100);
}

const char* classifySoil(int pct) {
  if (pct < cfgDryThreshold) return "KERING";
  if (pct >= cfgWetThreshold) return "BASAH";
  return "OPTIMAL";
}

unsigned long getPumpRunSec() {
  if (!pumpOn || pumpStartMs == 0) return 0;
  return (millis() - pumpStartMs) / 1000UL;
}

void setPumpState(bool nextState, const char* reason) {
  if (pumpOn == nextState) return;
  pumpOn = nextState;
  digitalWrite(PUMP_MOSFET_PIN, pumpOn ? HIGH : LOW);
  pumpStartMs = pumpOn ? millis() : 0;
  forceSync = true;

  Serial.printf("[POMPA] %s | alasan=%s | kelembaban=%d%% | ADC=%d\n",
                pumpOn ? "ON" : "OFF", reason, currentMoisturePct, currentAdc);
}

void applyRemoteCommand(JsonObjectConst doc) {
  bool configChanged = false;

  if (doc["reset_safety"].is<bool>() && doc["reset_safety"].as<bool>()) {
    safetyLocked = false;
    forceSync = true;
    Serial.println("[SAFETY] Kunci dibuka oleh perintah jarak jauh");
  }

  if (doc["dry_threshold"].is<int>()) {
    cfgDryThreshold = constrain(doc["dry_threshold"].as<int>(), 5, 90);
    configChanged = true;
  }
  if (doc["wet_threshold"].is<int>()) {
    cfgWetThreshold = constrain(doc["wet_threshold"].as<int>(), 10, 95);
    configChanged = true;
  }
  if (cfgWetThreshold < cfgDryThreshold + 5) {
    cfgWetThreshold = min(95, cfgDryThreshold + 5);
  }
  if (doc["adc_dry"].is<int>()) {
    cfgAdcDry = constrain(doc["adc_dry"].as<int>(), 0, 4095);
    configChanged = true;
  }
  if (doc["adc_wet"].is<int>()) {
    cfgAdcWet = constrain(doc["adc_wet"].as<int>(), 0, 4095);
    configChanged = true;
  }
  if (doc["max_pump_sec"].is<int>()) {
    cfgMaxPumpSec = constrain(doc["max_pump_sec"].as<int>(), 5, 3600);
    configChanged = true;
  }
  if (doc["safety_lock_enabled"].is<bool>() || doc["is_active"].is<bool>()) {
    cfgSafetyLockEnabled = doc["safety_lock_enabled"].is<bool>()
                               ? doc["safety_lock_enabled"].as<bool>()
                               : doc["is_active"].as<bool>();
    if (!cfgSafetyLockEnabled) {
      safetyLocked = false;
    }
    configChanged = true;
    Serial.printf("[SAFETY] Pengaman %s (batas %ds)\n",
                  cfgSafetyLockEnabled ? "AKTIF" : "NONAKTIF", cfgMaxPumpSec);
  }

  if (configChanged) {
    saveSettings();
    forceSync = true;
  }

  if (doc["override_active"].is<bool>()) {
    overrideActive = doc["override_active"].as<bool>();
    if (doc["override_adc"].is<int>()) {
      overrideAdc = constrain(doc["override_adc"].as<int>(), 0, 4095);
    }
    forceSync = true;
  }

  if (doc["mode"].is<const char*>()) {
    String nextMode = doc["mode"].as<const char*>();
    nextMode.toUpperCase();
    if (nextMode == "MANUAL") {
      manualMode = true;
      forceSync = true;
    } else if (nextMode == "AUTO") {
      calibrationMode = false;
      manualMode = false;
      forceSync = true;
    }
  }

  if (doc["pump_on"].is<bool>()) {
    bool reqPump = doc["pump_on"].as<bool>();
    calibrationMode = false;
    if (!manualMode && reqPump) manualMode = true;
    if (!reqPump || !safetyLocked) {
      setPumpState(reqPump, "remote_command");
    }
  }
}

String buildTelemetryJson() {
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["moisture_pct"] = currentMoisturePct;
  doc["adc_raw"] = currentAdc;
  doc["soil_status"] = classifySoil(currentMoisturePct);
  doc["pump_on"] = pumpOn;
  doc["mode"] = manualMode ? "MANUAL" : "AUTO";
  doc["dry_threshold"] = cfgDryThreshold;
  doc["wet_threshold"] = cfgWetThreshold;
  doc["adc_dry"] = cfgAdcDry;
  doc["adc_wet"] = cfgAdcWet;
  doc["max_pump_sec"] = cfgMaxPumpSec;
  doc["safety_lock_enabled"] = cfgSafetyLockEnabled;
  doc["pump_run_sec"] = getPumpRunSec();
  doc["safety_locked"] = safetyLocked;
  doc["override_active"] = overrideActive;
  doc["uptime_sec"] = millis() / 1000UL;

  String out;
  serializeJson(doc, out);
  return out;
}

void publishMqttTelemetry() {
  if (!mqtt.connected()) return;
  String json = buildTelemetryJson();
  if (mqtt.publish(TOPIC_TELEMETRY, json.c_str(), json.length())) {
    lastSentMoisturePct = currentMoisturePct;
    lastSentPumpOn = pumpOn;
    lastSentLocked = safetyLocked;
  }
}

void syncCloudIngest() {
  String url = String(CLOUD_API_URL);
  if (url.isEmpty() || WiFi.status() != WL_CONNECTED) return;

  mqtt.loop();
  if (!cloudHttpReady) {
    cloudHttp.setReuse(true);
    cloudHttp.setConnectTimeout(2500);
    cloudHttp.setTimeout(2500);
    if (url.startsWith("https://")) {
      cloudHttpReady = cloudHttp.begin(cloudTlsClient, url);
    } else {
      cloudHttpReady = cloudHttp.begin(cloudPlainClient, url);
    }
    if (!cloudHttpReady) return;
  }

  cloudHttp.addHeader("Content-Type", "application/json");
  cloudHttp.addHeader("Connection", "keep-alive");
  String devKey = String(DEVICE_API_KEY);
  if (!devKey.isEmpty()) {
    cloudHttp.addHeader("x-device-key", devKey);
  }

  int httpCode = cloudHttp.POST(buildTelemetryJson());
  if (httpCode <= 0) {
    // Dropped keep-alive socket: close and retry cleanly once next or now.
    cloudHttp.end();
    cloudHttpReady = false;
    if (url.startsWith("https://")) {
      cloudHttpReady = cloudHttp.begin(cloudTlsClient, url);
    } else {
      cloudHttpReady = cloudHttp.begin(cloudPlainClient, url);
    }
    if (cloudHttpReady) {
      cloudHttp.addHeader("Content-Type", "application/json");
      cloudHttp.addHeader("Connection", "keep-alive");
      if (!devKey.isEmpty()) cloudHttp.addHeader("x-device-key", devKey);
      httpCode = cloudHttp.POST(buildTelemetryJson());
    }
  }

  lastCloudCode = httpCode;
  if (httpCode == 200) {
    String body = cloudHttp.getString();
    JsonDocument resp;
    if (deserializeJson(resp, body) == DeserializationError::Ok) {
      if (resp["command"].is<JsonObject>()) {
        applyRemoteCommand(resp["command"].as<JsonObjectConst>());
        publishMqttTelemetry();
      }
    }
  } else if (httpCode <= 0) {
    cloudHttp.end();
    cloudHttpReady = false;
  }
  mqtt.loop();
}

bool sendThingSpeakUpdate() {
  String apiKey = String(THINGSPEAK_WRITE_API_KEY);
  if (apiKey.isEmpty() || WiFi.status() != WL_CONNECTED) return false;

  int soilWetFlag = (currentMoisturePct >= cfgDryThreshold) ? 1 : 0;
  WiFiClient client;
  HTTPClient http;
  if (!http.begin(client, "http://api.thingspeak.com/update")) return false;

  http.setTimeout(5000);
  http.addHeader("Content-Type", "application/x-www-form-urlencoded");
  http.addHeader("X-THINGSPEAKAPIKEY", apiKey);

  String payload = "field1=" + String(currentMoisturePct) +
                   "&field2=" + String(currentAdc) +
                   "&field3=" + String(pumpOn ? 1 : 0) +
                   "&field4=" + String(soilWetFlag);

  int httpCode = http.POST(payload);
  String response = http.getString();
  http.end();

  lastThingSpeakCode = httpCode;
  if (httpCode == 200 && response.toInt() > 0) {
    Serial.printf("[THINGSPEAK] Terkirim (entry #%s)\n", response.c_str());
    return true;
  }
  return false;
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  (void)topic;
  JsonDocument doc;
  if (deserializeJson(doc, payload, length) == DeserializationError::Ok) {
    applyRemoteCommand(doc.as<JsonObjectConst>());
  }
}

void maintainMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  unsigned long now = millis();
  if (lastMqttAttemptMs != 0 && (now - lastMqttAttemptMs < MQTT_RETRY_INTERVAL_MS)) return;
  lastMqttAttemptMs = now;

  String clientId = "SardenESP32-" + String(random(0xffff), HEX);
  if (mqtt.connect(clientId.c_str())) {
    Serial.println("[MQTT] Terhubung ke broker.hivemq.com");
    mqtt.subscribe(TOPIC_CONTROL);
    forceSync = true;
  }
}

void evaluateIrrigation() {
  if (calibrationMode) {
    if (pumpOn) setPumpState(false, "mode_kalibrasi");
    return;
  }

  if (pumpOn && cfgSafetyLockEnabled && cfgMaxPumpSec > 0 &&
      getPumpRunSec() >= static_cast<unsigned long>(cfgMaxPumpSec)) {
    safetyLocked = true;
    setPumpState(false, "safety_cutoff");
    return;
  }

  if (manualMode || safetyLocked) return;

  if (!pumpOn && currentMoisturePct < cfgDryThreshold) {
    setPumpState(true, "auto_kering");
  } else if (pumpOn && currentMoisturePct >= cfgWetThreshold) {
    setPumpState(false, "auto_basah");
  }
}

void renderOled() {
  if (!oledReady) return;

  oled.clearDisplay();
  oled.setTextColor(SH110X_WHITE);
  oled.setTextSize(1);
  oled.setCursor(0, 0);
  oled.print("KELOMPOK 5 - SARDEN");
  oled.setCursor(110, 0);
  oled.print(lastCloudCode == 200 ? "CL" : (mqtt.connected() ? "MQ" : (WiFi.status() == WL_CONNECTED ? "W+" : "W-")));
  oled.drawFastHLine(0, 10, OLED_WIDTH, SH110X_WHITE);

  if (calibrationMode) {
    oled.setCursor(0, 14);
    oled.print("MODE KALIBRASI (OFF)");
    oled.setTextSize(2);
    oled.setCursor(0, 26);
    oled.print("ADC:");
    oled.print(currentAdc);
    oled.setTextSize(1);
    oled.setCursor(0, 46);
    oled.print("V:");
    oled.print(currentMv);
    oled.print("mV  ");
    oled.print(currentMoisturePct);
    oled.print("%");
    oled.setCursor(0, 56);
    oled.print("D:");
    oled.print(cfgAdcDry);
    oled.print(" W:");
    oled.print(cfgAdcWet);
    oled.display();
    return;
  }

  oled.setTextSize(2);
  oled.setCursor(0, 14);
  oled.print(currentMoisturePct);
  oled.print("%");

  oled.setTextSize(1);
  oled.setCursor(62, 14);
  oled.print(classifySoil(currentMoisturePct));
  oled.setCursor(62, 24);
  oled.print("ADC:");
  oled.print(currentAdc);

  constexpr int barX = 0;
  constexpr int barY = 35;
  constexpr int barW = 128;
  constexpr int barH = 8;
  oled.drawRect(barX, barY, barW, barH, SH110X_WHITE);
  int fillW = map(currentMoisturePct, 0, 100, 0, barW - 4);
  if (fillW > 0) {
    oled.fillRect(barX + 2, barY + 2, fillW, barH - 4, SH110X_WHITE);
  }
  int dryX = map(cfgDryThreshold, 0, 100, barX + 1, barX + barW - 2);
  int wetX = map(cfgWetThreshold, 0, 100, barX + 1, barX + barW - 2);
  oled.drawFastVLine(dryX, barY - 2, barH + 4, SH110X_WHITE);
  oled.drawFastVLine(wetX, barY - 2, barH + 4, SH110X_WHITE);

  oled.setCursor(0, 47);
  if (safetyLocked) {
    oled.print("POMPA: LOCKED (MAX)");
  } else if (pumpOn) {
    oled.print("POMPA: ON (");
    oled.print(getPumpRunSec());
    oled.print("s)");
  } else {
    oled.print("POMPA: OFF");
  }

  oled.setCursor(0, 56);
  oled.print(manualMode ? "MAN " : "AUTO ");
  oled.print(cfgDryThreshold);
  oled.print("-");
  oled.print(cfgWetThreshold);
  oled.print("% TS:");
  oled.print(lastThingSpeakCode == 200 ? "OK" : "--");
  if (overrideActive) oled.print(" OVR");
  oled.display();
}

void runHardwareDiagnostics() {
  Serial.println("--- DIAGNOSTIK HARDWARE ESP32 ---");
  for (uint8_t addr = 0x03; addr <= 0x77; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {
      Serial.printf("  [OK] I2C 0x%02X\n", addr);
    }
  }
  constexpr int adcPins[] = {32, 33, 34, 35, 36, 39};
  for (int pin : adcPins) {
    pinMode(pin, INPUT);
    analogSetPinAttenuation(pin, ADC_11db);
    int minV = 4095, maxV = 0;
    long sum = 0;
    for (int i = 0; i < 32; i++) {
      int v = analogRead(pin);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      sum += v;
      delay(2);
    }
    Serial.printf("  GPIO %d: avg=%4d spread=%4d\n", pin, static_cast<int>(sum / 32), maxV - minV);
  }
}

void handleSerialCommands() {
  if (!Serial.available()) return;
  String line = Serial.readStringUntil('\n');
  line.trim();
  if (line.isEmpty()) return;
  String lower = line;
  lower.toLowerCase();

  if (lower == "diag") {
    runHardwareDiagnostics();
  } else if (lower == "status") {
    Serial.printf("[STATUS] %d%% ADC=%d (%dmV) Pump=%s Mode=%s Dry=%d Wet=%d MQTT=%s Cloud=%d\n",
                  currentMoisturePct, currentAdc, currentMv,
                  safetyLocked ? "LOCKED" : (pumpOn ? "ON" : "OFF"),
                  calibrationMode ? "CAL" : (manualMode ? "MAN" : "AUTO"),
                  cfgAdcDry, cfgAdcWet, mqtt.connected() ? "OK" : "OFF", lastCloudCode);
  } else if (lower == "cal") {
    calibrationMode = !calibrationMode;
    if (calibrationMode && pumpOn) setPumpState(false, "mode_kalibrasi");
  } else if (lower.startsWith("setdry")) {
    int val = line.length() > 6 ? line.substring(6).toInt() : currentAdc;
    if (val > 0 && val <= 4095) {
      cfgAdcDry = val;
      saveSettings();
      forceSync = true;
      Serial.printf("[KALIBRASI] Dry=%d tersimpan\n", cfgAdcDry);
    }
  } else if (lower.startsWith("setwet")) {
    int val = line.length() > 6 ? line.substring(6).toInt() : currentAdc;
    if (val >= 0 && val <= 4095) {
      cfgAdcWet = val;
      saveSettings();
      forceSync = true;
      Serial.printf("[KALIBRASI] Wet=%d tersimpan\n", cfgAdcWet);
    }
  } else if (lower == "auto") {
    calibrationMode = false;
    manualMode = false;
    forceSync = true;
  } else if (lower == "manual") {
    manualMode = true;
    forceSync = true;
  } else if (lower == "on" && !safetyLocked) {
    calibrationMode = false;
    manualMode = true;
    setPumpState(true, "serial");
  } else if (lower == "off") {
    manualMode = true;
    setPumpState(false, "serial");
  } else if (lower == "reset") {
    safetyLocked = false;
    forceSync = true;
  } else if (lower.startsWith("safety")) {
    String arg = line.length() > 6 ? line.substring(6) : "";
    arg.trim();
    String argLower = arg;
    argLower.toLowerCase();
    if (argLower == "off" || argLower == "false" || argLower == "0") {
      cfgSafetyLockEnabled = false;
      safetyLocked = false;
      saveSettings();
      forceSync = true;
      Serial.println("[SAFETY] Kunci pengaman NONAKTIF");
    } else if (argLower == "on" || argLower == "true" || argLower == "1") {
      cfgSafetyLockEnabled = true;
      saveSettings();
      forceSync = true;
      Serial.printf("[SAFETY] Kunci pengaman AKTIF (%ds)\n", cfgMaxPumpSec);
    } else if (arg.toInt() >= 5 && arg.toInt() <= 3600) {
      cfgMaxPumpSec = arg.toInt();
      cfgSafetyLockEnabled = true;
      saveSettings();
      forceSync = true;
      Serial.printf("[SAFETY] Kunci pengaman AKTIF (%ds)\n", cfgMaxPumpSec);
    }
  } else if (lower == "send") {
    sendThingSpeakUpdate();
    syncCloudIngest();
  }
}

void maintainWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  unsigned long now = millis();
  if (lastWifiAttemptMs == 0 || (now - lastWifiAttemptMs >= WIFI_RETRY_INTERVAL_MS)) {
    lastWifiAttemptMs = now;
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  loadSettings();

  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_ADC_PIN, ADC_11db);
  pinMode(SOIL_ADC_PIN, INPUT);
  pinMode(PUMP_MOSFET_PIN, OUTPUT);
  digitalWrite(PUMP_MOSFET_PIN, LOW);

  Wire.begin(OLED_SDA_PIN, OLED_SCL_PIN);
  oledReady = oled.begin(OLED_ADDR, true);
  if (oledReady) {
    oled.clearDisplay();
    oled.setTextColor(SH110X_WHITE);
    oled.setTextSize(1);
    oled.setCursor(0, 18);
    oled.println("SARDEN SMART FARMING");
    oled.setCursor(0, 34);
    oled.println("Menghubungkan WiFi...");
    oled.display();
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  cloudTlsClient.setInsecure();
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(1024);
  maintainWifi();
}

void loop() {
  maintainWifi();
  maintainMqtt();
  mqtt.loop();
  handleSerialCommands();

  unsigned long now = millis();
  if (now - lastSensorMs >= SENSOR_INTERVAL_MS) {
    lastSensorMs = now;
    if (overrideActive) {
      currentAdc = overrideAdc;
    } else {
      readSensorFiltered(currentAdc, currentMv);
    }
    currentMoisturePct = computeMoisturePercent(currentAdc);
    evaluateIrrigation();
    renderOled();
  }

  bool liveDelta = (currentMoisturePct != lastSentMoisturePct) ||
                   (pumpOn != lastSentPumpOn) ||
                   (safetyLocked != lastSentLocked);
  if (forceSync || liveDelta || (now - lastTelemetryMs >= TELEMETRY_INTERVAL_MS)) {
    lastTelemetryMs = now;
    publishMqttTelemetry();
    if (forceSync) {
      forceSync = false;
      lastCloudSyncMs = now;
      syncCloudIngest();
    }
  }

  if (now - lastCloudSyncMs >= CLOUD_SYNC_INTERVAL_MS) {
    lastCloudSyncMs = now;
    syncCloudIngest();
  }

  if (now - lastSerialLogMs >= SERIAL_LOG_INTERVAL_MS) {
    lastSerialLogMs = now;
    Serial.printf("[STATUS] %d%% | ADC=%d | Pump=%s | Mode=%s | MQTT=%s | Cloud=%d | TS=%d\n",
                  currentMoisturePct, currentAdc,
                  safetyLocked ? "LOCK" : (pumpOn ? "ON" : "OFF"),
                  manualMode ? "MAN" : "AUTO",
                  mqtt.connected() ? "OK" : "OFF",
                  lastCloudCode, lastThingSpeakCode);
  }

  if (now - lastThingSpeakMs >= THINGSPEAK_INTERVAL_MS) {
    lastThingSpeakMs = now;
    sendThingSpeakUpdate();
    mqtt.loop();
  }
}
