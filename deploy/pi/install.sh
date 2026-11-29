#!/usr/bin/env bash
set -euo pipefail
PACKAGE="$(cd "$(dirname "$0")/.." && pwd)"
python3 "$PACKAGE/deploy/verify.py"
if [[ "${1:-}" == --check ]]; then exit 0; fi
if [[ "$(id -u)" == 0 ]]; then
  echo 'Run as the normal Pi user, without sudo. The installer requests sudo when needed.' >&2
  exit 1
fi
if [[ "$(uname -s)" != Linux || "$(uname -m)" != aarch64 ]]; then
  echo 'Requires Raspberry Pi OS (64-bit), Trixie. A 32-bit OS cannot run this bundle.' >&2
  exit 1
fi
source /etc/os-release
if [[ "${VERSION_CODENAME:-}" != trixie ]] || ! grep -q 'Raspberry Pi' /proc/device-tree/model; then
  echo 'This installer targets Raspberry Pi OS Trixie on a Raspberry Pi.' >&2
  exit 1
fi
KIOSK_USER="$(id -un)"
case "$HOME:$KIOSK_USER" in *[[:space:]%]* ) echo 'Use a home directory and username without spaces or percent signs.' >&2; exit 1;; esac
ROOT="$HOME/.local/share/round-carplay-pi"
CONFIG="$HOME/.config/round-carplay-deploy/settings.json"
if [[ ! -f "$PACKAGE/private/identity/offline-mfi/identity.pk8" && ! -f "$ROOT/private/identity/offline-mfi/identity.pk8" ]]; then
  echo 'Private accessory identity is missing. Use the private bundle built on your Mac.' >&2
  exit 1
fi
PREBUILT_BRIDGE=0
if python3 - "$PACKAGE/playport/linux/bt-bridge/bt-bridge" <<'PY'
from pathlib import Path
import struct
import sys
path = Path(sys.argv[1])
header = path.read_bytes()[:20] if path.is_file() else b''
sys.exit(0 if len(header) == 20 and header[:6] == b'\x7fELF\x02\x01' and
         struct.unpack('<H', header[18:20])[0] == 183 else 1)
PY
then
  PREBUILT_BRIDGE=1
fi
BUILD_PACKAGES=()
if [[ "$PREBUILT_BRIDGE" == 0 ]]; then
  BUILD_PACKAGES=(libbluetooth-dev build-essential cargo pkg-config libdbus-1-dev)
fi
sudo -v
if [[ "${1:-}" == --offline ]]; then
  for command in cage chromium node java nmcli python3 tesseract curl rfkill iw grim btmon tcpdump; do
    command -v "$command" >/dev/null || { echo "Missing runtime: $command; install online first." >&2; exit 1; }
  done
else
  sudo apt-get update
  sudo apt-get install --yes --no-install-recommends \
    cage chromium nodejs openjdk-21-jre-headless bluez \
    python3 python3-dbus python3-gi tesseract-ocr tesseract-ocr-eng network-manager dbus-user-session \
    libpam-systemd curl rfkill iw grim tcpdump dnsmasq-base avahi-daemon libnss-mdns "${BUILD_PACKAGES[@]}"
fi
node -e 'if(Number(process.versions.node.split(".")[0])<20)process.exit(1)'
java -version
umask 077
mkdir -p "$ROOT/releases" "$ROOT/private/identity/offline-mfi" "$ROOT/state"
if [[ -d "$PACKAGE/private" ]]; then
  # Identity and brightness credentials remain outside releases and rollback.
  python3 - "$PACKAGE/private" "$ROOT/private" <<'PY'
from pathlib import Path
import shutil
import sys
source, target = map(Path, sys.argv[1:])
for path in source.rglob('*'):
    if path.is_file():
        destination = target / path.relative_to(source)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not destination.exists():
            shutil.copyfile(path, destination)
        destination.chmod(0o600)
PY
fi
chmod -R go-rwx "$ROOT/private"
if [[ ! -f "$ROOT/private/identity/offline-mfi/certificate.p7b" ]]; then
  echo 'Accessory certificate is missing.' >&2; exit 1
fi
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["builtAt"].replace(":", "").replace(".", "-"))' "$PACKAGE/manifest.json")-$$"
RELEASE="$ROOT/releases/$VERSION"
mkdir -p "$RELEASE"
cp -R "$PACKAGE/dashboard" "$PACKAGE/playport" "$PACKAGE/deploy" "$PACKAGE/manifest.json" "$RELEASE/"
if [[ -f "$PACKAGE/release.json" ]]; then cp "$PACKAGE/release.json" "$RELEASE/"; fi
if [[ "$PREBUILT_BRIDGE" == 0 ]]; then
  if [[ ! -x "$HOME/.cargo/bin/cargo" ]]; then
    if [[ "${1:-}" == --offline ]]; then
      echo 'Install Rust stable with rustup before an offline source installation.' >&2; exit 1
    fi
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o "$ROOT/state/rustup-init.sh"
    RUSTUP_INIT_SKIP_PATH_CHECK=yes sh "$ROOT/state/rustup-init.sh" -y --profile minimal --default-toolchain stable
  fi
  export PATH="$HOME/.cargo/bin:$PATH"
  bash "$RELEASE/playport/linux/bt-bridge/build.sh"
else
  echo 'Using verified prebuilt Linux ARM64 Bluetooth bridge; no Rust build needed.'
fi
chmod 0755 "$RELEASE/playport/linux/bt-bridge/bt-bridge"
chmod 0755 "$RELEASE/deploy/diagnose-connection.py"
chmod 0755 "$RELEASE/playport/bin/server"
if [[ ! -f "$CONFIG" ]]; then python3 "$RELEASE/deploy/launch.py" configure; fi
if [[ -f "$ROOT/private/brightness.json" ]]; then
  # A controller keeps its identity across Pi replacements. Normalize legacy
  # DHCP addresses and check discovery without any CarPlay or Wi-Fi operations.
  if ! python3 "$RELEASE/deploy/brightness.py" setup; then
    echo 'Brightness profile saved. Power the XIAO on the same Wi-Fi and retry brightness.py status.'
  fi
fi
# Build and configure successfully before replacing the current release.
if [[ -L "$ROOT/current" ]]; then
  ln -sfn "$(readlink "$ROOT/current")" "$ROOT/previous.new"
  mv -Tf "$ROOT/previous.new" "$ROOT/previous"
fi
ln -sfn "$RELEASE" "$ROOT/current.new"
mv -Tf "$ROOT/current.new" "$ROOT/current"

sudo usermod -a -G video,audio,render,netdev "$KIOSK_USER"
# PlayPort needs BlueZ. Never apply the obsolete display-only Bluetooth lockout.
sudo systemctl unmask bluetooth.service
sudo systemctl enable --now bluetooth.service
sudo rfkill unblock bluetooth
sudo bluetoothctl power on || true
DEVICE_NAME="$(python3 "$RELEASE/deploy/launch.py" name)"
sudo bluetoothctl system-alias "$DEVICE_NAME"
sudo install -d -m 0755 /etc/round-carplay /etc/NetworkManager/conf.d
sudo tee /etc/NetworkManager/conf.d/20-round-carplay-wifi-powersave.conf >/dev/null <<'EOF'
[connection]
wifi.powersave=2
EOF
for helper in round-carplay-scan-wifi round-carplay-connect-wifi; do
  sudo install -m 0755 "$RELEASE/deploy/$helper" "/usr/local/sbin/$helper"
done
printf '%s\n' "$KIOSK_USER" | sudo tee /etc/round-carplay/pi-user >/dev/null
sudo install -d -m 0755 /usr/local/lib/round-carplay /etc/NetworkManager/dispatcher.d
sudo install -m 0755 "$RELEASE/deploy/network.py" /usr/local/sbin/round-carplay-network
sudo install -m 0755 "$RELEASE/deploy/brightness.py" /usr/local/lib/round-carplay/brightness.py
sudo install -m 0755 "$RELEASE/deploy/recording.py" /usr/local/sbin/round-carplay-recording
sudo install -m 0644 "$RELEASE/deploy/recording-replay.html" /usr/local/lib/round-carplay/recording-replay.html
sudo install -m 0644 "$RELEASE/deploy/round-carplay-recording.service" /etc/systemd/system/round-carplay-recording.service
if [[ -f /etc/round-carplay/recording.json ]]; then sudo systemctl enable round-carplay-recording.service; fi
sudo install -m 0644 "$RELEASE/deploy/round-carplay-network-prepare.service" /etc/systemd/system/round-carplay-network-prepare.service
sudo systemctl enable round-carplay-network-prepare.service
sudo install -m 0755 "$RELEASE/deploy/update.py" /usr/local/sbin/round-carplay-update
sudo install -m 0644 "$RELEASE/deploy/update.py" /usr/local/lib/round-carplay/update.py
sudo install -m 0755 "$RELEASE/deploy/cursor-seat.py" /usr/local/lib/round-carplay/cursor-seat.py
sudo install -m 0644 "$RELEASE/deploy/round-carplay-cursor-seat.service" /etc/systemd/system/round-carplay-cursor-seat.service
if [[ -f "$RELEASE/deploy/pi-update.json" ]]; then
  sudo install -m 0644 "$RELEASE/deploy/pi-update.json" /etc/round-carplay/pi-update.json
fi
sudo tee /etc/NetworkManager/dispatcher.d/90-round-carplay >/dev/null <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == wlan0 && ( "$2" == up || "$2" == dhcp4-change ) ]]; then
  systemctl --no-block start round-carplay-network-sync.service
fi
EOF
sudo chmod 0755 /etc/NetworkManager/dispatcher.d/90-round-carplay
sudo tee /etc/pam.d/round-carplay-kiosk >/dev/null <<'EOF'
auth       required pam_unix.so nullok
account    required pam_unix.so
session    required pam_unix.so
session    required pam_systemd.so
EOF
sudo tee /etc/sudoers.d/round-carplay-pi >/dev/null <<EOF
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-scan-wifi
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-connect-wifi
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-network scan
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-network connect
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-network status
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-network mode
$KIOSK_USER ALL=(root) NOPASSWD: /usr/local/sbin/round-carplay-update schedule
$KIOSK_USER ALL=(root) NOPASSWD: /usr/bin/systemctl reboot
$KIOSK_USER ALL=(root) NOPASSWD: /usr/bin/systemctl poweroff
EOF
sudo chmod 0440 /etc/sudoers.d/round-carplay-pi
sudo visudo -cf /etc/sudoers.d/round-carplay-pi

sudo tee /etc/systemd/system/round-carplay-playport.service >/dev/null <<EOF
[Unit]
Description=Round CarPlay PlayPort host
ConditionPathExists=!/etc/round-carplay/internet-mode
After=network-online.target bluetooth.service
After=round-carplay-update-recover.service
After=round-carplay-network-prepare.service
Wants=network-online.target bluetooth.service round-carplay-network-prepare.service
StartLimitIntervalSec=0
[Service]
User=$KIOSK_USER
Environment="HOME=$HOME"
Environment="PYTHONDONTWRITEBYTECODE=1"
ExecStart=/usr/bin/python3 $ROOT/current/deploy/launch.py host
Restart=always
RestartSec=5
SuccessExitStatus=143
TimeoutStopSec=15
[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/systemd/system/round-carplay-backend.service >/dev/null <<EOF
[Unit]
Description=Round CarPlay browser backend
After=round-carplay-update-recover.service
Wants=round-carplay-playport.service
StartLimitIntervalSec=0
[Service]
User=$KIOSK_USER
Environment="HOME=$HOME"
ExecStart=/usr/bin/python3 $ROOT/current/deploy/launch.py backend
Restart=always
RestartSec=3
TimeoutStopSec=10
[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/systemd/system/round-carplay-network-sync.service >/dev/null <<'EOF'
[Unit]
Description=Refresh CarPlay after Wi-Fi changes
After=NetworkManager.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/round-carplay-network sync
EOF
sudo tee /etc/systemd/system/round-carplay-network-recover.service >/dev/null <<'EOF'
[Unit]
Description=Reconnect saved dashboard Wi-Fi
After=NetworkManager.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/round-carplay-network recover
TimeoutStartSec=60
EOF
sudo tee /etc/systemd/system/round-carplay-network-recover.timer >/dev/null <<'EOF'
[Unit]
Description=Check dashboard Wi-Fi connection
[Timer]
OnBootSec=60
OnUnitInactiveSec=45
[Install]
WantedBy=timers.target
EOF
sudo tee /etc/systemd/system/round-carplay-apply-update.service >/dev/null <<'EOF'
[Unit]
Description=Apply the staged v3 dashboard update
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/round-carplay-update apply
TimeoutStartSec=360
EOF
sudo tee /etc/systemd/system/round-carplay-update-recover.service >/dev/null <<'EOF'
[Unit]
Description=Restore dashboard after an interrupted update
Before=round-carplay-playport.service round-carplay-backend.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/round-carplay-update recover
[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/systemd/system/round-carplay-browser-kiosk.service >/dev/null <<EOF
[Unit]
Description=Round CarPlay Chromium kiosk
After=round-carplay-backend.service systemd-user-sessions.service systemd-logind.service
Requires=round-carplay-backend.service
Conflicts=getty@tty1.service display-manager.service
StartLimitIntervalSec=0
[Service]
Type=exec
TimeoutStartSec=20
User=$KIOSK_USER
PAMName=round-carplay-kiosk
Environment="HOME=$HOME"
Environment="XDG_RUNTIME_DIR=/run/user/$(id -u)"
Environment="DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus"
Environment="XDG_SESSION_TYPE=wayland"
Environment="WLR_LIBINPUT_NO_DEVICES=1"
Environment="LIBSEAT_BACKEND=logind"
ExecStart=/usr/bin/python3 $ROOT/current/deploy/launch.py kiosk
Restart=always
RestartSec=3
TimeoutStopSec=10
TTYPath=/dev/tty1
StandardInput=tty-force
StandardOutput=journal
StandardError=journal
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
[Install]
WantedBy=graphical.target
EOF
# Remember the desktop's unit for console recovery; apply kiosk boot next reboot.
DISPLAY_MANAGER="$(systemctl show -p Id --value display-manager.service 2>/dev/null || true)"
if [[ -n "$DISPLAY_MANAGER" && "$DISPLAY_MANAGER" != display-manager.service ]]; then
  printf '%s\n' "$DISPLAY_MANAGER" | sudo tee /etc/round-carplay/pi-display-manager >/dev/null
  sudo systemctl disable "$DISPLAY_MANAGER"
fi
# Prevent an existing old kiosk from competing for the screen, without installing it.
sudo systemctl disable round-carplay-kiosk.service round-carplay-electron.service >/dev/null 2>&1 || true
sudo systemctl daemon-reload
sudo systemctl enable round-carplay-playport.service round-carplay-backend.service round-carplay-browser-kiosk.service
sudo systemctl enable round-carplay-update-recover.service round-carplay-network-recover.timer
sudo systemctl enable --now round-carplay-cursor-seat.service
sudo systemctl enable getty@tty2.service
if ! sudo /usr/local/sbin/round-carplay-network sync; then
  echo 'Wi-Fi is not ready yet. Use the local Wi-Fi menu or sudo nmtui after installation.'
fi
sudo systemctl set-default graphical.target
echo "Installed current PlayPort + browser kiosk. Select Settings → Developer → CarPlay mode, then use CarPlay phone → Pair iPhone and select $DEVICE_NAME on the iPhone."
echo 'No reboot, display-mode change, phone re-pairing or brightness actuation was performed by this installer.'
