// Minimal MessagePack writer used for all outgoing bodies (spec §6.4).
// Incoming bodies are decoded with ArduinoJson (deserializeMsgPack).
#pragma once
#include <math.h>
#include <stdint.h>
#include <string.h>

struct MpWriter {
  uint8_t* buf;
  size_t cap;
  size_t len = 0;
  bool ok = true;

  MpWriter(uint8_t* b, size_t c) : buf(b), cap(c) {}
  void put(uint8_t v) { if (len < cap) buf[len++] = v; else ok = false; }
  void putn(const void* p, size_t n) {
    if (len + n <= cap) { memcpy(buf + len, p, n); len += n; } else ok = false;
  }
  void be16(uint16_t v) { put(v >> 8); put(v & 0xFF); }
  void be32(uint32_t v) { put(v >> 24); put((v >> 16) & 0xFF); put((v >> 8) & 0xFF); put(v & 0xFF); }
  void map(uint8_t n) { put(0x80 | (n & 0x0F)); }  // n <= 15
  void arr(uint16_t n) { if (n < 16) put(0x90 | n); else { put(0xDC); be16(n); } }
  void str(const char* s) {
    size_t n = strlen(s);
    if (n < 32) put(0xA0 | n); else { put(0xD9); put((uint8_t)n); }
    putn(s, n);
  }
  void uint(uint32_t v) {
    if (v < 128) put((uint8_t)v);
    else if (v < 256) { put(0xCC); put((uint8_t)v); }
    else if (v < 65536) { put(0xCD); be16((uint16_t)v); }
    else { put(0xCE); be32(v); }
  }
  void sint(int32_t v) {
    if (v >= 0) uint((uint32_t)v);
    else if (v >= -32) put((uint8_t)(int8_t)v);
    else if (v >= -128) { put(0xD0); put((uint8_t)(int8_t)v); }
    else if (v >= -32768) { put(0xD1); be16((uint16_t)(int16_t)v); }
    else { put(0xD2); be32((uint32_t)v); }
  }
  void f32(float f) { uint32_t u; memcpy(&u, &f, 4); put(0xCA); be32(u); }
  // integers are sent as ints, others as float32, NaN as nil (sensor failure)
  void num(float v) {
    if (isnan(v)) nil();
    else if (fabsf(v) < 1e9f && v == (float)(int32_t)v) sint((int32_t)v);
    else f32(v);
  }
  void nil() { put(0xC0); }
  void boolean(bool b) { put(b ? 0xC3 : 0xC2); }
  void bin(const uint8_t* p, uint8_t n) { put(0xC4); put(n); putn(p, n); }
  void raw(const uint8_t* p, size_t n) { putn(p, n); }
};

static inline size_t mpUintSize(uint32_t v) { return v < 128 ? 1 : v < 256 ? 2 : v < 65536 ? 3 : 5; }
