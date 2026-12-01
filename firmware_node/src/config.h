// Build-time options for the node firmware. Override in platformio.ini build_flags.
#pragma once

#define FW_VERSION 0x000101  // 0.1.1 (fix: uint32 fields such as CFG crc parsed as int)  (major<<16 | minor<<8 | patch)
#define HW_NAME "esp32s3-n16r8"

#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN -1  // -1 = no status LED
#endif
#ifndef STATUS_LED_TYPE
#define STATUS_LED_TYPE 0  // 0 = plain LED (active high), 1 = WS2812
#endif
#ifndef RESET_BTN_PIN
#define RESET_BTN_PIN 0  // hold 10 s => factory reset. -1 = none
#endif
#ifndef EASYIOT_LONG_RANGE
#define EASYIOT_LONG_RANGE 0
#endif
#ifndef RECBUF_BYTES
#define RECBUF_BYTES (4u * 1024u * 1024u)
#endif

// Protocol timings (spec §6.7)
#define DWELL_MS 300            // channel hop dwell (pairing / searching)
#define DATA_ACK_TIMEOUT_MS 150
#define ACK_MISS_OFFLINE 5      // consecutive DATA frames without ACK => OFFLINE
#define HELLO_TIMEOUT_MS 500
#define HELLO_BACKOFF_MAX_MS 30000
#define SEARCH_AFTER_MS (10UL * 60UL * 1000UL)
#define FACTORY_RESET_HOLD_MS 10000
// max items per record: 15 items x <=10 bytes + 3 <= REC_DATA_MAX (160), and one full record
// + DATA header (~45 B) + record header (12 B) still fits EIOT_MAX_BODY (222).
#define ITEMS_PER_RECORD 15
