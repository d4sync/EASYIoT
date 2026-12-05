# EASYIoT

Hệ thống nhà thông minh: **Raspberry Pi Zero 2W + ESP32-S3 (bridge)** làm gateway, giao tiếp **ESP-NOW** với nhiều **node ESP32-S3** (mỗi phòng một node). Pair node bằng MAC, cấu hình chân GPIO từ giao diện web, dữ liệu mỗi 1 giây có ACK và không mất dữ liệu, lưu trữ sẵn sàng cho ML. Đã chừa sẵn chỗ cho điều khiển bằng giọng nói qua LLM.

```
firmware_node/     firmware cho node (slave) — một bản dùng chung cho mọi node
firmware_bridge/   firmware cho ESP32-S3 cắm vào Pi (bộ thu phát ESP-NOW "câm")
gateway/           phần mềm trên Raspberry Pi (Python): daemon + web UI + simulator
protocol/          định nghĩa giao thức dùng chung (JSON) — nguồn sự thật cho C và Python
docs/              hướng dẫn sử dụng, tài liệu cho dev/agent, checklist thử phần cứng
spec.md            đặc tả hệ thống
CLAUDE.md          quy tắc cho AI agent làm việc trên repo
```

| Tài liệu | Dành cho |
|---|---|
| [docs/HUONG_DAN_SU_DUNG.md](docs/HUONG_DAN_SU_DUNG.md) | Người dùng: nạp firmware, cài Pi, pair node, cấu hình, xem dữ liệu |
| [docs/DEV_GUIDE.md](docs/DEV_GUIDE.md) | Dev/agent: kiến trúc như đã code, cách mở rộng, test, việc còn dở |
| [docs/hil-checklist.md](docs/hil-checklist.md) | Checklist thử trên phần cứng thật |
| [docs/HISTORY.md](docs/HISTORY.md) | Nhật ký phát triển: quyết định đã chốt, trạng thái, bài học, việc dở |
| [spec.md](spec.md) | Đặc tả chi tiết (giao thức, lưu trữ, bảo mật) |

Thử nhanh không cần phần cứng (máy Windows/Linux có Python ≥ 3.11):

```bash
cd gateway
python -m venv .venv && .venv/Scripts/activate      # Linux: . .venv/bin/activate
pip install -e ".[dev,archive]"
python -m easyiot run --sim 3 --port 8090 --data-dir ./data-sim
# mở http://localhost:8090
```
