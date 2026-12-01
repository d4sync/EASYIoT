#!/usr/bin/env bash
# Opens the EASYIoT UI full screen on the Pi's display (Wayland/labwc).
# Started by ~/.config/autostart/easyiot-kiosk.desktop. Exit kiosk: Alt+F4.
URL="${1:-http://localhost:8080}"
for _ in $(seq 1 60); do  # wait for the gateway (max ~2 min)
  curl -fs -o /dev/null "$URL/api/auth/status" && break
  sleep 2
done
exec chromium --kiosk --noerrdialogs --disable-infobars --no-first-run \
  --ozone-platform=wayland --password-store=basic \
  --disable-features=Translate --check-for-update-interval=31536000 \
  --renderer-process-limit=1 "$URL"
