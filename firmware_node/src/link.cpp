#include "link.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <esp_system.h>

#include "channels.h"
#include "config.h"
#include "crypto.h"
#include "gen/protocol_gen.h"
#include "led.h"
#include "mp.h"
#include "radio.h"
#include "recbuf.h"
#include "store.h"

using store::P;

namespace nlink {

enum State : uint8_t { UNPAIRED, WAIT_DONE, CONNECTING, ONLINE, OFFLINE, SEARCHING };
static const char* STATE_NAMES[] = {"UNPAIRED", "WAIT_DONE", "CONNECTING", "ONLINE", "OFFLINE", "SEARCHING"};
static State st = UNPAIRED;

// counters
static uint32_t txSeq = 0;
static uint32_t rxSeq = 0;
static bool rxSeqKnown = false;  // after boot only strictly newer gateway epochs are accepted
static int8_t lastRssi = 0;
static uint32_t bootMs = 0;

// pairing
static uint8_t myPub[32];
static uint8_t hopIdx = 0;
static uint32_t nextHopAt = 0;
static uint8_t tentKey[16], tentGw[6];
static uint16_t tentNid = 0;
static uint32_t waitDeadline = 0;
static uint8_t confirmTries = 0;

// connecting / offline
static uint32_t helloAt = 0, helloBackoff = 500, offlineSince = 0;
static bool failsafeDone = false;

// uplink
static bool inflight = false;
static uint32_t inflightAt = 0;
static uint32_t inflightRids[12];
static uint8_t nInflight = 0;
static uint8_t ackMiss = 0;
static uint32_t lastDrainAt = 0;
static uint32_t nextRecordAt = 0;
static uint32_t recordsSinceSys = 0;

// command result cache (retries reuse the same cid)
struct CidEntry { uint16_t cid; uint8_t len; uint8_t body[EIOT_MAX_BODY]; bool used; };
static CidEntry cidCache[4];
static uint8_t cidNext = 0;

// config reception
static uint8_t cfgBuf[EIOT_LIMIT_CONFIG_BYTES];
static uint32_t cfgSize = 0, cfgCrc = 0, cfgCv = 0;
static bool cfgActive = false;

// deferred actions
static uint32_t rebootReqAt = 0;
static bool rebootErase = false;
static uint32_t chSwitchAt = 0;
static uint8_t chSwitchTo = 0;

// ------------------------------------------------------------------ frame helpers
static void header(uint8_t* f, uint8_t type, uint8_t flags, uint32_t ep, uint32_t seq) {
  f[0] = EIOT_PROTO_VER;
  f[1] = type;
  f[2] = flags;
  f[3] = 0;
  memcpy(f + 4, &ep, 4);
  memcpy(f + 8, &seq, 4);
}

static bool sendPlain(uint8_t type, const uint8_t* body, size_t len, const uint8_t* dst) {
  uint8_t f[EIOT_MAX_FRAME];
  if (len > EIOT_MAX_FRAME - EIOT_HDR_LEN) return false;
  header(f, type, 0, 0, 0);
  memcpy(f + EIOT_HDR_LEN, body, len);
  return radio::send(dst, f, EIOT_HDR_LEN + len);
}

static bool sendEnc(uint8_t type, const uint8_t* body, size_t len, bool ackReq, const uint8_t* dst,
                    const uint8_t* key) {
  uint8_t f[EIOT_MAX_FRAME];
  if (len > EIOT_MAX_BODY) return false;
  txSeq++;
  header(f, type, EIOT_FLAG_ENC | (ackReq ? EIOT_FLAG_ACK_REQ : 0), P.txEp, txSeq);
  uint8_t n[12];
  crypto::nonce(P.txEp, txSeq, EIOT_DIR_NODE_TO_GW, n);
  if (!crypto::seal(key, n, f, EIOT_HDR_LEN, body, len, f + EIOT_HDR_LEN, f + EIOT_HDR_LEN + len)) return false;
  return radio::send(dst, f, EIOT_HDR_LEN + len + EIOT_TAG_LEN);
}

static bool sendToGw(uint8_t type, const MpWriter& w, bool ackReq = false) {
  return w.ok && sendEnc(type, w.buf, w.len, ackReq, P.gwMac, P.key);
}

static void sendAck() {
  uint8_t b[4];
  MpWriter w(b, sizeof(b));
  w.map(0);
  sendToGw(EIOT_T_ACK, w);
}

// Decrypt + replay check. Returns false if the frame must be dropped.
static bool openFrame(const radio::Rx& rx, const uint8_t* key, uint8_t* pt, size_t& ptLen) {
  if (rx.len < EIOT_HDR_LEN + EIOT_TAG_LEN) return false;
  uint32_t ep, seq;
  memcpy(&ep, rx.data + 4, 4);
  memcpy(&seq, rx.data + 8, 4);
  size_t len = rx.len - EIOT_HDR_LEN - EIOT_TAG_LEN;
  uint8_t n[12];
  crypto::nonce(ep, seq, EIOT_DIR_GW_TO_NODE, n);
  if (!crypto::open(key, n, rx.data, EIOT_HDR_LEN, rx.data + EIOT_HDR_LEN, len,
                    rx.data + EIOT_HDR_LEN + len, pt))
    return false;
  bool fresh = ep > P.rxEp || (ep == P.rxEp && rxSeqKnown && seq > rxSeq);
  if (!fresh) return false;  // replay or old frame (spec §6.3)
  if (ep > P.rxEp) { P.rxEp = ep; store::saveRxEp(); }
  rxSeq = seq;
  rxSeqKnown = true;
  ptLen = len;
  return true;
}

static void writeRsv(MpWriter& w) {
  uint8_t rsv[4];
  int n;
  chan::reservedPins(rsv, n);
  w.arr(n);
  for (int i = 0; i < n; i++) w.uint(rsv[i]);
}

// ------------------------------------------------------------------ records
static void pushItems(uint8_t kind, const chan::Item* it, int n) {
  for (int off = 0; off < n; off += ITEMS_PER_RECORD) {
    int m = min(ITEMS_PER_RECORD, n - off);
    uint8_t b[REC_DATA_MAX];
    MpWriter w(b, sizeof(b));
    w.arr(m);
    for (int i = off; i < off + m; i++) {
      w.arr(kind == EIOT_REC_EVENT ? 4 : 3);
      w.uint(it[i].ch);
      w.uint(it[i].sub);
      w.num(it[i].val);
      if (kind == EIOT_REC_EVENT) w.uint((uint8_t)it[i].src);
    }
    if (w.ok) recbuf.push(kind, b, w.len);
  }
}

static void makeSampleRecord() {
  chan::Item items[48];
  int n = chan::collectSamples(items, 40);
  // without channels, send the system metrics every period so the node never looks "stale"
  if (++recordsSinceSys >= chan::cfg.se || n == 0) {
    recordsSinceSys = 0;
    uint32_t now = millis();
    items[n++] = {0, 0, (float)((now - bootMs) / 1000), -1};
    items[n++] = {0, 1, (float)ESP.getFreeHeap(), -1};
    items[n++] = {0, 2, (float)lastRssi, -1};
    items[n++] = {0, 3, (float)radio::txFailTotal(), -1};
    items[n++] = {0, 4, (float)recbuf.used(), -1};
  }
  if (n) pushItems(EIOT_REC_SAMPLE, items, n);
}

// ------------------------------------------------------------------ state transitions
static void enterUnpaired() {
  st = UNPAIRED;
  crypto::genKeypair(myPub);
  hopIdx = 0;
  nextHopAt = 0;
  led::set(led::UNPAIRED);
}

static void enterConnecting() {
  st = CONNECTING;
  helloAt = 0;
  helloBackoff = 500;
  led::set(led::CONNECTING);
}

static void enterOnline() {
  st = ONLINE;
  ackMiss = 0;
  inflight = false;
  nInflight = 0;
  recbuf.clearInflight();
  failsafeDone = false;
  offlineSince = 0;
  led::set(led::ONLINE);
}

static void goOffline(uint32_t now) {
  st = OFFLINE;
  offlineSince = now;
  helloAt = now;
  helloBackoff = 500;
  inflight = false;
  nInflight = 0;
  recbuf.clearInflight();
  led::set(led::OFFLINE);
}

static void sendHello(const uint8_t* dst) {
  uint8_t b[64];
  MpWriter w(b, sizeof(b));
  w.map(6);
  w.str("fw"); w.uint(FW_VERSION);
  w.str("cv"); w.uint(chan::cfg.cv);
  w.str("rst"); w.uint((uint32_t)esp_reset_reason());
  w.str("up"); w.uint((millis() - bootMs) / 1000);
  w.str("rsv"); writeRsv(w);
  w.str("hw"); w.str(HW_NAME);
  if (w.ok) sendEnc(EIOT_T_HELLO, b, w.len, false, dst, P.key);
}

// ------------------------------------------------------------------ uplink
static void sendData(uint32_t now) {
  RecSlot* chosen[12];
  int n = 0;
  RecSlot* nw = recbuf.newest();
  if (nw && !(nw->flags & (RF_ACKED | RF_INFLIGHT))) chosen[n++] = nw;  // live data first
  size_t base = 1 + 6 * 3 + mpUintSize(chan::cfg.cv) + mpUintSize(P.txEp) +
                mpUintSize(recbuf.lowestUnacked()) + 5 + 5 + 1;
  size_t total = base;
  for (int i = 0; i < n; i++) total += 1 + mpUintSize(chosen[i]->rid) + 5 + 1 + chosen[i]->len;
  uint32_t after = 0;
  while (n < 12) {
    RecSlot* s = recbuf.oldestCandidate(after);
    if (!s) break;
    after = s->rid;
    if (nw && s == nw) continue;
    size_t sz = 1 + mpUintSize(s->rid) + 5 + 1 + s->len;
    if (total + sz > EIOT_MAX_BODY) break;
    chosen[n++] = s;
    total += sz;
  }
  if (!n) return;
  uint32_t bl = recbuf.unacked() - n;
  uint8_t b[EIOT_MAX_BODY];
  MpWriter w(b, sizeof(b));
  w.map(6);
  w.str("cv"); w.uint(chan::cfg.cv);
  w.str("ep"); w.uint(P.txEp);
  w.str("lo"); w.uint(recbuf.lowestUnacked());
  w.str("bl"); w.uint(bl);
  w.str("dr"); w.uint(recbuf.dropped());
  w.str("r"); w.arr(n);
  for (int i = 0; i < n; i++) {
    RecSlot* s = chosen[i];
    w.arr(4);
    w.uint(s->rid);
    w.uint(now - s->tMs);
    w.uint(s->kind);
    w.raw(s->data, s->len);
  }
  if (!w.ok) return;
  nInflight = n;
  for (int i = 0; i < n; i++) {
    chosen[i]->flags |= RF_INFLIGHT | RF_SENT;
    inflightRids[i] = chosen[i]->rid;
  }
  inflight = true;
  inflightAt = now;
  sendToGw(EIOT_T_DATA, w, true);
}

static void uplinkLoop(uint32_t now) {
  if (inflight) {
    if (now - inflightAt < DATA_ACK_TIMEOUT_MS) return;
    for (int i = 0; i < nInflight; i++) {
      RecSlot* s = recbuf.byRid(inflightRids[i]);
      if (s) s->flags &= ~RF_INFLIGHT;  // stays in the buffer, resent later (never lost)
    }
    inflight = false;
    nInflight = 0;
    if (++ackMiss >= ACK_MISS_OFFLINE) goOffline(now);
    return;
  }
  RecSlot* nw = recbuf.newest();
  bool fresh = nw && !(nw->flags & (RF_ACKED | RF_INFLIGHT | RF_SENT));
  bool backlog = recbuf.unacked() > (fresh ? 1u : 0u);
  if (fresh || (backlog && now - lastDrainAt >= 1000 / chan::cfg.df)) {
    lastDrainAt = now;
    sendData(now);
  }
}

static void onDataAck(JsonDocument& d) {
  // NOTE: `v | 0` converts to int and yields 0 for values > INT32_MAX -> use as<uint32_t>()
  if (d["ep"].as<uint32_t>() != P.txEp) return;
  for (JsonArray r : d["a"].as<JsonArray>()) recbuf.ack(r[0].as<uint32_t>(), r[1].as<uint32_t>());
  bool done = false;
  for (int i = 0; i < nInflight; i++) {
    RecSlot* s = recbuf.byRid(inflightRids[i]);
    if (!s || (s->flags & RF_ACKED)) done = true;
  }
  if (done) {
    for (int i = 0; i < nInflight; i++) {
      RecSlot* s = recbuf.byRid(inflightRids[i]);
      if (s) s->flags &= ~RF_INFLIGHT;
    }
    inflight = false;
    nInflight = 0;
    ackMiss = 0;
  }
}

// ------------------------------------------------------------------ command handlers
static void cfgAck(uint32_t off, bool ok, uint8_t err, uint8_t ech) {
  uint8_t b[48];
  MpWriter w(b, sizeof(b));
  w.map(5);
  w.str("cv"); w.uint(cfgCv);
  w.str("off"); w.uint(off);
  w.str("ok"); w.boolean(ok);
  w.str("err"); w.uint(err);
  w.str("ech"); w.uint(ech);
  sendToGw(EIOT_T_CFG_ACK, w);
}

static void onCfg(uint8_t type, JsonDocument& d) {
  if (type == EIOT_T_CFG_BEGIN) {
    cfgCv = d["cv"].as<uint32_t>();
    cfgSize = d["sz"].as<uint32_t>();
    cfgCrc = d["crc"].as<uint32_t>();  // CRC32 often > INT32_MAX: `| 0` would give 0
    if (cfgSize > sizeof(cfgBuf)) { cfgActive = false; cfgAck(0, false, EIOT_CFGE_TOO_LARGE, 0); return; }
    memset(cfgBuf, 0, sizeof(cfgBuf));
    cfgActive = true;
    cfgAck(0, true, 0, 0);
  } else if (type == EIOT_T_CFG_CHUNK) {
    uint32_t off = d["off"].as<uint32_t>();
    MsgPackBinary bin = d["d"].as<MsgPackBinary>();
    if (!cfgActive || !bin.data() || off + bin.size() > cfgSize) { cfgAck(off, false, EIOT_CFGE_SEQUENCE, 0); return; }
    memcpy(cfgBuf + off, bin.data(), bin.size());
    cfgAck(off + bin.size(), true, 0, 0);
  } else {  // COMMIT
    if (!cfgActive) { cfgAck(0, false, EIOT_CFGE_SEQUENCE, 0); return; }
    cfgActive = false;
    if (crypto::crc32(cfgBuf, cfgSize) != cfgCrc) { cfgAck(cfgSize, false, EIOT_CFGE_CRC, 0); return; }
    JsonDocument doc;
    if (deserializeMsgPack(doc, cfgBuf, cfgSize)) { cfgAck(cfgSize, false, EIOT_CFGE_DECODE, 0); return; }
    uint8_t ech = 0;
    uint8_t err = chan::validate(doc, ech);
    if (err) { cfgAck(cfgSize, false, err, ech); led::set(led::CFG_ERROR); return; }
    if (!store::saveCfg(cfgBuf, cfgSize)) { cfgAck(cfgSize, false, EIOT_CFGE_NO_RESOURCE, 0); return; }
    cfgAck(cfgSize, true, 0, 0);
    rebootReqAt = millis();  // apply cleanly after flushing the buffer (spec §6.6.6)
  }
}

static void onCmd(JsonDocument& d) {
  uint16_t cid = d["cid"] | 0;
  for (auto& e : cidCache) {
    if (e.used && e.cid == cid) { sendEnc(EIOT_T_CMD_RESULT, e.body, e.len, false, P.gwMac, P.key); return; }
  }
  JsonArray ops = d["o"].as<JsonArray>();
  uint8_t b[EIOT_MAX_BODY];
  MpWriter w(b, sizeof(b));
  w.map(2);
  w.str("cid"); w.uint(cid);
  w.str("r"); w.arr(ops.size());
  for (JsonArray op : ops) chan::exec(op, w);
  if (!w.ok) return;
  CidEntry& e = cidCache[cidNext];
  cidNext = (cidNext + 1) % 4;
  e.used = true;
  e.cid = cid;
  e.len = w.len;
  memcpy(e.body, b, w.len);
  sendToGw(EIOT_T_CMD_RESULT, w);
}

static void handleEncrypted(uint8_t type, JsonDocument& d, const radio::Rx& rx, uint32_t now) {
  switch (type) {
    case EIOT_T_HELLO_ACK:
      if (st == CONNECTING || st == OFFLINE || st == SEARCHING) {
        if (memcmp(rx.src, P.gwMac, 6) != 0) { memcpy(P.gwMac, rx.src, 6); store::saveGwMac(); }
        if (radio::channel() != P.rfCh) { P.rfCh = radio::channel(); store::saveRfCh(); }
        enterOnline();
      }
      break;
    case EIOT_T_DATA_ACK: onDataAck(d); break;
    case EIOT_T_POLL: makeSampleRecord(); break;
    case EIOT_T_CMD: onCmd(d); break;
    case EIOT_T_CFG_BEGIN:
    case EIOT_T_CFG_CHUNK:
    case EIOT_T_CFG_COMMIT: onCfg(type, d); break;
    case EIOT_T_IDENTIFY: led::identify(d["s"] | 10); sendAck(); break;
    case EIOT_T_REBOOT: sendAck(); rebootReqAt = now; break;
    case EIOT_T_UNPAIR: sendAck(); rebootErase = true; rebootReqAt = now; break;
    case EIOT_T_CH_SWITCH:
      sendAck();
      chSwitchTo = d["ch"] | 0;
      chSwitchAt = now + (uint32_t)(d["at"] | 2000);
      if (!chSwitchAt) chSwitchAt = 1;
      break;
    default: break;
  }
}

// ------------------------------------------------------------------ rx dispatch
static void processRx(const radio::Rx& rx, uint32_t now) {
  if (rx.len < EIOT_HDR_LEN || rx.data[0] != EIOT_PROTO_VER) return;
  uint8_t type = rx.data[1];
  bool enc = rx.data[2] & EIOT_FLAG_ENC;
  uint8_t pt[EIOT_MAX_FRAME];
  size_t ptLen = 0;
  JsonDocument d;
  if (!enc) {
    if (type != EIOT_T_PAIR_OFFER || (st != UNPAIRED && st != WAIT_DONE)) return;
    if (deserializeMsgPack(d, rx.data + EIOT_HDR_LEN, rx.len - EIOT_HDR_LEN)) return;
    MsgPackBinary pub = d["pub"].as<MsgPackBinary>();
    if (!pub.data() || pub.size() != 32) return;
    if (st == UNPAIRED) {
      if (!crypto::deriveKey((const uint8_t*)pub.data(), radio::mac(), rx.src, tentKey)) return;
      memcpy(tentGw, rx.src, 6);
      tentNid = d["nid"] | 0;
      st = WAIT_DONE;
      confirmTries = 0;
      waitDeadline = 0;  // send PAIR_CONFIRM now
    }
    return;
  }
  const uint8_t* key = (st == WAIT_DONE) ? tentKey : P.key;
  if (st == UNPAIRED || !openFrame(rx, key, pt, ptLen)) return;
  lastRssi = rx.rssi;
  if (deserializeMsgPack(d, pt, ptLen)) return;
  if (st == WAIT_DONE) {
    if (type == EIOT_T_PAIR_DONE) {
      memcpy(P.key, tentKey, 16);
      memcpy(P.gwMac, tentGw, 6);
      P.rfCh = radio::channel();
      P.nid = tentNid;
      P.paired = true;
      store::savePairing();
      crypto::wipeKeypair();
      Serial.printf("[easyiot] paired with gateway, channel %u, nid %u\n", P.rfCh, P.nid);
      enterConnecting();
    }
    return;
  }
  handleEncrypted(type, d, rx, now);
}

// ------------------------------------------------------------------ public
void begin() {
  bootMs = millis();
  P.txEp++;
  store::saveTxEp();
  txSeq = 0;
  rxSeqKnown = false;
  recbuf.reset();
  radio::begin(P.paired ? P.rfCh : 1);
  nextRecordAt = millis();
  if (P.paired) {
    offlineSince = millis();  // failsafe also covers "booted while the gateway is down"
    enterConnecting();
  } else {
    enterUnpaired();
  }
}

static uint8_t hopChannel(uint8_t idx) { return (idx % 13) + 1; }

void loop(uint32_t now) {
  radio::Rx rx;
  int budget = 8;
  while (budget-- && radio::recv(rx)) processRx(rx, now);

  switch (st) {
    case UNPAIRED:
      if ((int32_t)(now - nextHopAt) >= 0) {
        radio::setChannel(hopChannel(hopIdx++));
        uint8_t b[96];
        MpWriter w(b, sizeof(b));
        w.map(5);
        w.str("fw"); w.uint(FW_VERSION);
        w.str("hw"); w.str(HW_NAME);
        w.str("pub"); w.bin(myPub, 32);
        w.str("ch"); w.uint(radio::channel());
        w.str("rsv"); writeRsv(w);
        if (w.ok) sendPlain(EIOT_T_ANNOUNCE, b, w.len, radio::BROADCAST);
        nextHopAt = now + DWELL_MS;
      }
      break;
    case WAIT_DONE:
      if ((int32_t)(now - waitDeadline) >= 0) {
        if (confirmTries >= 3) { enterUnpaired(); break; }
        confirmTries++;
        uint8_t b[48];
        MpWriter w(b, sizeof(b));
        w.map(3);
        w.str("fw"); w.uint(FW_VERSION);
        w.str("hw"); w.str(HW_NAME);
        w.str("rsv"); writeRsv(w);
        sendEnc(EIOT_T_PAIR_CONFIRM, b, w.len, false, tentGw, tentKey);
        waitDeadline = now + 1000;
      }
      break;
    case CONNECTING:
    case OFFLINE:
      if (st == OFFLINE && now - offlineSince > SEARCH_AFTER_MS) {
        st = SEARCHING;
        nextHopAt = 0;
        hopIdx = 0;
        break;
      }
      if ((int32_t)(now - helloAt) >= 0) {
        sendHello(P.gwMac);
        helloAt = now + max<uint32_t>(HELLO_TIMEOUT_MS, helloBackoff);
        helloBackoff = min<uint32_t>(helloBackoff * 2, HELLO_BACKOFF_MAX_MS);
      }
      break;
    case SEARCHING:
      if ((int32_t)(now - nextHopAt) >= 0) {
        radio::setChannel(hopChannel(hopIdx++));
        sendHello(radio::BROADCAST);
        nextHopAt = now + DWELL_MS;
      }
      break;
    case ONLINE:
      if (radio::txFailConsecutive() >= ACK_MISS_OFFLINE) { goOffline(now); break; }
      uplinkLoop(now);
      break;
  }

  if (P.paired && st != WAIT_DONE) {
    // records are produced in every paired state; only sending depends on the link
    if ((int32_t)(now - nextRecordAt) >= 0) {
      nextRecordAt += chan::cfg.rep * 1000u;
      if ((int32_t)(now - nextRecordAt) > 0) nextRecordAt = now + chan::cfg.rep * 1000u;  // catch up
      makeSampleRecord();
    }
    chan::Item ev[ITEMS_PER_RECORD];
    int k = chan::drainEvents(ev, ITEMS_PER_RECORD);
    if (k) pushItems(EIOT_REC_EVENT, ev, k);
    if (st != ONLINE && chan::cfg.fo && !failsafeDone && offlineSince &&
        now - offlineSince > chan::cfg.fo * 1000u) {
      chan::failsafeOffline();
      failsafeDone = true;
    }
  }

  if (chSwitchAt && (int32_t)(now - chSwitchAt) >= 0) {
    chSwitchAt = 0;
    if (chSwitchTo >= 1 && chSwitchTo <= 13) {
      radio::setChannel(chSwitchTo);
      P.rfCh = chSwitchTo;
      store::saveRfCh();
    }
  }
  if (rebootReqAt) {
    // flush unacked data first (max 3 s) so a reboot/config change loses nothing
    if (rebootErase || recbuf.unacked() == 0 || now - rebootReqAt > 3000) {
      delay(50);
      if (rebootErase) store::factoryReset();
      ESP.restart();
    }
  }
}

const char* stateName() { return STATE_NAMES[st]; }

void printStatus(Print& out) {
  const uint8_t* m = radio::mac();
  out.printf("mac=%02X:%02X:%02X:%02X:%02X:%02X state=%s paired=%d ch=%u nid=%u cv=%lu ep=%lu\n",
             m[0], m[1], m[2], m[3], m[4], m[5], stateName(), P.paired, radio::channel(), P.nid,
             (unsigned long)chan::cfg.cv, (unsigned long)P.txEp);
  out.printf("buffer: used=%lu/%lu unacked=%lu dropped=%lu psram=%d  txfail=%lu rssi=%d\n",
             (unsigned long)recbuf.used(), (unsigned long)recbuf.capacity(),
             (unsigned long)recbuf.unacked(), (unsigned long)recbuf.dropped(), recbuf.inPsram(),
             (unsigned long)radio::txFailTotal(), lastRssi);
}

}  // namespace nlink
