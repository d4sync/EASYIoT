// Persistent node state in NVS, namespace "easyiot" (spec §8.6).
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace store {
struct Persist {
  bool paired = false;
  uint8_t gwMac[6] = {0};
  uint8_t rfCh = 1;
  uint8_t key[16] = {0};
  uint16_t nid = 0;
  uint32_t txEp = 0;  // incremented every boot
  uint32_t rxEp = 0;  // highest gateway epoch accepted
};

extern Persist P;

void begin();
void savePairing();           // paired, gwMac, rfCh, key, nid
void saveRfCh();
void saveGwMac();
void saveTxEp();
void saveRxEp();
size_t loadCfg(uint8_t* buf, size_t cap);
bool saveCfg(const uint8_t* buf, size_t len);
size_t loadLastState(uint8_t* buf, size_t cap);
void saveLastState(const uint8_t* buf, size_t len);
void factoryReset();
}  // namespace store
