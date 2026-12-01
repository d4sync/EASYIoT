// Store-and-forward record buffer in PSRAM (spec §6.6.3).
// Fixed-size slots in a ring; rids are contiguous so rid -> slot is O(1).
// A record leaves the buffer only after the gateway ACKed it (or when the buffer is
// full: the oldest record is dropped and counted in `dropped`).
// Single-threaded: only touched from the Arduino loop task.
#pragma once
#include <stddef.h>
#include <stdint.h>

#define REC_DATA_MAX 160  // raw MessagePack of the record's item array

enum : uint8_t { RF_ACKED = 1, RF_INFLIGHT = 2, RF_SENT = 4 };

struct RecSlot {
  uint32_t rid;
  uint32_t tMs;  // millis() at creation
  uint8_t kind;  // EIOT_REC_SAMPLE / EIOT_REC_EVENT
  uint8_t flags;
  uint16_t len;
  uint8_t data[REC_DATA_MAX];
};

class RecBuf {
 public:
  bool begin(size_t bytes);
  void reset();  // new epoch: rids restart at 1
  uint32_t push(uint8_t kind, const uint8_t* data, uint16_t len);
  RecSlot* byRid(uint32_t rid);
  void ack(uint32_t start, uint32_t n);
  void clearInflight();
  RecSlot* newest();
  RecSlot* oldestCandidate(uint32_t afterRid);  // unacked, not inflight, rid > afterRid
  uint32_t lowestUnacked() const;               // or nextRid when empty
  uint32_t unacked() const { return unackedCount_; }
  uint32_t dropped() const { return dropped_; }
  uint32_t capacity() const { return cap_; }
  uint32_t used() const { return count_; }
  bool inPsram() const { return psram_; }

 private:
  void advanceHead();
  RecSlot* slots_ = nullptr;
  uint32_t cap_ = 0, head_ = 0, count_ = 0;
  uint32_t headRid_ = 1, nextRid_ = 1;
  uint32_t unackedCount_ = 0, dropped_ = 0;
  bool psram_ = false;
};

extern RecBuf recbuf;
