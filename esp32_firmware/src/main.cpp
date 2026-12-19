#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// WiFi credentials match Wokwi virtual AP; replace for physical hardware deployment.
const char* WIFI_SSID = "Wokwi-GUEST";
const char* WIFI_PASS = "";

const char* MQTT_BROKER = "broker.hivemq.com";
const int MQTT_PORT = 1883;
const char* DEVICE_ID = "esp32-irrigation-01";
const char* TOPIC_TELEMETRY = "iot/smartirrigation/esp32-01/telemetry";
const char* TOPIC_CONTROL = "iot/smartirrigation/esp32-01/control";

// GPIO 34 uses ADC1_CH6 because ADC2 channels conflict with active WiFi on ESP32.
constexpr int SOIL_ADC_PIN = 34;
// Active-HIGH gate pin matches both physical IRF520/D4184 MOSFET modules and Wokwi relay input.
constexpr int PUMP_MOSFET_PIN = 26;
constexpr int OLED_SDA_PIN = 21;
constexpr int OLED_SCL_PIN = 22;
constexpr int OLED_WIDTH = 128;
constexpr int OLED_HEIGHT = 64;
constexpr uint8_t OLED_ADDR = 0x3C;

constexpr unsigned long SENSOR_INTERVAL_MS = 250;
constexpr unsigned long TELEMETRY_INTERVAL_MS = 1000;
constexpr unsigned long MQTT_RETRY_INTERVAL_MS = 5000;
constexpr int ADC_SAMPLES = 16;

Adafruit_SSD1306 oled(OLED_WIDTH, OLED_HEIGHT, &Wire, -1);
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

bool oledReady = false;
bool manualMode = false;
bool pumpOn = false;
bool safetyLocked = false;
bool overrideActive = false;

int cfgDryThreshold = 35;
int cfgWetThreshold = 65;
int cfgAdcDry = 3600;
int cfgAdcWet = 600;
int cfgMaxPumpSec = 30;
bool cfgSafetyLockEnabled = true;
int overrideAdc = 2400;

int currentAdc = 0;
int currentMoisturePct = 0;
unsigned long pumpStartMs = 0;
unsigned long lastSensorMs = 0;
unsigned long lastTelemetryMs = 0;
unsigned long lastMqttAttemptMs = 0;
bool forcePublish = false;

const char* classifySoil(int pct) {
  if (pct <= cfgDryThreshold) return "KERING";
  if (pct >= cfgWetThreshold) return "BASAH";
  return "OPTIMAL";
}

int readAveragedAdc() {
  long sum = 0;
  for (int i = 0; i < ADC_SAMPLES; i++) {
    sum += analogRead(SOIL_ADC_PIN);
  }
  return static_cast<int>(sum / ADC_SAMPLES);
}

int computeMoisturePercent(int rawAdc) {
  if (cfgAdcDry == cfgAdcWet) return 0;
  long mapped = map(rawAdc, cfgAdcDry, cfgAdcWet, 0, 100);
  return constrain(static_cast<int>(mapped), 0, 100);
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
  forcePublish = true;

  Serial.print("[PUMP] ");
  Serial.print(pumpOn ? "ON" : "OFF");
  Serial.print(" | reason=");
  Serial.println(reason);
}

void publishTelemetry() {
  if (!mqtt.connected()) return;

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

  char payload[512];
  size_t len = serializeJson(doc, payload, sizeof(payload));
  mqtt.publish(TOPIC_TELEMETRY, payload, len);
}

void applyControlPayload(const JsonDocument& doc) {
  if (doc["reset_safety"].is<bool>() && doc["reset_safety"].as<bool>()) {
    safetyLocked = false;
    forcePublish = true;
    Serial.println("[SAFETY] Lock cleared by remote command");
  }

  if (doc["dry_threshold"].is<int>()) {
    cfgDryThreshold = constrain(doc["dry_threshold"].as<int>(), 5, 90);
    forcePublish = true;
  }
  if (doc["wet_threshold"].is<int>()) {
    cfgWetThreshold = constrain(doc["wet_threshold"].as<int>(), 10, 95);
    forcePublish = true;
  }
  if (cfgWetThreshold <= cfgDryThreshold + 4) {
    cfgWetThreshold = min(95, cfgDryThreshold + 5);
  }

  if (doc["adc_dry"].is<int>()) {
    cfgAdcDry = constrain(doc["adc_dry"].as<int>(), 0, 4095);
    forcePublish = true;
  }
  if (doc["adc_wet"].is<int>()) {
    cfgAdcWet = constrain(doc["adc_wet"].as<int>(), 0, 4095);
    forcePublish = true;
  }
  if (doc["max_pump_sec"].is<int>()) {
    cfgMaxPumpSec = constrain(doc["max_pump_sec"].as<int>(), 5, 3600);
    forcePublish = true;
  }
  if (doc["safety_lock_enabled"].is<bool>() || doc["is_active"].is<bool>()) {
    cfgSafetyLockEnabled = doc["safety_lock_enabled"].is<bool>()
                               ? doc["safety_lock_enabled"].as<bool>()
                               : doc["is_active"].as<bool>();
    if (!cfgSafetyLockEnabled) {
      safetyLocked = false;
    }
    forcePublish = true;
  }

  if (doc["override_active"].is<bool>()) {
    overrideActive = doc["override_active"].as<bool>();
    if (doc["override_adc"].is<int>()) {
      overrideAdc = constrain(doc["override_adc"].as<int>(), 0, 4095);
    }
    forcePublish = true;
  }

  if (doc["mode"].is<const char*>()) {
    String nextMode = doc["mode"].as<const char*>();
    nextMode.toUpperCase();
    if (nextMode == "MANUAL") {
      manualMode = true;
      forcePublish = true;
    } else if (nextMode == "AUTO") {
      manualMode = false;
      forcePublish = true;
    }
  }

  if (doc["pump_on"].is<bool>()) {
    bool reqPump = doc["pump_on"].as<bool>();
    if (!manualMode && reqPump) {
      manualMode = true;
    }
    if (reqPump && safetyLocked) {
      Serial.println("[PUMP] Ignored ON command while safety lock is active");
    } else {
      setPumpState(reqPump, "remote_command");
    }
  }
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  (void)topic;
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.print("[MQTT] JSON parse failed: ");
    Serial.println(err.c_str());
    return;
  }
  applyControlPayload(doc);
}

void renderOled() {
  if (!oledReady) return;

  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);

  oled.setTextSize(1);
  oled.setCursor(0, 0);
  oled.print("SMART IRRIGATION");
  oled.setCursor(102, 0);
  oled.print(mqtt.connected() ? "MQTT" : "LOC ");
  oled.drawFastHLine(0, 10, OLED_WIDTH, SSD1306_WHITE);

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

  // Draw calibrated moisture bar with vertical ticks for dry and wet hysteresis bounds.
  constexpr int barX = 0;
  constexpr int barY = 35;
  constexpr int barW = 128;
  constexpr int barH = 8;
  oled.drawRect(barX, barY, barW, barH, SSD1306_WHITE);
  int fillW = map(currentMoisturePct, 0, 100, 0, barW - 4);
  if (fillW > 0) {
    oled.fillRect(barX + 2, barY + 2, fillW, barH - 4, SSD1306_WHITE);
  }
  int dryTickX = map(cfgDryThreshold, 0, 100, barX + 1, barX + barW - 2);
  int wetTickX = map(cfgWetThreshold, 0, 100, barX + 1, barX + barW - 2);
  oled.drawFastVLine(dryTickX, barY - 2, barH + 4, SSD1306_WHITE);
  oled.drawFastVLine(wetTickX, barY - 2, barH + 4, SSD1306_WHITE);

  oled.setCursor(0, 47);
  if (safetyLocked) {
    oled.print("PUMP: LOCKED (MAX)");
  } else if (pumpOn) {
    oled.print("PUMP: ON  (");
    oled.print(getPumpRunSec());
    oled.print("s/");
    oled.print(cfgMaxPumpSec);
    oled.print("s)");
  } else {
    oled.print("PUMP: OFF");
  }

  oled.setCursor(0, 56);
  oled.print(manualMode ? "MODE:MAN " : "MODE:AUTO ");
  oled.print(cfgDryThreshold);
  oled.print("-");
  oled.print(cfgWetThreshold);
  oled.print("%");
  if (overrideActive) {
    oled.print(" OVR");
  }

  oled.display();
}

void evaluateIrrigationLogic() {
  if (pumpOn && cfgSafetyLockEnabled && cfgMaxPumpSec > 0 &&
      getPumpRunSec() >= static_cast<unsigned long>(cfgMaxPumpSec)) {
    safetyLocked = true;
    setPumpState(false, "safety_max_runtime");
    return;
  }

  if (manualMode || safetyLocked) return;

  // Hysteresis prevents rapid MOSFET switching near the threshold boundary.
  if (!pumpOn && currentMoisturePct <= cfgDryThreshold) {
    setPumpState(true, "auto_soil_dry");
  } else if (pumpOn && currentMoisturePct >= cfgWetThreshold) {
    setPumpState(false, "auto_soil_wet");
  }
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS, 6);
  Serial.print("[WIFI] Connecting");
  unsigned long startMs = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startMs < 15000) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Connected, IP=");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("[WIFI] Timed out; continuing in local autonomous mode");
  }
}

void maintainMqttConnection() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (mqtt.connected()) return;
  if (millis() - lastMqttAttemptMs < MQTT_RETRY_INTERVAL_MS) return;

  lastMqttAttemptMs = millis();
  String clientId = "SmartIrrigation-";
  clientId += String(random(0xffff), HEX);

  if (mqtt.connect(clientId.c_str())) {
    Serial.println("[MQTT] Connected to broker.hivemq.com");
    mqtt.subscribe(TOPIC_CONTROL);
    forcePublish = true;
  } else {
    Serial.print("[MQTT] Connect failed, rc=");
    Serial.println(mqtt.state());
  }
}

void handleSerialCommand() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  cmd.toLowerCase();

  if (cmd == "auto") {
    manualMode = false;
    forcePublish = true;
  } else if (cmd == "manual") {
    manualMode = true;
    forcePublish = true;
  } else if (cmd == "on") {
    manualMode = true;
    if (!safetyLocked) setPumpState(true, "serial_on");
  } else if (cmd == "off") {
    manualMode = true;
    setPumpState(false, "serial_off");
  } else if (cmd == "reset") {
    safetyLocked = false;
    forcePublish = true;
  } else if (cmd == "status") {
    Serial.printf("Moisture=%d%% ADC=%d Pump=%s Mode=%s Lock=%s\n",
                  currentMoisturePct, currentAdc, pumpOn ? "ON" : "OFF",
                  manualMode ? "MANUAL" : "AUTO", safetyLocked ? "YES" : "NO");
  }
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_ADC_PIN, ADC_11db);

  pinMode(SOIL_ADC_PIN, INPUT);
  pinMode(PUMP_MOSFET_PIN, OUTPUT);
  digitalWrite(PUMP_MOSFET_PIN, LOW);

  Wire.begin(OLED_SDA_PIN, OLED_SCL_PIN);
  oledReady = oled.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR);
  if (oledReady) {
    oled.clearDisplay();
    oled.setTextColor(SSD1306_WHITE);
    oled.setTextSize(1);
    oled.setCursor(0, 16);
    oled.println("SMART IRRIGATION");
    oled.setCursor(0, 32);
    oled.println("Menghubungkan WiFi...");
    oled.display();
  } else {
    Serial.println("[OLED] SSD1306 init failed at 0x3C");
  }

  connectWifi();
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(1024);
}

void loop() {
  maintainMqttConnection();
  mqtt.loop();
  handleSerialCommand();

  unsigned long now = millis();
  if (now - lastSensorMs >= SENSOR_INTERVAL_MS) {
    lastSensorMs = now;
    currentAdc = overrideActive ? overrideAdc : readAveragedAdc();
    currentMoisturePct = computeMoisturePercent(currentAdc);
    evaluateIrrigationLogic();
    renderOled();
  }

  if (forcePublish || (now - lastTelemetryMs >= TELEMETRY_INTERVAL_MS)) {
    lastTelemetryMs = now;
    forcePublish = false;
    publishTelemetry();
  }
}
