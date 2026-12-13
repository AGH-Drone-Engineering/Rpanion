#!/bin/bash
# Usage: deploy/install_from_source.sh   (as the owner of the checkout; uses sudo)
# Runs Rpanion-server from this checkout as the rpanion-server service. Before it:
#   npm ci && npm run build, and mavlink-routerd in the checkout root (deploy/devExtras.sh)
# Installs: package dependencies from package.json, gstreamer1.0-libcamera on Raspberry Pi OS, wfb-ng driver and package, rpanion user, python/.venv, /etc/rpanion-server,
# sudoers rules, rpanion-system helper, import paths, systemd unit. Safe to run again.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "install_from_source: $*" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || die "run as the owner of $REPO, not as root"
[ -f "$REPO/build/index.html" ] || die "build/ missing: run npm ci && npm run build"
[ -d "$REPO/node_modules" ] || die "node_modules/ missing: run npm ci"
[ -x "$REPO/mavlink-routerd" ] || command -v mavlink-routerd >/dev/null || die "mavlink-routerd missing: run deploy/devExtras.sh"
command -v node >/dev/null || die "node missing"

## Package dependencies: node_deb.dependencies of package.json without the version limits
DEPS=$(node -e 'const p = require(process.argv[1]); console.log(p.node_deb.dependencies.split(",").map(d => d.trim().split(" ")[0]).filter(d => d !== "nodejs").join(" "))' "$REPO/package.json")
# shellcheck disable=SC2086
sudo apt-get install -y $DEPS
# libcamerasrc for CSI cameras is a separate package on Raspberry Pi OS since bookworm
if compgen -G '/etc/apt/sources.list.d/raspi.*' >/dev/null && apt-cache show gstreamer1.0-libcamera >/dev/null 2>&1; then
    sudo apt-get install -y gstreamer1.0-libcamera
fi

## wfb-ng driver and package
sudo "$REPO/deploy/install_wfb.sh" || echo "install_wfb.sh failed; wfb-ng unavailable" >&2

## Service user
if ! getent passwd rpanion >/dev/null; then
    sudo adduser --system --group --quiet rpanion
fi
for g in plugdev dialout netdev video adm; do
    sudo usermod -a -G "$g" rpanion
done
# Optional groups: GPIO, hardware video encoding on Jetson, nmcli and dnsmasq leases
for g in gpio render networkmanager; do
    sudo usermod -a -G "$g" rpanion 2>/dev/null || true
done

## The service reads the checkout: execute permission on its parent directories
d="$REPO"
while [ "$d" != / ]; do
    d=$(dirname "$d")
    sudo -u rpanion test -x "$d" || sudo chmod o+x "$d"
done
sudo -u rpanion test -r "$REPO/server/index.js" || die "user rpanion cannot read $REPO/server/index.js"

## Python venv for pymavlink, owned by the checkout owner
if [ ! -x "$REPO/python/.venv/bin/python3" ]; then
    "$REPO/python/setup-venv.sh"
fi
VENV_SITE=$("$REPO/python/.venv/bin/python3" -c 'import site; print(site.getsitepackages()[0])')

## Configuration and logs
sudo install -d -m 755 /etc/rpanion-server/config
if [ ! -e /etc/rpanion-server/config/user.json ]; then
    sudo install -m 644 "$REPO/config/user.json" /etc/rpanion-server/config/user.json
fi
sudo "$REPO/server/migrate-logs.sh"
sudo chown -R rpanion /etc/rpanion-server
## Terminal logs: written by user 1000 (group access), listed and deleted by rpanion
TERMINAL_GROUP=$(getent passwd 1000 | cut -d: -f4 | xargs -r getent group | cut -d: -f1 || true)
if [ -n "$TERMINAL_GROUP" ]; then
    sudo chown rpanion:"$TERMINAL_GROUP" /etc/rpanion-server/logs/terminal
    sudo chmod 2770 /etc/rpanion-server/logs/terminal
fi
sudo install -d -o rpanion -m 700 /etc/wireguard

## Helper and sudoers rules; a broken sudoers fragment disables sudo entirely
sudo install -o root -g root -m 755 "$REPO/server/rpanion-system.sh" /usr/local/sbin/rpanion-system
sudo visudo -cf "$REPO/server/rpanion-sudoers" >/dev/null || die "server/rpanion-sudoers is invalid"
sudo install -o root -g root -m 440 "$REPO/server/rpanion-sudoers" /etc/sudoers.d/allow-vpn-control

## import rpanion_drone, rpanion_vision and pymavlink in the system python3
echo "$REPO/python/lib" | sudo tee /usr/lib/python3/dist-packages/rpanion.pth >/dev/null
echo "$VENV_SITE" | sudo tee /usr/lib/python3/dist-packages/rpanion_venv.pth >/dev/null

## Service
sudo tee /etc/systemd/system/rpanion-server.service >/dev/null <<EOF
[Unit]
Description=Rpanion Server
After=network.target

[Service]
Type=simple
User=rpanion
Group=rpanion
# Web UI on port 80 as well as 3001
AmbientCapabilities=CAP_NET_BIND_SERVICE
ExecStart=/usr/bin/node $REPO/server/index.js
WorkingDirectory=$REPO
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable rpanion-server
sudo systemctl restart rpanion-server
echo "rpanion-server runs from $REPO"
if [ -e /run/reboot-required ]; then
    echo "Reboot required: sudo reboot"
fi
