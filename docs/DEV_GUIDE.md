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
    house3d.js                  mô hình nhà 3D của tab Violet (ES module, tải lười), §5.5
    holo.css                    giao diện "holo" (HUD tương lai), nạp khi ?theme=holo hoặc blueprint, §5.6
    blueprint.css               giao diện "blueprint" (bản vẽ kỹ thuật), nạp sau holo.css khi ?theme=blueprint, §5.7
    vendor/three/               Three.js r170 + addons (vendored, MIT, ~889 KB) — chủ dự án duyệt 2026-12-05
  easyiot/llm.py                tool declarations / context / execute cho LLM (spec §13.1)
  easyiot/uplink/mqtt.py        MQTT uplink lên CoreIOT/ThingsBoard (Gateway API), RPC từ dashboard
  easyiot/assistant/            Violet: gemini.py (Interactions API client), violet.py (hội thoại, tools, TTS)
  easyiot/tlscert.py            chứng chỉ HTTPS tự ký (mic trên trình duyệt cần HTTPS)
  easyiot/sim/node.py           VirtualNode: cài đặt phía node bằng Python (tham chiếu chạy được)
  tests/                        pytest: codec, validate channel, end-to-end với simulator
  tools/ui_shots.py             chụp màn hình UI bằng Chrome headless (CDP) để agent tự kiểm tra 3D, §4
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
- **Hai gateway giả lập song song** (dùng để duyệt hai giao diện): mỗi bản phải có `data_dir` và **cổng HTTPS riêng**, nếu không bản sau thoát với mã 3 do lỗi bind 8443. Bản 1: `python -m easyiot run --sim 3 --port 8090 --data-dir <A>`. Bản 2: `python -m easyiot run --config holo.toml`, với file `holo.toml`:
  ```toml
  [storage]
  data_dir = "<B>"
  [http]
  port = 8091
  https_port = 8444
  [sim]
  enabled = true
  nodes = 3
  ```
  Mở `http://localhost:8091/?theme=holo#/violet`. Muốn nội thất khác nhau theo phòng thì đổi tên node: `PATCH /api/nodes/{id} {"name": "Phòng khách", "zone": "Phòng khách"}` (localhost không cần đăng nhập).
- **Kiểm tra UI/3D không cần màn hình:** `python tools/ui_shots.py <url> <outdir> "tên=<biểu thức JS>" ...` (xem docstring). Script mở Chrome headless qua CDP, chạy JS trong trang (truy cập được các biến global `S`, `V`, `H3`, `THEME`, `SFX` của `app.js`, và `H3.view` là instance `House`), chụp PNG, in lỗi console. Đọc PNG bằng tool Read để xem.
  - WebGL chạy bằng SwiftShader (CPU), chỉ khoảng **1–3 fps**. Muốn chờ thì `new Promise(r => setTimeout(r, ms))`. Muốn bỏ cảnh mở đầu: `H3.view.tween = null; H3.view._frame(true)`.
  - Bấm thật: phát `PointerEvent` `pointerdown`/`pointerup` lên `H3.view.renderer.domElement` tại toạ độ màn hình của thiết bị. Lỗi `setPointerCapture` của OrbitControls khi làm vậy là bình thường, vì không có con trỏ thật.
  - **Không tái hiện được lỗi chỉ có trên GPU thật** (ví dụ NaN, §5.5). Phải nhờ chủ dự án xem trên máy thật.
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
  - **Phòng và tầng** (2026-12-03): mỗi thiết bị được mô tả bằng `llm.place()` = **tên node** (phòng) + phần khu vực còn lại nếu có ý nghĩa + tầng ("tầng trệt", "lầu N", chỉ ghi khi nhà có nhiều tầng). Lý do: khu vực có thể chỉ là `floor1`, không cho biết là phòng nào. Trạng thái (`context_text`) gom **theo node**, xếp tầng thấp trước, để hai phòng cùng `floor1` không bị gộp. Quy tắc đọc tầng (`llm.floor_of`) phải **khớp** `floorOf()` trong `web/house3d.js`. Test: `tests/test_llm_place.py`.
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

### 5.5 Mô hình nhà 3D (tab Violet), đã duyệt và triển khai lên Pi 2026-12-05
**Ai render:** trình duyệt của thiết bị đang xem; Pi chỉ phục vụ file. Kiosk trên Pi mở `/?kiosk=1` ([deploy/kiosk.sh](../gateway/deploy/kiosk.sh)) và khi đó **không tải 3D** (`KIOSK` trong `app.js`). Đây là yêu cầu của chủ dự án: Pi phải tối giản.

**Nối vào `app.js`:**
- `index.html` có import map: `three` trỏ tới `/static/vendor/three/three.module.min.js`, `three/addons/` trỏ tới `/static/vendor/three/addons/` (giữ nguyên cấu trúc `examples/jsm` để các import tương đối bên trong addon chạy được).
- `houseEl()` tạo phần tử `.house3d` **một lần** rồi `import("/static/house3d.js")` và gọi `createHouse(el, { command, style, sfx })`. `renderViolet()` vẽ lại liên tục nhưng chỉ *di chuyển* phần tử đó, nên context WebGL vẫn sống.
- `houseUpdate()` gộp các sự kiện `state.changed` thành một lần `view.update(S.overview)` mỗi khung hình. `refreshOverviewSoon()` cũng gọi `houseUpdate()`.
- `houseCommand(ent, action, params)` gọi `POST /api/entities/{id}/command` (đi qua `ControlService`, `source=ui`) và hỏi `confirm()` nếu entity có `confirm_required`.
- Sự kiện WS `telemetry` gọi `view.onTelemetry(node_id)`; sự kiện `command.result` gọi `view.onCommandResult(entity_id, ok, source)`. Hai hàm này chỉ có hiệu ứng ở bản holo.

**Lớp `House`** ([house3d.js](../gateway/easyiot/web/house3d.js)):
- API công khai: `update(overview)`, `resume()`, `dispose()`, `onTelemetry()`, `onCommandResult()`, `spotlight(items)`.
- **Spotlight theo Violet (holo + blueprint, chốt 2026-12-05):** sau mỗi lượt `/api/assistant/turn` (và `/assistant/confirm`), `app.js` `spotlightVoice(actions, pending)` gọi `view.spotlight(items)`, với items `{entity_id, action, value, kind: "ok"|"fail"|"ask"}`. Hành động `read` bị bỏ qua. Chỉ lệnh Violet của **trình duyệt này** mới zoom; lệnh từ nguồn khác thì không.
  - Violet chỉ trả lời **sau `CMD_RESULT`**, nên nhãn ("ĐÃ BẬT/ĐÃ TẮT/ĐÃ CHỈNH x%", `spotText()`) là kết quả thật, không phải trạng thái ảo. Màu: xanh lá = đã xác nhận, đỏ = "THẤT BẠI", vàng = "CHỜ XÁC NHẬN".
  - ≤ 4 thiết bị: bay lần lượt tới từng cái (`_spotNext`; 1 thiết bị giữ 5 s, nhiều thiết bị 2,5 s mỗi cái), sau đó bay về góc nhìn cũ (`_spotEnd(true)`). > 4 thiết bị: toàn cảnh (`_frame`), mọi thiết bị cùng được đánh dấu, giữ khoảng 6 s.
  - Mỗi dấu (`_spotMark`) gồm một `_buildReticle` theo màu kết quả, sóng `_spawnWave` lặp lại mỗi 1,1 s, và nhãn CSS2D `.h3-spot` (CSS ở `holo.css`, `blueprint.css`). Phần tử ngoài `.h3-spot-wrap` do CSS2DRenderer định vị bằng `transform` inline; animation chạy ở phần tử trong, để không đè lên transform đó.
  - Tầng đang bị ẩn thì tạm đổi bằng `_setFloor(v, true)` (không lưu localStorage, không phát âm thanh), xong trả về như cũ. Mặt bằng (blueprint) cũng được khôi phục.
  - Chạm hoặc cuộn trên canvas (`pointerdown`, `wheel`), hay một lần `_build()`, sẽ dừng spotlight tại chỗ (`_spotEnd(false)`), không bay về. Đang ở chế độ Sắp xếp phòng thì bỏ qua. Một yêu cầu mới thay yêu cầu đang chạy nhưng giữ góc nhìn "nhà" ban đầu.
- File tĩnh `/static/*` được gửi kèm `Cache-Control: no-cache` (`RevalidatedStatic` trong `api/app.py`): trình duyệt hỏi lại mỗi lần tải (304 nếu không đổi), nên bản triển khai mới có hiệu lực ngay. Trước đây trình duyệt có thể chạy `house3d.js` cũ cả ngày.
- `update()` so một "chữ ký" (đất, tường, mái, chất lượng, bố cục, node/entity). Nếu chữ ký đổi thì `_build()` dựng lại toàn bộ; nếu không thì chỉ `_refresh()` để áp trạng thái.
- Vòng lặp `_loop()` chỉ vẽ khi có thay đổi hoặc có hoạt ảnh, và tự dừng khi phần tử không còn trong DOM.

**Quy tắc trạng thái (spec §12.1):**
- `deviceState(ent, node)` cho `unknown` khi node không `online` hoặc chưa có giá trị.
- Model thiết bị (`makeLight`, `makeFan`…) chỉ sáng hay quay theo `st` (giá trị đã xác nhận).
- Bảng điều khiển hiện "đang gửi…" và **không** đổi trạng thái cho tới khi có `CMD_RESULT` hoặc `DATA`.
- Giá trị đang kéo trên núm (holo) hiện là "→ đặt X%", tách riêng với mức đã xác nhận.
- Không đèn trang trí nào phát sáng ở bản thường. Ở bản holo, đồ trang trí dùng màu **tím** (`HOLO.decor`), không dùng vàng (= bật) hay xanh lam (= tắt).

**Bố cục:**
- Mỗi node là một phòng; khoá là MAC.
- **Lưu trên gateway (từ 2026-12-05):** phần nhà `{land, rooms: {MAC: {x, z, w, d, f}}}` nằm ở `config.db` `settings` key `house_layout` (`GET/PUT /api/house/layout`, model `HouseLayoutIn` trong `api/app.py`; khoá phòng phải là MAC, được viết hoa; lưu sau thắng). Mỗi lần lưu, bus phát `house.layout` `{updated_at, client}`, WebSocket chuyển tiếp sự kiện này.
- localStorage `easyiot.house.v2` vẫn giữ một **bản sao** (để vẽ ngay lúc mở trang) và phần `view: {roof, labels, sky, walls, quality, mini, floor, explode}`. Phần `view` **chỉ ở trình duyệt**.
- Đồng bộ trong `house3d.js`: `saveLayout()` gọi `LAYOUT_SINK` → `_layoutChanged` (bỏ qua nếu phần nhà không đổi) → `_pushShared` khoảng 1 s sau thay đổi cuối (gateway không phản hồi thì thử lại sau 5 s; bị từ chối 422 thì chỉ cảnh báo). **Không gửi gì trước khi `_loadShared` đọc xong** (`sync.ready`), để trình duyệt mới không ghi đè bằng cách xếp tự động của nó. Gateway chưa có bố cục thì trình duyệt đầu tiên có phòng sẽ gửi bố cục của nó. Sự kiện từ tab khác (`client` khác `HOUSE_LAYOUT.client` trong `app.js`) → `onLayoutChanged` → `_maybeReload`. Tab đang sắp xếp phòng, đang chờ gửi thay đổi của mình, đang mở vòng điều khiển hay đang spotlight thì để dành (`sync.remote`) và tải lại khi xong.
- Phòng của node đã gỡ vẫn giữ trong `rooms` (pair lại cùng MAC thì phòng về đúng chỗ).
- Node mới được `autoPlace` đặt sát các phòng có sẵn.
- Chế độ "Sắp xếp phòng": kéo trên mặt đất (bước 0,25 m), nhập X/Z/Rộng/Sâu, xoay 90°, đổi kích thước khu đất, tự xếp lại.
- **[MỞ]** Có lưu lên gateway không: hiện mỗi trình duyệt một bố cục.

**Đặt thiết bị** (`_build`):
- Thiết bị gắn tường (`MOUNT = "wall"`: tivi, công tắc, cảm biến khí hậu) xếp lần lượt tường trái, tường phải, rồi tường sau.
- Thiết bị đứng trên sàn: đèn và quạt khi tường thấp (kiểu "cutaway", không có trần), cùng chậu cây, máy bơm, output khác. Xếp vào 4 góc trước, rồi cạnh cửa, rồi dọc tường, cuối cùng là lưới.
- Khi tường đầy đủ, đèn và quạt treo trần theo lưới.
- Phần giữa phòng và tường sau để trống cho nội thất.

**Nội thất** (`furnish`, `ROOM_ITEMS`, `FURN`):
- Chỉ là đồ trang trí, chọn theo tên hoặc zone của phòng (`roomKind`: ngủ / khách / ăn / bếp / tắm / làm việc / chung).
- Đặt vào chỗ trống, tránh thiết bị và lối cửa. Món nào không vừa thì bỏ qua.
- Đồ cao (tủ áo, tủ lạnh) bị bỏ qua khi tường thấp.

**Đồ hoạ:**
- Mức `QUALITY` low/medium/high:
  - Auto: điện thoại = medium; máy tính = high nếu có ≥ 6 nhân, ngược lại medium.
  - Low: không hậu kỳ, không cỏ, không gió; chỉ vẽ khi có thay đổi.
- Bầu trời vật lý (`Sky`) với vị trí mặt trời xấp xỉ cho vĩ độ 16°N (`sunPosition`), IBL bằng PMREM từ chính bầu trời, bóng mềm PCF (4096 ở mức high).
- Chuỗi hậu kỳ: `RenderPass` → `SanitizeShader` → (`GTAOPass`, chỉ ở high, bản thường) → `OutlinePass` → `UnrealBloomPass` → tilt-shift H/V → `GradeShader` → `OutputPass`.
- Texture được sinh bằng canvas (`TEX`, `canvasTex`), không tải file ảnh.
- **Bẫy đã gặp:**
  - NaN trong shader làm bloom bôi đen cả khung hình. **Luôn kẹp đối số của `pow` và mẫu số**; `SanitizeShader` là lưới an toàn.
  - GTAO phải vá `overrideVisibility` để ẩn sprite, Sky, CSS2D và vật liệu trong suốt.
  - Hoạt ảnh phải chạy theo `performance.now()`, không theo `dt` đã bị giới hạn (máy chậm hoặc SwiftShader).

### 5.6 Giao diện "holo" (HUD tương lai) + âm thanh, mặc định từ 2026-12-05
**Chọn theme (từ 2026-12-05):** holo là **mặc định**. Nút **Holo / Blueprint** ở thanh trên cùng (`mountThemeSwitch()` trong `app.js`, class `.theme-sw`, CSS ở cả 3 file style) ghi localStorage `easyiot_theme`, đặt `?theme=` vào URL rồi **tải lại trang** (theme quyết định CSS nào được nạp và cách dựng cảnh 3D). `?theme=holo|blueprint|classic` vẫn dùng được; giao diện thường không có trên nút. Kiosk (`?kiosk=1`) luôn là classic, không có nút, không ghi localStorage. Màn hình ≤ 600 px: menu xuống hàng riêng. Đây chỉ là giao diện: cùng dữ liệu, cùng API, cùng quy tắc.

**Trong `app.js`:**
- `THEME` quyết định việc nạp `holo.css` và thêm class `html.theme-holo`.
- `renderViolet()` điều phối sang `renderVioletHolo()` (lõi SVG `hudCore()` cùng `hudTick()`, nhật ký kiểu terminal, `hudType()` gõ dần từng chữ) hoặc `renderVioletClassic()`.
- `SFX` tổng hợp âm thanh bằng Web Audio, không dùng file:
  - Có các tiếng: hover, select, zoom, open, close, on, off, confirm, error, tick, listen, send, reply.
  - Chỉ bật ở holo. Bật/tắt bằng nút trên thanh 3D, nhớ trong localStorage `easyiot_sfx`.
  - AudioContext chỉ chạy sau lần bấm đầu tiên.
- Mức mic thật được lấy từ `onaudioprocess` vào `V.level`. Lúc nói (TTS) thì hiệu ứng mô phỏng, **không** nối analyser vào audio, để tránh làm câm tiếng.

**Trong `house3d.js` (`opts.style === "holo"`):**
- Vật liệu: `holoMat` (fresnel + vạch quét), `holoGridMat` và `holoHexMat` (lưới chống răng cưa bằng `fwidth`), `linkMat` (xung sáng chạy dọc đường), `beamMat(color, opacity, up, ex)`.
- `_holoize(root, {fill, merge})` thay vật liệu của cả nhóm, gộp viền thành một draw call, và ẩn decal bóng tối.
- Thiết bị: xanh lam = tắt, **vàng hổ phách = bật** (đã xác nhận), xám = không rõ. Phòng stale = vàng nhạt, offline = đỏ. Thiết bị điều khiển được có bệ "thở".
- Bấm thiết bị gọi `_zoomTo(dev)`: camera bay tới (theo thời gian thật), xong thì `_openHx()` mở **bảng vòng tròn** SVG, vị trí được chiếu lại mỗi khung hình (`_positionHx`). Đóng bằng Esc, ✕ hoặc bấm chỗ trống; khi đó camera bay về. Bấm lại đúng thiết bị đang mở thì chỉ căn lại camera; bấm thiết bị khác thì vòng cũ thu lại (`_hideHx`) rồi vòng mới bung ra.
  - **SVG dựng MỘT lần mỗi lần mở** (`_buildHx`), sau đó `_renderHx` → `_updateHx` chỉ đổi class/chữ/`d` tại chỗ. Không được dựng lại SVG khi refresh: `_refresh()` chạy theo mỗi telemetry (khoảng 1 lần/giây/node), dựng lại sẽ làm vòng xoay giật về 0° và hiệu ứng bung chạy lại (lỗi đã sửa 2026-12-03). Chỉ dựng lại khi "hình dạng" đổi (loại thiết bị, actions, nút IR). Handler đọc `this.hxDev` hiện tại, không giữ `ent` cũ trong closure.
  - Kéo núm được theo dõi trên `window` (`hxDrag`); núm là một phần tử có sẵn, chỉ ẩn/hiện.
- Vòng ngắm khi rê chuột / khi chọn: `_buildReticle`, `_placeReticle`. Với thiết bị gắn tường, vòng dựng đứng.
- **Gateway "đầu não"** (`_buildGateway`): lõi lơ lửng trên nhà, đường truyền xuống trạm của từng phòng. Nhãn hiện trạng thái bridge và số node online **thật**, và chuyển đỏ khi mất bridge.
- **Gói tin bay theo sự kiện thật:**
  - Gửi lệnh từ 3D: gói vàng bay ngay lúc gửi.
  - `command.result` từ nguồn khác (Violet, MQTT, tab Tổng quan): gói vàng bay xuống khi có kết quả.
  - Lệnh thành công: gói xanh lá bay ngược lên lõi.
  - Lỗi: vòng sóng đỏ ở thiết bị.
  - `telemetry`: gói xanh lam bay từ phòng lên lõi, tối đa 1 lần/giây mỗi node.
  - Giới hạn 60 gói cùng lúc.
- Trang trí: sàn lục giác, laser quét (`_buildScanner`), cột góc phòng, trạm phòng, nội thất tím (`_holoDecor`: máy chiếu hologram, màn hình nổi, LED tủ dữ liệu, đèn neon hắt dưới gầm).

### 5.6b Khu vườn (node có khu vực "garden"), mọi giao diện 3D, 2026-12-03 (lên Pi 2026-12-05)
Quyết định của chủ dự án: vườn là **một mảnh đất chữ nhật do một node quản lý, giống căn phòng**. Node nào có `zone` là `garden` (chấp nhận cả "vườn"/"vuon", không phân biệt hoa thường hay dấu: `isGarden()`) thì được vẽ thành vườn thay cho phòng. **Không** có vườn trang trí quanh nhà.
- `_buildGardenPlot`: bồn đất nâng, bờ đá thấp có lối vào phía trước, lối đá, không tường, không mái. Nhãn và khung chọn dùng chung `_roomTag` với phòng.
- `_fillGarden`: thiết bị gắn tường (công tắc, cảm biến khí hậu…) gắn trên **cột thấp** ở mép trước. Thiết bị đứng ưu tiên phía trước và hai bên, chừa nửa sau cho cây. Đèn, quạt dùng kiểu đứng (`cut`).
- **Bộ tưới = máy bơm thật của node vườn** (`makeSprinkler`, vẫn là `cat === "pump"`): cùng entity, cùng lệnh, cùng vòng điều khiển. Đầu tưới xoay và hạt nước **chỉ có khi node xác nhận đang bật** (`update(st)`). Ở blueprint có thêm vòng nét đứt ghi bán kính phun, là ghi chú cố định, không phải trạng thái.
- `_plantGarden`: cây lớn (`makeTree`, khoảng 1 cây cho 14 m², tối đa 4) ở nửa sau, chậu bonsai (`makeBonsai`) gần mép. Va chạm xét theo gốc cây hoặc chậu. Đây là đồ trang trí: holo vẽ khung dây tím, blueprint vẽ nét đứt kèm ký hiệu tán cây trên mặt bằng. Tán cây lay nhẹ (`this.sway`, có trong cả vòng holo/blueprint).
- `_holoize(..., {thresh})`: ngưỡng góc của `EdgesGeometry`. Khối tròn (tán cây, lá) cần `thresh: 1`, nếu không sẽ **không có cạnh nào** và biến mất khi `fill: false`. Nét của mesh bị ẩn phải gộp vào nhóm cha đang hiển thị (`merge: true`), không gắn làm con của mesh ẩn.

### 5.6c Nhà nhiều tầng + chế độ sắp xếp, mọi giao diện 3D, 2026-12-03 (lên Pi 2026-12-05)
**Quyết định của chủ dự án:** **không sửa gateway**. Tầng đọc từ `zone` (`floorOf()`): có chữ `floor` mà không có số, hoặc không có chữ `floor`, là tầng trệt (0); `floor1` là lầu 1 (ngay trên trệt), `floor2` là lầu 2… Không phân biệt hoa thường, khoảng trắng hay dấu; ghép được với `garden`. Không nhận "tầng N" vì cách đếm khác nhau theo miền.
- **Độ cao:** `_base(f) = f × (STOREY 3,0 m + (tách tầng ? EXPLODE 2,6 m : 0))`, đặt vào `room.group.position.y`. Mọi phép tính theo toạ độ thế giới (`_devAnchor`, `_placeReticle`, `_devFloor`, gói tin) đều lấy độ cao gốc từ vị trí thật của thiết bị, **không** dùng `FLOOR_Y` tuyệt đối. `this.topBase` = tầng cao nhất: lõi gateway, laser quét, framing camera, GTAO, reveal của blueprint đều cộng thêm giá trị này. Mái chỉ vẽ cho phòng không có phòng tầng trên che.
- **Bố cục** (trên gateway, xem §5.5): mỗi phòng có `{x, z, w, d, f}`. `_ensureLayout`: node mới, hoặc node có `f` khác tầng đọc từ zone, được đặt lại trên tầng đó, xét từ tầng thấp lên. Tầng trên dùng `autoPlaceFloor`, ưu tiên chỗ được tầng dưới đỡ hoàn toàn (`support()`).
- **Hiển thị theo tầng** (`L.view.floor` = `"all"` hoặc số tầng; `_applyVis`): tầng chọn hiện rõ; tầng dưới vẫn hiện nhưng `room.lower` (nhãn mờ, không có chip, không bấm được); tầng trên ẩn. **Raycaster của three không bỏ qua vật ẩn**, nên `_pick` lọc theo `_interactiveRoom()`. Thanh tầng (`_renderFloors`) chỉ hiện khi có từ 2 tầng trở lên; nút "Tách tầng" là `L.view.explode`, có trong chữ ký dựng lại.
- **Sắp xếp** (`_setEdit`, `_bindPointer`): mỗi lần một tầng (`_activeFloor`; "Tất cả" chuyển sang tầng của phòng đang chọn). Mặt phẳng kéo đặt ở độ cao của tầng đó.
  - Tay nắm: 8 tay nắm (góc và giữa cạnh) trong `room.sel` (`_layoutSel`). Kéo tay nắm thì cạnh đối diện đứng yên, kích thước tối thiểu 2 m, nhãn kích thước `h3-seltag` cập nhật trong lúc kéo; thả tay mới dựng lại phòng.
  - Hít cạnh (`magnet`, 0,3 m) vào cạnh các phòng cùng tầng và tầng ngay dưới, áp sau bước làm tròn lưới 0,25 m.
  - Phím mũi tên dịch theo hướng màn hình (làm tròn theo góc camera 90°), Shift = 1 m, dựng lại sau 350 ms khi ngừng bấm.
  - Ctrl+Z dùng `this.undo` (ảnh chụp JSON của `land` + `rooms`, tối đa 60). Mỗi thao tác kéo, nhập số, xoay, đổi khu đất, tự xếp là một bước hoàn tác.
  - `_buildGuides`: viền nét đứt của tầng dưới. `_layStatus`: `out` / `overlap` (cùng tầng) / `float` (đỡ < 99,5 %, khung vàng, chỉ cảnh báo) / `ok`. Lõi gateway ẩn khi đang sắp xếp. Ở mặt bằng, camera chừa khoảng 320 px cho bảng sắp xếp.

### 5.7 Giao diện "blueprint" (bản vẽ kỹ thuật 3D), 2026-12-03 (lên Pi 2026-12-05)
**Bật:** nút "Blueprint" ở thanh trên cùng (hoặc `?theme=blueprint`). Dùng **chung bộ máy tương tác** với holo (zoom, vòng điều khiển, vòng ngắm, lõi gateway, gói tin theo sự kiện thật, âm thanh); chỉ khác phần nghệ thuật.
- `app.js`: `FX = THEME !== "classic"` thay cho các chỗ trước đây kiểm `THEME === "holo"`. Theme blueprint nạp `holo.css` (bố cục HUD) **rồi** `blueprint.css` (ghi đè thành giấy bản vẽ, phông hệ thống Bahnschrift/Cascadia Mono, không phát sáng), thêm class `html.theme-bp`.
- `house3d.js`: `this.holo` = true cho cả hai; `this.bp` + biến module `BP` chọn phong cách; `this.C` là bảng màu (`HOLO` hoặc `BLUE`). Trong bảng màu, `line` = màu kết cấu (phòng, hub, lõi gateway), `cyan` = thiết bị đang tắt. Hàm vật liệu dùng chung (`holoMat`, `linkMat`, `beamMat`, `additive`, `glowLine`) tự trả bản blueprint khi `BP`.
- Vật liệu blueprint: `bpFillMat(color, opacity, hatch, spacing)` (nét mờ + gạch chéo 45° 1 px), `bpGridMat` (lưới kỹ thuật), `bpLinkMat` (nét đứt chạy + xung), `bpDashLine` (nét đứt), `bpPatch(material)` (chèn hiệu ứng "tự vẽ" vào vật liệu dựng sẵn qua `onBeforeCompile`). Không tone mapping: màu mực giữ chính xác. Blending thường (không additive), bloom rất nhẹ.
- **Tự vẽ lúc mở** (`_bpStartReveal`, `_bpAnimateReveal`): mọi vật liệu blueprint bỏ fragment ngoài bán kính `BPU.reveal` (tính từ tâm nhà, cộng thêm theo độ cao) và làm sáng "đầu bút". Khoảng 3,2 s theo thời gian thật, sau đó `reveal = 1e4`. Nhãn HTML ẩn trong lúc vẽ (class `bp-drawing`).
- Dựng cảnh: `_bpSheet` (tấm bảng, lưới, khung đôi, ký hiệu lưới A, B, C… / 1, 2, 3…, thước 0–5 m), `_bpRoom` (sàn lưới mịn, tường **cắt ngang** mặc định "Tường thấp" với mặt cắt gạch chéo trên đỉnh tường, đường dựng hình kéo dài qua góc, vòng tròn góc, nhãn phòng ghi kích thước thật), `_bpDims` (chuỗi kích thước phía trước và bên phải nhà, kèm kích thước tổng), `_bpPlotter` (đầu bút lướt giữa vị trí thiết bị thật, hiện toạ độ X/Z thật). Nội thất vẽ **nét đứt** để không lẫn với thiết bị.
- **Khung tên** (`_renderTitle`): chỉ dữ liệu thật (ngày, số phòng, số thiết bị, node online, trạng thái bridge, đơn vị m). Ẩn trên màn hình < 560 px.
- **Nút "Mặt bằng"** (`_planView`): camera nhìn thẳng từ trên xuống, ẩn lõi gateway (`_applyPlanVis`) để không che phòng, hiện kích thước phòng trên nhãn. Xoay ra khỏi góc nhìn từ trên thì tự thoát chế độ mặt bằng.
- Chung cho mọi theme: lớp nhãn CSS2D có `z-index: 0` để nhãn 3D không đè lên thanh công cụ, bảng và khung tên.
- Duyệt cục bộ: gateway giả lập thứ ba `--config bp.toml` (HTTP **8092**, HTTPS 8445, `data_dir` riêng), mở `http://localhost:8092/?theme=blueprint#/violet`.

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
| GET/PUT | `/house/layout` | bố cục nhà 3D dùng chung `{land, rooms: {MAC: {x,z,w,d,f}}, client}`; PUT phát sự kiện `house.layout` |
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
12. **(2026-12-03) Firmware node: `CONNECTING` không chuyển sang `SEARCHING`** ([link.cpp:512](../firmware_node/src/link.cpp) chỉ chuyển từ `OFFLINE`), lệch spec §8.2. Node vừa khởi động mà bridge đã bị thay (MAC mới) sẽ gửi HELLO mãi tới MAC cũ. Sửa: áp điều kiện 10 phút cho cả CONNECTING (tính từ `offlineSince`, đã được đặt trong `begin()`), sửa đồng bộ `sim/node.py`, thêm test. **Chờ chủ dự án đồng ý.**
13. (2026-12-03) Spec §11.5 (`time_synced`, bit0 của `q`) chưa có code. Pi không có RTC nên `easyiotd` có thể khởi động với giờ cũ trước khi NTP đồng bộ.
14. (2026-12-03) Gateway ghi `node_boot` cho mọi HELLO, kể cả HELLO gửi lại (`up` > 0).
15. (2026-12-03) Firmware gộp mọi lỗi DHT20 thành `null`. Đề xuất: mã lỗi trong metric hoặc lệnh console `i2c`. UI hiệu chuẩn `soil_cap`: dòng "raw hiện tại" không tự cập nhật, nút KHÔ/ƯỚT không cập nhật ô số, nhãn ghi "capacitive" dù loại điện trở cũng dùng được.
16. (2026-12-03) Phần 3D chưa có test tự động (mới kiểm tra bằng `tools/ui_shots.py`), chưa thử trên GPU thật, điện thoại hay loa thật.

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
| §12.1: UI không dùng thư viện ngoài | Tab Violet dùng **Three.js r170 vendored** (2026-12-03) | chủ dự án yêu cầu mô hình nhà 3D; chỉ tải khi mở tab Violet và không tải trên kiosk Pi. **Đã duyệt 2026-12-05** (spec §17 mục 13) |
| Node chạy nhiều task FreeRTOS | một vòng lặp hợp tác | đơn giản, không cần khoá; mọi thao tác đều không chặn |
| `DATA` không có `lo` | thêm `lo` = rid chưa ACK cũ nhất | gateway khởi động lại giữa epoch không báo gap sai |
| Bản ghi tồn đọng đến muộn ghi file `late-N.parquet` | xuất lại cả giờ đó | đơn giản, idempotent (dữ liệu nóng giữ 48 h > bộ đệm node khoảng 6.6 h) |
| Pi OS Bookworm, Python 3.11 | Pi thực tế: Debian 13 trixie, Python 3.13 | code hỗ trợ ≥ 3.11 |
| Metric hệ thống 0–3 | thêm `buffer_used` (sub 4) và `rssi_gw` (sub 100, do gateway đo) | theo dõi bộ đệm và sóng |
