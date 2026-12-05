# EASYIoT — Đặc tả hệ thống (spec)

> Phiên bản: **0.2 (draft)** — 2026-12-01
> v0.2: chip trần, nối bridge qua USB native, output bật/tắt qua MOSFET (không dùng relay), RS485 để sau, telemetry 1 giây có ACK và không mất dữ liệu (store-and-forward), mở rộng bằng nhiều bridge.
> Phạm vi bản này: **giao tiếp Master ⇄ Slave qua ESP-NOW, cấu hình qua Web UI, lưu trữ dữ liệu**.
> MQTT uplink lên server và điều khiển bằng giọng nói/LLM **chưa làm**, nhưng kiến trúc phải chừa sẵn điểm tích hợp (xem §13).

Quy ước:
- **PHẢI / KHÔNG ĐƯỢC** = bắt buộc. **NÊN** = khuyến nghị mạnh, lệch thì phải ghi lý do.
- `[GIẢ ĐỊNH]` = điểm mình (người viết spec) tự chốt mà chưa được chủ dự án xác nhận. Đây là chỗ có thể đổi.
- `[MỞ]` = câu hỏi còn mở, xem §17. Agent **KHÔNG ĐƯỢC** tự quyết các điểm `[MỞ]`, phải hỏi.
- Mọi số nguyên trong giao thức nhị phân là **little-endian**.

---

## 1. Mục tiêu và phạm vi

### 1.1 Mục tiêu
1. Một **gateway** (Raspberry Pi Zero 2W + ESP32-S3 làm bộ thu phát ESP-NOW) quản lý **số lượng node không giới hạn cứng**. Mỗi node là một ESP32-S3 đặt ở một phòng hoặc khu vực.
2. **Ghép nối (pairing)**: node mới cắm điện, chưa pair thì tự vào chế độ chờ pair. Người dùng nhập **MAC** của node trên UI để pair. Sau khi pair, liên lạc được **mã hoá**.
3. Mỗi node có **tên** (Phòng khách, Vườn, Phòng họp…) và **cấu hình chân động**: chân nào dùng cho đèn, quạt, cảm biến… được khai báo trên UI rồi đẩy xuống node, **không phải nạp lại firmware**.
4. Trao đổi dữ liệu **định kỳ mỗi 1 giây** (cảm biến, trạng thái thiết bị) và **tức thời** (lệnh điều khiển, sự kiện công tắc tay). **Mọi bản tin dữ liệu đều có ACK.** Nhờ ACK và bộ đệm trên node (§6.6.3), hệ thống **không mất mẫu dữ liệu nào** trong các tình huống mất sóng tạm thời. Đồng thời UI **không bao giờ hiển thị trạng thái "ảo"**: chỉ hiển thị trạng thái đã được node xác nhận, kèm thời điểm cập nhật cuối (§12.1).
5. **Ghi log** toàn bộ dữ liệu theo cấu trúc dễ truy vấn, dễ xuất ra để train mô hình.
6. Thiết kế lớp điều khiển thống nhất (`ControlService` + `EntityRegistry`) để sau này **LLM/giọng nói** và **MQTT** gọi vào cùng một chỗ.

### 1.2 Module phía slave cần hỗ trợ (v1)
| Module | Cách điều khiển/đọc |
|---|---|
| Đèn | `digital_out` ON/OFF qua **MOSFET** (giai đoạn này tải là LED nhỏ); hoặc PWM dimmer cho **tải DC** |
| Quạt | `digital_out` ON/OFF qua MOSFET; hoặc PWM cho **quạt DC** |
| Máy bơm | `digital_out` ON/OFF qua MOSFET, có giới hạn thời gian chạy tối đa (an toàn) |
| Công tắc tay | Input GPIO, chọn kiểu **nút nhấn** hoặc **công tắc gạt** khi cấu hình; có thể gán điều khiển trực tiếp một output tại chỗ |
| DHT20 | I2C (địa chỉ 0x38): nhiệt độ, độ ẩm |
| Cảm biến ẩm đất | **Capacitive v1.2 analog** qua ADC1, hiệu chuẩn 2 điểm khô/ướt → % |
| Tivi | **IR phát**, dùng mã có sẵn theo giao thức/hãng (thư viện IRremoteESP8266), không học lệnh |

Giai đoạn này **không dùng relay**. Mọi output ON/OFF là GPIO kích MOSFET, mặc định **kích mức cao** (active-high). Kiểu channel vẫn đặt tên chung là `digital_out` để sau này cắm relay cũng dùng được luôn.

### 1.3 Ngoài phạm vi v1 (chừa chỗ, chưa làm)
- MQTT uplink lên server kiểu ThingsBoard (chủ dự án sẽ mô tả sau).
- Voice + LLM (Gemini). v1 chỉ cần có API cho nó (§13.1).
- Automation/kịch bản (ví dụ đất khô thì bật bơm). `[MỞ]`
- OTA firmware cho node.
- **RS485 / Modbus RTU**: để sau. Đã giữ sẵn mã channel type 6, 7 trong §7.2, chưa code.
- Dimmer AC (TRIAC), quạt nhiều cấp số, học lệnh IR.
- Chạy nhiều bridge cùng lúc: v1 chỉ chạy 1 bridge, nhưng code **PHẢI** được tổ chức sẵn cho nhiều bridge (§6.8).

---

## 2. Thuật ngữ

| Thuật ngữ | Nghĩa |
|---|---|
| **Gateway** | Toàn bộ phía master: Pi + Bridge + phần mềm `easyiotd` |
| **Bridge** | ESP32-S3 N16R8 phía master, nối Pi qua USB, chỉ làm bộ thu phát ESP-NOW ("radio câm") |
| **Host** | Raspberry Pi Zero 2W |
| **Node** | ESP32-S3 N16R8 phía slave |
| **Channel** | Một endpoint vật lý trên node (1 output MOSFET, 1 cảm biến DHT20, 1 điểm Modbus…), có `id` 1..250 duy nhất trong node |
| **Metric** | Một đại lượng số do channel tạo ra (vd DHT20 có `temperature` và `humidity`) |
| **Entity** | Cách nhìn của người dùng về một channel: tên, loại (`light`, `fan`…), khu vực, alias. Đây là thứ UI, LLM và MQTT thao tác |
| **Zone** | Khu vực/phòng. Mặc định một node một zone |
| **RF channel** | Kênh Wi-Fi 1..13 mà ESP-NOW dùng. Đừng nhầm với *Channel* ở trên |

---

## 3. Phần cứng và ràng buộc

### 3.1 Danh sách phần cứng
- **Host**: Raspberry Pi Zero 2W (4 nhân A53, **512 MB RAM**), Raspberry Pi OS **64-bit** (Pi thực tế: Debian 13 trixie, Python 3.13; code hỗ trợ Python ≥ 3.11), desktop Wayland (labwc), có màn hình gắn kèm. Kết nối LAN/Internet qua Wi-Fi của Pi.
- **Bridge**: ESP32-S3 N16R8 (flash 16 MB, PSRAM octal 8 MB), cắm vào Pi qua **cổng USB native** của S3 (USB-Serial/JTAG, VID:PID `303a:1001`).
- **Node**: ESP32-S3 N16R8, tất cả cùng một loại nên chỉ có **một firmware node duy nhất**.
- **Chip trần / module trần trên mạch tự làm, không dùng devkit.** Vì vậy firmware **không được giả định** có LED RGB onboard hay nút bấm có sẵn. Chân LED trạng thái và nút factory reset là **tuỳ chọn, khai báo lúc build** (§8.5, §8.7).
- Khoảng cách xa nhất node ↔ bridge: **khoảng 100 m**. Loại anten của module (PCB hay u.FL ngoài) `[MỞ]`, xem §6.1.

### 3.2 Ràng buộc quan trọng
- Pi Zero 2W chỉ có 512 MB RAM, trong khi Chromium kiosk đã chiếm khoảng 200–300 MB. Daemon Python **NÊN** dưới 120 MB RSS. UI **KHÔNG ĐƯỢC** dùng framework JS nặng hay cần bước build.
- Thẻ SD bị mòn khi ghi nhiều, nên ghi DB phải **gom batch** (§11.3).
- ESP-NOW: payload tối đa **250 byte** mỗi frame (ESP-NOW v1, dùng mức này cho chắc). Bảng peer tối đa 20, trong đó peer mã hoá tối đa 17 (mặc định chỉ 7). Vì vậy **không dùng mã hoá built-in của ESP-NOW** mà mã hoá ở tầng ứng dụng (§6.3) để không bị giới hạn số node.
- Bridge **không** kết nối Wi-Fi nên RF channel của ESP-NOW cố định theo cấu hình, độc lập với Wi-Fi của Pi (hai radio khác nhau).

### 3.3 Quy tắc chân GPIO cho ESP32-S3 N16R8 (áp dụng cho node)
Cả UI (Python) lẫn firmware node **PHẢI** kiểm tra theo cùng một bảng. Firmware từ chối config sai.

| Nhóm | GPIO | Quy tắc |
|---|---|---|
| Flash/PSRAM octal | 26–37 | **CẤM** |
| USB D-/D+ | 19, 20 | **CẤM** (giữ để nạp/debug) |
| UART0 console | 43, 44 | **CẤM** |
| Strapping | 0, 3, 45, 46 | **CẤM** cấu hình. Nếu mạch có nút BOOT ở GPIO0 thì firmware dùng làm nút factory reset |
| Chân hệ thống tuỳ chọn | do build flag `STATUS_LED_PIN`, `RESET_BTN_PIN` chỉ định (mặc định: không có LED, nút = GPIO0) | Chân nào được dùng làm LED/nút thì bị loại khỏi danh sách cấu hình |
| **Được dùng** | 1, 2, 4–18, 21, 38–42, 47, 48 | Digital in/out, PWM, I2C, UART |
| **ADC dùng được** | 1, 2, 4–10 (ADC1) | ADC2 xung đột với Wi-Fi/ESP-NOW nên cảm biến analog **chỉ** được dùng ADC1 |

Ràng buộc khác: mỗi chân chỉ được gán cho 1 channel. PWM (LEDC) tối đa 8 kênh. I2C tối đa 2 bus, mỗi bus tối đa 1 DHT20 (vì địa chỉ cố định 0x38). RS485 (khi làm) tối đa 2 bus (UART1, UART2).

> Agent: bảng trên lấy theo datasheet ESP32-S3-WROOM-1 N16R8. Nếu mạch thực tế khác, sửa ở **một chỗ duy nhất** (`protocol/gpio_rules.json`) và cả hai phía đọc từ đó (§7.5).

---

## 4. Kiến trúc tổng thể

```
                 (tương lai) MQTT broker / server ──┐      (tương lai) Gemini API
                                                    │               │
┌──────────────────────── Raspberry Pi Zero 2W ─────┼───────────────┼───────────┐
│                                                   │               │           │
│  Chromium kiosk ──┐      ┌── services/uplink_mqtt ┘   services/voice ┘        │
│  Trình duyệt LAN ─┼─HTTP/WS──┐   (tiến trình riêng, gọi Local API)            │
│                   ▼          ▼                                                │
│   ┌──────────────── easyiotd (Python asyncio, 1 tiến trình) ───────────────┐  │
│   │ api (FastAPI: REST + WebSocket + static web)                           │  │
│   │ core: EventBus · StateCache · EntityRegistry · ControlService          │  │
│   │ nodes: Pairing · Liveness · ConfigSync · CommandDispatcher             │  │
│   │ radio: Frame codec · AES-GCM session · replay guard                    │  │
│   │ bridge: Serial link (COBS + CRC16) · reconnect                          │  │
│   │ storage: SQLite (config.db, telemetry.db) · batch writer · rollup ·    │  │
│   │          Parquet export                                                │  │
│   └──────────────────────────────┬─────────────────────────────────────────┘  │
└──────────────────────────────────┼────────────────────────────────────────────┘
                                   │ USB CDC (/dev/easyiot-bridge)
                        ┌──────────┴──────────┐
                        │ Bridge ESP32-S3     │  radio câm: TX/RX frame thô,
                        │ (firmware/bridge)   │  không giải mã, không giữ trạng thái
                        └──────────┬──────────┘
                                   │ ESP-NOW (RF channel cố định, mặc định 1)
           ┌───────────────────────┼───────────────────────┐
     ┌─────┴─────┐           ┌─────┴─────┐           ┌─────┴─────┐
     │ Node      │           │ Node      │           │ Node      │  firmware/node
     │ Phòng     │           │ Vườn      │           │ Phòng họp │  (một firmware chung,
     │ khách     │           │ bơm, ẩm   │           │ IR tivi   │   config đẩy từ gateway)
     └───────────┘           └───────────┘           └───────────┘
   (Mở rộng: thêm bridge thứ 2, 3… qua hub USB, mỗi bridge một RF channel, §6.8)
```

### 4.1 Nguyên tắc thiết kế
1. **Bridge câm, Pi thông minh.** Mọi logic (pairing, mã hoá, khoá, quản lý node, config) nằm trên Pi. Bridge chỉ chuyển frame. Nhờ vậy thay bridge không mất gì, số node không bị giới hạn bởi RAM của bridge, và test được bằng bridge giả.
2. **Gateway là nguồn sự thật (source of truth)** cho config. Node lưu bản sao config trong NVS, kèm `cfg_ver`. Nếu lệch version, gateway đẩy lại.
3. **Node tự chủ khi mất kết nối.** Công tắc tay vẫn điều khiển output tại chỗ. Dữ liệu vẫn được ghi vào bộ đệm để gửi bù sau. Các failsafe (giới hạn thời gian bơm, tắt khi offline) chạy ngay trên node.
4. **Mọi lệnh điều khiển đi qua một cổng duy nhất** là `ControlService.execute()`, có ghi lại nguồn lệnh (`ui`, `manual`, `voice`, `mqtt`, `automation`, `failsafe`, `system`). Dữ liệu này rất có giá trị khi train mô hình hành vi người dùng.
5. **Giao thức có version.** Mỗi frame có byte version. Đổi giao thức thì phải cập nhật cùng lúc spec, C, Python và test vectors.

---

## 5. Giao thức Serial: Host ⇄ Bridge

### 5.1 Lớp vật lý
- **USB native** của ESP32-S3 (USB-Serial/JTAG, `HWCDC`, VID:PID `303a:1001`). Trên Pi hiện thành `/dev/ttyACM*`. Build flag `ARDUINO_USB_CDC_ON_BOOT=1`, `ARDUINO_USB_MODE=1`.
- udev tạo symlink `/dev/easyiot-bridge` (§15). Khi có nhiều bridge thì phân biệt bằng **số serial USB** (lấy từ MAC chip): `/dev/easyiot-bridge-<mac>`.
- Baud 921600. Với CDC native thì baud không có ý nghĩa nhưng vẫn đặt cho thống nhất.
- **Lưu ý**: giữ mặc định DTR=RTS=1 khi mở cổng, và **không bao giờ để RTS=1 trong khi DTR=0**: với USB-Serial/JTAG, tổ hợp này làm reset ESP32-S3.

### 5.2 Đóng khung (framing)
```
wire  := COBS(frame) 0x00
frame := type:u8 | seq:u8 | body:bytes | crc16:u16
```
- `crc16` = CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) tính trên `type|seq|body`.
- Frame sai CRC hoặc lỗi COBS thì bỏ và tăng bộ đếm lỗi. Không gửi NAK.
- `seq` do host tăng dần (wrap 255). Response của bridge lặp lại `seq` của request. Frame bridge tự phát (RX, LOG) có `seq=0`.
- Kích thước frame giải mã tối đa: 300 byte.

### 5.3 Danh sách message
| type | Hướng | Tên | body |
|---|---|---|---|
| 0x01 | H→B | `HOST_HELLO` | `proto_ver:u8` |
| 0x81 | B→H | `BRIDGE_INFO` | `proto_ver:u8, mac:6, fw_ver:u32, rf_channel:u8, max_payload:u8` |
| 0x02 | H→B | `TX` | `dst_mac:6, data:N` (N ≤ 250; `ff:ff:ff:ff:ff:ff` = broadcast) |
| 0x82 | B→H | `TX_RESULT` | `status:u8` (0=OK có MAC-ACK, 1=NO_ACK, 2=QUEUE_FULL, 3=ERROR, 4=TOO_LONG) |
| 0x83 | B→H | `RX` | `src_mac:6, rssi:i8, data:N` |
| 0x04 | H→B | `SET_CHANNEL` | `rf_channel:u8` (1..13) |
| 0x84 | B→H | `ACK` | `status:u8` (0 = OK) |
| 0x05 | H→B | `PING` | — |
| 0x85 | B→H | `PONG` | `uptime_s:u32, rx:u32, tx:u32, tx_fail:u32, rx_drop:u32, queue_free:u8` |
| 0x86 | B→H | `LOG` | `level:u8, text:utf8` |
| 0x07 | H→B | `REBOOT` | — |

Hành vi bridge:
- Hàng đợi TX 32 phần tử, chỉ 1 frame "in-flight". Bridge gửi `TX_RESULT` khi callback gửi của ESP-NOW trả về.
- Trước khi unicast, bridge tự `esp_now_add_peer` (không mã hoá) nếu chưa có. Bảng peer dùng LRU, tối đa 16.
- Mọi frame ESP-NOW nhận được đều đẩy lên host, kèm RSSI. Bridge **không** lọc nội dung.
- Nếu không nhận được `PING` hay frame nào từ host trong 10 giây thì LED bridge báo "host lost". Bridge vẫn chạy tiếp.
- RF channel lưu trong NVS của bridge. Lúc khởi động, host luôn gửi `SET_CHANNEL` theo cấu hình của gateway.
- Host gửi `PING` mỗi 2 giây. Mất `PONG` 3 lần liên tiếp thì đóng và mở lại cổng, đặt trạng thái hệ thống `bridge_offline`.

---

## 6. Giao thức ESP-NOW: Gateway ⇄ Node

### 6.1 RF channel
- Toàn hệ thống dùng **một RF channel**, mặc định **1**, đổi được trên UI (§6.6.8).
- Node khi chưa pair sẽ **dò kênh** (§6.6.1). Node đã pair dùng kênh đã lưu, và nếu mất liên lạc lâu thì dò lại (§6.6.9).
- **Tầm 100 m**: ESP-NOW tốc độ mặc định (1 Mbps) với anten PCB thường đạt cỡ trăm mét khi **thông thoáng**, nhưng qua tường thì giảm nhiều. Các phương án, theo thứ tự nên thử:
  1. Đặt bridge ở chỗ cao, giữa nhà. Node xa dùng module có anten ngoài (WROOM-1U).
  2. Tăng công suất phát lên tối đa (`esp_wifi_set_max_tx_power(84)`, tương đương 21 dBm). Đây là **mặc định** cho cả bridge và node.
  3. **Long Range mode** (`WIFI_PROTOCOL_LR`): tầm xa hơn hẳn, nhưng tốc độ chỉ 250/500 kbps nên **tốn thời gian phát gấp khoảng 2–4 lần**, làm giảm số node mỗi bridge (§6.8). Mặc định **tắt**. Nếu bật thì phải bật ở cả bridge lẫn mọi node trên kênh đó.
- Ở M3 **PHẢI** đo RSSI và tỉ lệ mất gói thực tế ở 100 m rồi mới chốt phương án.

### 6.2 Định dạng frame (payload ESP-NOW)
```
offset size  field
0      1     ver      = 0x01
1      1     type     (§6.5)
2      1     flags    bit0 ENC: payload được mã hoá
                      bit1 ACK_REQ: bên nhận phải trả lời ACK hoặc response tương ứng
                      bit2..7 = 0
3      1     reserved = 0
4      4     epoch    u32 (0 nếu không mã hoá)
8      4     seq      u32 (0 nếu không mã hoá)
12     N     body     (ciphertext nếu ENC)
12+N   16    tag      AES-GCM tag (chỉ có khi ENC)
```
- Header 12 byte + tag 16 byte, nên **body tối đa 222 byte**.
- Frame có `ver` khác 0x01 thì bỏ (bộ lọc rẻ nhất để loại frame ESP-NOW lạ).
- Chỉ **`ANNOUNCE`, `PAIR_OFFER`** được phép gửi không mã hoá. Mọi type khác không có ENC thì **PHẢI** bỏ.

### 6.3 Mã hoá và chống replay
**Trao khoá lúc pair (ECDH)**: node và gateway mỗi bên sinh cặp khoá **X25519** tạm thời rồi trao public key qua `ANNOUNCE` và `PAIR_OFFER`.
```
shared   = X25519(priv_self, pub_peer)
node_key = HKDF-SHA256(ikm=shared, salt=node_mac(6)||bridge_mac(6), info="easyiot-v1-node-key", L=16)
```
- Kẻ nghe lén thụ động không suy ra được khoá. Tấn công MITM chủ động lúc pair vẫn có thể xảy ra, nhưng được giới hạn vì gateway chỉ pair MAC người dùng đã nhập và chỉ trong cửa sổ pair (mặc định 10 phút). Đây là mức chấp nhận được cho nhà ở.
- `node_key` lưu trong NVS của node và trong `config.db` trên Pi. **Bridge không biết khoá.**

**Mã hoá frame**: AES-128-GCM với khoá `node_key`.
```
nonce(12) = epoch(4) || seq(4) || dir(1) || 0x00 0x00 0x00
            dir = 0x01 nếu gateway→node, 0x02 nếu node→gateway
AAD       = header 12 byte
```
**Quy tắc epoch/seq** (đảm bảo không bao giờ dùng lại nonce, đồng thời chống replay):
- Mỗi bên giữ `tx_epoch` cho mỗi liên kết, **được lưu bền**, và `tx_seq` trong RAM (về 0 khi epoch mới, tăng 1 mỗi frame gửi).
  - Node: `tx_epoch` tăng 1 **mỗi lần boot** (lưu NVS).
  - Gateway: `tx_epoch` của từng node tăng 1 **mỗi khi gateway khởi động và mỗi khi nhận `HELLO`** của node đó (lưu DB).
- Bên nhận lưu `(rx_epoch, rx_seq)` mới nhất của bên kia và chỉ chấp nhận frame có `epoch > rx_epoch`, hoặc `epoch == rx_epoch && seq > rx_seq`.
  - Node lưu `rx_epoch` của gateway vào NVS (chỉ ghi khi epoch tăng, nên ít ghi). Khi boot, node chỉ chấp nhận `epoch > rx_epoch đã lưu`, tức là không tin seq cũ. Vì gateway luôn tăng epoch khi nhận `HELLO`, nên lệnh điều khiển cũ (chiều nguy hiểm) **không thể replay**.
  - Gateway lưu `(rx_epoch, rx_seq)` của node xuống DB định kỳ mỗi 60 giây và khi tắt. Rủi ro còn lại (chấp nhận được, có ghi lại): sau khi gateway crash, kẻ tấn công có thể replay telemetry cũ của node trong cửa sổ tối đa 60 giây. Chiều này không điều khiển được thiết bị.
- Giải mã lỗi (sai tag) thì bỏ frame, tăng bộ đếm `auth_fail` của node và hiện trên UI.

### 6.4 Mã hoá body
- **MessagePack** (node dùng ArduinoJson 7, Python dùng `msgpack`). Key là chuỗi ngắn 1–3 ký tự. Danh sách có cấu trúc lặp lại thì dùng mảng cho gọn.
- Số thực: float32. Giá trị không đọc được (cảm biến lỗi) thì gửi `nil`.
- Body vượt 222 byte thì bên gửi **PHẢI** tách thành nhiều frame cùng type (với `DATA` thì chia bản ghi ra nhiều frame; một bản ghi mẫu quá lớn thì tách thành nhiều bản ghi cùng `age`), hoặc dùng cơ chế chunk (CONFIG, §6.6.6).

### 6.5 Danh sách message
`G` = gateway, `N` = node. Cột "Mã" = byte `type`.

| Mã | Tên | Hướng | ENC | Body (MessagePack) | Phản hồi |
|---|---|---|---|---|---|
| 0x01 | `ANNOUNCE` | N→bcast | ✗ | `{fw:u32, hw:str, pub:bin32, ch:u8}` (`ch` = kênh đang phát) | `PAIR_OFFER` (nếu MAC đang chờ pair) |
| 0x02 | `PAIR_OFFER` | G→N | ✗ | `{pub:bin32, nid:u16, ch:u8, t:u32}` | `PAIR_CONFIRM` |
| 0x03 | `PAIR_CONFIRM` | N→G | ✓ | `{fw:u32, hw:str}` (giải mã được = khoá đúng) | `PAIR_DONE` |
| 0x04 | `PAIR_DONE` | G→N | ✓ | `{}` | — |
| 0x10 | `HELLO` | N→G | ✓ | `{fw:u32, cv:u32, rst:u8 (reset reason), up:u32}` | `HELLO_ACK` |
| 0x11 | `HELLO_ACK` | G→N | ✓ | `{t:u32 (unix s), cv:u32 (version gateway mong muốn)}` | — |
| 0x20 | `POLL` | G→N | ✓ | `{}` | `DATA` (gửi ngay một bản ghi mẫu mới) |
| 0x21 | `DATA` | N→G | ✓ | `{cv:u32, ep:u32 (epoch của node), lo:u32 (rid chưa ACK cũ nhất còn trong bộ đệm; giúp gateway vừa khởi động lại không báo gap sai cho các rid đã ACK trước đó), r:[record,...], bl:u32 (số bản ghi còn tồn trong bộ đệm), dr:u32 (tổng số bản ghi đã bị bỏ do tràn bộ đệm, cộng dồn)}`, xem §6.6.3 | `DATA_ACK` (**luôn có** ACK_REQ) |
| 0x22 | `DATA_ACK` | G→N | ✓ | `{ep:u32, a:[[rid_đầu, số_lượng],...] (các dải rid đã nhận), t:u32 (unix s)}` | — |
| 0x30 | `CMD` | G→N | ✓ | `{cid:u16, o:[[ch,op,val],...]}` (op: §7.3) | `CMD_RESULT` |
| 0x31 | `CMD_RESULT` | N→G | ✓ | `{cid:u16, r:[[ch,code,val],...]}` | — |
| 0x40 | `CFG_BEGIN` | G→N | ✓ | `{cv:u32, sz:u16, crc:u32}` | `CFG_ACK` |
| 0x41 | `CFG_CHUNK` | G→N | ✓ | `{off:u16, d:bin(≤180)}` | `CFG_ACK` |
| 0x42 | `CFG_COMMIT` | G→N | ✓ | `{cv:u32}` | `CFG_ACK` |
| 0x43 | `CFG_ACK` | N→G | ✓ | `{cv:u32, off:u16, ok:bool, err:u8, ech:u8 (id channel lỗi)}` | — |
| 0x50 | `CH_SWITCH` | G→N | ✓ | `{ch:u8, at:u16 (ms)}` → node đổi RF channel sau `at` ms | `ACK` |
| 0x60 | `IDENTIFY` | G→N | ✓ | `{s:u8}` nháy LED `s` giây | `ACK` |
| 0x61 | `REBOOT` | G→N | ✓ | `{}` | `ACK` (gửi trước khi reboot) |
| 0x62 | `UNPAIR` | G→N | ✓ | `{}` → node xoá khoá và config, quay về chờ pair | `ACK` |
| 0x7F | `ACK` | 2 chiều | ✓ | `{t:u32?}` (ACK chung cho các lệnh quản trị ở trên; dữ liệu dùng `DATA_ACK`) | — |

### 6.6 Các luồng

#### 6.6.1 Pairing
```
Node (chưa pair)                    Bridge/Gateway                         UI
  │ lặp: kênh c = 1..13               │                                     │
  │   set_channel(c)                  │                                     │
  │   bcast ANNOUNCE{pub_n, ch=c}  ──▶│ (chỉ nghe được khi c == kênh GW)    │
  │   nghe 300 ms                     │                                     │
  │                                   │◀── POST /api/pairing {mac,name,zone}│
  │                                   │  MAC nằm trong danh sách chờ?        │
  │◀── PAIR_OFFER{pub_g,nid,ch,t} ────│  có: sinh X25519, tính node_key     │
  │ tính node_key, lưu NVS            │                                     │
  │ (gw_mac, ch, key, nid)            │                                     │
  │── PAIR_CONFIRM (ENC) ────────────▶│ giải mã OK → node = PAIRED          │
  │◀── PAIR_DONE (ENC) ───────────────│                                     │
  │                                   │── đẩy config (§6.6.6) ─────────────▶│ hiển thị
```
- Một vòng dò kênh khoảng 4 giây. Node **NÊN** thử kênh 1 trước, rồi kênh lưu gần nhất (nếu có), rồi lần lượt 1..13.
- Gateway **không** trả lời `ANNOUNCE` của MAC không có trong danh sách chờ. Tuy vậy UI vẫn hiện bảng "Node đang chờ pair" (MAC, RSSI, lần thấy cuối) để người dùng đối chiếu. Pair vẫn **bắt buộc** nhập hoặc xác nhận MAC.
- Một mục chờ pair hết hạn sau `pairing.window_s` (mặc định 600 giây).
- Nếu `PAIR_CONFIRM` không tới trong 2 giây thì gateway gửi lại `PAIR_OFFER` (cùng khoá tạm), tối đa 3 lần. Node chưa nhận `PAIR_DONE` trong 3 giây thì xoá khoá tạm và tiếp tục dò kênh.
- `nid` là số nguyên 16 bit do gateway cấp, chỉ dùng để hiển thị/debug. Định danh thật của node là MAC.

#### 6.6.2 Node khởi động (đã pair)
1. Tăng `tx_epoch` trong NVS, áp dụng config đã lưu, khôi phục trạng thái output theo `def` (§7.2).
2. Gửi `HELLO`, chờ `HELLO_ACK` tối đa 500 ms, thử lại với backoff 1, 2, 4… tối đa 30 giây.
3. Nhận `HELLO_ACK` thì chuyển sang **ONLINE**. Nếu `cv` trong ACK khác `cv` của node thì chờ gateway đẩy config.

Phía gateway: nhận `HELLO` thì tăng `tx_epoch` cho node, gửi `HELLO_ACK`, ghi sự kiện `node_boot` (kèm `rst`), và nếu lệch `cv` thì bắt đầu ConfigSync.

#### 6.6.3 Dữ liệu định kỳ 1 giây, có ACK, không mất dữ liệu (store-and-forward)
**Bản ghi (record)**: đơn vị dữ liệu nhỏ nhất. Mỗi bản ghi có số thứ tự `rid` (u32, bắt đầu từ 1 trong mỗi epoch của node, tăng liên tục, không nhảy cóc).
```
record = [rid:u32, age:u32, k:u8, data]
  age : số ms tính từ lúc tạo bản ghi đến lúc gửi frame. Gateway tính ts = thời điểm nhận − age.
        → Node KHÔNG cần đồng hồ thật, chỉ cần millis().
  k=0 : bản ghi mẫu,     data = [[ch,sub,val],...]   (mọi metric của mọi channel)
  k=1 : bản ghi sự kiện, data = [[ch,sub,val,src],...] (output đổi trạng thái do nguyên nhân tại chỗ, src: §7.4)
```
**Bộ đệm trên node**: ring buffer trong **PSRAM** (mặc định 4 MB, đủ chứa nhiều giờ dữ liệu 1 giây; con số chính xác đo ở M3). Bản ghi chỉ bị xoá khỏi bộ đệm khi gateway **đã ACK**. Bộ đệm đầy thì bỏ bản ghi **cũ nhất** và tăng `dr`. Mất điện node thì bộ đệm mất (đã ghi nhận là giới hạn, xem §6.9).

**Luồng bình thường (ONLINE)**:
1. Mỗi `rep` (mặc định **1 giây**, cấu hình theo node, tối thiểu 1 giây): node đọc mọi channel, tạo bản ghi mẫu rồi đưa vào bộ đệm. Metric hệ thống (channel 0) chỉ kèm mỗi `se` bản ghi (mặc định 10).
2. Output đổi trạng thái do nguyên nhân tại chỗ (công tắc tay, hết `max_on`, failsafe, khôi phục lúc boot): node tạo **bản ghi sự kiện** ngay, không chờ đến nhịp 1 giây.
3. Node gửi frame `DATA` chứa **bản ghi mới nhất trước** (dữ liệu live luôn được ưu tiên), rồi nhét thêm bản ghi tồn đọng cũ nhất cho đủ 222 byte. Mỗi frame chờ `DATA_ACK` tối đa **150 ms**.
4. Gateway nhận frame thì ghi các bản ghi (khử trùng lặp theo `(node, ep, rid)`), rồi trả `DATA_ACK` liệt kê các dải `rid` vừa nhận. Node xoá các bản ghi đó khỏi bộ đệm.
5. Không có ACK thì bản ghi vẫn nằm trong bộ đệm và sẽ được gửi lại ở frame sau. Bản ghi không bao giờ bị bỏ chỉ vì mất ACK.

**Xả tồn đọng (backlog)**: khi `bl > 0` và đang ONLINE, ngoài frame live mỗi giây, node gửi thêm frame tồn đọng liên tục theo kiểu stop-and-wait (frame sau chỉ gửi khi frame trước đã có ACK hoặc hết timeout), tối đa `drain_fps` frame/giây (mặc định 20). Giới hạn này để không chiếm sóng của các node khác.

**Phía gateway**:
- Mỗi node có một tập dải `rid` đã nhận trong epoch hiện tại. Bản ghi trùng (do gửi lại sau khi ACK bị mất) thì vẫn trả ACK nhưng không ghi lại.
- Phát hiện **khoảng trống**: nếu thấy `rid` bị thiếu mà quá 60 giây vẫn chưa tới, hoặc `dr` tăng lên, thì ghi một dòng vào `data_gaps` (§11.2). Nhờ vậy luôn biết chính xác đoạn nào bị mất và vì sao.
- Bản ghi sự kiện còn được phát lên EventBus thành `state.changed`. Bản ghi tồn đọng (có `age` lớn) được ghi vào DB nhưng **không** làm thay đổi trạng thái live nếu đã có dữ liệu mới hơn.
- Gateway gửi `POLL` khi cần lấy mẫu ngay (ví dụ vừa mở trang node).

`DATA_ACK` đồng thời là **heartbeat ứng dụng**: node biết gateway còn sống, và trường `t` cho node biết giờ thật (chỉ để tham khảo).

#### 6.6.4 Lệnh điều khiển
```
ControlService ──▶ CommandDispatcher: CMD{cid,o} (ACK_REQ)
                   chờ CMD_RESULT 300 ms; nếu không có thì gửi lại (seq mới, cùng cid), tối đa 3 lần
Node: lưu 8 cid gần nhất. Trùng cid thì không thực thi lại, chỉ gửi lại kết quả cũ.
```
- Hết số lần thử mà không có kết quả thì trả `timeout` cho bên gọi, ghi `commands.status='timeout'`.
- Trạng thái trong `StateCache` **chỉ** cập nhật theo `CMD_RESULT` hoặc `DATA` (bản ghi mẫu/sự kiện), **không** cập nhật lạc quan (optimistic) theo lệnh gửi đi.

#### 6.6.5 Sự kiện tức thời (công tắc tay, failsafe)
- Sự kiện đi chung đường với dữ liệu: là **bản ghi sự kiện** `k=1` trong bộ đệm (§6.6.3). Vì vậy sự kiện được đảm bảo tới nơi y như dữ liệu mẫu, kể cả khi đang mất sóng.
- Input của công tắc cũng được báo (metric `input`) để phân biệt "người bấm" với "trạng thái output".

#### 6.6.6 Đẩy config (ConfigSync)
1. Gateway serialize config của node (§7.1) thành MessagePack, tính `crc32` và `sz` (tối đa 4096 byte).
2. `CFG_BEGIN` → `CFG_CHUNK` lần lượt (180 byte mỗi chunk, stop-and-wait, mỗi chunk chờ `CFG_ACK`, thử lại 3 lần) → `CFG_COMMIT`.
3. Node kiểm tra CRC, giải mã, **validate** (chân hợp lệ theo §3.3, không trùng chân, tham số đúng miền, đủ tài nguyên LEDC/I2C/UART).
   - Lỗi: `CFG_ACK{ok:false, err, ech}`, node **giữ config cũ**.
   - OK: ghi NVS (blob `cfg`, ghi atomic: ghi vào `cfg_new`, xong mới đổi con trỏ), trả `CFG_ACK{ok:true}`, rồi **reboot mềm** sau 200 ms để áp dụng sạch sẽ.
4. Gateway hiển thị trạng thái đồng bộ: `synced`, `pending`, `error(<mã lỗi>)`.

Mã lỗi `err`: 1=CRC, 2=decode, 3=pin cấm, 4=trùng chân, 5=hết tài nguyên, 6=tham số sai, 7=type không hỗ trợ, 8=quá lớn.

#### 6.6.7 Liveness
- Gateway coi node **stale** (dữ liệu cũ) nếu quá `max(3*rep, 3)` giây không nhận được frame hợp lệ. UI hiện trạng thái là "không rõ" (§12.1). Quá `max(5*rep, 5)` giây thì gửi `POLL` 2 lần; vẫn im thì đánh dấu **offline**.
- Node coi gateway **mất** nếu 5 frame `DATA` liên tiếp không có ACK (khoảng 3–5 giây). Khi đó node chuyển sang **OFFLINE**: ngừng gửi `DATA` live (bản ghi vẫn tích vào bộ đệm), gửi `HELLO` với backoff, chạy logic local, áp dụng failsafe (§8.4). Có `HELLO_ACK` thì quay lại ONLINE và xả tồn đọng.

#### 6.6.8 Đổi RF channel
UI đổi kênh, gateway gửi `CH_SWITCH{ch, at=2000}` cho **mọi node online** (chờ ACK), sau 2 giây thì `SET_CHANNEL` cho bridge. Node bị sót sẽ tự tìm lại theo §6.6.9.

#### 6.6.9 Node mất liên lạc lâu: dò lại gateway
Nếu OFFLINE quá 10 phút, node bắt đầu **dò kênh**: ở mỗi kênh, gửi `HELLO` (đã mã hoá) dạng **broadcast** rồi nghe 300 ms. Gateway nhận được `HELLO` hợp lệ trên kênh của nó thì trả `HELLO_ACK` unicast. Node lưu lại kênh mới, và lưu luôn MAC của bridge (lấy từ địa chỉ nguồn của frame).
→ Cơ chế này cũng xử lý được trường hợp **thay bridge** (MAC mới): node tin **khoá**, không tin MAC.

#### 6.6.10 Unpair
- UI bấm "Gỡ node" → gateway gửi `UNPAIR` (chờ ACK, không bắt buộc), rồi xoá khoá trong DB, đánh dấu node `removed`. **Dữ liệu lịch sử vẫn giữ.**
- Node offline lúc gỡ thì không nhận được `UNPAIR`. Khi nó quay lại, gateway bỏ qua frame (không có khoá), node rơi vào OFFLINE và LED báo đỏ. Người dùng phải **factory reset** bằng cách giữ BOOT 10 giây.
- Gateway **KHÔNG** gửi lệnh "bạn chưa pair" không mã hoá, vì bất kỳ ai cũng có thể giả lệnh đó để phá hệ thống.

### 6.7 Bảng thời gian mặc định
| Tham số | Mặc định | Ghi chú |
|---|---|---|
| `rep` (chu kỳ lấy mẫu và gửi) | **1 s** | cấu hình theo node, 1..3600 |
| Chờ `DATA_ACK` | 150 ms | không có ACK thì gửi lại ở frame sau |
| `drain_fps` (tốc độ xả tồn đọng) | 20 frame/s | |
| `se` (metric hệ thống) | mỗi 10 bản ghi | |
| Bộ đệm PSRAM của node | 4 MB | |
| Chờ `CMD_RESULT` | 300 ms × 3 lần | |
| Chờ `HELLO_ACK` | 500 ms, backoff tối đa 30 s | |
| Dwell khi dò kênh | 300 ms | |
| Cửa sổ chờ pair | 600 s | |
| Stale (UI hiện "không rõ") | `max(3*rep, 3)` s | |
| Offline (gateway nhìn node) | `max(5*rep, 5)` s + 2 lần POLL | |
| Node coi gateway mất | 5 frame `DATA` liên tiếp không ACK | |
| Bắt đầu dò lại kênh | 10 phút offline | |
| Host PING bridge | 2 s, mất 3 lần = lost | |

### 6.8 Dung lượng sóng và mở rộng "không giới hạn"
Mỗi RF channel là **một kênh vô tuyến dùng chung**, nên số node trên một bridge **có giới hạn vật lý**. Với 1 Hz và ACK cho mọi frame:
- Ước lượng **lý thuyết** ở 1 Mbps: mỗi node tốn khoảng 4–5 ms sóng/giây (frame `DATA` khoảng 150–250 byte + `DATA_ACK` + ACK của tầng MAC + backoff), tức khoảng 0,5% sóng mỗi node. Vì CSMA còn có va chạm và Wi-Fi nhà cũng chiếm sóng, **NÊN** giữ tổng tải dưới khoảng 30% → khoảng **50 node/bridge**. Nếu bật Long Range thì chỉ còn khoảng **15–25 node/bridge**. **Các số này phải đo lại ở M7**, chưa phải cam kết.
- **Cách mở rộng không giới hạn: nhiều bridge.** Pi gắn thêm bridge qua hub USB, mỗi bridge chạy **một RF channel khác nhau** (ví dụ 1, 6, 11). Mỗi node được gán cho một bridge. Gateway coi `BridgeLink` là một danh sách, và bảng `nodes` có cột `bridge_id`.
  - Pairing: mọi bridge đều nghe `ANNOUNCE`. Node mới được gán vào bridge đang ít node nhất, `PAIR_OFFER` báo cho node kênh của bridge đó.
  - Cân bằng tải sau này: dùng `CH_SWITCH` để chuyển node sang bridge/kênh khác.
- Phía Pi: 50 node × 1–2 frame/giây là khoảng 100 lần giải mã AES-GCM + msgpack mỗi giây, Pi Zero 2W xử lý nhẹ nhàng. Nút thắt thật là **dung lượng lưu trữ** (§11.3).
- v1: code hỗ trợ N bridge, nhưng nghiệm thu với 1 bridge.

### 6.9 Giới hạn đã biết của cam kết "không mất dữ liệu"
Không mất dữ liệu khi: mất sóng tạm thời, bridge/Pi khởi động lại, gateway bận. Mất trong các trường hợp sau (và **luôn được ghi nhận** trong `data_gaps`):
- Node **mất điện hoặc reboot** khi bộ đệm còn dữ liệu chưa ACK (PSRAM bị xoá). Không ghi bộ đệm ra flash vì 1 bản ghi/giây sẽ làm mòn flash rất nhanh.
- Node offline lâu đến mức tràn bộ đệm 4 MB (khi đó bỏ bản ghi cũ nhất).
- Thẻ nhớ của Pi hỏng hoặc đầy.

---

## 7. Mô hình thiết bị và cấu hình

### 7.1 Config blob đẩy xuống node (MessagePack)
```jsonc
{
  "cv": 12,             // config version (u32), gateway tăng mỗi lần sửa
  "rep": 1,             // chu kỳ lấy mẫu và gửi (s)
  "se": 10,             // metric hệ thống mỗi N bản ghi
  "df": 20,             // drain_fps
  "fo": 300,            // failsafe offline: sau bao nhiêu giây offline thì áp dụng hành động "off_on_offline" (0 = tắt tính năng)
  "ch": [               // danh sách channel
    {"i": 1, "t": 1, "p": [16],    "o": {"al": 0, "def": 0}},                 // đèn (LED qua MOSFET)
    {"i": 2, "t": 3, "p": [17],    "o": {"m": 0, "pl": 1, "al": 1, "db": 50, "tg": 1}}, // nút nhấn → toggle ch 1
    {"i": 3, "t": 4, "p": [8, 9],  "o": {}},                                   // DHT20
    {"i": 4, "t": 1, "p": [18],    "o": {"al": 0, "def": 0, "mx": 1800, "oo": 1}} // bơm, tối đa 30 phút, tắt khi offline
  ]
}
```
Gateway giữ thêm các thông tin **không** gửi xuống node: tên, kind, alias, đơn vị hiển thị, zone… (§7.6).

### 7.2 Bảng channel type (NGUỒN SỰ THẬT, C và Python phải khớp)
| `t` | Tên | `p` (chân) | `o` (tuỳ chọn) | Metric (`sub`: tên, đơn vị) |
|---|---|---|---|---|
| 0 | *system* (ngầm định, `i=0`) | — | — | 0:`uptime` s · 1:`free_heap` B · 2:`rssi_node` dBm · 3:`tx_fail` · *(gateway tự thêm `rssi_gw`)* |
| 1 | `digital_out` (MOSFET/relay) | `[pin]` | `al` active-low (0/1, **mặc định 0** = kích mức cao, đúng với MOSFET kênh N), `def` trạng thái lúc boot (0 off, 1 on, 2 khôi phục trạng thái cuối, lưu NVS), `mx` thời gian ON tối đa giây (0 = không giới hạn), `oo` tắt khi offline (0/1) | 0:`state` (0/1) |
| 2 | `pwm` (dimmer DC) | `[pin]` | `f` tần số Hz (mặc định 1000; quạt DC NÊN 25000), `r` độ phân giải bit (mặc định 10), `mn`/`mx` % giới hạn, `def`, `rp` ramp ms, `oo` | 0:`level` (%) |
| 3 | `switch_in` | `[pin]` | `m` kiểu (0 = nút nhấn: cạnh nhấn → toggle; 1 = công tắc gạt: **mỗi lần đổi mức** → toggle), `pl` pull (0 none, 1 up, 2 down), `al`, `db` debounce ms (mặc định 50), `tg` id channel đích (0 = chỉ báo sự kiện) | 0:`input` (0/1) |
| 4 | `dht20` | `[sda, scl]` | `b` I2C bus (0/1) | 0:`temperature` °C · 1:`humidity` %RH |
| 5 | `soil_cap` | `[adc_pin]` (ADC1) | `dr` raw khi khô, `wt` raw khi ướt, `n` số mẫu trung bình (mặc định 16) | 0:`moisture` % · 1:`raw` |
| 6 | `rs485_bus` **(để sau, chưa làm v1)** | `[tx, rx, de]` (`de=-1` nếu module tự đảo chiều) | `u` UART (1/2), `bd` baud, `pa` parity (0 N, 1 E, 2 O), `sb` stop bits, `to` timeout ms | 0:`errors` |
| 7 | `modbus_point` **(để sau, chưa làm v1)** | `[]` | `bus` id channel `rs485_bus`, `sid` slave id, `fc` (1, 2, 3, 4 đọc; 5, 6, 15, 16 ghi), `a` địa chỉ thanh ghi, `dt` kiểu (0 u16, 1 i16, 2 u32, 3 i32, 4 f32, 5 bit), `wo` thứ tự word (0 big, 1 little), `sc` hệ số, `of` offset (giá trị = raw·sc + of), `ps` chu kỳ đọc giây, `rw` cho phép ghi | 0:`value` |
| 8 | `ir_tx` | `[pin]` | — | (không có metric, chỉ ghi event lệnh) |

- `def`, `mx`, `oo` cũng áp dụng cho `pwm`.
- `dht20`: tối đa 1 cái mỗi bus I2C. `soil_cap`: chân phải thuộc ADC1. `modbus_point`: tối đa 32 điểm mỗi node `[GIẢ ĐỊNH]`.
- **Lấy mẫu 1 giây và tốc độ thật của cảm biến**: nếu cảm biến không đo kịp 1 giây (agent **PHẢI** tra datasheet DHT20 về chu kỳ đo tối thiểu, không đoán), node đọc theo chu kỳ tối thiểu của cảm biến, còn bản ghi 1 giây mang **giá trị đo gần nhất**. `channel_types.json` khai báo `min_interval_ms` cho từng type, để khi phân tích dữ liệu biết giá trị nào là lặp lại.
- Muốn thêm loại module mới (ví dụ IR học lệnh, dimmer AC) thì thêm `t` mới vào bảng này, kèm code C, Python và test vectors.

### 7.3 Op trong `CMD`
| op | Tên | `val` | Áp dụng |
|---|---|---|---|
| 0 | `SET` | số (digital_out 0/1; pwm 0..100) | digital_out, pwm |
| 1 | `TOGGLE` | — | digital_out, pwm (0 ↔ mức gần nhất khác 0) |
| 2 | `ON_FOR` | giây | digital_out, pwm: bật rồi tự tắt sau N giây (vd "tưới 5 phút") |
| 3 | `IR_SEND` | `[proto:str, code:u64, bits:u16, repeat:u8]` (proto là tên giao thức của IRremoteESP8266, vd `"SAMSUNG"`; node dùng `strToDecodeType`) | ir_tx |
| 4 | `MB_WRITE` | số (giá trị kỹ thuật; node quy ngược ra raw) | modbus_point có `rw=1` |
| 5 | `READ_NOW` | — | cảm biến, modbus_point: đọc ngay, kết quả nằm trong `CMD_RESULT` |

Mã kết quả `code` trong `CMD_RESULT`: 0 OK, 1 không có channel, 2 op không hợp lệ cho type này, 3 lỗi phần cứng/bus, 4 giá trị ngoài miền, 5 bận.

### 7.4 Mã nguồn sự kiện `src`
0 `cmd` (từ gateway) · 1 `manual` (công tắc tay) · 2 `max_on` (hết thời gian tối đa) · 3 `failsafe_offline` · 4 `boot_restore` · 5 `on_for_done`.
Gateway quy ra `source` dạng chữ khi ghi DB. Với `cmd`, gateway gắn thêm nguồn gốc thật (ui, voice, mqtt…) từ bảng `commands`.

### 7.5 File dùng chung giữa firmware và gateway
```
protocol/
  messages.json          # mã message ESP-NOW + serial, flags, mã lỗi config, kind bản ghi
  gpio_rules.json        # bảng §3.3: forbidden, allowed, adc1, giới hạn tài nguyên
  channel_types.json     # bảng §7.2: t, tên, chân, option + miền giá trị, metric, op
  vectors/*.json         # (chưa làm) test vector dùng chung C/Python
```
Firmware sinh header C từ JSON bằng script `firmware_node/scripts/gen_headers.py` lúc build (PlatformIO `extra_scripts`). Python đọc JSON lúc chạy. **Không chép tay hằng số ở hai nơi.**

### 7.6 Mô hình phía gateway (Entity)
- **Node**: `mac`, `nid`, `name` (vd "Phòng khách"), `zone`, `fw`, `cfg_ver`, trạng thái.
- **Channel**: `node`, `ch_id`, `type`, `pins`, `options` (chính là phần trong config blob).
- **Entity** (1 entity ứng với 1 channel có thể điều khiển hoặc đọc được):
  - `entity_id` = `<zone_slug>.<slug>` (vd `phong_khach.den_tran`), duy nhất, ổn định, dùng cho API, MQTT và LLM.
  - `name` (vd "Đèn trần"), `kind` (`light`, `fan`, `pump`, `tv`, `switch`, `sensor_climate`, `sensor_soil`, `modbus`, `generic_output`), `aliases` (vd ["đèn chính", "đèn to"]), `icon`, `voice_enabled` (bool), `confirm_required` (bool, vd bơm thì cần xác nhận khi ra lệnh bằng giọng nói).
  - Các hành động được phép suy ra từ `type` × `kind`: light/digital_out có on, off, toggle; light/pwm có thêm set_level; pump có thêm on_for; tv/ir_tx có `press(button)`.
- **Metric**: `metric_id` (số nguyên trong DB), `key` = `<entity_id>.<metric_name>` (vd `phong_khach.khi_hau.temperature`), `unit`.
- **IR button**: thuộc một entity `tv`, gồm `button` (power, vol_up…), `proto`, `code`, `bits`, `repeat`. Có thể nạp từ file preset trong `gateway/easyiot/data/ir_presets/*.yaml`. **Chỉ đưa vào preset những mã có nguồn kiểm chứng** (ghi nguồn trong file). Nếu không có thì người dùng tự nhập trên UI.

---

## 8. Firmware Node (`firmware_node/`)

### 8.1 Nền tảng
- **Arduino framework + PlatformIO**, platform chính thức `espressif32@8.0.0` = Arduino-ESP32 **core 3.3.12** (ESP-IDF 5.5). Version **pin cứng** trong `platformio.ini`.
- IRremoteESP8266 2.8.6 trên registry không build được với core 3.x, nên đang dùng master 2.9.0, pin commit `1e2f0f3`.
- Thư viện: ArduinoJson 7 (MessagePack), mbedtls có sẵn trong core (AES-GCM, X25519, HKDF; nếu thiếu `MBEDTLS_HKDF_C` thì tự viết HKDF bằng HMAC-SHA256), thư viện DHT20 (RobTillaart/DHT20 hoặc tương đương), IRremoteESP8266. (Thư viện Modbus thêm sau, khi làm RS485.)
- Agent **PHẢI** kiểm tra IRremoteESP8266 có build được với core 3.x/ESP32-S3 không. Nếu không được thì báo lại, không tự đổi thư viện một cách âm thầm.
- Bật PSRAM octal (`board_build.arduino.memory_type = qio_opi`, hoặc tương đương theo platform) để có bộ đệm store-and-forward. Board PlatformIO là cấu hình custom cho module N16R8 (`boards/easyiot-s3-n16r8.json`), vì đang dùng chip trần chứ không phải devkit.

### 8.2 Máy trạng thái
```
           ┌──────────── factory reset (giữ BOOT 10 s) ◀──── mọi trạng thái
           ▼
     ┌──────────┐ PAIR_DONE ┌────────────┐ HELLO_ACK ┌────────┐
     │ UNPAIRED │──────────▶│ CONNECTING │──────────▶│ ONLINE │
     │ dò kênh, │           │ HELLO +    │◀──────────│        │
     │ ANNOUNCE │           │ backoff    │  mất GW   └────────┘
     └──────────┘           └─────┬──────┘  (§6.6.7)
                                  │ > 10 phút
                                  ▼
                            ┌────────────┐
                            │ SEARCHING  │ dò kênh với HELLO broadcast (§6.6.9)
                            └────────────┘
```
Ở **mọi** trạng thái đã pair, logic local vẫn chạy: công tắc tay, `max_on`, đọc cảm biến, **ghi bản ghi vào bộ đệm PSRAM** (chỉ việc gửi đi là phụ thuộc trạng thái kết nối).

### 8.3 Cấu trúc chương trình (đã code: một vòng lặp hợp tác)
Thay vì nhiều task FreeRTOS, firmware chạy **một vòng lặp `loop()` không chặn**. Vì không có task nào khác chạm vào state, không cần mutex.
- `nlink::loop` (`link.cpp`): lấy frame từ queue RX, giải mã, dispatch; máy trạng thái; tạo bản ghi mỗi `rep`; uplink stop-and-wait (live trước, tồn đọng sau, theo `drain_fps`); failsafe offline.
- `chan::loop` (`channels.cpp`, khoảng 1 ms/lần): debounce input, binding công tắc → output, timer `max_on`/`ON_FOR`, ramp PWM, đọc DHT20 bất đồng bộ (request → đọc sau 100 ms).
- Callback ESP-NOW **KHÔNG ĐƯỢC** làm việc nặng, chỉ copy dữ liệu vào queue.
- Task Watchdog 10 s. Brownout để mặc định.

### 8.4 An toàn (failsafe)
- `mx` (max_on): output bật liên tục quá `mx` giây thì tự tắt và tạo bản ghi sự kiện `src=max_on`. Áp dụng cho mọi nguồn bật, kể cả công tắc tay.
- `oo` + `fo`: node OFFLINE quá `fo` giây thì tắt các output có `oo=1`, tạo bản ghi sự kiện `src=failsafe_offline` (nằm trong bộ đệm, gửi khi có kết nối lại).
- Config lỗi hoặc chưa có config: mọi chân ở trạng thái input, không kéo output.
- Khi boot: output đặt theo `def` **trước** khi kết nối mạng.

### 8.5 LED trạng thái (tuỳ chọn)
Vì dùng chip trần, LED trạng thái là **tuỳ chọn**: build flag `STATUS_LED_PIN` (−1 = không có), `STATUS_LED_TYPE` (0 = LED đơn, 1 = WS2812).
- LED đơn, phân biệt bằng kiểu nháy: UNPAIRED nháy chậm 1 Hz · CONNECTING/SEARCHING nháy 2 lần rồi nghỉ · ONLINE chớp ngắn mỗi 5 giây · OFFLINE nháy nhanh 4 Hz · Config lỗi sáng liên tục · IDENTIFY nháy 10 Hz.
- WS2812: kiểu nháy như trên, thêm màu (UNPAIRED xanh dương, CONNECTING vàng, ONLINE xanh lá, OFFLINE đỏ, config lỗi tím, IDENTIFY trắng).
- Không có LED: trạng thái chỉ xem được trên UI và qua log USB.

### 8.6 Bố cục NVS (namespace `easyiot`)
`paired` (u8), `gw_mac` (6B), `rf_ch` (u8), `key` (16B), `nid` (u16), `tx_ep` (u32), `rx_ep` (u32), `cfg` (blob), `cfg_ver` (u32), `last_st` (blob trạng thái output cho `def=2`, ghi có debounce 5 giây để giảm mòn flash).

### 8.7 Factory reset
Giữ nút reset cấu hình (build flag `RESET_BTN_PIN`, mặc định GPIO0, tức nút BOOT nếu mạch có) liên tục ≥ 10 giây khi đang chạy → LED (nếu có) sáng liên tục → xoá namespace `easyiot` → reboot về UNPAIRED.
Dự phòng khi mạch không có nút: gửi lệnh `factory-reset` qua USB serial console của node.

---

## 9. Firmware Bridge (`firmware/bridge`)
- Cùng nền tảng với node. Dùng chung lib `firmware/common/easyiot_proto` (COBS, CRC16, định nghĩa header). Bridge **không** cần phần crypto.
- Wi-Fi `WIFI_STA`, không kết nối AP, tắt power save (`WIFI_PS_NONE`), công suất phát tối đa, kênh lấy từ NVS hoặc `SET_CHANNEL`.
- Hành vi theo §5.3. Không lọc, không giải mã, không giữ trạng thái ứng dụng.
- Nối Pi qua USB native (`HWCDC`).
- LED tuỳ chọn (`STATUS_LED_PIN`): sáng = có host, nháy chậm = mất host, chớp mỗi khi TX/RX.

---

## 10. Phần mềm Gateway (`gateway/`, Python)

### 10.1 Nền tảng
- Python 3.11 (bản đi kèm Bookworm), `venv` tại `/opt/easyiot/venv`.
- Thư viện: `pyserial-asyncio-fast` (hoặc `pyserial-asyncio`), `cryptography`, `msgpack`, `pydantic` v2, `fastapi`, `uvicorn`, `pyarrow` (export), `ruff` + `pytest` + `pytest-asyncio` (dev).
- **Một tiến trình asyncio** tên `easyiotd`. Ghi SQLite bằng **một luồng writer riêng** (sqlite3 + queue) để không chặn event loop.
- Chạy được trên Windows/Linux khi dev, dùng **bridge giả** (§14.2).

### 10.2 Module
| Package | Trách nhiệm |
|---|---|
| `easyiot.bridge` | Mở cổng serial, COBS/CRC, request/response theo `seq`, PING, tự kết nối lại. Interface `BridgeLink` (bản thật + bản giả). `BridgeManager` quản lý **danh sách** bridge (§6.8) |
| `easyiot.radio` | Encode/decode frame §6.2, AES-GCM, quản lý epoch/seq, replay guard, X25519/HKDF |
| `easyiot.nodes` | `PairingManager`, `NodeSession` (trạng thái từng node, tập dải `rid` đã nhận, phát hiện khoảng trống), `DataReceiver` (khử trùng lặp, `DATA_ACK`), `Liveness`, `ConfigSync`, `CommandDispatcher` (cid, retry, timeout) |
| `easyiot.channels` | Nạp `channel_types.json` và `gpio_rules.json`, validate config, tạo config blob, ánh xạ metric |
| `easyiot.core` | `EventBus` (pub/sub nội bộ), `StateCache` (trạng thái hiện tại của mọi entity), `EntityRegistry`, `ControlService` |
| `easyiot.storage` | Schema và migration, `BatchWriter`, rollup, retention, export Parquet, backup |
| `easyiot.api` | FastAPI: REST, WebSocket, auth, phục vụ static `web/` |
| `easyiot.sim` | Bridge giả + node ảo (§14.2) |

### 10.3 EventBus: các sự kiện chuẩn
`node.online`, `node.offline`, `node.boot`, `node.paired`, `node.removed`, `node.config_status`, `telemetry` (lô metric), `state.changed` (entity, cũ → mới, `source`), `command.sent` / `command.result`, `bridge.status`, `pairing.seen`, `house.layout` (bố cục nhà 3D vừa được lưu: `updated_at`, `client`).
WebSocket `/api/ws` phát lại các sự kiện này cho UI. Sau này MQTT uplink và voice cũng nghe qua đây.

### 10.4 ControlService (cổng điều khiển duy nhất)
```python
async def execute(entity_id: str, action: str, params: dict | None,
                  source: Literal["ui","voice","mqtt","automation","system"],
                  actor: str | None = None) -> CommandOutcome
```
- Kiểm tra entity tồn tại, action được phép, tham số đúng miền, node đang online (offline thì trả lỗi ngay, **không** xếp hàng chờ `[GIẢ ĐỊNH]`).
- Ghi bảng `commands`, gọi `CommandDispatcher`, trả `CommandOutcome{ok, error, new_state, latency_ms}`.
- Action chuẩn: `turn_on`, `turn_off`, `toggle`, `set_level{level}`, `on_for{seconds}`, `press{button}` (IR), `write{value}` (Modbus), `read`.

### 10.5 File cấu hình gateway `/etc/easyiot/gateway.toml`
```toml
[[bridges]]                   # v1 chỉ có 1; thêm bridge = thêm block
port = "/dev/easyiot-bridge"
rf_channel = 1
long_range = false
[pairing]
window_s = 600
[storage]
data_dir = "/var/lib/easyiot"
hot_raw_hours = 48           # dữ liệu 1 giây giữ trong SQLite bao lâu (phần còn lại nằm trong Parquet)
archive_quota_gb = 0         # 0 = không giới hạn; > 0 thì xoá Parquet cũ nhất khi vượt quota [MỞ]
flush_interval_s = 2
[http]
host = "0.0.0.0"
port = 8080
trust_localhost = true       # kiosk trên Pi không cần đăng nhập
[time]
display_tz = "Asia/Ho_Chi_Minh"
```
Cấu hình thiết bị (node, channel, entity) **không** để ở file này mà nằm trong DB và sửa qua UI.

---

## 11. Lưu trữ dữ liệu

### 11.1 Lựa chọn
Dữ liệu 1 giây là khối lượng lớn, nên lưu theo **3 tầng**:

| Tầng | Ở đâu | Chứa gì | Giữ bao lâu |
|---|---|---|---|
| **Nóng** | `telemetry.db` (SQLite WAL), bảng `samples` | Dữ liệu thô 1 giây | `hot_raw_hours` (mặc định 48 h), dùng cho biểu đồ gần đây |
| **Lưu trữ** | `archive/` (Parquet, nén zstd) | **Toàn bộ** dữ liệu thô 1 giây, đã denormalize, sẵn sàng cho ML | Vĩnh viễn, hoặc tới khi chạm `archive_quota_gb` `[MỞ]` |
| **Tổng hợp** | `telemetry.db`, bảng `samples_1m`, `samples_1h` | avg/min/max/count | Vĩnh viễn |

- `config.db` (SQLite riêng): node, channel, entity, khoá, user, settings. Nhỏ, quan trọng, backup hằng ngày.
- `events`, `commands`, `data_gaps`, `link_stats` nằm trong `telemetry.db`, giữ vĩnh viễn (ít dòng), và được export Parquet hằng ngày.
- Thời gian lưu dạng **UTC epoch milliseconds (INTEGER)**. Chỉ đổi sang giờ Việt Nam khi hiển thị.
- Lý do không dùng InfluxDB/TimescaleDB: quá nặng cho 512 MB RAM. SQLite (nóng) cộng Parquet (lạnh) gọn, đọc thẳng được bằng pandas/polars/DuckDB, và chuyển sang hệ khác dễ.

### 11.2 Schema
`config.db`
```sql
nodes(id INTEGER PK, mac TEXT UNIQUE, nid INTEGER UNIQUE, name TEXT, zone TEXT,
      status TEXT,            -- pending|active|removed
      fw INTEGER, hw TEXT, cfg_ver INTEGER, cfg_applied_ver INTEGER, cfg_status TEXT,
      rep_s INTEGER, key BLOB, gw_tx_epoch INTEGER, rx_epoch INTEGER, rx_seq INTEGER,
      bridge_id INTEGER, paired_at INTEGER, removed_at INTEGER)
bridges(id INTEGER PK, mac TEXT UNIQUE, port TEXT, rf_channel INTEGER, long_range INTEGER)
channels(id INTEGER PK, node_id INTEGER, ch_id INTEGER, type INTEGER, pins TEXT /*json*/,
         options TEXT /*json*/, UNIQUE(node_id, ch_id))
entities(id INTEGER PK, entity_id TEXT UNIQUE, channel_id INTEGER, name TEXT, kind TEXT,
         aliases TEXT /*json*/, icon TEXT, voice_enabled INTEGER, confirm_required INTEGER)
metrics(id INTEGER PK, key TEXT UNIQUE, node_id INTEGER, channel_id INTEGER, sub INTEGER,
        name TEXT, unit TEXT, kind TEXT /*gauge|state|counter*/, created_at INTEGER)
ir_buttons(id INTEGER PK, entity_id INTEGER, button TEXT, proto TEXT, code TEXT /*hex*/,
           bits INTEGER, repeat INTEGER, source TEXT)
pairing_pending(mac TEXT PK, name TEXT, zone TEXT, created_at INTEGER, expires_at INTEGER)
users(id, username, pw_hash /*argon2 hoặc scrypt*/), settings(key PK, value)
schema_version(version)
```
`telemetry.db`
```sql
samples(metric_id INTEGER, ts INTEGER, value REAL, q INTEGER /*cờ: bit0 giờ chưa đồng bộ, bit1 bản ghi tồn đọng (age > 5 s)*/,
        PRIMARY KEY(metric_id, ts)) WITHOUT ROWID
samples_1m(metric_id, ts_minute, avg, min, max, count, PRIMARY KEY(metric_id, ts_minute)) WITHOUT ROWID
samples_1h(metric_id, ts_hour,   avg, min, max, count, PRIMARY KEY(metric_id, ts_hour))   WITHOUT ROWID
data_gaps(id INTEGER PK, node_id, ep INTEGER, rid_from INTEGER, rid_to INTEGER,
          ts_from INTEGER, ts_to INTEGER, reason TEXT /*missing|buffer_overflow|node_reboot*/)
archive_log(kind TEXT, period TEXT /*YYYY-MM-DDTHH*/, path TEXT, rows INTEGER, ok INTEGER, PRIMARY KEY(kind, period))
events(id INTEGER PK, ts, node_id, entity_id TEXT, kind TEXT /*state_change|node_boot|node_online|node_offline|config|pair|auth_fail|...*/,
       old_value REAL, new_value REAL, source TEXT, command_id INTEGER, data TEXT /*json*/)
commands(id INTEGER PK, ts, entity_id TEXT, action TEXT, params TEXT, source TEXT, actor TEXT,
         status TEXT /*ok|error|timeout|rejected*/, error TEXT, latency_ms INTEGER, attempts INTEGER)
link_stats(ts, node_id, rssi_gw, rssi_node, tx_fail, auth_fail)   -- ghi mỗi phút
```
- `metric_id` **không bao giờ dùng lại**. Đổi tên hay xoá entity thì metric cũ vẫn giữ, nên dữ liệu lịch sử vẫn tra được.
- Đổi cấu hình channel (ví dụ đổi chân) **không** tạo metric mới. Đổi `type` thì tạo metric mới.

### 11.3 Chiến lược ghi (giảm mòn thẻ SD)
- `BatchWriter` gom sample vào RAM, cứ `flush_interval_s` (2 giây) hoặc 2000 dòng thì ghi 1 transaction.
- **Chỉ gửi `DATA_ACK` sau khi dữ liệu đã nằm trong hàng đợi của `BatchWriter`.** Nếu Pi mất điện trong vòng 2 giây trước lần flush tiếp theo thì phần dữ liệu đó mất. Đây là đánh đổi giữa độ bền và độ mòn thẻ SD `[GIẢ ĐỊNH]`. Muốn chặt hơn thì phải ACK sau khi đã commit, độ trễ ACK sẽ tăng lên tới 2 giây và node phải chịu được điều đó.
- `PRAGMA journal_mode=WAL; synchronous=NORMAL;`, checkpoint định kỳ.
- `events` và `commands` ghi ngay (ít, quan trọng).
- **Ước lượng** (phải đo lại ở M4): 1 node × 8 metric × 86 400 giây ≈ 0,7 triệu dòng/ngày.
  - SQLite (khoảng 25–30 byte/dòng): khoảng **20 MB/ngày/node**. 20 node × 48 h nóng thì khoảng 0,8 GB.
  - Parquet zstd (giá trị lặp lại nhiều nên nén tốt, ước khoảng 1–3 byte/dòng): khoảng **1–2 MB/ngày/node**. 20 node thì khoảng 10–15 GB/năm.
  - Lượng ghi xuống đĩa khoảng **0,5–1 GB/ngày** với 20 node. Mức này làm thẻ SD thường mòn nhanh, nên **rất NÊN** dùng USB SSD hoặc thẻ SD high-endurance `[MỞ]`.

### 11.4 Rollup, retention, export, backup (job nền trong `easyiotd`)
| Job | Lịch | Việc |
|---|---|---|
| rollup | mỗi phút / mỗi giờ | `samples` → `samples_1m`; `samples_1m` → `samples_1h`. Tính lại phút/giờ cũ nếu có bản ghi tồn đọng đến muộn |
| archive_hourly | phút 10 mỗi giờ | Xuất **giờ trước nữa** (chừa thời gian cho bản ghi tồn đọng tới) từ `samples` ra `archive/samples/date=YYYY-MM-DD/hour=HH.parquet`, ghi `archive_log`. Nếu bản ghi tồn đọng tới sau khi giờ đó đã archive, **xuất lại cả giờ** (ghi đè file; vẫn làm được vì dữ liệu nóng giữ 48 h, lâu hơn bộ đệm node khoảng 6.6 h). Partition date/hour theo **UTC** |
| archive_daily | 00:20 hằng ngày | `events`, `commands`, `data_gaps` của hôm trước → `archive/<bảng>/date=YYYY-MM-DD.parquet` |
| hot_cleanup | mỗi giờ | Xoá `samples` cũ hơn `hot_raw_hours`, **chỉ khi** giờ đó đã có trong `archive_log` với `ok=1` |
| quota | hằng ngày | Nếu `archive_quota_gb > 0` và vượt quota thì xoá Parquet cũ nhất, ghi log cảnh báo |
| backup | 02:00 hằng ngày | `sqlite3 backup` của `config.db` → `backup/config-YYYYMMDD.db`, giữ 14 bản |

Cột của file Parquet `samples` (denormalized, dùng ngay cho ML, sắp xếp theo `entity_id, metric, ts` để nén tốt):
`ts (timestamp[ms, UTC]), node_mac, node_name, zone, entity_id, entity_kind, metric, unit, value (float32), q (uint8)`.
`events`: `ts, zone, entity_id, kind, old_value, new_value, source, actor`.
Ghi Parquet theo từng giờ nên RAM cần dùng nhỏ (khoảng 0,6 triệu dòng/giờ với 20 node).

### 11.5 Đồng hồ
Pi không có RTC. Nếu chưa đồng bộ NTP (khởi động mà không có Internet) thì đánh dấu `settings.time_synced=false` và đặt bit0 của `q` cho các sample (hiện trên UI). Có nên lắp RTC hay không là `[MỞ]`.

---

## 12. Web UI và API

### 12.1 Nguyên tắc UI
- Phục vụ bởi chính `easyiotd` tại `http://<pi>:8080`. Màn hình gắn Pi mở Chromium `--kiosk http://localhost:8080`.
- HTML + CSS + **JS thuần**, biểu đồ vẽ bằng canvas tự viết (không thư viện ngoài, không CDN, vì LAN có thể mất Internet). Không có bước build.
  - *Chốt với chủ dự án 2026-12-05 (duyệt Three.js vendored, ngoại lệ của nguyên tắc trên):* tab Violet có **mô hình nhà 3D** dùng Three.js r170 **vendored** (`web/vendor/three/`, khoảng 889 KB, không CDN, không bước build). Thư viện chỉ tải khi mở tab Violet và **không tải trên kiosk của Pi** (`?kiosk=1`), vì thiết bị xem tự render. Giao diện mặc định là **holo**; nút ở thanh trên cùng cho chọn **Holo / Blueprint** (cùng cách tương tác, khác phong cách hình ảnh), lựa chọn nhớ theo từng trình duyệt. Giao diện thường chỉ mở bằng `?theme=classic`; kiosk của Pi luôn dùng giao diện thường và không có nút đổi (chốt 2026-12-05). Node có khu vực `garden` được vẽ thành **khu vườn** (mảnh đất chữ nhật, không tường); máy bơm của node đó hiện thành bộ tưới và chỉ phun khi node xác nhận đang bật (chốt với chủ dự án 2026-12-03). Nhà nhiều tầng: tầng cũng đọc từ khu vực, `floor` hoặc không ghi là tầng trệt, `floor1` là lầu 1, `floor2` là lầu 2…; gateway không lưu thêm trường nào (chốt 2026-12-03). Khi Violet điều khiển thiết bị theo yêu cầu của người dùng trên trình duyệt đó, mô hình 3D (holo/blueprint) bay tới thiết bị và ghi kết quả **đã được node xác nhận** (hoặc thất bại, hoặc chờ xác nhận), rồi trở về góc nhìn cũ (chốt 2026-12-05). Mô hình 3D tuân thủ quy tắc không có trạng thái ảo ở dưới. Xem DEV_GUIDE §5.5–5.7.
- Giao diện **tiếng Việt**, responsive (dùng được trên điện thoại).
- Auth: đăng nhập bằng một tài khoản admin (tạo lúc cài đặt), session cookie. Truy cập từ `localhost` được miễn nếu `trust_localhost=true`. Nhiều user/phân quyền `[MỞ]`.
- **Không có trạng thái "ảo"**:
  - Trạng thái hiển thị **chỉ** lấy từ dữ liệu node đã xác nhận (`DATA`, `CMD_RESULT`). Không cập nhật lạc quan khi bấm.
  - Khi bấm điều khiển: nút chuyển sang "đang gửi…", chờ `CMD_RESULT` rồi mới đổi trạng thái. Lỗi hoặc timeout thì hiện thông báo và giữ nguyên trạng thái cũ.
  - Mỗi entity hiện "cập nhật x giây trước". Node **stale** thì entity chuyển xám với nhãn "không rõ". Node **offline** thì khoá nút điều khiển và hiện "mất kết nối".
- Dữ liệu live đẩy qua WebSocket. UI **NÊN** gộp cập nhật lại, tối đa khoảng 4 lần/giây, để Chromium trên Pi Zero 2W không bị nặng.

### 12.2 Màn hình
1. **Tổng quan**: thẻ theo zone, mỗi entity có toggle/slider/giá trị live (qua WebSocket), chấm trạng thái node.
2. **Node**: danh sách (tên, zone, MAC, online/stale/offline, RSSI, lần thấy cuối, fw, trạng thái config, **số bản ghi tồn đọng `bl`, số bản ghi đã mất `dr`, tỉ lệ ACK**); nút Identify, Reboot, POLL, Gỡ.
3. **Thêm node (pair)**: form nhập MAC (kiểm tra định dạng, chấp nhận `AA:BB:..`, `AA-BB-..`, `AABB..`), tên, zone. Kèm bảng "đang chờ pair thấy được" (MAC, RSSI). Hiện tiến trình pair theo thời gian thực.
4. **Cấu hình node**: sửa `rep`, failsafe, danh sách channel. **Bộ chọn chân** chỉ hiện chân hợp lệ, chân đã dùng bị làm mờ. Form tham số thay đổi theo type. Mỗi channel gắn entity (tên, kind, alias). Có nút "Áp dụng" để đẩy config, kèm trạng thái đồng bộ.
5. **Hiệu chuẩn ẩm đất**: hiện `raw` live, có nút "Ghi giá trị khô" và "Ghi giá trị ướt".
6. **IR/Tivi**: chọn giao thức, nhập mã cho từng nút (hoặc nạp preset), bấm thử.
7. **Dữ liệu**: chọn metric và khoảng thời gian, vẽ biểu đồ (≤ 6 h dùng dữ liệu thô, ≤ 7 ngày dùng `samples_1m`, dài hơn dùng `samples_1h`), tải CSV. Hiện đánh dấu các khoảng trống lấy từ `data_gaps`.
8. **Hệ thống**: trạng thái từng bridge (PONG stats, tải sóng ước tính), RF channel, dung lượng lưu trữ (nóng / lưu trữ / còn trống), lần archive/backup gần nhất, log.
9. *(để sau)* **Modbus**: bảng điểm của từng bus, có nút "Đọc thử".

### 12.3 REST API (tiền tố `/api`)
```
GET    /nodes                       GET /nodes/{id}
PATCH  /nodes/{id}                  {name, zone, rep_s, failsafe}
DELETE /nodes/{id}                  # unpair
POST   /nodes/{id}/actions/{identify|reboot|poll}
GET    /nodes/{id}/config           PUT /nodes/{id}/config   # channels + entities; validate rồi đẩy
GET    /gpio-rules                  GET /channel-types       # để UI dựng form
GET    /pairing                     POST /pairing {mac,name,zone}   DELETE /pairing/{mac}
GET    /pairing/seen
GET    /entities                    GET /entities/{entity_id}
POST   /entities/{entity_id}/command    {action, params}  → CommandOutcome
GET    /metrics                     GET /history?metric=KEY&from=&to=&agg=raw|1m|1h
GET    /gaps?node=&from=&to=
GET    /export/csv?metric=&from=&to=   # dữ liệu thô: đọc từ SQLite nóng + Parquet
GET    /system                      PUT /system/bridges/{id} {rf_channel, long_range}
GET    /house/layout                PUT /house/layout {land:{w,d}, rooms:{<MAC>:{x,z,w,d,f}}, client}
                                    # bố cục nhà 3D dùng chung, lưu config.db (settings), lưu sau thắng
WS     /ws                          # luồng sự kiện §10.3
```
Mọi lệnh từ UI đi qua `ControlService` với `source="ui"`.

---

## 13. Điểm mở rộng tương lai (thiết kế sẵn, chưa làm)

### 13.1 Voice + LLM (Gemini)
> **Đã làm (2026-12-01): trợ lý "Violet" trên web UI.** Đã chốt với chủ dự án:
> - Pi chưa có mic, nên mic là của **điện thoại/laptop** qua tab Violet. Gateway mở thêm **HTTPS tự ký** (cổng 8443) vì trình duyệt chỉ cho dùng mic trên HTTPS.
> - Gateway gửi audio (WAV 16 kHz) lên **Gemini Interactions API**. Model mặc định `gemini-3.8-flash` (gói miễn phí), dùng function calling để điều khiển qua `ControlService(source="voice")`.
> - Câu trả lời được đọc bằng **giọng Gemini TTS** (`gemini-3.8-flash-tts`, có tiếng Việt), gateway gửi audio về trình duyệt.
> - Violet vừa điều khiển thiết bị vừa **hỏi gì đáp nấy** (trò chuyện chung).
> - API key nhập trên trang Hệ thống.
> - Thiết bị cần xác nhận: hỏi lại, kèm nút Xác nhận/Huỷ (hoặc trả lời bằng giọng nói).
>
> Chi tiết ở [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) §5.3. Phần dưới đây là thiết kế ban đầu (tiến trình voice riêng trên Pi), vẫn giữ làm hướng khi Pi có mic.
Tiến trình riêng `services/voice` (systemd riêng, để nếu nó crash hay ngốn RAM thì không kéo `easyiotd` chết theo), giao tiếp qua Local API:
```
Mic → ghi âm (push-to-talk hoặc wake word: [MỞ]) → gửi audio cho Gemini kèm danh sách tool
    → Gemini gọi tool → voice service gọi POST /api/llm/execute
    → ControlService.execute(source="voice") → kết quả trả về Gemini → câu trả lời → TTS → loa
```
`easyiotd` cung cấp sẵn từ v1 (vì rẻ):
- `GET /api/llm/tools`: sinh **function declarations** từ `EntityRegistry` (chỉ những entity có `voice_enabled`). Schema dùng `entity_id` dạng enum, kèm mô tả có tên, alias, zone, để LLM ánh xạ được câu "bật đèn phòng ngủ" sang `phong_ngu.den_tran` + `turn_on`.
- `GET /api/llm/context`: tóm tắt trạng thái hiện tại bằng văn bản ngắn ("Phòng khách: đèn trần BẬT, 28.5°C, 70%…").
- `POST /api/llm/execute {tool, args}`: validate chặt (entity phải tồn tại, action phải hợp lệ). Entity có `confirm_required` thì trả `needs_confirmation` để voice hỏi lại người dùng.
→ LLM **không bao giờ** gửi frame hay chạm vào node trực tiếp, chỉ đi qua cổng có kiểm soát.

### 13.2 MQTT uplink lên CoreIOT (đã làm, 2026-12-01)
Đã chốt với chủ dự án:
- Server là **CoreIOT** (`app.coreiot.io:1883`, nền ThingsBoard), **không TLS**.
- Dùng **ThingsBoard Gateway API**: một device "Is gateway" với một access token (là username MQTT), nhập trên trang Hệ thống của gateway. Mỗi node là một device con mang tên node, attribute `zone` cho biết khu vực.
- Key telemetry `<entity_key>_<metric>`. Trạng thái (metric kind `state`) gửi ngay; cảm biến gửi mỗi **5 giây** (chỉnh được). Chỉ realtime, **không gửi bù** khi mất mạng.
- RPC từ dashboard: `getState/setState/getValue/setLevel/onFor/press<KEY>` và `control`, đi qua `ControlService(source="mqtt")`; phản hồi sau khi node xác nhận.

Chạy **trong** `easyiotd` (module `easyiot/uplink/mqtt.py`) thay vì tiến trình riêng như dự kiến ban đầu. Chi tiết topic và payload ở docstring của module và [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) §5.4.

### 13.3 Automation
Sẽ là module `easyiot.automation` nghe EventBus và gọi `ControlService(source="automation")`. Ngưỡng an toàn quan trọng (bơm) vẫn nằm ở node (`mx`, `oo`).

### 13.4 OTA
Chưa thiết kế. Hướng khả thi: lệnh `OTA_BEGIN` bảo node kết nối tạm Wi-Fi (SSID/PSK gửi qua kênh mã hoá) và tải firmware HTTP từ Pi. Cần chủ dự án quyết `[MỞ]`.

---

## 14. Kiểm thử

### 14.1 Tự động
- `protocol/vectors/*.json`: mỗi vector gồm tên, khoá, epoch/seq/dir, body dạng JSON, frame hex mong đợi. Dùng chung cho:
  - `pytest` (gateway/tests/test_vectors.py)
  - PlatformIO `pio test -e native` (Unity) cho `firmware/common` (COBS, CRC, header, msgpack) và crypto (chạy trên thiết bị bằng `pio test -e node`)
- Gateway: unit test cho validate config/GPIO, replay guard, ConfigSync chunking, CommandDispatcher retry/dedupe, **DataReceiver (khử trùng lặp, ACK theo dải, phát hiện khoảng trống)**, rollup, archive, hot_cleanup.
- **Test "không mất dữ liệu"** chạy trên simulator: mất gói ngẫu nhiên 20%, mất ACK ngẫu nhiên, ngắt bridge giả 10 phút rồi nối lại. Sau đó so sánh: mọi `rid` mà node ảo đã tạo phải có trong DB **đúng một lần**, chỉ trừ các trường hợp đã ghi trong `data_gaps`.
- Lint: `ruff check`, `ruff format --check`. Firmware: build cả hai env không có warning mới.

### 14.2 Simulator (bắt buộc có trước khi viết UI)
`python -m easyiot.sim`: `FakeBridge` cài cùng interface `BridgeLink`, chạy N **node ảo** viết bằng Python, cài **đầy đủ** state machine và giao thức node (pairing ECDH, HELLO, DATA + bộ đệm store-and-forward, CMD, CFG, sự kiện ngẫu nhiên giả công tắc tay, mất gói theo xác suất, giả lập tải sóng với nhiều node). Nhờ vậy:
- Agent dev và test toàn bộ gateway + UI trên Windows mà không cần phần cứng.
- Node ảo cũng là "đặc tả chạy được" để đối chiếu với firmware C.

### 14.3 Thử trên phần cứng
Checklist trong `docs/hil-checklist.md` (tạo ở M2): pair, tắt/bật bridge, rút điện node, đổi kênh, factory reset, failsafe bơm, công tắc tay lúc offline, 1000 lệnh liên tiếp với tỉ lệ lỗi < 0,5%, **đo RSSI và tỉ lệ mất gói ở 100 m**, **rút bridge 10 phút rồi cắm lại: dữ liệu 1 giây không thiếu bản ghi nào**.

---

## 15. Triển khai trên Pi
- `deploy/install.sh`: tạo user `easyiot`, venv, thư mục `/var/lib/easyiot`, `/etc/easyiot`, copy unit systemd, udev rule, cấu hình kiosk.
- `deploy/udev/99-easyiot.rules`: `SUBSYSTEM=="tty", ATTRS{idVendor}=="303a", ATTRS{idProduct}=="1001", SYMLINK+="easyiot-bridge-%s{serial}"`. Script cài đặt tạo thêm `/dev/easyiot-bridge` trỏ tới bridge đầu tiên.
- `deploy/systemd/easyiotd.service`: `Restart=always`, `MemoryMax=200M`.
- Kiosk: thêm dòng `chromium --kiosk --noerrdialogs --disable-translate http://localhost:8080` vào autostart của labwc (`~/.config/labwc/autostart`). Chờ cổng 8080 sẵn sàng rồi mới mở.
- Log hệ thống: journald với `SystemMaxUse=50M`. NÊN cài log2ram.

---

## 16. Lộ trình (milestones) và tiêu chí nghiệm thu

| M | Nội dung | Nghiệm thu |
|---|---|---|
| **M0** | Khung repo, `protocol/*.json`, lib `easyiot_proto` (COBS, CRC, header), gen header C, test vectors | `pytest` và `pio test -e native` xanh |
| **M1** | Firmware bridge + `easyiot.bridge` | Pi gửi TX broadcast, ESP thứ hai (sketch test) nhận được; PING/PONG ổn định 1 giờ |
| **M2** | `easyiot.radio` + `nodes` (pairing, HELLO, DATA/ACK store-and-forward, liveness) + **simulator** | Pair 5 node ảo, chạy 1 giờ ở 1 Hz; test "không mất dữ liệu" §14.1 đạt; replay test bị chặn |
| **M3** | Firmware node: pairing, HELLO, bộ đệm PSRAM, digital_out, switch_in, pwm, dht20, soil_cap, CMD, CFG, failsafe | Node thật pair được qua MAC; bật/tắt LED qua MOSFET < 100 ms (p95); công tắc tay hoạt động khi rút bridge; rút bridge 10 phút không thiếu bản ghi; đo được tầm ở 100 m |
| **M4** | Storage 3 tầng: SQLite nóng, archive Parquet theo giờ, rollup 1m/1h, cleanup, backup | Chạy 24 giờ với 20 node ảo ở 1 Hz; đo dung lượng thật trên đĩa; file Parquet đọc được bằng pandas |
| **M5** | Web UI + API + auth + kiosk | Toàn bộ thao tác §12.2 làm được trên điện thoại và màn hình Pi; không có trạng thái "ảo" |
| **M6** | IR tivi | Bật/tắt tivi bằng IR |
| **M7** | Hardening: watchdog, reconnect, đổi kênh, thay bridge, đo tải sóng (bao nhiêu node/bridge ở 1 Hz), `/api/llm/*` | Checklist HIL §14.3 đạt hết; có số đo node/bridge |
| **M8** *(để sau)* | RS485/Modbus | Đọc/ghi một thiết bị Modbus thật |

---

## 17. Câu hỏi còn mở và giả định cần chủ dự án xác nhận

**Câu hỏi mở `[MỞ]`** (agent không được tự quyết):
**Đã chốt với chủ dự án (v0.2)**: Arduino + PlatformIO · bridge nối Pi qua USB native · tất cả là ESP32-S3 N16R8 **chip trần** (không devkit) · Web UI + kiosk · output ON/OFF qua MOSFET (chưa dùng relay) · PWM chỉ cho tải DC · công tắc tay hỗ trợ cả nút nhấn lẫn công tắc gạt · ẩm đất capacitive analog · IR tivi dùng mã có sẵn · RS485 để sau · số node không giới hạn (mở rộng bằng nhiều bridge) · xa nhất khoảng 100 m · dữ liệu 1 giây, có ACK, không mất dữ liệu.

**Câu hỏi mở `[MỞ]`** (agent không được tự quyết):
1. **Lưu trữ**: thẻ SD (loại gì, bao nhiêu GB) hay USB SSD? Có giới hạn dung lượng cho archive (`archive_quota_gb`) không? Dữ liệu 1 giây ghi khoảng 0,5–1 GB/ngày với 20 node (§11.3).
2. **Anten / tầm 100 m**: module là loại anten PCB (WROOM-1) hay anten ngoài u.FL (WROOM-1U)? 100 m là ngoài trời thông thoáng hay qua tường?
3. **Mạch tự làm**: có nút BOOT ở GPIO0 không? Có LED trạng thái không, ở chân nào, LED đơn hay WS2812?
4. **Automation** (đất khô thì bơm, nóng thì bật quạt…) có cần trong v1 không?
5. **Hành vi khi mất kết nối và khi có điện lại**: các mặc định ở §8.4 và §7.2 (`def=0` tắt, bơm `mx`/`oo`) đã ổn chưa?
6. **Tivi**: hãng/model nào? Cần mã IR có nguồn kiểm chứng để làm preset.
7. **Nhiều tài khoản/phân quyền** trên Web UI, hay 1 admin là đủ?
8. **RTC** cho Pi có cần không (khi mất Internet thì timestamp sẽ sai)?
9. **Voice**: push-to-talk hay wake word? Mic và loa loại nào? (Chưa cần cho v1.)
10. **MQTT/server**: topic, payload, nền tảng (chủ dự án sẽ mô tả sau).
11. **OTA** cho node: có cần không, ưu tiên thế nào?
12. **Thiết bị Modbus** (khi làm RS485).
13. **Mô hình nhà 3D:** *đã chốt 2026-12-05:* chấp nhận Three.js vendored (ngoại lệ của §12.1 và quy tắc 11 trong CLAUDE.md); giữ cả `holo` và `blueprint`, chọn bằng nút, mặc định holo. Bố cục nhà (khu đất + phòng) **lưu trên gateway** (chốt 2026-12-05): mọi trình duyệt dùng chung, đồng bộ trực tiếp qua `house.layout`, lưu sau thắng; tùy chọn hiển thị vẫn lưu riêng từng trình duyệt.

**Giả định đang dùng `[GIẢ ĐỊNH]`** (đổi được):
- Pi OS Bookworm **64-bit** (cần cho wheel `pyarrow`/`cryptography`).
- Mã hoá ở **tầng ứng dụng** (AES-128-GCM + ECDH X25519) thay cho mã hoá LMK built-in của ESP-NOW, để không bị giới hạn 17 peer mã hoá.
- Node **tự đẩy** dữ liệu mỗi giây và mỗi frame đều có ACK (thay vì gateway hỏi vòng từng node).
- "Không mất dữ liệu" được hiểu là: bản ghi giữ trong bộ đệm PSRAM của node cho tới khi gateway ACK; dữ liệu tồn đọng gửi bù khi có kết nối lại. Giới hạn của cam kết này nằm ở §6.9.
- Gateway ACK sau khi dữ liệu vào hàng đợi ghi (không phải sau khi đã commit xuống đĩa), §11.3.
- Dữ liệu thô giữ trong SQLite 48 h; toàn bộ dữ liệu thô giữ vĩnh viễn trong Parquet; `samples_1m`, `samples_1h`, `events`, `commands` giữ vô thời hạn.
- Lệnh tới node đang offline **bị từ chối ngay**, không xếp hàng chờ.
- RF channel mặc định = 1, Long Range tắt, công suất phát tối đa.
- Khoảng 50 node/bridge ở 1 Hz (ước lượng lý thuyết, đo lại ở M7).
- Config blob tối đa 4 KB; bộ đệm node 4 MB PSRAM.
