#!/usr/bin/env bash
# EASYIoT gateway installer for Raspberry Pi OS (Debian trixie/bookworm, 64-bit).
#
#   sudo ./gateway/deploy/install.sh            # install / upgrade, enable service
#   sudo ./gateway/deploy/install.sh --kiosk    # + open the UI full screen at login (user pi)
#
# Layout: code /opt/easyiot/src, venv /opt/easyiot/venv, data /var/lib/easyiot,
#         config /etc/easyiot/gateway.toml, service easyiotd, user easyiot.
set -euo pipefail

KIOSK=0
KIOSK_USER="${SUDO_USER:-pi}"
for a in "$@"; do
  case "$a" in
    --kiosk) KIOSK=1 ;;
    *) echo "unknown option $a"; exit 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PREFIX=/opt/easyiot
DATA=/var/lib/easyiot
CONF=/etc/easyiot
SVC_USER=easyiot

echo "== EASYIoT install from $REPO"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin "$SVC_USER"
usermod -aG dialout "$SVC_USER"

mkdir -p "$PREFIX/src" "$DATA" /var/lib/easyiot-sim "$CONF"
rsync -a --delete --exclude ".venv" --exclude "__pycache__" --exclude "*.egg-info" \
  --exclude ".pytest_cache" --exclude ".ruff_cache" "$REPO/protocol" "$REPO/gateway" "$PREFIX/src/"

if [ ! -x "$PREFIX/venv/bin/python" ]; then
  python3 -m venv "$PREFIX/venv"
fi
"$PREFIX/venv/bin/pip" install --quiet --upgrade pip
# editable install: the package stays in /opt/easyiot/src/gateway so it finds ../protocol
"$PREFIX/venv/bin/pip" install --quiet -e "$PREFIX/src/gateway[archive]" \
  || "$PREFIX/venv/bin/pip" install --quiet -e "$PREFIX/src/gateway"   # pyarrow optional (CSV.gz fallback)

[ -f "$CONF/gateway.toml" ] || install -m 0644 "$REPO/gateway/deploy/gateway.toml.example" "$CONF/gateway.toml"
chown -R "$SVC_USER:$SVC_USER" "$DATA" /var/lib/easyiot-sim

install -m 0644 "$REPO/gateway/deploy/99-easyiot.rules" /etc/udev/rules.d/99-easyiot.rules
udevadm control --reload-rules && udevadm trigger --subsystem-match=tty || true

install -m 0644 "$REPO/gateway/deploy/easyiotd.service" /etc/systemd/system/easyiotd.service
install -m 0644 "$REPO/gateway/deploy/easyiot-sim.service" /etc/systemd/system/easyiot-sim.service
systemctl daemon-reload
systemctl enable easyiotd >/dev/null
systemctl restart easyiotd

# limit journal size (SD card wear)
mkdir -p /etc/systemd/journald.conf.d
printf "[Journal]\nSystemMaxUse=50M\n" > /etc/systemd/journald.conf.d/easyiot.conf
systemctl restart systemd-journald || true

if [ "$KIOSK" -eq 1 ]; then
  HOME_DIR="$(getent passwd "$KIOSK_USER" | cut -d: -f6)"
  install -m 0755 "$REPO/gateway/deploy/kiosk.sh" "$PREFIX/kiosk.sh"
  mkdir -p "$HOME_DIR/.config/autostart"
  cat > "$HOME_DIR/.config/autostart/easyiot-kiosk.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=EASYIoT kiosk
Exec=$PREFIX/kiosk.sh
X-GNOME-Autostart-enabled=true
EOF
  chown -R "$KIOSK_USER:$KIOSK_USER" "$HOME_DIR/.config/autostart"
  echo "== kiosk enabled for $KIOSK_USER (takes effect at next login). Disable: rm $HOME_DIR/.config/autostart/easyiot-kiosk.desktop"
fi

sleep 3
systemctl --no-pager --lines=5 status easyiotd || true
IP="$(hostname -I | awk '{print $1}')"
echo "== done. Web UI: http://$IP:8080  (first visit: create the admin account)"
