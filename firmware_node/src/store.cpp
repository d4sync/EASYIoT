#include "store.h"

#include <Preferences.h>

namespace store {

Persist P;
static Preferences prefs;

void begin() {
  prefs.begin("easyiot", false);
  P.paired = prefs.getUChar("paired", 0) == 1;
  prefs.getBytes("gw_mac", P.gwMac, 6);
  P.rfCh = prefs.getUChar("rf_ch", 1);
  prefs.getBytes("key", P.key, 16);
  P.nid = prefs.getUShort("nid", 0);
  P.txEp = prefs.getULong("tx_ep", 0);
  P.rxEp = prefs.getULong("rx_ep", 0);
}

void savePairing() {
  prefs.putBytes("gw_mac", P.gwMac, 6);
  prefs.putUChar("rf_ch", P.rfCh);
  prefs.putBytes("key", P.key, 16);
  prefs.putUShort("nid", P.nid);
  prefs.putULong("rx_ep", P.rxEp);
  prefs.putUChar("paired", P.paired ? 1 : 0);  // last: marks the pairing complete
}

void saveRfCh() { prefs.putUChar("rf_ch", P.rfCh); }
void saveGwMac() { prefs.putBytes("gw_mac", P.gwMac, 6); }
void saveTxEp() { prefs.putULong("tx_ep", P.txEp); }
void saveRxEp() { prefs.putULong("rx_ep", P.rxEp); }

size_t loadCfg(uint8_t* buf, size_t cap) {
  size_t n = prefs.getBytesLength("cfg");
  if (n == 0 || n > cap) return 0;
  return prefs.getBytes("cfg", buf, n);
}

// A single NVS key write is atomic: after power loss we have either the old or the new blob.
bool saveCfg(const uint8_t* buf, size_t len) { return prefs.putBytes("cfg", buf, len) == len; }

size_t loadLastState(uint8_t* buf, size_t cap) {
  size_t n = prefs.getBytesLength("last_st");
  if (n == 0 || n > cap) return 0;
  return prefs.getBytes("last_st", buf, n);
}

void saveLastState(const uint8_t* buf, size_t len) { prefs.putBytes("last_st", buf, len); }

void factoryReset() {
  prefs.clear();
  P = Persist();
}

}  // namespace store
