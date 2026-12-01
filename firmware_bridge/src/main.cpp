// EASYIoT bridge firmware (spec §5, §9).
//
// The bridge is a "dumb radio": it forwards every ESP-NOW frame it hears to the host
// (Raspberry Pi) over USB CDC, and transmits whatever the host asks. It never decrypts,
// never pairs, keeps no application state. All logic lives on the Pi.
//
// Serial framing: COBS(type u8 | seq u8 | body | crc16 LE) + 0x00
#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>

#include "cobs.h"

#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN -1
#endif
#ifndef EASYIOT_LONG_RANGE
#define EASYIOT_LONG_RANGE 0
#endif

static const uint32_t FW_VERSION = 0x000100;  // 0.1.0
static const uint8_t PROTO_VER = 1;
static const uint8_t MAX_PAYLOAD = 250;

enum : uint8_t {
  T_HOST_HELLO = 0x01, T_TX = 0x02, T_SET_CHANNEL = 0x04, T_PING = 0x05, T_REBOOT = 0x07,
  T_BRIDGE_INFO = 0x81, T_TX_RESULT = 0x82, T_RX = 0x83, T_ACK = 0x84, T_PONG = 0x85, T_LOG = 0x86,
};
enum : uint8_t { TX_OK = 0, TX_NO_ACK = 1, TX_QUEUE_FULL = 2, TX_ERROR = 3, TX_TOO_LONG = 4 };

struct RxItem { uint8_t mac[6]; int8_t rssi; uint8_t len; uint8_t data[MAX_PAYLOAD]; };
struct TxItem { uint8_t seq; uint8_t mac[6]; uint8_t len; uint8_t data[MAX_PAYLOAD]; };

static QueueHandle_t rxQueue;
static QueueHandle_t txQueue;
static Preferences prefs;
static uint8_t myMac[6];
static uint8_t rfChannel = 1;

// stats
static volatile uint32_t statRx = 0, statRxDrop = 0;
static uint32_t statTx = 0, statTxFail = 0;

// in-flight TX (one at a time)
static volatile bool txDone = false;
static volatile esp_now_send_status_t txStatus;
static bool txInflight = false;
static uint8_t txInflightSeq = 0;
static uint32_t txStartedMs = 0;

static uint32_t lastHostMs = 0;
static uint32_t lastActivityMs = 0;

// ------------------------------------------------------------------ peers (LRU, 16 entries)
struct PeerSlot { uint8_t mac[6]; uint32_t used; bool valid; };
static PeerSlot peers[16];
static const uint8_t BCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

static bool ensurePeer(const uint8_t* mac) {
  if (memcmp(mac, BCAST, 6) == 0) return true;  // added at init
  int freeIdx = -1, lruIdx = 0;
  for (int i = 0; i < 16; i++) {
    if (peers[i].valid && memcmp(peers[i].mac, mac, 6) == 0) { peers[i].used = millis(); return true; }
    if (!peers[i].valid && freeIdx < 0) freeIdx = i;
    if (peers[i].valid && peers[i].used < peers[lruIdx].used) lruIdx = i;
  }
  int idx = freeIdx;
  if (idx < 0) {
    idx = lruIdx;
    esp_now_del_peer(peers[idx].mac);
    peers[idx].valid = false;
  }
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, mac, 6);
  p.channel = 0;  // follow current channel
  p.ifidx = WIFI_IF_STA;
  p.encrypt = false;
  if (esp_now_add_peer(&p) != ESP_OK && !esp_now_is_peer_exist(mac)) return false;
  memcpy(peers[idx].mac, mac, 6);
  peers[idx].used = millis();
  peers[idx].valid = true;
  return true;
}

// ------------------------------------------------------------------ serial out
static uint8_t outRaw[320];
static uint8_t outEnc[340];

static void sendFrame(uint8_t type, uint8_t seq, const uint8_t* body, size_t len) {
  if (len + 4 > sizeof(outRaw)) return;
  outRaw[0] = type;
  outRaw[1] = seq;
  if (len) memcpy(outRaw + 2, body, len);
  uint16_t crc = crc16_ccitt(outRaw, len + 2);
  outRaw[len + 2] = crc & 0xFF;
  outRaw[len + 3] = crc >> 8;
  size_t n = cobs_encode(outRaw, len + 4, outEnc);
  outEnc[n++] = 0;
  if (Serial) Serial.write(outEnc, n);
}

static void logHost(const char* msg) {
  uint8_t b[100];
  size_t l = strnlen(msg, sizeof(b) - 1);
  b[0] = 1;  // level info
  memcpy(b + 1, msg, l);
  sendFrame(T_LOG, 0, b, l + 1);
}

// ------------------------------------------------------------------ ESP-NOW callbacks (WiFi task)
static void onRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  if (len <= 0 || len > MAX_PAYLOAD) return;
  RxItem it;
  memcpy(it.mac, info->src_addr, 6);
  it.rssi = info->rx_ctrl ? (int8_t)info->rx_ctrl->rssi : 0;
  it.len = (uint8_t)len;
  memcpy(it.data, data, len);
  if (xQueueSend(rxQueue, &it, 0) == pdTRUE) statRx++; else statRxDrop++;
}

static void onSent(const esp_now_send_info_t* tx_info, esp_now_send_status_t status) {
  txStatus = status;
  txDone = true;
}

// ------------------------------------------------------------------ radio setup
static void applyChannel(uint8_t ch) {
  if (ch < 1 || ch > 13) return;
  rfChannel = ch;
  esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
  prefs.putUChar("ch", ch);
}

static void radioInit() {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_ps(WIFI_PS_NONE);
#if EASYIOT_LONG_RANGE
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_LR);
#endif
  esp_wifi_set_max_tx_power(84);  // ~21 dBm (spec §6.1)
  esp_wifi_get_mac(WIFI_IF_STA, myMac);
  esp_now_init();
  esp_now_register_recv_cb(onRecv);
  esp_now_register_send_cb(onSent);
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, BCAST, 6);
  p.channel = 0;
  p.ifidx = WIFI_IF_STA;
  esp_now_add_peer(&p);
  applyChannel(prefs.getUChar("ch", 1));
}

// ------------------------------------------------------------------ host requests
static void handleHostFrame(uint8_t type, uint8_t seq, const uint8_t* body, size_t len) {
  lastHostMs = millis();
  switch (type) {
    case T_HOST_HELLO: {
      uint8_t b[13];
      b[0] = PROTO_VER;
      memcpy(b + 1, myMac, 6);
      memcpy(b + 7, &FW_VERSION, 4);
      b[11] = rfChannel;
      b[12] = MAX_PAYLOAD;
      sendFrame(T_BRIDGE_INFO, seq, b, sizeof(b));
      break;
    }
    case T_TX: {
      if (len < 6) { uint8_t s = TX_ERROR; sendFrame(T_TX_RESULT, seq, &s, 1); break; }
      if (len - 6 > MAX_PAYLOAD) { uint8_t s = TX_TOO_LONG; sendFrame(T_TX_RESULT, seq, &s, 1); break; }
      TxItem it;
      it.seq = seq;
      memcpy(it.mac, body, 6);
      it.len = (uint8_t)(len - 6);
      memcpy(it.data, body + 6, it.len);
      if (xQueueSend(txQueue, &it, 0) != pdTRUE) { uint8_t s = TX_QUEUE_FULL; sendFrame(T_TX_RESULT, seq, &s, 1); }
      break;
    }
    case T_SET_CHANNEL: {
      uint8_t st = 1;
      if (len >= 1 && body[0] >= 1 && body[0] <= 13) { applyChannel(body[0]); st = 0; }
      sendFrame(T_ACK, seq, &st, 1);
      break;
    }
    case T_PING: {
      uint8_t b[21];
      uint32_t v[5] = {millis() / 1000, statRx, statTx, statTxFail, statRxDrop};
      memcpy(b, v, 20);
      b[20] = (uint8_t)uxQueueSpacesAvailable(txQueue);
      sendFrame(T_PONG, seq, b, sizeof(b));
      break;
    }
    case T_REBOOT:
      delay(50);
      ESP.restart();
      break;
    default:
      break;
  }
}

static uint8_t inEnc[400];
static size_t inLen = 0;
static uint8_t inRaw[320];

static void pollSerial() {
  while (Serial.available()) {
    int c = Serial.read();
    if (c < 0) break;
    if (c == 0) {
      if (inLen > 0) {
        size_t n = cobs_decode(inEnc, inLen, inRaw, sizeof(inRaw));
        if (n >= 4) {
          uint16_t crc = inRaw[n - 2] | (inRaw[n - 1] << 8);
          if (crc16_ccitt(inRaw, n - 2) == crc) handleHostFrame(inRaw[0], inRaw[1], inRaw + 2, n - 4);
        }
      }
      inLen = 0;
    } else if (inLen < sizeof(inEnc)) {
      inEnc[inLen++] = (uint8_t)c;
    } else {
      inLen = 0;  // overflow: drop
    }
  }
}

// ------------------------------------------------------------------ TX pump
static void pumpTx() {
  if (txInflight) {
    if (txDone || millis() - txStartedMs > 100) {
      uint8_t s = txDone ? (txStatus == ESP_NOW_SEND_SUCCESS ? TX_OK : TX_NO_ACK) : TX_ERROR;
      if (s != TX_OK) statTxFail++;
      sendFrame(T_TX_RESULT, txInflightSeq, &s, 1);
      txInflight = false;
    }
    return;
  }
  TxItem it;
  if (xQueueReceive(txQueue, &it, 0) != pdTRUE) return;
  if (!ensurePeer(it.mac)) {
    uint8_t s = TX_ERROR;
    statTxFail++;
    sendFrame(T_TX_RESULT, it.seq, &s, 1);
    return;
  }
  txDone = false;
  txInflightSeq = it.seq;
  txStartedMs = millis();
  statTx++;
  lastActivityMs = millis();
  if (esp_now_send(it.mac, it.data, it.len) == ESP_OK) {
    txInflight = true;
  } else {
    uint8_t s = TX_ERROR;
    statTxFail++;
    sendFrame(T_TX_RESULT, it.seq, &s, 1);
  }
}

static void pumpRx() {
  RxItem it;
  uint8_t b[7 + MAX_PAYLOAD];
  while (xQueueReceive(rxQueue, &it, 0) == pdTRUE) {
    memcpy(b, it.mac, 6);
    b[6] = (uint8_t)it.rssi;
    memcpy(b + 7, it.data, it.len);
    sendFrame(T_RX, 0, b, 7 + it.len);
    lastActivityMs = millis();
  }
}

static void led() {
#if STATUS_LED_PIN >= 0
  bool host = millis() - lastHostMs < 10000;
  bool on;
  if (millis() - lastActivityMs < 30) on = false;          // blink on traffic
  else if (host) on = true;                               // solid = host connected
  else on = (millis() / 1000) % 2;                        // slow blink = host lost
  digitalWrite(STATUS_LED_PIN, on ? HIGH : LOW);
#endif
}

void setup() {
  Serial.setRxBufferSize(4096);
  Serial.setTxBufferSize(4096);
  Serial.begin(921600);
  Serial.setTxTimeoutMs(20);  // never block long when no host is reading
#if STATUS_LED_PIN >= 0
  pinMode(STATUS_LED_PIN, OUTPUT);
#endif
  prefs.begin("bridge", false);
  rxQueue = xQueueCreate(64, sizeof(RxItem));
  txQueue = xQueueCreate(32, sizeof(TxItem));
  radioInit();
  logHost("bridge boot");
}

void loop() {
  pollSerial();
  pumpTx();
  pumpRx();
  led();
  delay(0);
  if (!txInflight && uxQueueMessagesWaiting(rxQueue) == 0 && !Serial.available()) vTaskDelay(1);
}
