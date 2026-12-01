# EASYIoT — Hướng dẫn cho dev / AI agent

Tài liệu này mô tả **những gì đã được code** (2026-12-01): cấu trúc, luồng dữ liệu, cách test, cách mở rộng, và những việc còn dở hoặc chưa kiểm chứng. Đặc tả gốc là [../spec.md](../spec.md); quy tắc làm việc là [../CLAUDE.md](../CLAUDE.md). Chỗ nào code khác spec đều được liệt kê ở §8.

---

## 1. Bản đồ repo

```
protocol/                       NGUỒN SỰ THẬT dùng chung C + Python
  messages.json                 mã message ESP-NOW + serial, flags, mã lỗi config, kind của record
  channel_types.json            loại channel: chân, option (min/max/default), metric, op, kind
  gpio_rules.json               chân cấm/được dùng/ADC1 của ESP32-S3 N16R8, giới hạn tài nguyên

firmware_bridge/                PlatformIO, Arduino core 3.3.x (platform espressif32@8.0.0)
  boards/easyiot_s3_n16r8.json  board custom cho chip trần N16R8 (16MB QIO, 8MB OPI PSRAM, USB CDC)
  src/main.cpp                  toàn bộ bridge: serial COBS ⇄ ESP-NOW, LRU peer, NVS kênh
  src/cobs.h                    COBS + CRC16 (khớp gateway/easyiot/bridge/cobs.py)

firmware_node/                  PlatformIO, một firmware cho mọi node
  scripts/gen_headers.py        pre-build: protocol/*.json -> src/gen/protocol_gen.h (không sửa tay)
  src/main.cpp                  setup/loop, console USB, nút reset, watchdog
  src/link.{h,cpp}              máy trạng thái giao thức + uplink store-and-forward + xử lý lệnh
  src/channels.{h,cpp}          channel runtime: validate config, IO, cảm biến, lệnh, failsafe
  src/recbuf.{h,cpp}            ring buffer PSRAM, slot cố định 172 B (~24k bản ghi ≈ 6.6 h ở 1 Hz)
  src/crypto.{h,cpp}            X25519 + HKDF + AES-GCM (mbedtls), CRC32
  src/radio.{h,cpp}             ESP-NOW thấp tầng, queue RX
  src/store.{h,cpp}             NVS namespace "easyiot"
  src/mp.h                      bộ ghi MessagePack tối giản (gửi đi); nhận dùng ArduinoJson

gateway/                        Python ≥ 3.11 (Pi: 3.13), package `easyiot`
  easyiot/__main__.py           CLI: run [--sim N] | create-admin | ports
  easyiot/gateway.py            lớp Gateway: ghép mọi thành phần; cấu hình demo cho node ảo
  easyiot/config.py             gateway.toml -> dataclass Config
  easyiot/defs.py               nạp protocol/*.json
  easyiot/bridge/               base.py (interface BridgeLink), serial_link.py (thật), fake.py (FakeAir/FakeBridge), cobs.py
  easyiot/radio/                frame.py (header, AES-GCM, msgpack), crypto.py (X25519/HKDF, MAC)
  easyiot/nodes/manager.py      NodeManager: pairing, phiên, DATA/ACK, khoảng trống, lệnh, config sync, liveness
  easyiot/nodes/session.py      NodeSession, IntervalSet (tập rid đã nhận)
  easyiot/channels/model.py     validate config, blob, lưu channel/entity/metric
  easyiot/core/                 bus.py (EventBus), state.py (StateCache), entities.py (EntityRegistry), control.py (ControlService)
  easyiot/storage/              db.py (schema), writer.py (luồng ghi duy nhất), jobs.py (rollup/archive/cleanup/backup), archive.py (subprocess xuất Parquet)
  easyiot/api/                  app.py (FastAPI REST+WS+static), auth.py (scrypt + cookie ký HMAC)
  easyiot/web/                  index.html, app.js, style.css — JS thuần, không build, không CDN
  easyiot/llm.py                tool declarations / context / execute cho LLM (spec §13.1)
  easyiot/uplink/mqtt.py        MQTT uplink lên CoreIOT/ThingsBoard (Gateway API), RPC từ dashboard
  easyiot/assistant/            Violet: gemini.py (Interactions API client), violet.py (hội thoại, tools, TTS)
  easyiot/tlscert.py            chứng chỉ HTTPS tự ký (mic trên trình duyệt cần HTTPS)
  easyiot/sim/node.py           VirtualNode: cài đặt phía node bằng Python (tham chiếu chạy được)
  tests/                        pytest: codec, validate channel, end-to-end với simulator
  deploy/                       install.sh, easyiotd.service, easyiot-sim.service, 99-easyiot.rules, kiosk.sh, gateway.toml.example
```

## 2. Luồng dữ liệu (đọc kèm spec §6)

**Node → gateway (dữ liệu):**
`chan::collectSamples` / sự kiện → `nlink::pushItems` → `recbuf.push` (PSRAM) → `nlink::sendData` (bản ghi mới nhất trước, bù tồn đọng sau) → ESP-NOW → bridge → USB → `SerialBridge._on_frame` → `NodeManager._on_rx` (giải mã, chống replay) → `_on_data`:
1. Loại trùng bằng `IntervalSet` theo `(epoch node, rid)`. Tính `ts = lúc nhận − age`.
2. `TelemetryStore.add_samples` (đưa vào hàng đợi ghi), **rồi mới** gửi `DATA_ACK`.
3. `StateCache.update`, publish `state.changed` → WebSocket → UI.
4. Khi `bl == 0` mà vẫn còn lỗ trong rid thì ghi `data_gaps`.

**UI → node (lệnh):** `POST /api/entities/{id}/command` → `ControlService.execute` (validate, ghi `commands`) → `NodeManager.command` (CMD, chờ CMD_RESULT 300 ms × 3) → node `chan::exec` → `CMD_RESULT` → state, event (kèm `source`) → trả kết quả cho UI.

**Config:** UI `PUT /api/nodes/{id}/config` → `channels.model.save_node_config` (validate, upsert channel/entity/metric, tăng `cfg_ver`) → `NodeManager.sync_config` (CFG_BEGIN/CHUNK/COMMIT) → node validate, lưu NVS, flush bộ đệm, reboot → `HELLO cv=...` → `cfg_status=synced`.

**Pairing:** UI `POST /api/pairing` (ghi `pairing_pending`) → node phát `ANNOUNCE` → `_on_announce` thấy MAC đang chờ → `PAIR_OFFER` (pub X25519 của gateway) → node gửi `PAIR_CONFIRM` (đã mã hoá) → `_on_pair_confirm` (tạo node, metric hệ thống) → `PAIR_DONE` → node gửi `HELLO`.

## 3. Bất biến quan trọng (đừng phá)

- **Không có trạng thái lạc quan:** `StateCache` chỉ cập nhật từ `DATA` / `CMD_RESULT`. UI hiện "đang gửi…" khi chờ.
- **ACK sau khi dữ liệu vào hàng đợi ghi**, không ACK trước. Không xoá dữ liệu nóng nếu giờ đó chưa archive (`archive_log.ok=1`).
- **Không tái sử dụng nonce:** node tăng `tx_ep` mỗi lần boot; gateway tăng `gw_tx_epoch` mỗi lần khởi động và mỗi `HELLO`. Sau boot, node chỉ chấp nhận epoch **lớn hơn hẳn** epoch đã lưu.
- **`metric_id` không bao giờ dùng lại.** Đổi chân thì giữ metric; đổi loại channel thì tạo metric mới (`ensure_metric`).
- **Một luồng ghi** cho `telemetry.db` (`TelemetryStore`). Job bảo trì chạy qua `store.submit(fn)`.
- **Bridge câm**: không đưa logic vào `firmware_bridge`.
- **Node: một vòng lặp duy nhất.** Callback ESP-NOW chỉ đẩy vào queue, không có task FreeRTOS khác truy cập state, nên không cần mutex.

## 4. Chạy và test

```bash
cd gateway
python -m venv .venv && .venv/Scripts/activate        # Linux: . .venv/bin/activate
pip install -e ".[dev,archive]"
pytest -q                                              # ~30 test, khoảng 25 s
ruff check .
python -m easyiot run --sim 3 --port 8090 --data-dir ./data-sim   # UI + 3 node ảo
```
- `tests/test_system.py` chạy toàn hệ thống trên `FakeAir`: pair → config → lệnh → công tắc tay → mất 25% gói → rút bridge 7 s → kiểm tra **mọi rid có trong DB đúng một lần** và không có gap. Cũng có test chống replay và test khởi động lại gateway.
- Firmware: `cd firmware_node && pio run`, `cd firmware_bridge && pio run`. Chưa có unit test chạy native cho C (xem §7).
- Trên Pi: code nằm ở `/opt/easyiot/src`, venv ở `/opt/easyiot/venv`. Sau khi sửa code: chạy lại `sudo bash gateway/deploy/install.sh` từ bản repo mới (dùng rsync, idempotent).

## 5. Công thức mở rộng

### 5.1 Thêm loại channel mới (ví dụ `relay_ac`, `ir_rx`, `rs485_bus`)
1. `protocol/channel_types.json`: thêm type với `t` mới, `pins`, `options`, `metrics`, `ops`, `kinds`.
2. Gateway:
   - `core/entities.py` `ACTIONS_BY_TYPE`: action cho type mới.
   - `core/control.py` `_build_op`: ánh xạ action thành op (nếu có action mới).
   - `channels/model.py` `validate`: ràng buộc đặc thù (nếu có).
   - `sim/node.py`: mô phỏng type đó.
   - `web/app.js`: hàm `entityRow` (hiển thị và điều khiển).
3. Firmware node `channels.cpp`: `apply` (khởi tạo phần cứng), `loop`, `collectSamples`, `exec`, `validate` (tài nguyên). Header tự sinh lại khi build.
4. Viết test (validate + end-to-end trên simulator). Cập nhật bảng §7.2 trong spec.

### 5.2 Đổi giao thức
Cập nhật **cùng lúc**: `protocol/messages.json` → `radio/frame.py` / `nodes/manager.py` → `sim/node.py` → `firmware_node/src/link.cpp` → spec §6. Thay đổi phá tương thích thì tăng `proto_ver`.

### 5.3 Trợ lý Violet (Gemini), spec §13.1 (đã làm)
- `easyiot/assistant/gemini.py`: client tối giản cho **Gemini Interactions API** (`POST /v1beta/interactions`, header `x-goog-api-key`), kèm hàm đọc text, function call và audio. Docstring ghi lại các dạng JSON đã đối chiếu với tài liệu ngày 2026-12-01. Parse phòng thủ vì API còn mới. (`generateContent` vẫn chạy nhưng tài liệu coi là legacy.)
- `easyiot/assistant/violet.py` (`Violet`), mỗi lượt gồm:
  1. Nhận audio WAV 16 kHz (trình duyệt tự ghi PCM rồi đóng WAV) hoặc text.
  2. Gọi model hội thoại với `system_instruction` (persona + danh sách thiết bị + trạng thái hiện tại) và tools (`control_device`, `get_state` từ `llm.py`, thêm tham số `confirmed`).
  3. Chạy function call qua `ControlService(source="voice")`, gửi `function_result` với `previous_interaction_id`, lặp tối đa 5 vòng.
  4. Gọi model TTS (`response_format: audio`, `speech_config: [{voice}]`) và trả base64 WAV.
  - **Trí nhớ hội thoại**: mỗi session trình duyệt giữ `last_interaction` để nối chuỗi `previous_interaction_id` (gói miễn phí Google giữ 1 ngày; chuỗi hết hạn thì tự bắt đầu lại). Session nhàn rỗi quá 15 phút thì mở hội thoại mới.
  - **An toàn**: entity `confirm_required` chỉ được điều khiển khi session đã có pending cho entity đó, tức là người dùng đã thực sự được hỏi. Model tự đặt `confirmed=true` từ đầu sẽ bị bỏ qua. UI có nút Xác nhận/Huỷ (`POST /api/assistant/confirm`).
- **HTTPS**: `easyiot/tlscert.py` sinh chứng chỉ tự ký (EC P-256, SAN gồm localhost, hostname và mọi IP LAN), lưu ở `data_dir/tls/`, tự sinh lại khi IP đổi. `__main__` chạy thêm một uvicorn server ở `https_port` (mặc định 8443). Lý do: mic (`getUserMedia`) chỉ dùng được trên secure context.
- **Cấu hình**: settings key `assistant` trong `config.db`, gồm key, model, tts_model, voice, tts_enabled, thinking_level. API `GET/PUT /api/assistant/config` (key được che), `POST /api/assistant/turn`.
- **UI**: tab `#/violet` trong `web/app.js` (ghi âm bằng `ScriptProcessor`, mở khoá audio iOS bằng một đoạn im lặng khi người dùng bấm lần đầu). Cài đặt nằm ở trang Hệ thống.
- **Test**: `tests/test_violet.py` giả lập Gemini bằng `httpx.MockTransport` theo kịch bản (gọi hàm, xác nhận bằng nút và bằng giọng, quá tải chuyển model dự phòng, 403 không có gói miễn phí, lỗi 404, thiếu key).
- **Đã thử với Gemini thật (2026-12-01, trên Pi):** Interactions API nhận đúng request, model trả lời text, TTS trả WAV. `gemini-3.8-flash` lúc đó trả 503 (quá tải) nên đã tự chuyển sang `fallback_model` = `gemini-3.5-flash-lite` (khoảng 6 s cho cả lượt, tính cả TTS). Chưa kiểm chứng với API thật: function calling (điều khiển thiết bị) và audio đầu vào từ mic.
- **Tối ưu độ trễ** (đo trên Pi, 2026-12-01: từ ~25 s còn ~3,6–4 s tới lúc hiện chữ):
  - Model chính mặc định `gemini-3.5-flash-lite` (nhanh nhất), dự phòng `gemini-3.8-flash`. Model trả 429/500/503 bị **bỏ qua `MODEL_COOLDOWN_S` (300 s)**, không thử lại trong lúc người dùng chờ. Lỗi mạng (đứt kết nối) thử lại một lần trên cùng model.
  - **Đường nhanh**: lượt chỉ gồm `control_device` và đều thành công thì trả lời bằng câu soạn sẵn (`local_reply`). Lượt gọi `function_result` chạy nền (`Session.followup`); lượt sau chờ nó tối đa 10 s để giữ chuỗi hội thoại, lỗi thì bắt đầu chuỗi mới.
  - Trạng thái hiện tại nằm sẵn trong `system_instruction`, nên phần lớn câu hỏi trạng thái chỉ cần 1 lượt gọi.
  - **Chữ trước, giọng sau**: `/api/assistant/turn` không còn chờ TTS; trình duyệt gọi `/api/assistant/speak` sau khi hiện chữ. TTS mất khoảng 4–6 s.
  - Giữ một `httpx.AsyncClient` (keep-alive) cho mọi lượt gọi Gemini.
- **TTS gói miễn phí hay bị 429** (giới hạn chặt). Khi đó UI dùng `speechSynthesis` của trình duyệt (`vi-VN`) làm phương án cuối.
- Lỗi 403 "free tier is not available for this project" nghĩa là project của key cần bật billing, không phải key sai.
- Các API `GET /api/llm/tools|context`, `POST /api/llm/execute` vẫn giữ cho một dịch vụ voice riêng sau này (ví dụ khi Pi có mic và loa).

### 5.4 MQTT uplink lên CoreIOT (đã làm), spec §13.2
`easyiot/uplink/mqtt.py` (`MqttUplink`) chạy **trong** `easyiotd` (không tách tiến trình riêng như spec ban đầu, vì token cấu hình trên trang gateway và cần truy cập thẳng EventBus/StateCache). Dùng paho-mqtt 2.x với luồng mạng riêng (`loop_start`); callback được chuyển về event loop bằng `call_soon_threadsafe`.
- **ThingsBoard Gateway API**: một token cho device gateway. Mỗi node là một device con mang tên node (trùng tên thì thêm hậu tố MAC). Topic: `v1/gateway/connect|disconnect|attributes|telemetry|rpc`, cộng `v1/devices/me/telemetry` cho số liệu của chính gateway (`nodes_total`, `nodes_online`).
- **Key** = `entity_key + "_" + metric`, với `entity_key` là phần sau dấu chấm của `entity_id`.
- **Chính sách:** metric kind `state` gửi ngay qua `state.changed`. Các metric còn lại gửi mỗi `interval_s`, chỉ gửi giá trị **mới** kể từ lần trước, bỏ qua node offline. Không gửi bù, không TLS (theo quyết định của chủ dự án).
- **RPC**: `getState/setState/getValue/setLevel/onFor/press<KEY>` và `control`. Tất cả đi qua `ControlService.execute(source="mqtt")`; phản hồi gửi sau CMD_RESULT. Lỗi trả về dạng `{"error": ...}`.
- **Cấu hình** lưu ở `config.db`, key settings `uplink_mqtt` (token lưu dạng rõ trong DB, API chỉ trả về dạng che `***1234`). API: `GET/PUT /api/uplink`.
- **Test:** `tests/test_uplink.py` dùng `FakeClient` thay paho. **Chưa thử với CoreIOT thật** (cần token của chủ dự án).
- Muốn thêm nền tảng khác thì viết một class uplink mới theo cùng mẫu (nghe EventBus, điều khiển qua ControlService).

## 6. Bảng API (tiền tố `/api`)

| Method | Path | Ghi chú |
|---|---|---|
| GET | `/auth/status`; POST `/auth/setup` `/auth/login` `/auth/logout` | cookie `easyiot_session`; localhost được tin cậy |
| GET | `/overview` | node + entity + giá trị hiện tại (UI dùng) |
| GET | `/meta` | gpio rules + channel types (dựng form) |
| GET/PATCH/DELETE | `/nodes`, `/nodes/{id}` | DELETE = unpair |
| POST | `/nodes/{id}/actions/{identify,reboot,poll,sync_config}` | |
| GET/PUT | `/nodes/{id}/config` | PUT trả 422 kèm `errors[]` khi sai |
| GET/POST/DELETE | `/pairing`, `/pairing/{mac}` | GET gồm `pending` + `seen` |
| GET | `/entities`, `/entities/{id}` | |
| POST | `/entities/{id}/command` | `{action, params, confirmed}` → `CommandOutcome` |
| GET/PUT | `/entities/{id}/ir-buttons` | |
| GET | `/metrics`, `/history?metric=&frm=&to=&agg=auto|raw|1m|1h`, `/gaps`, `/events`, `/export/csv` | |
| GET/PUT | `/system`, `/system/bridges/{id}` | PUT đổi kênh RF (báo node trước bằng CH_SWITCH) |
| GET/PUT | `/uplink` | cấu hình + trạng thái MQTT uplink, bảng key/RPC; PUT với token rỗng = giữ token cũ |
| GET/PUT | `/assistant/config` | cài đặt Violet (API key được che; PUT key rỗng = giữ key cũ) |
| POST | `/assistant/turn` | `{session, text?, audio_b64?, mime}` → `{ok, session, reply, actions[], pending[], audio?(b64 WAV), tts_error?}` |
| POST | `/assistant/confirm` | `{session, pending_id, accept}` |
| GET/POST | `/llm/tools`, `/llm/context`, `/llm/execute` | |
| WS | `/ws` | luồng sự kiện EventBus (JSON) |

## 7. Việc còn dở / chưa kiểm chứng (ưu tiên từ trên xuống)

1. **Phần cứng đã thử tới bước pair + dữ liệu** (HIL bước 1–3): bridge (MAC 10:20:BA:06:17:90) trên Pi, một node (MAC 80:B5:4E:DF:FB:9C, chip ESP32-S3 QFN56 rev0.2, flash 16 MB, PSRAM 8 MB). Đã xác nhận: serial COBS/CRC, ESP-NOW, pair X25519 mbedtls ⇄ Python, AES-GCM, DATA/ACK 1 s. **Chưa thử:** channel thật (output, công tắc, DHT20, ẩm đất, IR), CMD, CFG, failsafe, mất sóng thật, tầm 100 m (HIL bước 4 trở đi).
   - Bài học: node chưa có channel thì bản ghi mẫu rỗng, dễ bị coi là stale. Đã sửa: khi không có channel, node gửi metric hệ thống mỗi chu kỳ.
   - Bài học: trên Windows, mở cổng serial hoặc reset bằng RTS có thể đưa ESP32-S3 (USB-Serial/JTAG) vào bootloader. Board JSON đặt `upload.after_reset = watchdog-reset`; khi mở monitor đặt DTR=RTS=0 trước khi mở cổng.
   - **Bug firmware 0.1.0 (đã sửa ở 0.1.1)**: ArduinoJson `v | 0` ép về `int` có dấu và trả 0 khi giá trị > INT32_MAX. Vì vậy `CFG_BEGIN.crc` (CRC32 thường ≥ 2³¹) đọc thành 0, khoảng 50% lần đổi config bị node từ chối "CRC". Firmware 0.1.1 dùng `as<uint32_t>()` cho mọi trường u32. Gateway có lớp tương thích (`channels/model.build_blob` thêm key `_` để CRC < 2³¹) cho các node còn chạy 0.1.0. **Quy tắc: không dùng `| 0` cho trường có thể vượt INT32_MAX.**
   - Bridge giữ các frame nhận được trong bộ đệm USB khi gateway khởi động lại, rồi đẩy lên cùng lúc (ví dụ nhiều HELLO). `_sync_config_once` bỏ qua nếu node đã báo đúng `cfg_ver`, nên không làm node khởi động lại thừa.
   - Đã kiểm chứng trên phần cứng (2026-12-01): bật/tắt từ UI (22–89 ms), từ dashboard CoreIOT qua MQTT RPC, và từ Violet (Gemini gọi hàm thật). Config sync tới node thật chạy được. Rủi ro lớn nhất là **tương thích X25519 giữa mbedtls và Python** (thứ tự byte little-endian theo RFC 7748, mình đã viết đúng theo hiểu biết về mbedtls 3.x nhưng chưa test). Nếu pair lỗi ở bước `PAIR_CONFIRM failed authentication` thì kiểm tra chỗ này trước. Làm theo [hil-checklist.md](hil-checklist.md).
2. **Unit test cho C chưa có** (COBS, mp.h, recbuf). Nên thêm `pio test -e native` với vector sinh từ Python.
3. **DHT20**: chu kỳ đo tối thiểu chưa đối chiếu datasheet; firmware đọc không đồng bộ mỗi `max(rep, 1 s)`.
4. **IR**: dùng IRremoteESP8266 master (commit `1e2f0f3`) vì bản 2.8.6 không build với core 3.x. Chưa thử phát thật. Chưa có preset mã IR (cố ý: không bịa mã).
5. **Nhiều bridge**: code đã hỗ trợ danh sách bridge, nhưng việc pair node vào bridge ít tải nhất chưa làm (hiện node gắn với bridge nghe được ANNOUNCE đầu tiên).
6. **Chống replay chiều node → gateway sau khi gateway crash**: rủi ro còn lại tối đa khoảng 60 giây telemetry (đã ghi trong spec §6.3).
7. **Export CSV** chỉ đọc dữ liệu nóng (48 h). Dữ liệu cũ hơn đọc từ Parquet.
8. RS485/Modbus (M8), OTA, automation, voice: chưa làm theo phạm vi. MQTT uplink đã làm nhưng chưa thử với CoreIOT thật.
9. `save_node_config` gồm nhiều lệnh SQL commit riêng lẻ (không bọc trong một transaction).
10. Khi dừng service, log có một traceback `CancelledError` (vô hại, do thứ tự huỷ task lúc shutdown). Nên dọn lại.
11. Với `port = "auto"`, gateway thử **mọi** ESP32-S3 USB (VID 303a/PID 1001). Thiết bị không trả lời giao thức bridge sẽ được thử lại thưa dần (tối đa mỗi 30 s). Nếu cắm thêm ESP32-S3 khác vào Pi thì nên pin cổng trong `gateway.toml` (`/dev/easyiot-bridge-<MAC>`).

### Nạp firmware từ xa qua Pi (đã làm cho bridge)
```bash
sudo systemctl stop easyiotd                       # giải phóng cổng
/opt/easyiot/venv/bin/esptool --chip esp32s3 --port /dev/ttyACM1 --baud 921600 \
  write-flash -z --flash-mode keep --flash-freq keep --flash-size keep \
  0x0 bootloader.bin 0x8000 partitions.bin 0xe000 boot_app0.bin 0x10000 firmware.bin
sudo systemctl start easyiotd
```
File lấy từ `firmware_*/.pio/build/<env>/` (boot_app0.bin nằm trong `framework-arduinoespressif32/tools/partitions/`); xem offset bằng `pio project metadata -e <env> --json-output`.

## 8. Chỗ code khác spec v0.2 (đã cập nhật lại vào spec)

| Spec ban đầu | Thực tế | Lý do |
|---|---|---|
| Thư mục `firmware/node`, `firmware/bridge` | `firmware_node/`, `firmware_bridge/` | chủ dự án muốn mỗi phần một thư mục |
| Alpine.js + uPlot | JS thuần + canvas tự vẽ | không cần vendoring, nhẹ hơn cho Pi |
| Node chạy nhiều task FreeRTOS | một vòng lặp hợp tác | đơn giản, không cần khoá; mọi thao tác đều không chặn |
| `DATA` không có `lo` | thêm `lo` = rid chưa ACK cũ nhất | gateway khởi động lại giữa epoch không báo gap sai |
| Bản ghi tồn đọng đến muộn ghi file `late-N.parquet` | xuất lại cả giờ đó | đơn giản, idempotent (dữ liệu nóng giữ 48 h > bộ đệm node khoảng 6.6 h) |
| Pi OS Bookworm, Python 3.11 | Pi thực tế: Debian 13 trixie, Python 3.13 | code hỗ trợ ≥ 3.11 |
| Metric hệ thống 0–3 | thêm `buffer_used` (sub 4) và `rssi_gw` (sub 100, do gateway đo) | theo dõi bộ đệm và sóng |
