# CLAUDE.md — Hướng dẫn cho agent làm việc với EASYIoT

## Dự án là gì
Hệ thống nhà thông minh gồm 2 phía:
- **Gateway (master)**: Raspberry Pi Zero 2W (Pi OS Bookworm, Wayland, có màn hình) chạy daemon Python `easyiotd`. Pi nối qua **USB native** với một (sau này có thể nhiều) **ESP32-S3 N16R8 "bridge"**, con này chỉ làm bộ thu phát ESP-NOW.
- **Node (slave)**: nhiều ESP32-S3 N16R8, thường mỗi phòng một node, **chip trần trên mạch tự làm** (không phải devkit: không giả định có LED hay nút onboard). Có output ON/OFF qua **MOSFET** (đèn, quạt, bơm; giai đoạn này chưa dùng relay), PWM cho tải DC, công tắc tay, DHT20, cảm biến ẩm đất capacitive, IR phát cho tivi. RS485/Modbus để sau.

Node pair với gateway bằng cách **người dùng nhập MAC** trên Web UI. Chân GPIO của node được **cấu hình động** từ UI, firmware node là một bản dùng chung.

**Yêu cầu cốt lõi về dữ liệu**: node gửi dữ liệu **mỗi 1 giây**, **mọi frame dữ liệu đều có ACK**, **không được mất dữ liệu**. Bản ghi nằm trong bộ đệm PSRAM của node cho tới khi được ACK, và được gửi bù khi có kết nối lại (spec §6.6.3). UI **không bao giờ hiển thị trạng thái "ảo"**: chỉ hiển thị trạng thái node đã xác nhận, kèm độ cũ của dữ liệu (spec §12.1).

**Tài liệu gốc là [spec.md](spec.md). Đọc spec trước khi làm bất cứ việc gì.** Spec và code mâu thuẫn nhau thì spec thắng, hoặc hỏi lại chủ dự án.

## Phạm vi hiện tại
- ĐANG LÀM: giao tiếp gateway ⇄ node (ESP-NOW), pairing, cấu hình qua Web UI, lưu trữ dữ liệu.
- ĐÃ LÀM thêm: MQTT uplink lên CoreIOT qua ThingsBoard Gateway API (`gateway/easyiot/uplink/mqtt.py`, spec §13.2), chưa thử với server thật.
- ĐÃ LÀM thêm: trợ lý **Violet** (Gemini Interactions API, mic trên trình duyệt qua HTTPS tự ký cổng 8443, giọng đọc Gemini TTS) — `gateway/easyiot/assistant/`, spec §13.1, DEV_GUIDE §5.3. Đã chạy với Gemini thật: text, TTS, function calling điều khiển đèn thật; có model dự phòng khi quá tải hoặc mất mạng.
- Firmware node hiện tại là **0.1.1** (sửa bug đọc uint32). Các node đang chạy 0.1.0 cần nạp lại khi có dịp; gateway có lớp tương thích tạm (DEV_GUIDE §7).
- CHƯA LÀM (chỉ giữ điểm tích hợp, không code tính năng): automation, OTA, RS485/Modbus, chạy nhiều bridge (nhưng code phải sẵn sàng cho N bridge).
- Tiến độ theo milestone M0–M8 ở spec §16. Làm theo thứ tự đó, đừng nhảy cóc.

## Quy tắc bắt buộc
1. **Không bịa.** Gặp điểm spec ghi `[MỞ]`, hoặc yêu cầu mơ hồ, thì **hỏi chủ dự án**, không tự chốt. Tự chốt một chi tiết kỹ thuật nhỏ thì ghi rõ trong câu trả lời, và nếu quan trọng thì đánh dấu `[GIẢ ĐỊNH]` trong spec.
2. **Không tự nghĩ ra số liệu phần cứng** như mã IR, thanh ghi Modbus, chân board. Phải có nguồn kiểm chứng, hoặc để người dùng nhập.
3. **Giao thức là hợp đồng.** Thay đổi frame, message, channel type hay op nào thì cập nhật **trong cùng một thay đổi**: `spec.md` + `protocol/*.json` + code C + code Python + `protocol/vectors/`. Thay đổi phá tương thích thì phải tăng byte `ver`.
4. **Hằng số dùng chung** (luật GPIO, channel types) chỉ sống ở `protocol/*.json`. C sinh header từ JSON, Python đọc JSON. Cấm chép tay hằng số ở hai nơi.
5. **Bridge phải câm**: không giải mã, không pairing, không giữ trạng thái ứng dụng. Logic để trên Pi.
6. **Mọi lệnh điều khiển** (UI, voice, MQTT, automation) phải đi qua `ControlService.execute()` kèm `source`. Không module nào được gửi `CMD` thẳng xuống radio.
7. **An toàn thiết bị**: không bỏ hay nới các failsafe (`max_on`, tắt khi offline, output mặc định lúc boot) khi chưa được đồng ý. Callback ESP-NOW không được làm việc nặng. Chân LED trạng thái và nút reset là build flag (`STATUS_LED_PIN`, `RESET_BTN_PIN`), không hard-code.
8. **Không dùng mã hoá built-in của ESP-NOW (LMK)**. Mã hoá làm ở tầng ứng dụng (AES-128-GCM, ECDH X25519), xem spec §6.3. Không bao giờ dùng lại nonce.
9. **Không được làm mất dữ liệu một cách âm thầm.** Không xoá bản ghi khỏi bộ đệm node khi chưa có ACK. Gateway chỉ ACK sau khi dữ liệu đã vào hàng đợi ghi. Không xoá dữ liệu nóng khi giờ đó chưa archive thành công. Mọi trường hợp mất dữ liệu đều phải được ghi vào `data_gaps`.
10. **Không cập nhật trạng thái lạc quan** (optimistic) ở bất cứ đâu, cả gateway lẫn UI.
11. **Tài nguyên Pi Zero 2W có hạn** (512 MB RAM): không thêm dependency nặng, không dùng framework JS cần bước build, UI không được tải từ CDN (vendored vào repo).
12. Không commit khoá, mật khẩu, file `*.db`, dữ liệu archive/export.

## Trạng thái hiện tại (cập nhật 2026-12-03)
- **Đã code:** M0–M5 phía gateway (giao thức, pairing, DATA/ACK không mất dữ liệu, lệnh, config sync, lưu trữ 3 tầng, web UI, auth, hook LLM, simulator). Firmware bridge và node đủ tính năng v1 (trừ RS485). Bật/tắt, config sync và DHT20 đã chạy trên phần cứng thật.
- **Phần cứng (2026-12-03):**
  - **Bridge trên Pi đã được thay** bằng con MAC `A4:CB:8F:F1:32:30` (`/dev/ttyACM1`). Con cũ `10:20:BA:06:17:90` không còn trên Pi.
  - Node **"phòng tắm"** (MAC `28:84:85:83:B2:1C`, fw 0.1.1) đang online, có đèn, quạt, DHT20 và cảm biến ẩm đất loại điện trở ở GPIO2 (chưa hiệu chuẩn).
  - 3 node cũ đang **offline**. Nghi do lỗi firmware: node ở `CONNECTING` không bao giờ chuyển sang dò lại bridge (DEV_GUIDE §7 mục 12, chưa sửa).
- **Web mới (chưa commit; đã triển khai lên Pi 2026-12-05):**
  - Mô hình **nhà 3D** ở tab Violet (Three.js vendored, **chủ dự án đã duyệt 2026-12-05**, ngoại lệ của quy tắc 11).
  - Giao diện **hologram** (mặc định) kèm âm thanh, và giao diện **blueprint** (bản vẽ kỹ thuật 3D, cùng cách tương tác). Chọn bằng nút **Holo / Blueprint** ở thanh trên cùng; giao diện thường chỉ còn qua `?theme=classic`; kiosk luôn dùng giao diện thường.
  - Node có khu vực `garden` được vẽ thành **khu vườn** (cây, bonsai, máy bơm hiện thành bộ tưới). Hai gateway giả lập 8091/8092 có node thứ 4 "Vườn".
  - **Nhà nhiều tầng** đọc từ khu vực (`floor` = trệt, `floor1` = lầu 1…), **không sửa gateway**. Chế độ sắp xếp theo từng tầng: tay nắm đổi kích thước, hít cạnh, phím mũi tên, Ctrl+Z. Giả lập: Phòng ngủ có khu vực `floor1`.
  - Kiosk trên Pi dùng `?kiosk=1` nên không tải 3D.
  - Chi tiết ở DEV_GUIDE §5.5–5.7; kiểm tra UI bằng `gateway/tools/ui_shots.py`.
- **Violet (chưa commit, chưa lên Pi):** mô tả thiết bị theo phòng (tên node) + tầng (đọc từ khu vực), `llm.place()`. Quy tắc đọc tầng có ở **hai nơi** (`house3d.js` `floorOf` và `llm.floor_of`), phải giữ khớp nhau.
- **Đọc ngay:** [docs/HISTORY.md](docs/HISTORY.md) (nhật ký các phiên: quyết định đã chốt, trạng thái phần cứng, bài học, việc dở, **câu hỏi đang chờ chủ dự án trả lời**), [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) (kiến trúc như đã code, công thức mở rộng, §7 danh sách việc dở và rủi ro), [docs/hil-checklist.md](docs/hil-checklist.md).
- Pi dev: `192.168.137.130` (Debian 13 trixie, Python 3.13, labwc). Gateway cài ở `/opt/easyiot`, service `easyiotd`, demo `easyiot-sim` (cổng 8081). Lưu ý: `/dev/ttyACM0` trên Pi là một Raspberry Pi Pico, **không phải** bridge. SSH user `pi` dùng mật khẩu (hỏi chủ dự án, không ghi vào repo).
- **Shader WebGL:** luôn kẹp đối số của `pow()` và mẫu số. Một điểm ảnh NaN sẽ bị bloom bôi đen cả màn hình (lỗi chỉ xuất hiện trên GPU thật, không tái hiện được trong Chrome headless).

## Cấu trúc repo
```
spec.md, CLAUDE.md, README.md, .gitignore
protocol/            messages.json, channel_types.json, gpio_rules.json  ← nguồn sự thật dùng chung C + Python
firmware_bridge/     PlatformIO: ESP32-S3 bridge (src/main.cpp, src/cobs.h, boards/easyiot_s3_n16r8.json)
firmware_node/       PlatformIO: node (src/link.cpp giao thức, channels.cpp, recbuf.cpp, crypto.cpp...;
                     scripts/gen_headers.py sinh src/gen/protocol_gen.h từ protocol/*.json)
gateway/             Python package `easyiot` + tests/ + deploy/ (install.sh, systemd, udev, kiosk) + tools/ (ui_shots.py)
  easyiot/web/       app.js, style.css, index.html; house3d.js (3D tab Violet), holo.css (giao diện holo),
                     blueprint.css (giao diện blueprint, nạp sau holo.css),
                     vendor/three/ (Three.js r170 + addons, vendored)
docs/                HUONG_DAN_SU_DUNG.md (người dùng), DEV_GUIDE.md (dev/agent), HISTORY.md (nhật ký), hil-checklist.md
```

## Lệnh thường dùng
```bash
# Gateway (Python ≥ 3.11)
cd gateway && python -m venv .venv && . .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -e ".[dev,archive]"
pytest -q                                   # test (gồm end-to-end trên simulator)
ruff check .
python -m easyiot run --sim 3 --port 8090 --data-dir ./data-sim   # UI + 3 node ảo, không cần phần cứng
python -m easyiot run --config deploy/gateway.toml.example         # chạy thật (cần bridge)
python -m easyiot ports                     # liệt kê cổng serial giống bridge

# Firmware (PlatformIO: platform espressif32@8.0.0 = Arduino core 3.3.x)
cd firmware_node   && pio run
cd firmware_bridge && pio run
pio run -t upload --upload-port <COMx>      # chỉ khi người dùng yêu cầu nạp

# Triển khai lên Pi (từ bản repo trên Pi)
sudo bash gateway/deploy/install.sh [--kiosk]
```

## Quy ước code
- **Python**: 3.11, asyncio, type hints đầy đủ, pydantic v2 cho model và API, `ruff` (line length 100). Không chặn event loop: SQLite ghi qua writer thread, serial dùng asyncio. Log bằng `logging`, không dùng `print`.
- **C++ firmware**: Arduino, **một vòng lặp hợp tác** (callback ESP-NOW chỉ đẩy vào queue), không chặn quá vài ms, không cấp phát động trong vòng lặp nóng. Bản tin gửi đi viết bằng `mp.h`, bản tin nhận đọc bằng ArduinoJson. Hằng số giao thức lấy từ `gen/protocol_gen.h`. Tên file `snake_case`, class `PascalCase`.
- **Thời gian**: lưu UTC epoch milliseconds, chỉ đổi sang `Asia/Ho_Chi_Minh` khi hiển thị. Node không cần đồng hồ thật: mỗi bản ghi mang `age` (ms), gateway tính `ts = thời điểm nhận − age`.
- **Lưu trữ 3 tầng**: SQLite nóng (48 h dữ liệu thô) → Parquet theo giờ (toàn bộ dữ liệu thô, vĩnh viễn) + rollup 1m/1h (spec §11).
- **Định danh**: node định danh bằng MAC; entity bằng `entity_id` dạng `<zone>.<slug>` (ASCII không dấu); `metric_id` không bao giờ dùng lại.
- **Ngôn ngữ**: UI và tài liệu viết tiếng Việt; tên biến, hàm, commit message viết tiếng Anh.
- Mỗi tính năng phải có test. Với logic giao thức, test trên simulator trước rồi mới thử phần cứng.

## Môi trường dev
- Máy dev chạy Windows (VS Code). Gateway phải chạy được trên Windows bằng simulator. Code chỉ dành cho Pi (systemd, udev, đường dẫn `/dev/...`) phải nằm sau cấu hình, không hard-code.
- Không có phần cứng trong môi trường của agent: không được tuyên bố "đã chạy trên phần cứng" nếu chưa có kết quả thật từ người dùng.

## Khi kết thúc một task
- Chạy test và lint liên quan, báo kết quả thật (kể cả khi fail).
- Nếu thay đổi làm lệch spec thì cập nhật spec trong cùng thay đổi, hoặc nêu rõ để chủ dự án quyết.
- Liệt kê các `[GIẢ ĐỊNH]` mới phát sinh.
