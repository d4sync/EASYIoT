// EASYIoT node firmware entry point (spec §8).
//
// Single cooperative loop: ESP-NOW callbacks only enqueue frames; everything else
// (protocol, channels, buffer) runs here, so no locking is needed.
// USB serial console (115200): prints the MAC at boot; commands: mac, status,
// factory-reset, reboot.
#include <Arduino.h>
#include <ArduinoJson.h>
#include <esp_task_wdt.h>

#include "channels.h"
#include "config.h"
#include "led.h"
#include "link.h"
#include "radio.h"
#include "recbuf.h"
#include "store.h"

static uint32_t btnDownAt = 0;
static String cmdLine;

static void loadConfig() {
  static uint8_t buf[4096];
  size_t n = store::loadCfg(buf, sizeof(buf));
  if (!n) return;
  JsonDocument doc;
  if (deserializeMsgPack(doc, buf, n)) return;
  uint8_t ech;
  if (chan::validate(doc, ech) != 0) {  // should never happen: validated before saving
    led::set(led::CFG_ERROR);
    return;
  }
  chan::apply(doc);
}

static void console() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      cmdLine.trim();
      if (cmdLine == "mac" || cmdLine == "status") nlink::printStatus(Serial);
      else if (cmdLine == "factory-reset") { Serial.println("factory reset"); store::factoryReset(); delay(100); ESP.restart(); }
      else if (cmdLine == "reboot") ESP.restart();
      else if (cmdLine.length()) Serial.println("commands: mac | status | factory-reset | reboot");
      cmdLine = "";
    } else if (cmdLine.length() < 64) {
      cmdLine += c;
    }
  }
}

static void resetButton(uint32_t now) {
#if RESET_BTN_PIN >= 0
  if (digitalRead(RESET_BTN_PIN) == LOW) {
    if (!btnDownAt) btnDownAt = now;
    if (now - btnDownAt > FACTORY_RESET_HOLD_MS) {
      led::set(led::RESETTING);
      led::loop(now);
      Serial.println("[easyiot] factory reset (button)");
      store::factoryReset();
      delay(500);
      ESP.restart();
    }
  } else {
    btnDownAt = 0;
  }
#else
  (void)now;
#endif
}

void setup() {
  Serial.begin(115200);
  delay(300);
#if RESET_BTN_PIN >= 0
  pinMode(RESET_BTN_PIN, INPUT_PULLUP);
#endif
  led::begin();
  store::begin();
  recbuf.begin(RECBUF_BYTES);
  nlink::begin();  // also brings up the radio and starts a new tx epoch
  loadConfig();   // outputs to their boot state (spec §8.4); boot_restore events are buffered
  nlink::printStatus(Serial);
  Serial.println("[easyiot] node ready. Pair it from the gateway UI with the MAC above.");

  esp_task_wdt_config_t wdt = {.timeout_ms = 10000, .idle_core_mask = 0, .trigger_panic = true};
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);
  esp_task_wdt_add(NULL);
}

void loop() {
  uint32_t now = millis();
  nlink::loop(now);
  chan::loop(now);
  chan::persistLoop(now);
  led::loop(now);
  resetButton(now);
  console();
  esp_task_wdt_reset();
  delay(1);
}
