#include "led.h"

#include <Arduino.h>

#include "config.h"

namespace led {

static Mode mode = UNPAIRED;
static uint32_t identifyUntil = 0;

void begin() {
#if STATUS_LED_PIN >= 0 && STATUS_LED_TYPE == 0
  pinMode(STATUS_LED_PIN, OUTPUT);
#endif
}

void set(Mode m) { mode = m; }
void identify(uint32_t seconds) { identifyUntil = millis() + seconds * 1000; }

#if STATUS_LED_PIN >= 0
static void out(bool on, uint8_t r, uint8_t g, uint8_t b) {
#if STATUS_LED_TYPE == 1
  if (on) rgbLedWrite(STATUS_LED_PIN, r / 4, g / 4, b / 4); else rgbLedWrite(STATUS_LED_PIN, 0, 0, 0);
#else
  (void)r; (void)g; (void)b;
  digitalWrite(STATUS_LED_PIN, on ? HIGH : LOW);
#endif
}
#endif

void loop(uint32_t now) {
#if STATUS_LED_PIN >= 0
  static uint32_t last = 0;
  if (now - last < 20) return;
  last = now;
  if (identifyUntil && (int32_t)(identifyUntil - now) > 0) { out((now / 50) % 2, 255, 255, 255); return; }
  switch (mode) {
    case UNPAIRED:   out((now / 500) % 2, 0, 0, 255); break;                         // 1 Hz
    case CONNECTING: { uint32_t p = now % 1500; out(p < 150 || (p > 300 && p < 450), 255, 160, 0); break; }
    case ONLINE:     out(now % 5000 < 60, 0, 255, 0); break;                          // short blip / 5 s
    case OFFLINE:    out((now / 125) % 2, 255, 0, 0); break;                          // 4 Hz
    case CFG_ERROR:  out(true, 160, 0, 255); break;
    case RESETTING:  out(true, 255, 255, 255); break;
  }
#else
  (void)now;
#endif
}

}  // namespace led
