const irrigationService = require("./irrigationService");
const streamHub = require("./streamHub");

const topicTelemetry =
  process.env.MQTT_TOPIC_TELEMETRY || "iot/smartirrigation/esp32-01/telemetry";
const topicControl =
  process.env.MQTT_TOPIC_CONTROL || "iot/smartirrigation/esp32-01/control";

const isServerless = Boolean(process.env.VERCEL);
let mqttClient = null;

const mqttState = {
  connected: false,
  mode: isServerless ? "cloud-http" : "mqtt",
  broker_url: process.env.MQTT_BROKER_URL || "mqtt://broker.hivemq.com:1883",
  ws_url: process.env.MQTT_WS_URL || "wss://broker.hivemq.com:8884/mqtt",
  topic_telemetry: topicTelemetry,
  topic_control: topicControl,
  last_message_at: null,
  last_error: null,
};

function initMqttIfLocal() {
  if (isServerless || mqttClient) return;
  mqttClient = require("../config/mqtt");

  mqttClient.on("connect", () => {
    mqttState.connected = true;
    mqttState.last_error = null;
    console.log(`[MQTT] Connected to ${mqttState.broker_url}`);

    mqttClient.subscribe(topicTelemetry, (err) => {
      if (err) {
        mqttState.last_error = err.message;
        console.error("[MQTT] Subscribe failed:", err.message);
      } else {
        console.log(`[MQTT] Subscribed to ${topicTelemetry}`);
      }
    });

    streamHub.broadcast("mqtt_status", getMqttState());
  });

  mqttClient.on("reconnect", () => {
    mqttState.connected = false;
    streamHub.broadcast("mqtt_status", getMqttState());
  });

  mqttClient.on("close", () => {
    mqttState.connected = false;
    streamHub.broadcast("mqtt_status", getMqttState());
  });

  mqttClient.on("error", (err) => {
    mqttState.last_error = err.message;
    console.error("[MQTT] Client error:", err.message);
  });

  mqttClient.on("message", async (topic, rawMessage) => {
    if (topic !== topicTelemetry) return;

    try {
      const payload = JSON.parse(rawMessage.toString());
      mqttState.last_message_at = new Date().toISOString();
      const { telemetry, event } =
        await irrigationService.processTelemetry(payload);
      streamHub.broadcast("telemetry", telemetry);
      if (event) {
        streamHub.broadcast("event", event);
      }
    } catch (err) {
      console.error("[MQTT] Invalid telemetry JSON:", err.message);
    }
  });
}

function publishControl(commandObject) {
  return new Promise((resolve, reject) => {
    if (isServerless || !mqttClient || !mqttClient.connected) {
      resolve({ topic: topicControl, payload: commandObject, via: "queued" });
      return;
    }

    const payload = JSON.stringify(commandObject);
    mqttClient.publish(topicControl, payload, { qos: 0 }, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ topic: topicControl, payload: commandObject, via: "mqtt" });
    });
  });
}

function getMqttState() {
  return {
    ...mqttState,
    connected: Boolean(mqttClient && mqttClient.connected),
  };
}

module.exports = {
  initMqttIfLocal,
  publishControl,
  getMqttState,
};
