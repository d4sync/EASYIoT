// Runtime channels configured from the gateway (spec §7): validation, hardware,
// sampling, commands, local logic (manual switches, max_on, ON_FOR, failsafe).
#pragma once
#include <ArduinoJson.h>
#include <stdint.h>

#include "mp.h"

namespace chan {

struct NodeCfg {
  uint32_t cv = 0;     // config version
  uint32_t rep = 1;    // record period (s)
  uint32_t se = 10;    // system metrics every N records
  uint32_t df = 20;    // drain frames per second
  uint32_t fo = 300;   // failsafe after N s offline (0 = off)
};
extern NodeCfg cfg;

struct Item { uint8_t ch, sub; float val; int8_t src; };  // src < 0 => sample item

// Validate a decoded config. Returns EIOT_CFGE_* and the offending channel id.
uint8_t validate(JsonDocument& doc, uint8_t& ech);
// Apply a (validated) config at boot. Emits boot_restore events.
void apply(JsonDocument& doc);
void loop(uint32_t now);  // every ~10 ms
// Collect all sample items (metrics of every channel). Returns count.
int collectSamples(Item* out, int cap);
// Events produced by local logic since the last call.
int drainEvents(Item* out, int cap);
// Execute one CMD op [ch, op, val] and write the result [ch, code, val] to w.
void exec(JsonArrayConst op, MpWriter& w);
void failsafeOffline();
void reservedPins(uint8_t* out, int& n);
// Output values to restore with def=2 / def=101 (persisted with debounce)
void persistLoop(uint32_t now);

}  // namespace chan
