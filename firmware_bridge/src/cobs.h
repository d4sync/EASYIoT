// COBS + CRC-16/CCITT-FALSE for the USB serial link (spec §5.2).
// Must stay byte-identical with gateway/easyiot/bridge/cobs.py.
#pragma once
#include <stddef.h>
#include <stdint.h>

static inline uint16_t crc16_ccitt(const uint8_t* data, size_t len, uint16_t crc = 0xFFFF) {
  for (size_t i = 0; i < len; i++) {
    crc ^= (uint16_t)data[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

// Encode `len` bytes into `out` (capacity must be >= len + len/254 + 2). Returns encoded length
// (without the 0x00 delimiter).
static inline size_t cobs_encode(const uint8_t* in, size_t len, uint8_t* out) {
  size_t read = 0, write = 1, code_idx = 0;
  uint8_t code = 1;
  while (read < len) {
    if (in[read] == 0) {
      out[code_idx] = code;
      code = 1;
      code_idx = write++;
      read++;
    } else {
      out[write++] = in[read++];
      code++;
      if (code == 0xFF) {
        out[code_idx] = code;
        code = 1;
        code_idx = write++;
      }
    }
  }
  out[code_idx] = code;
  return write;
}

// Decode; returns decoded length or 0 on error.
static inline size_t cobs_decode(const uint8_t* in, size_t len, uint8_t* out, size_t cap) {
  size_t read = 0, write = 0;
  while (read < len) {
    uint8_t code = in[read++];
    if (code == 0) return 0;
    for (uint8_t i = 1; i < code; i++) {
      if (read >= len || write >= cap) return 0;
      out[write++] = in[read++];
    }
    if (code < 0xFF && read < len) {
      if (write >= cap) return 0;
      out[write++] = 0;
    }
  }
  return write;
}
