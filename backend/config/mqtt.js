const mqtt = require("mqtt");
require("dotenv").config();

const brokerUrl = process.env.MQTT_BROKER_URL || "mqtt://broker.hivemq.com:1883";

const client = mqtt.connect(brokerUrl, {
  clientId: `SmartIrrigationBackend_${Math.random().toString(16).slice(2, 10)}`,
  clean: true,
  connectTimeout: 5000,
  reconnectPeriod: 2000,
});

module.exports = client;
