#include "channels.h"

#include <Arduino.h>
#include <DHT20.h>
#include <IRremoteESP8266.h>
#include <IRsend.h>
#include <IRutils.h>
#include <Wire.h>

#include "config.h"
#include "gen/protocol_gen.h"
#include "store.h"

namespace chan {

NodeCfg cfg;

struct Chan {
  uint8_t id = 0, type = 0;
  int8_t pin[3] = {-1, -1, -1};
  // options (only the ones relevant to the type are used)
  int32_t al = 0, def = 0, mx = 0, oo = 0, f = 1000, r = 10, mn = 0, rp = 0;
  int32_t m = 0, pl = 1, db = 50, tg = 0, b = 0, dr = 3000, wt = 1300, n = 16;
  // output state
  float value = 0, lastNonzero = 100, duty = 0;
  uint32_t onSince = 0, offAt = 0;
  // switch_in
  uint8_t rawLevel = 0, stable = 0;
  uint32_t changeMs = 0;
  // sensors
  float m0 = NAN, m1 = NAN;
  uint32_t lastReq = 0;
  bool measuring = false;
  DHT20* dht = nullptr;
  IRsend* ir = nullptr;
};

static Chan chans[EIOT_LIMIT_CHANNELS];
static int nchans = 0;
static Item events[24];
static int nevents = 0;
static bool stateDirty = false;
static uint32_t stateDirtyAt = 0;
static uint32_t identifyUntil = 0;

static const EiotTypeSpec* spec(uint8_t t) {
  for (int i = 0; i < EIOT_NTYPES; i++)
    if (EIOT_TYPES[i].t == t) return &EIOT_TYPES[i];
  return nullptr;
}

static bool inList(const uint8_t* list, size_t n, int v) {
  for (size_t i = 0; i < n; i++)
    if (list[i] == v) return true;
  return false;
}

void reservedPins(uint8_t* out, int& n) {
  n = 0;
  if (STATUS_LED_PIN >= 0) out[n++] = STATUS_LED_PIN;
  if (RESET_BTN_PIN >= 0) out[n++] = RESET_BTN_PIN;
}

static Chan* find(int id) {
  for (int i = 0; i < nchans; i++)
    if (chans[i].id == id) return &chans[i];
  return nullptr;
}

static void pushEvent(uint8_t ch, uint8_t sub, float val, int8_t src) {
  if (nevents < (int)(sizeof(events) / sizeof(events[0]))) events[nevents++] = {ch, sub, val, src};
}

// ------------------------------------------------------------------ validation
uint8_t validate(JsonDocument& doc, uint8_t& ech) {
  ech = 0;
  JsonArray arr = doc["ch"].as<JsonArray>();
  if (doc["ch"].isNull()) return EIOT_CFGE_OK;  // empty config is valid
  if (arr.isNull()) return EIOT_CFGE_DECODE;
  if (arr.size() > EIOT_LIMIT_CHANNELS) return EIOT_CFGE_NO_RESOURCE;
  uint8_t rsv[4];
  int nrsv;
  reservedPins(rsv, nrsv);
  bool used[49] = {false};
  int ledc = 0, ids[EIOT_LIMIT_CHANNELS], nid = 0;
  bool i2cBus[2] = {false, false};
  for (JsonObject c : arr) {
    int id = c["i"] | 0;
    ech = (uint8_t)id;
    if (id < 1 || id > 250) return EIOT_CFGE_BAD_PARAM;
    for (int k = 0; k < nid; k++)
      if (ids[k] == id) return EIOT_CFGE_BAD_PARAM;
    ids[nid++] = id;
    const EiotTypeSpec* s = spec(c["t"] | 0);
    if (!s || s->disabled) return EIOT_CFGE_BAD_TYPE;
    JsonArray pins = c["p"].as<JsonArray>();
    if ((int)pins.size() != s->npins) return EIOT_CFGE_BAD_PARAM;
    for (int k = 0; k < s->npins; k++) {
      int p = pins[k] | -1;
      if (p < 0 || p > 48 || !inList(EIOT_GPIO_ALLOWED, sizeof(EIOT_GPIO_ALLOWED), p) ||
          inList(rsv, nrsv, p))
        return EIOT_CFGE_PIN_FORBIDDEN;
      if (strcmp(s->pinRoles[k], "adc") == 0 && !inList(EIOT_GPIO_ADC1, sizeof(EIOT_GPIO_ADC1), p))
        return EIOT_CFGE_PIN_FORBIDDEN;
      if (used[p]) return EIOT_CFGE_PIN_DUP;
      used[p] = true;
    }
    JsonObject o = c["o"].as<JsonObject>();
    for (int k = 0; k < s->nopts; k++) {
      const EiotOptSpec& os = s->opts[k];
      if (!os.key || o[os.key].isNull()) continue;
      long v = o[os.key].as<long>();
      if (v < os.min || v > os.max) return EIOT_CFGE_BAD_PARAM;
    }
    if (s->t == EIOT_CT_PWM) ledc++;
    if (s->t == EIOT_CT_DHT20) {
      int bus = o["b"] | 0;
      if (bus < 0 || bus > 1 || i2cBus[bus]) return EIOT_CFGE_NO_RESOURCE;
      i2cBus[bus] = true;
    }
  }
  if (ledc > EIOT_LIMIT_LEDC) { ech = 0; return EIOT_CFGE_NO_RESOURCE; }
  ech = 0;
  return EIOT_CFGE_OK;
}

// ------------------------------------------------------------------ outputs
static void writeOutput(Chan& c) {
  if (c.type == EIOT_CT_DIGITAL_OUT) {
    bool on = c.value > 0;
    digitalWrite(c.pin[0], (on ^ (c.al != 0)) ? HIGH : LOW);
  } else if (c.type == EIOT_CT_PWM) {
    if (c.rp <= 0) c.duty = c.value;  // no ramp: apply immediately (ramp handled in loop)
    uint32_t maxd = (1u << c.r) - 1;
    uint32_t d = (uint32_t)(c.duty * maxd / 100.0f + 0.5f);
    if (c.al) d = maxd - d;
    ledcWrite(c.pin[0], d);
  }
}

static void setOutput(Chan& c, float v, int8_t src) {
  if (c.type == EIOT_CT_PWM && v > 0 && v < c.mn) v = (float)c.mn;
  if (v == c.value) return;
  bool wasOn = c.value > 0;
  c.value = v;
  if (v > 0) {
    c.lastNonzero = v;
    if (!wasOn) c.onSince = millis();
  } else {
    c.onSince = 0;
    c.offAt = 0;
  }
  writeOutput(c);
  stateDirty = true;
  stateDirtyAt = millis();
  if (src >= 0) pushEvent(c.id, 0, v, src);
}

static float onValue(const Chan& c) { return c.type == EIOT_CT_DIGITAL_OUT ? 1.0f : c.lastNonzero; }

static void toggle(Chan& c, int8_t src) { setOutput(c, c.value > 0 ? 0 : onValue(c), src); }

// ------------------------------------------------------------------ apply
static int32_t opt(JsonObject o, const char* key, int32_t def) { return o[key].isNull() ? def : o[key].as<long>(); }

void apply(JsonDocument& doc) {
  cfg.cv = doc["cv"].as<uint32_t>();
  cfg.rep = max(1, (int)(doc["rep"] | 1));
  cfg.se = max(1, (int)(doc["se"] | 10));
  cfg.df = max(1, (int)(doc["df"] | 20));
  cfg.fo = doc["fo"] | 300;
  // restore table for def=2 / def=101: pairs (id u8, value float)
  uint8_t last[EIOT_LIMIT_CHANNELS * 5];
  size_t nlast = store::loadLastState(last, sizeof(last));
  auto lastOf = [&](uint8_t id) -> float {
    for (size_t i = 0; i + 5 <= nlast; i += 5)
      if (last[i] == id) { float v; memcpy(&v, last + i + 1, 4); return v; }
    return 0;
  };
  bool wireUsed[2] = {false, false};
  nchans = 0;
  for (JsonObject c : doc["ch"].as<JsonArray>()) {
    if (nchans >= EIOT_LIMIT_CHANNELS) break;
    Chan& ch = chans[nchans] = Chan();
    ch.id = c["i"];
    ch.type = c["t"];
    JsonArray p = c["p"].as<JsonArray>();
    for (size_t k = 0; k < p.size() && k < 3; k++) ch.pin[k] = p[k];
    JsonObject o = c["o"].as<JsonObject>();
    ch.al = opt(o, "al", ch.type == EIOT_CT_SWITCH_IN ? 1 : 0);
    ch.def = opt(o, "def", 0);
    ch.mx = opt(o, "mx", 0);
    ch.oo = opt(o, "oo", 0);
    ch.f = opt(o, "f", 1000);
    ch.r = opt(o, "r", 10);
    ch.mn = opt(o, "mn", 0);
    ch.rp = opt(o, "rp", 0);
    ch.m = opt(o, "m", 0);
    ch.pl = opt(o, "pl", 1);
    ch.db = opt(o, "db", 50);
    ch.tg = opt(o, "tg", 0);
    ch.b = opt(o, "b", 0);
    ch.dr = opt(o, "dr", 3000);
    ch.wt = opt(o, "wt", 1300);
    ch.n = opt(o, "n", 16);
    switch (ch.type) {
      case EIOT_CT_DIGITAL_OUT: {
        pinMode(ch.pin[0], OUTPUT);
        float v = ch.def == 2 ? (lastOf(ch.id) > 0 ? 1 : 0) : (float)ch.def;
        writeOutput(ch);  // drive the "off" level first
        if (v > 0) setOutput(ch, 1, EIOT_SRC_BOOT_RESTORE);
        break;
      }
      case EIOT_CT_PWM: {
        ledcAttach(ch.pin[0], ch.f, ch.r);
        writeOutput(ch);
        float v = ch.def == 101 ? lastOf(ch.id) : (float)ch.def;
        if (v > 0) setOutput(ch, v, EIOT_SRC_BOOT_RESTORE);
        break;
      }
      case EIOT_CT_SWITCH_IN: {
        pinMode(ch.pin[0], ch.pl == 1 ? INPUT_PULLUP : ch.pl == 2 ? INPUT_PULLDOWN : INPUT);
        delay(2);
        ch.rawLevel = ch.stable = digitalRead(ch.pin[0]);
        break;
      }
      case EIOT_CT_DHT20: {
        TwoWire* w = ch.b ? &Wire1 : &Wire;
        if (!wireUsed[ch.b ? 1 : 0]) { w->begin(ch.pin[0], ch.pin[1], 100000); wireUsed[ch.b ? 1 : 0] = true; }
        ch.dht = new DHT20(w);
        ch.dht->begin();
        break;
      }
      case EIOT_CT_SOIL_CAP:
        analogReadResolution(12);
        pinMode(ch.pin[0], INPUT);
        break;
      case EIOT_CT_IR_TX:
        ch.ir = new IRsend(ch.pin[0]);
        ch.ir->begin();
        break;
      default:
        break;
    }
    nchans++;
  }
}

// ------------------------------------------------------------------ loop
static void readSoil(Chan& c) {
  uint32_t sum = 0;
  int n = c.n > 0 ? c.n : 1;
  for (int i = 0; i < n; i++) sum += analogRead(c.pin[0]);
  float raw = (float)sum / n;
  c.m1 = roundf(raw);
  float pct = c.dr != c.wt ? (c.dr - raw) * 100.0f / (c.dr - c.wt) : 0;
  c.m0 = roundf(constrain(pct, 0.0f, 100.0f) * 10) / 10;
}

void loop(uint32_t now) {
  static uint32_t lastTick = 0;
  uint32_t dt = now - lastTick;
  lastTick = now;
  for (int i = 0; i < nchans; i++) {
    Chan& c = chans[i];
    switch (c.type) {
      case EIOT_CT_DIGITAL_OUT:
      case EIOT_CT_PWM:
        if (c.value > 0 && c.mx > 0 && c.onSince && now - c.onSince >= (uint32_t)c.mx * 1000u)
          setOutput(c, 0, EIOT_SRC_MAX_ON);
        else if (c.value > 0 && c.offAt && (int32_t)(now - c.offAt) >= 0)
          setOutput(c, 0, EIOT_SRC_ON_FOR_DONE);
        if (c.type == EIOT_CT_PWM && c.rp > 0 && c.duty != c.value) {
          float step = 100.0f * dt / c.rp;
          if (fabsf(c.value - c.duty) <= step) c.duty = c.value;
          else c.duty += c.value > c.duty ? step : -step;
          writeOutput(c);
        }
        break;
      case EIOT_CT_SWITCH_IN: {
        uint8_t raw = digitalRead(c.pin[0]);
        if (raw != c.rawLevel) { c.rawLevel = raw; c.changeMs = now; }
        if (raw != c.stable && now - c.changeMs >= (uint32_t)c.db) {
          c.stable = raw;
          bool active = (raw == (c.al ? LOW : HIGH));
          pushEvent(c.id, 0, active ? 1 : 0, EIOT_SRC_MANUAL);
          Chan* t = c.tg ? find(c.tg) : nullptr;
          if (t && (c.m == 1 || active)) toggle(*t, EIOT_SRC_MANUAL);  // m=0 push: on press; m=1 rocker: any change
        }
        break;
      }
      case EIOT_CT_DHT20: {
        uint32_t period = max<uint32_t>(cfg.rep * 1000u, 1000u);
        if (!c.measuring && now - c.lastReq >= period) {
          c.dht->requestData();
          c.lastReq = now;
          c.measuring = true;
        } else if (c.measuring && now - c.lastReq >= 100) {
          c.measuring = false;
          if (c.dht->readData() > 0 && c.dht->convert() == DHT20_OK) {
            c.m0 = roundf(c.dht->getTemperature() * 100) / 100;
            c.m1 = roundf(c.dht->getHumidity() * 10) / 10;
          } else {
            c.m0 = c.m1 = NAN;  // reported as nil
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

void persistLoop(uint32_t now) {
  if (!stateDirty || now - stateDirtyAt < 5000) return;  // debounce flash writes (spec §8.6)
  stateDirty = false;
  uint8_t buf[EIOT_LIMIT_CHANNELS * 5];
  size_t n = 0;
  for (int i = 0; i < nchans; i++) {
    Chan& c = chans[i];
    if (c.type != EIOT_CT_DIGITAL_OUT && c.type != EIOT_CT_PWM) continue;
    if (!((c.type == EIOT_CT_DIGITAL_OUT && c.def == 2) || (c.type == EIOT_CT_PWM && c.def == 101))) continue;
    buf[n] = c.id;
    memcpy(buf + n + 1, &c.value, 4);
    n += 5;
  }
  if (n) store::saveLastState(buf, n);
}

// ------------------------------------------------------------------ sampling
int collectSamples(Item* out, int cap) {
  int k = 0;
  for (int i = 0; i < nchans && k < cap; i++) {
    Chan& c = chans[i];
    switch (c.type) {
      case EIOT_CT_DIGITAL_OUT:
      case EIOT_CT_PWM:
        out[k++] = {c.id, 0, c.value, -1};
        break;
      case EIOT_CT_SWITCH_IN:
        out[k++] = {c.id, 0, (float)(c.stable == (c.al ? LOW : HIGH) ? 1 : 0), -1};
        break;
      case EIOT_CT_DHT20:
        out[k++] = {c.id, 0, c.m0, -1};
        if (k < cap) out[k++] = {c.id, 1, c.m1, -1};
        break;
      case EIOT_CT_SOIL_CAP:
        readSoil(c);
        out[k++] = {c.id, 0, c.m0, -1};
        if (k < cap) out[k++] = {c.id, 1, c.m1, -1};
        break;
      default:
        break;
    }
  }
  return k;
}

int drainEvents(Item* out, int cap) {
  int k = min(nevents, cap);
  memcpy(out, events, k * sizeof(Item));
  memmove(events, events + k, (nevents - k) * sizeof(Item));
  nevents -= k;
  return k;
}

// ------------------------------------------------------------------ commands
void exec(JsonArrayConst op, MpWriter& w) {
  int id = op[0] | 0;
  int code = op[1] | -1;
  w.arr(3);
  w.uint(id);
  Chan* c = find(id);
  if (!c) { w.uint(EIOT_RC_NO_CHANNEL); w.nil(); return; }
  if (c->type == EIOT_CT_DIGITAL_OUT || c->type == EIOT_CT_PWM) {
    float v = op[2] | 0.0f;
    if (code == EIOT_OP_SET) {
      bool okRange = c->type == EIOT_CT_DIGITAL_OUT ? (v == 0 || v == 1) : (v >= 0 && v <= 100);
      if (!okRange) { w.uint(EIOT_RC_OUT_OF_RANGE); w.num(c->value); return; }
      setOutput(*c, v, -1);
      c->offAt = 0;
    } else if (code == EIOT_OP_TOGGLE) {
      toggle(*c, -1);
    } else if (code == EIOT_OP_ON_FOR) {
      if (v < 1 || v > 86400) { w.uint(EIOT_RC_OUT_OF_RANGE); w.num(c->value); return; }
      setOutput(*c, onValue(*c), -1);
      c->offAt = millis() + (uint32_t)(v * 1000);
      if (!c->offAt) c->offAt = 1;
    } else {
      w.uint(EIOT_RC_BAD_OP); w.num(c->value); return;
    }
    w.uint(EIOT_RC_OK);
    w.num(c->value);
    return;
  }
  if (c->type == EIOT_CT_IR_TX && code == EIOT_OP_IR_SEND) {
    JsonArrayConst a = op[2].as<JsonArrayConst>();
    const char* proto = a[0] | "";
    uint64_t data = a[1].as<uint64_t>();
    uint16_t bits = a[2] | 0;
    uint16_t rep = a[3] | 0;
    decode_type_t t = strToDecodeType(proto);
    if (t == decode_type_t::UNKNOWN || !c->ir->send(t, data, bits, rep)) {
      w.uint(EIOT_RC_OUT_OF_RANGE); w.nil(); return;
    }
    w.uint(EIOT_RC_OK);
    w.nil();
    return;
  }
  if (code == EIOT_OP_READ_NOW) {
    w.uint(EIOT_RC_OK);
    if (c->type == EIOT_CT_SOIL_CAP) { readSoil(*c); w.num(c->m0); }
    else if (c->type == EIOT_CT_DHT20) w.num(c->m0);
    else if (c->type == EIOT_CT_SWITCH_IN) w.uint(c->stable == (c->al ? LOW : HIGH) ? 1 : 0);
    else w.nil();
    return;
  }
  w.uint(EIOT_RC_BAD_OP);
  w.nil();
}

void failsafeOffline() {
  for (int i = 0; i < nchans; i++) {
    Chan& c = chans[i];
    if ((c.type == EIOT_CT_DIGITAL_OUT || c.type == EIOT_CT_PWM) && c.oo && c.value > 0)
      setOutput(c, 0, EIOT_SRC_FAILSAFE_OFFLINE);
  }
}

}  // namespace chan
