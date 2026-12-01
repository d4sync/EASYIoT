#include "radio.h"

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>

#include "config.h"

namespace radio {

const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
static QueueHandle_t rxq;
static uint8_t myMac[6];
static uint8_t curCh = 1;
static volatile uint32_t failTotal = 0, failConsec = 0;

static void onRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  if (len <= 0 || len > 250) return;
  Rx it;
  memcpy(it.src, info->src_addr, 6);
  it.rssi = info->rx_ctrl ? (int8_t)info->rx_ctrl->rssi : 0;
  it.len = (uint8_t)len;
  memcpy(it.data, data, len);
  xQueueSend(rxq, &it, 0);  // drop when full; protocol retries cover it
}

static void onSent(const esp_now_send_info_t*, esp_now_send_status_t status) {
  if (status == ESP_NOW_SEND_SUCCESS) failConsec = 0;
  else { failTotal++; failConsec++; }
}

static bool ensurePeer(const uint8_t* mac) {
  if (esp_now_is_peer_exist(mac)) return true;
  if (memcmp(mac, BROADCAST, 6) != 0) {
    // keep the peer table small: a node only talks to its gateway (+ broadcast)
    esp_now_peer_num_t num;
    if (esp_now_get_peer_num(&num) == ESP_OK && num.total_num >= 8) {
      esp_now_peer_info_t p;
      if (esp_now_fetch_peer(true, &p) == ESP_OK) {
        do {
          if (memcmp(p.peer_addr, BROADCAST, 6) != 0) { esp_now_del_peer(p.peer_addr); break; }
        } while (esp_now_fetch_peer(false, &p) == ESP_OK);
      }
    }
  }
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, mac, 6);
  p.channel = 0;  // follow the current channel
  p.ifidx = WIFI_IF_STA;
  p.encrypt = false;
  return esp_now_add_peer(&p) == ESP_OK;
}

bool begin(uint8_t channel) {
  rxq = xQueueCreate(16, sizeof(Rx));
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_ps(WIFI_PS_NONE);
#if EASYIOT_LONG_RANGE
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_LR);
#endif
  esp_wifi_set_max_tx_power(84);
  esp_wifi_get_mac(WIFI_IF_STA, myMac);
  if (esp_now_init() != ESP_OK) return false;
  esp_now_register_recv_cb(onRecv);
  esp_now_register_send_cb(onSent);
  ensurePeer(BROADCAST);
  setChannel(channel);
  return true;
}

void setChannel(uint8_t ch) {
  if (ch < 1 || ch > 13) ch = 1;
  curCh = ch;
  esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
}

uint8_t channel() { return curCh; }
const uint8_t* mac() { return myMac; }

bool send(const uint8_t* dst, const uint8_t* data, size_t len) {
  if (!ensurePeer(dst)) return false;
  return esp_now_send(dst, data, len) == ESP_OK;
}

bool recv(Rx& out) { return xQueueReceive(rxq, &out, 0) == pdTRUE; }
uint32_t txFailTotal() { return failTotal; }
uint32_t txFailConsecutive() { return failConsec; }

}  // namespace radio
