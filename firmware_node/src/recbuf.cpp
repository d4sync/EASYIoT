#include "recbuf.h"

#include <Arduino.h>
#include <esp_heap_caps.h>
#include <string.h>

RecBuf recbuf;

bool RecBuf::begin(size_t bytes) {
  size_t n = bytes / sizeof(RecSlot);
  slots_ = (RecSlot*)heap_caps_malloc(n * sizeof(RecSlot), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  psram_ = slots_ != nullptr;
  if (!slots_) {  // no PSRAM (wrong board config?) -> small internal buffer
    n = 256;
    slots_ = (RecSlot*)malloc(n * sizeof(RecSlot));
  }
  cap_ = slots_ ? n : 0;
  reset();
  return slots_ != nullptr;
}

void RecBuf::reset() {
  head_ = count_ = 0;
  headRid_ = nextRid_ = 1;
  unackedCount_ = 0;
  dropped_ = 0;
}

uint32_t RecBuf::push(uint8_t kind, const uint8_t* data, uint16_t len) {
  if (!cap_) return 0;
  if (len > REC_DATA_MAX) len = REC_DATA_MAX;  // callers keep records small (ITEMS_PER_RECORD)
  if (count_ == cap_) {  // full: drop the oldest
    RecSlot& old = slots_[head_];
    if (!(old.flags & RF_ACKED)) { unackedCount_--; dropped_++; }
    head_ = (head_ + 1) % cap_;
    count_--;
    headRid_++;
  }
  uint32_t idx = (head_ + count_) % cap_;
  RecSlot& s = slots_[idx];
  s.rid = nextRid_++;
  s.tMs = millis();
  s.kind = kind;
  s.flags = 0;
  s.len = len;
  memcpy(s.data, data, len);
  count_++;
  unackedCount_++;
  return s.rid;
}

RecSlot* RecBuf::byRid(uint32_t rid) {
  if (!count_ || rid < headRid_ || rid >= headRid_ + count_) return nullptr;
  return &slots_[(head_ + (rid - headRid_)) % cap_];
}

void RecBuf::advanceHead() {
  while (count_ && (slots_[head_].flags & RF_ACKED)) {
    head_ = (head_ + 1) % cap_;
    count_--;
    headRid_++;
  }
}

void RecBuf::ack(uint32_t start, uint32_t n) {
  for (uint32_t r = start; r < start + n; r++) {
    RecSlot* s = byRid(r);
    if (s && !(s->flags & RF_ACKED)) {
      s->flags = (s->flags | RF_ACKED) & ~RF_INFLIGHT;
      unackedCount_--;
    }
  }
  advanceHead();
}

void RecBuf::clearInflight() {
  for (uint32_t i = 0; i < count_; i++) slots_[(head_ + i) % cap_].flags &= ~RF_INFLIGHT;
}

RecSlot* RecBuf::newest() {
  if (!count_) return nullptr;
  return &slots_[(head_ + count_ - 1) % cap_];
}

RecSlot* RecBuf::oldestCandidate(uint32_t afterRid) {
  uint32_t start = afterRid + 1 > headRid_ ? afterRid + 1 - headRid_ : 0;
  for (uint32_t i = start; i < count_; i++) {
    RecSlot& s = slots_[(head_ + i) % cap_];
    if (!(s.flags & (RF_ACKED | RF_INFLIGHT))) return &s;
  }
  return nullptr;
}

uint32_t RecBuf::lowestUnacked() const {
  return count_ ? headRid_ : nextRid_;  // head is always unacked (advanceHead invariant)
}
