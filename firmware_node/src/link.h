// Air protocol state machine of the node (spec §6.6, §8.2):
// UNPAIRED -> WAIT_DONE -> CONNECTING -> ONLINE <-> OFFLINE -> SEARCHING
// plus the store-and-forward uplink (DATA / DATA_ACK) and command handling.
#pragma once
#include <Print.h>
#include <stdint.h>

namespace nlink {
void begin();            // after store::begin(), recbuf.begin(), chan::apply()
void loop(uint32_t now);
const char* stateName();
void printStatus(Print& out);
}  // namespace nlink
