# Hướng dẫn sử dụng EASYIoT

Tài liệu này hướng dẫn từ lúc nạp firmware đến lúc điều khiển thiết bị và lấy dữ liệu.
Nếu bạn là dev hoặc agent muốn sửa code, đọc [DEV_GUIDE.md](DEV_GUIDE.md).

> **Trạng thái (2026-12-01):** phần mềm gateway đã chạy trên Pi và test được bằng simulator. **Bridge đã chạy trên Pi, một node thật đã pair và gửi dữ liệu mỗi giây ổn định.** Các channel thật (đèn, công tắc, cảm biến, IR) chưa được thử trên phần cứng. Lần đầu cắm phần cứng, hãy làm theo [hil-checklist.md](hil-checklist.md) và báo lại kết quả.

---

## 1. Tổng quan

```
 Điện thoại / laptop ──LAN──┐
 Màn hình gắn Pi (kiosk) ───┤
                     Raspberry Pi Zero 2W  (easyiotd: web UI :8080, lưu dữ liệu)
                            │ USB
                     ESP32-S3 "bridge"  (chỉ thu phát ESP-NOW)
                            │ ESP-NOW (kênh 1, mã hoá AES-GCM)
          ┌─────────────────┼─────────────────┐
     Node phòng khách   Node vườn        Node phòng họp      (ESP32-S3, mỗi node 1 firmware chung)
```

- **Node** đọc cảm biến và điều khiển đèn, quạt, bơm (qua MOSFET), nhận công tắc tay, phát IR cho tivi.
- Node gửi dữ liệu **mỗi 1 giây**, mỗi gói đều có ACK. Khi mất sóng, node giữ dữ liệu trong bộ nhớ đệm (khoảng 6 giờ) và gửi bù khi có sóng lại, nên **không mất dữ liệu**.
- Màn hình chỉ hiển thị trạng thái **đã được node xác nhận**. Bấm nút thì nút hiện "đang gửi…" cho tới khi node trả lời.

## 2. Nạp firmware

Cần [PlatformIO](https://platformio.org/) (extension VS Code hoặc `pip install platformio`). Lần build đầu tự tải toolchain và thư viện, cần Internet.

### 2.1 Bridge (ESP32-S3 cắm vào Pi)
```bash
cd firmware_bridge
pio run -t upload --upload-port COM5        # Windows; Linux: /dev/ttyACM0
```
- Nạp qua **cổng USB native** của ESP32-S3 (chân GPIO19/20). Nếu chip trần chưa từng được nạp mà không nhận cổng, giữ GPIO0 xuống GND rồi cấp điện để vào chế độ nạp.
- Sau khi nạp, cắm bridge vào Pi bằng **cổng USB native đó**. Pi sẽ thấy `/dev/easyiot-bridge`.
- Tuỳ chọn trong `firmware_bridge/platformio.ini`: `STATUS_LED_PIN` (chân LED báo trạng thái), `EASYIOT_LONG_RANGE`.

### 2.2 Node
```bash
cd firmware_node
pio run -t upload --upload-port COM6
pio device monitor -b 115200               # xem MAC của node
```
Khi khởi động, node in ra dòng như sau:
```
mac=AA:BB:CC:DD:EE:FF state=UNPAIRED paired=0 ch=1 ...
```
**Ghi lại MAC này** (dán nhãn lên node), bạn sẽ cần nó để pair. Gõ `mac` vào serial monitor để in lại bất cứ lúc nào.

> **Lưu ý trên Windows (USB native):** mở serial monitor có thể làm chip reset vào chế độ nạp, khi đó màn hình im lặng hoặc chỉ hiện `waiting for download`. Mở monitor với DTR và RTS tắt: `pio device monitor -b 115200 --dtr 0 --rts 0`. Nếu chip đã kẹt ở chế độ nạp, rút điện cắm lại, hoặc chạy `esptool --chip esp32s3 --port COMx --before no-reset --after watchdog-reset read-mac`. Lệnh nạp của project đã tự dùng reset bằng watchdog.

Các tuỳ chọn build trong `firmware_node/platformio.ini`, khai báo theo mạch của bạn vì đang dùng chip trần:

| Flag | Ý nghĩa | Mặc định |
|---|---|---|
| `STATUS_LED_PIN` | chân LED trạng thái, `-1` = không có | -1 |
| `STATUS_LED_TYPE` | 0 = LED thường, 1 = WS2812 | 0 |
| `RESET_BTN_PIN` | nút factory reset (giữ 10 giây), `-1` = không có | 0 (nút BOOT) |
| `EASYIOT_LONG_RANGE` | chế độ tầm xa, phải giống bridge | 0 |

Chân dùng cho LED và nút sẽ tự bị loại khỏi danh sách chân cấu hình trên giao diện.

## 3. Cài phần mềm trên Raspberry Pi

Yêu cầu: Raspberry Pi OS 64-bit (đã thử trên Debian 13 trixie, Python 3.13) và có Internet lúc cài.

```bash
# copy thư mục repo lên Pi (ví dụ /home/pi/easyiot-src), rồi:
cd /home/pi/easyiot-src
sudo bash gateway/deploy/install.sh --kiosk     # bỏ --kiosk nếu không muốn mở UI toàn màn hình
```
Script sẽ:
- Cài code vào `/opt/easyiot`, cấu hình vào `/etc/easyiot/gateway.toml`, dữ liệu vào `/var/lib/easyiot`.
- Tạo service `easyiotd` (tự chạy khi khởi động) và udev rule cho bridge.
- Với `--kiosk`: tự mở Chromium toàn màn hình vào giao diện ở lần đăng nhập sau. Thoát kiosk bằng `Alt+F4`. Tắt hẳn: `rm ~/.config/autostart/easyiot-kiosk.desktop`.

Lệnh hay dùng:
```bash
sudo systemctl status easyiotd          # trạng thái
sudo journalctl -u easyiotd -f          # xem log
sudo systemctl restart easyiotd         # khởi động lại
sudo nano /etc/easyiot/gateway.toml     # sửa cấu hình (kênh RF, cổng web, ...), rồi restart
```

**Lần đầu vào giao diện** `http://<IP-của-Pi>:8080`: tạo tài khoản admin (mật khẩu ≥ 6 ký tự). Màn hình gắn trên Pi không cần đăng nhập. Quên mật khẩu thì đặt lại bằng:
```bash
sudo -u easyiot /opt/easyiot/venv/bin/python -m easyiot create-admin --config /etc/easyiot/gateway.toml admin
```

### Chế độ giả lập (chưa có phần cứng)
```bash
sudo systemctl start easyiot-sim        # demo 3 node ảo tại http://<IP>:8081 (dữ liệu riêng)
sudo systemctl stop easyiot-sim
```

## 4. Pair node mới

1. Cấp điện cho node. Node chưa pair sẽ tự vào chế độ chờ pair: dò lần lượt các kênh và phát tín hiệu. Nếu có LED, LED nháy chậm.
2. Trên giao diện, vào **Thêm node**, nhập **MAC**, **tên node** (ví dụ "Phòng khách") và **khu vực**, rồi bấm **Pair**.
3. Trong vài giây, node xuất hiện ở **Tổng quan** với chấm xanh. Bảng "Node đang phát tín hiệu chờ pair" giúp bạn đối chiếu MAC. Hệ thống **không bao giờ tự pair** nếu bạn chưa nhập MAC.
4. MAC đã nhập chỉ chờ trong 10 phút. Quá thời gian thì nhập lại.

Bảo mật: lúc pair, node và gateway trao đổi khoá bằng X25519. Sau đó mọi gói tin đều được mã hoá AES-128-GCM với khoá riêng cho từng node, kèm chống phát lại (replay).

## 5. Cấu hình chân (node dùng để làm gì)

Vào **Node → Cấu hình**:
- **Chu kỳ gửi dữ liệu**: mặc định 1 giây.
- **Failsafe khi mất kết nối**: sau N giây không liên lạc được master, các output có bật tuỳ chọn "Tắt khi mất kết nối" sẽ tự tắt (nên bật cho máy bơm).
- **+ Thêm channel**: chọn loại thiết bị, chân GPIO (chỉ hiện các chân hợp lệ, chân đã dùng bị làm mờ) và tên thiết bị.

| Loại | Dùng cho | Chân | Tuỳ chọn chính |
|---|---|---|---|
| Output bật/tắt | đèn, quạt, bơm qua MOSFET | 1 | kích mức thấp, trạng thái khi khởi động, thời gian bật tối đa, tắt khi mất kết nối |
| PWM (tải DC) | đèn LED dimmer, quạt DC | 1 | tần số (quạt nên dùng 25000 Hz), mức tối thiểu, thời gian chuyển mức |
| Công tắc tay | nút nhấn hoặc công tắc gạt | 1 | kiểu, điện trở kéo, chống dội, **channel đích** (công tắc điều khiển trực tiếp output đó, kể cả khi mất mạng) |
| DHT20 | nhiệt độ, độ ẩm | SDA, SCL | I2C bus 0 hoặc 1 (tối đa 1 DHT20 mỗi bus) |
| Ẩm đất capacitive | độ ẩm đất | 1 chân **ADC1 (GPIO1–10)** | giá trị khô, giá trị ướt (hiệu chuẩn) |
| Phát hồng ngoại | tivi | 1 | khai báo nút IR sau khi lưu |

Bấm **Lưu & áp dụng**: gateway kiểm tra config, gửi xuống node, node tự khởi động lại để áp dụng. Trạng thái config hiện "đã đồng bộ" là xong. Nếu báo lỗi, node vẫn giữ config cũ.

**Hiệu chuẩn ẩm đất**: cắm cảm biến ra không khí rồi bấm "Đặt làm KHÔ", nhúng vào nước rồi bấm "Đặt làm ƯỚT", sau đó bấm **Lưu**.

**Tivi (IR)**: sau khi lưu channel IR, khai báo các nút (`power`, `vol_up`…) với giao thức (ví dụ `NEC`, `SAMSUNG`, `SONY`), mã hex và số bit. Chỉ dùng mã lấy từ nguồn kiểm chứng, ví dụ tài liệu hoặc ví dụ của IRremoteESP8266, hay mã của chính remote nhà bạn.

**Tên gọi khác** và **cho phép điều khiển bằng giọng nói** dùng cho tính năng điều khiển bằng giọng nói sau này. Bật **yêu cầu xác nhận** cho máy bơm.

## 6. Điều khiển và theo dõi

- **Tổng quan**: thẻ theo từng node. Nút bật/tắt, thanh trượt PWM, nút "hẹn giờ" cho bơm, các nút IR.
  - "x giây trước" là thời điểm node xác nhận lần cuối.
  - Xám và ghi "không rõ": hơn 3 giây không có dữ liệu.
  - "mất kết nối": node offline, nút bị khoá.
- **Node**: RSSI, số bản ghi **tồn** (đang chờ gửi bù), số bản ghi **mất** (do tràn bộ đệm), trạng thái config. Có các nút Nháy LED, Khởi động lại, Gỡ.
- **Gỡ node**: node quay về chế độ chờ pair. Nếu node đang offline lúc gỡ, phải reset node bằng tay: giữ nút BOOT 10 giây, hoặc gõ `factory-reset` qua USB. Dữ liệu lịch sử vẫn được giữ.

## 7. Dữ liệu

- **Dữ liệu**: chọn đại lượng và khoảng thời gian để vẽ biểu đồ, tải CSV dữ liệu thô.
- Trên Pi (`/var/lib/easyiot`):
  - `telemetry.db` (SQLite): dữ liệu 1 giây của **48 giờ gần nhất**, bảng gộp theo phút/giờ, sự kiện, lệnh, các khoảng mất dữ liệu.
  - `archive/samples/date=YYYY-MM-DD/hour=HH.parquet`: **toàn bộ** dữ liệu thô, theo giờ UTC, đã kèm tên node, khu vực, thiết bị, đơn vị. Đọc thẳng bằng pandas:
    ```python
    import pandas as pd
    df = pd.read_parquet("archive/samples")          # cả thư mục, tự nhận partition date/hour
    df[df.entity_id == "phong_khach.khi_hau"].pivot_table(index="ts", columns="metric", values="value")
    ```
  - `archive/events/`, `archive/commands/`: lịch sử bật/tắt kèm **nguồn** (bấm UI, công tắc tay, failsafe…). Phù hợp để học thói quen sử dụng.
  - `config.db`: cấu hình (node, khoá, entity). Được backup hằng ngày vào `backup/`.
- Dữ liệu 1 giây ghi khá nhiều (khoảng 20 MB/ngày/node trong SQLite, 1–2 MB/ngày/node trong Parquet). Nên dùng thẻ SD loại high-endurance hoặc USB SSD (sửa `data_dir`).

## 8. Gửi dữ liệu lên server CoreIOT

Gateway gửi dữ liệu lên CoreIOT (`app.coreiot.io`, nền ThingsBoard) bằng MQTT theo **Gateway API**: chỉ cần **một** access token, mỗi node tự hiện thành một device trên server.

**Trên CoreIOT** (một lần):
1. Entities → Devices → **+** → Add new device. Đặt tên (ví dụ `EASYIoT Gateway`) và **tick "Is gateway"**, rồi bấm Add.
2. Mở device vừa tạo → **Copy access token** (hoặc Manage credentials để tự đặt token).

**Trên trang gateway** (Hệ thống → Kết nối server):
1. Tick **bật gửi lên server**. Broker `app.coreiot.io`, cổng `1883` (không mã hoá).
2. Dán **access token**, đặt chu kỳ gửi cảm biến (mặc định 5 giây), rồi bấm **Lưu & kết nối**. Trạng thái chuyển sang "đã kết nối".
3. Trên CoreIOT, mỗi node hiện thành một device mang **tên node** (ví dụ "Phòng khách"), loại `EASYIoT node`. Tab Attributes có `zone` (khu vực), `mac`, `status` (online/offline), `rssi`, `fw` và danh sách thiết bị của node.

**Dữ liệu gửi lên:**
- Key telemetry có dạng `<thiết_bị>_<đại_lượng>`, ví dụ `den_tran_state`, `khi_hau_temperature`, `am_dat_moisture`.
- Bật/tắt (kể cả bấm công tắc tay) được gửi **ngay**. Cảm biến gửi theo chu kỳ.
- Chỉ gửi dữ liệu **realtime**: khi mất Internet, phần bị lỡ không gửi bù lên server. Dữ liệu đầy đủ vẫn nằm trên Pi.
- Danh sách key và lệnh của từng thiết bị xem ở mục "Key telemetry và lệnh RPC" ngay trên trang Hệ thống.

**Điều khiển từ dashboard CoreIOT** (widget Single Switch, giống bài lab), với `KEY` là tên thiết bị viết hoa không dấu, ví dụ `DEN_TRAN`:

| Thiết lập widget | Giá trị |
|---|---|
| Target device | device của node (ví dụ "Phòng khách") |
| Initial state | Execute RPC `getStateDEN_TRAN`, On khi kết quả là True |
| Turn On / Turn Off | `setStateDEN_TRAN` với `true` / `false` |

Các lệnh khác: `setLevel<KEY>` (0–100, cho PWM), `onFor<KEY>` (số giây, ví dụ cho máy bơm), `press<KEY>` (tên nút IR), `getValue<KEY>` (đọc giá trị), và lệnh tổng quát `control` với params `{"entity": "den_tran", "action": "turn_on"}`. Server chỉ nhận phản hồi khi node đã thực hiện thật, nên công tắc trên dashboard không bao giờ hiện trạng thái ảo. Lệnh từ server được ghi nhận với nguồn `mqtt`.

> Đổi tên node thì trên server sẽ xuất hiện một device mới mang tên mới, device cũ chuyển sang không hoạt động. Dashboard nào đang trỏ vào device cũ cần chọn lại.

## 9. Trợ lý Violet (Google Gemini)

Violet là trợ lý giọng nói chạy trên trình duyệt của điện thoại hoặc laptop: bạn nói, Violet hiểu, điều khiển thiết bị hoặc trả lời câu hỏi bất kỳ, rồi đọc câu trả lời bằng giọng Gemini.

**Cài đặt (một lần):**
1. Lấy API key miễn phí tại [aistudio.google.com](https://aistudio.google.com) (mục Get API key).
2. Trên gateway, vào **Hệ thống → Trợ lý Violet**: dán API key, chọn giọng đọc, rồi bấm **Lưu**. Bấm **Thử** để kiểm tra; Violet sẽ trả lời và đọc thành tiếng.
   - Model mặc định: `gemini-3.8-flash` (hội thoại, nghe giọng nói, gọi lệnh điều khiển) và `gemini-3.8-flash-tts` (giọng đọc, có tiếng Việt). Cả hai đều có trong gói miễn phí tại thời điểm 2026-12. Đổi được trên trang này nếu Google đổi tên model.

**Dùng mic từ điện thoại hoặc laptop:** trình duyệt chỉ cho bật mic trên **HTTPS**.
1. Mở `https://<IP-của-Pi>:8443/#/violet` (tab Violet tự hiện đường link này khi bạn đang ở bản http).
2. Lần đầu, trình duyệt báo "kết nối không riêng tư" vì gateway dùng chứng chỉ tự ký. Bấm **Nâng cao → Vẫn truy cập** (Chrome/Android) hoặc **Hiển thị chi tiết → truy cập trang web này** (Safari/iPhone). Mỗi máy chỉ cần làm một lần.
3. Đăng nhập, mở tab **Violet**, bấm 🎤 rồi nói, bấm ■ để gửi (tối đa 30 giây). Trình duyệt sẽ hỏi quyền dùng mic ở lần đầu.

**Violet làm được gì:**
- Điều khiển: "bật đèn phòng ngủ", "tắt hết đèn phòng khách", "quạt 50 phần trăm", "tưới cây 5 phút".
- Hỏi trạng thái: "phòng ngủ đang bao nhiêu độ?", "đèn nào đang bật?". Violet nhớ vài câu gần nhất, nên nói "tắt nó đi" là hiểu.
- Hỏi đáp và trò chuyện chung như một trợ lý thông thường.
- Ngoài mic có thể gõ chữ. Bỏ chọn ô "đọc" nếu không muốn nghe giọng. Nút "Mới" bắt đầu cuộc trò chuyện mới.
- Thiết bị có bật "yêu cầu xác nhận" (ví dụ máy bơm): Violet hỏi lại và hiện nút **Xác nhận / Huỷ**. Bạn có thể bấm nút hoặc nói "có".
- Violet chỉ báo "đã bật" khi node đã thực sự xác nhận. Mọi lệnh được ghi lại với nguồn `voice`.

### 9.1 Mô hình nhà 3D (bản thử, đang chờ duyệt)
Tab Violet có thêm mô hình 3D của ngôi nhà ở bên trái. Mỗi node là một phòng, và thiết bị trong phòng hiện đúng trạng thái node đã xác nhận: đèn bật thì sáng, quạt bật thì quay, phòng mất kết nối thì xám.
- Kéo để xoay, cuộn hoặc chụm để phóng to, **bấm đúp vào một phòng** để lại gần, **bấm vào thiết bị** để bật/tắt hoặc chỉnh mức.
- **Sắp xếp phòng:** kéo phòng trên khu đất (phòng tự hít vào cạnh phòng bên cạnh), kéo **ô vuông ở góc/cạnh** để đổi kích thước, phím mũi tên để dịch 0,25 m (giữ Shift: 1 m), **Ctrl+Z** để hoàn tác. Cũng có thể nhập vị trí và kích thước (mét), đổi kích thước khu đất. Bố cục nhà được **lưu trên gateway**, nên mọi máy (điện thoại, laptop, cổng 8080 hay 8443) thấy cùng một ngôi nhà. Sửa trên máy này thì máy khác đang mở tab Violet cập nhật theo sau khoảng 1 giây. Nếu hai máy cùng sửa thì bản lưu sau cùng được giữ. Tùy chọn hiển thị (kiểu tường, mái, nhãn, chất lượng đồ hoạ, tầng đang xem) vẫn riêng cho từng máy.
- **Nhà nhiều tầng:** tầng của một phòng lấy từ ô **khu vực** của node (đặt khi thêm node, sửa ở tab Node). Ghi `floor` hoặc không ghi gì là **tầng trệt**, `floor1` là **lầu 1** (tầng ngay trên trệt), `floor2` là lầu 2… Không phân biệt hoa thường và khoảng trắng (`Floor 2` cũng được). Có thể ghi chung với vườn, ví dụ `garden floor3` là vườn sân thượng ở lầu 3. Khi đổi tầng, phòng tự được đặt lên tầng mới (ưu tiên chỗ có phòng tầng dưới đỡ).
  - Thanh **Tầng** bên phải: **Tất cả**, hoặc chọn một tầng (tầng đó hiện rõ, tầng dưới mờ, tầng trên ẩn). **Tách tầng** nâng các tầng lên cao hơn để nhìn vào bên trong.
  - Khi sắp xếp, mỗi lần chỉ làm một tầng; viền **nét đứt** là các phòng của tầng ngay dưới. Khung chọn **vàng** nghĩa là phòng có phần không có gì đỡ bên dưới; **đỏ** là tràn khu đất hoặc chồng lên phòng khác cùng tầng.
- **Khu vườn:** node có khu vực `garden` được vẽ thành mảnh vườn (không tường) với cây và chậu bonsai trang trí; máy bơm của node đó hiện thành **bộ tưới**, chỉ phun nước khi node xác nhận đang bật.
- Thanh công cụ: thời điểm (giờ thật / sáng / hoàng hôn / đêm), kiểu tường, mái nhà, nhãn, hiệu ứng thu nhỏ, **đồ hoạ cao/vừa/thấp** (máy yếu nên chọn thấp), góc nhìn.
- Nội thất được chọn tự động theo tên phòng ("phòng ngủ", "phòng khách", "phòng ăn", "bếp", "phòng tắm", "phòng làm việc"…) và chỉ để trang trí.
- Màn hình gắn với Pi (kiosk) **không hiện mô hình 3D**, để Pi luôn nhẹ. Mô hình 3D dành cho điện thoại và laptop.

**Chọn giao diện:** bấm nút **Holo / Blueprint** ở góc phải thanh trên cùng; trang sẽ tải lại với giao diện mới, và trình duyệt nhớ lựa chọn này. Mặc định là Holo. Blueprint là kiểu bản vẽ kỹ thuật, cách bấm và điều khiển y hệt Holo. Muốn dùng giao diện thường (đơn giản, sáng) thì mở trang với `?theme=classic`. Màn hình gắn với Pi luôn dùng giao diện thường.

**Giao diện hologram (Holo):**
- Thiết bị **vàng = đang bật**, xanh = đang tắt, xám = không rõ. Đồ trang trí có màu tím.
- Bấm thiết bị: camera bay lại gần và bung ra bảng điều khiển hình vòng tròn. Bấm chỗ trống hoặc phím Esc để đóng.
- Lõi **GATEWAY** trên cao: gói vàng bay xuống khi có lệnh, gói xanh lá bay lên khi node xác nhận, gói xanh lam bay lên mỗi khi node gửi dữ liệu.
- Có âm thanh (bấm nút "Âm thanh" để tắt). Âm thanh chỉ phát sau lần bấm đầu tiên trên trang.
- Khi bạn bảo **Violet** bật, tắt hay chỉnh thiết bị, mô hình 3D **bay tới đúng thiết bị đó** (cả Holo lẫn Blueprint), hiện vòng sáng và nhãn kết quả: **xanh lá** "ĐÃ BẬT/ĐÃ TẮT" (node đã xác nhận), **đỏ** "THẤT BẠI", **vàng** "CHỜ XÁC NHẬN" (khi Violet hỏi lại). Khoảng 5 giây sau, góc nhìn tự trở về như cũ. Một câu điều khiển nhiều thiết bị thì đi lần lượt từng cái; quá 4 thiết bị thì hiện toàn cảnh. Muốn dừng thì chạm hoặc xoay mô hình. Chỉ lệnh Violet nói trên chính trình duyệt đó mới làm mô hình bay tới.

**Lưu ý:** ghi âm, câu hỏi, danh sách thiết bị và trạng thái nhà được gửi lên Google để xử lý. Với gói miễn phí, Google có thể dùng dữ liệu này để cải thiện sản phẩm. Gói miễn phí cũng có giới hạn số lượt gọi; nếu quá giới hạn, Violet sẽ báo "quá giới hạn của gói miễn phí", đợi vài phút rồi thử lại.

## 10. Xử lý sự cố

| Hiện tượng | Kiểm tra |
|---|---|
| Hệ thống báo bridge "chưa kết nối" | `ls -l /dev/easyiot-bridge`. Đã nạp firmware bridge và cắm đúng cổng USB native chưa? Xem `journalctl -u easyiotd` |
| Node không pair được | MAC đúng chưa? Node có ở trạng thái UNPAIRED không (serial: `status`)? Node đã pair với gateway khác thì factory reset trước. Node quá xa? |
| Node hay "không rõ" hoặc mất kết nối | Xem RSSI trên trang Node (tệ hơn −85 dBm là yếu). Đặt bridge cao hơn, dùng module anten ngoài, thử kênh RF khác (trang Hệ thống) |
| Config báo lỗi | Đọc thông báo lỗi (ví dụ `PIN_FORBIDDEN (channel 3)`), sửa rồi lưu lại |
| Số "mất" tăng | Node đã offline quá lâu và tràn bộ đệm. Kiểm tra nguồn điện và sóng của gateway |
| Kết nối server báo "server từ chối kết nối" | Sai token, hoặc device trên CoreIOT chưa tick "Is gateway" |
| Kết nối server treo ở "chưa kết nối" | Mạng chặn cổng 1883 (thử mạng khác hoặc hotspot), hoặc Pi chưa có Internet |
| Công tắc trên dashboard báo timeout | Node đang offline, hoặc sai tên lệnh (xem bảng key/RPC trên trang Hệ thống) |
| Bấm mic báo "Mic cần HTTPS" | Đang mở bản `http://`. Mở `https://<IP>:8443/#/violet` |
| Violet báo "API key không hợp lệ" / "không tìm thấy model" | Kiểm tra key; tên model có thể đã đổi, xem danh sách model trên aistudio.google.com rồi sửa ở trang Hệ thống |
| Violet trả lời chữ nhưng không có tiếng | Ô "đọc" đang tắt, điện thoại đang im lặng, hoặc giọng đọc lỗi (dòng chữ nhỏ dưới câu trả lời ghi lý do) |
| Mô hình 3D đen, chớp, hoặc giật | Tải lại trang bằng Ctrl+F5. Nếu vẫn bị, bấm nút "Đồ hoạ" để chọn **thấp**, rồi gửi ảnh tab Console (F12) cho người phát triển |
| Cảm biến DHT20 luôn hiện "–" (null) | Kiểm tra **dây nguồn VDD/GND** của cảm biến trước. Cảm biến vẫn "trả lời" trên bus I2C nhưng mỗi lần đo lại tự khởi động lại nếu nguồn yếu hoặc hở. Sau đó mới kiểm tra SDA/SCL (chân đầu tiên trong cấu hình là SDA) |
| Ẩm đất luôn 100 % hoặc 0 % | Chưa hiệu chuẩn. Để cảm biến khô ngoài không khí, ghi giá trị raw làm "khô"; nhúng vào nước, ghi raw làm "ướt" (tải lại trang để thấy raw mới), rồi lưu. Cảm biến loại điện trở cũng dùng được, nhưng phải cấp **3,3 V** |
