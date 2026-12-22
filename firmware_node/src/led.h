// Optional status LED (spec §8.5). Does nothing when STATUS_LED_PIN < 0.
#pragma once
#include <stdint.h>

namespace led {
enum Mode : uint8_t { UNPAIRED, CONNECTING, ONLINE, OFFLINE, CFG_ERROR, RESETTING };
void begin();
void set(Mode m);
void identify(uint32_t seconds);
void loop(uint32_t now);
}  // namespace led
