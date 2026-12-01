# Checklist thử trên phần cứng (HIL)

Ghi kết quả (OK, lỗi kèm log) vào cột cuối rồi gửi lại cho dev/agent. Log gateway: `sudo journalctl -u easyiotd -f`. Log node: `pio device monitor -b 115200`.

| # | Bước | Kỳ vọng | Kết quả |
|---|---|---|---|
| 1 | Nạp bridge, cắm vào Pi | `ls -l /dev/easyiot-bridge` có; trang Hệ thống: bridge "đã kết nối", có MAC | **OK 2026-12-01**: nạp từ Pi bằng esptool, handshake + PING/PONG chạy, MAC 10:20:BA:06:17:90, 0 lỗi serial. Chưa thử phát/nhận ESP-NOW (cần node) |
| 2 | Nạp node, mở serial monitor | In `mac=... state=UNPAIRED`; `status` chạy được; `psram=1` | **OK 2026-12-01** (COM9, MAC 80:B5:4E:DF:FB:9C, buffer 24385 slot, psram=1). Lưu ý: trên Windows, reset bằng RTS đưa chip vào bootloader, đã thêm `--after=watchdog-reset`; mở monitor với DTR=RTS=0 |
| 3 | Pair bằng MAC | Node lên Tổng quan trong < 10 s. **Nếu log có `PAIR_CONFIRM ... failed authentication` → lỗi tương thích X25519 (DEV_GUIDE §7.1)** | **OK**: pair mất 0.3 s, X25519/HKDF/AES-GCM tương thích; DATA mỗi 1 s, RSSI −40…−62 dBm, 0 gap. Nạp lại firmware vẫn giữ pairing |
| 4 | Cấu hình 1 output (LED qua MOSFET) + 1 công tắc (tg = output) | Config "đã đồng bộ"; node reboot 1 lần | **Một phần OK** (node phòng ăn, 1 output): phát hiện bug CRC ở fw 0.1.0, gateway đã có lớp tương thích, fw 0.1.1 đã sửa. Chưa thử công tắc tay |
| 5 | Bật/tắt từ UI | LED đổi < 100 ms; UI chỉ đổi sau khi node xác nhận | **OK**: 22–89 ms; cũng OK từ CoreIOT (MQTT) và Violet (giọng nói / Gemini) |
| 6 | Bấm công tắc tay | LED đổi; UI cập nhật; bảng events có `source=manual` | |
| 7 | Rút USB bridge 10 phút rồi cắm lại | Node OFFLINE (LED nháy nhanh), công tắc tay vẫn chạy; sau khi cắm lại: "tồn" về 0, trang Dữ liệu không có lỗ, không có dòng trong `data_gaps` | |
| 8 | Rút điện node rồi cấp lại | Node tự online lại; output về trạng thái `def`; có event `node_boot` | |
| 9 | DHT20, ẩm đất | Giá trị hợp lý; hiệu chuẩn khô/ướt hoạt động | |
| 10 | Bơm: `mx` = 60 s, bật từ UI | Tự tắt sau 60 s, event `max_on` | |
| 11 | Failsafe: `oo` = 1, `fo` = 30, rút bridge | Sau 30 s output tắt, event `failsafe_offline` khi có kết nối lại | |
| 12 | Đổi kênh RF trên trang Hệ thống | Node online lại ở kênh mới | |
| 13 | Factory reset (giữ BOOT 10 s / lệnh `factory-reset`) | Node về UNPAIRED | |
| 14 | Gỡ node trên UI khi node online | Node nhận UNPAIR, về UNPAIRED | |
| 15 | 1000 lệnh liên tiếp (script gọi API) | Tỉ lệ lỗi < 0.5% | |
| 16 | Đặt node cách bridge 100 m | Ghi lại RSSI và tỉ lệ ACK; nếu không ổn thì thử anten ngoài hoặc Long Range | |
| 17 | IR tivi | Nhập mã nút power (có nguồn kiểm chứng) → tivi bật/tắt | |
| 18 | Chạy 24 h | `archive/samples/...parquet` được tạo mỗi giờ; RAM `easyiotd` < 120 MB (`systemctl status`) | |
