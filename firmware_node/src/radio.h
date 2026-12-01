// ESP-NOW low level: init, channel, async send, RX queue (spec §6.1).
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace radio {
struct Rx {
  uint8_t src[6];
  int8_t rssi;
  uint8_t len;
  uint8_t data[250];
};

bool begin(uint8_t channel);
void setChannel(uint8_t ch);
uint8_t channel();
const uint8_t* mac();
bool send(const uint8_t* dst, const uint8_t* data, size_t len);
bool recv(Rx& out);  // non-blocking
uint32_t txFailTotal();
uint32_t txFailConsecutive();
extern const uint8_t BROADCAST[6];
}  // namespace radio
