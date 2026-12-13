#!/bin/bash
# Usage: sudo ground-station/install.sh
# Installs the ground station on a Raspberry Pi with an RTL8812EU card; a second run keeps keys, config, users and network profiles.
# RPANION_GS_ROOT, RPANION_GS_DEPLOY and RPANION_GS_CHECK exist for tests only.
set -euo pipefail

GS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$GS_DIR/.." && pwd)"
R="${RPANION_GS_ROOT:-}"
DEPLOY="${RPANION_GS_DEPLOY:-$REPO/deploy}"
CHECK="${RPANION_GS_CHECK:-$GS_DIR/check.sh}"
CONF="$R/etc/rpanion-gs"

die() { echo "$*" >&2; exit 1; }

## 1. Root, repo owner, path access
[ "$(id -u)" = 0 ] || die "Run with sudo"
[ -n "${SUDO_USER:-}" ] || die "Run with sudo from a login user, not from a root shell"
OWNER="$(stat -c %U "$REPO")"
OWNER_HOME="$(getent passwd "$OWNER" | cut -d: -f6)"
export DEBIAN_FRONTEND=noninteractive
d="$REPO"
while [ "$d" != / ]; do
    chmod o+x "$d"
    d="$(dirname "$d")"
done

## 2. Packages and Node
apt-get update
apt-get install -y curl ca-certificates python3-gi python3-gst-1.0 gir1.2-gst-rtsp-server-1.0 gstreamer1.0-plugins-good avahi-daemon network-manager dnsmasq-base iw rfkill
# Vite needs Node ^20.19 or >=22.12; the services run /usr/bin/node; npm ci needs npm
node_ok() {
    local v major minor
    [ -x "$R/usr/bin/node" ] && [ -x "$R/usr/bin/npm" ] || return 1
    v="$("$R/usr/bin/node" -p process.versions.node)" || return 1
    IFS=. read -r major minor _ <<< "$v"
    [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
    { [ "$major" -eq 20 ] && [ "$minor" -ge 19 ]; } || { [ "$major" -eq 22 ] && [ "$minor" -ge 12 ]; } || [ "$major" -gt 22 ]
}
if ! node_ok; then
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
    apt-get install -y nodejs
fi

## 3. wfb-ng
"$DEPLOY/install_wfb.sh" --role gs

## 4. Network profiles and wifi watchdog
"$DEPLOY/configure_ethernet.sh"
"$DEPLOY/wifi_access_point.sh" --no-up
"$DEPLOY/configure_wifi.sh"

## 5. Web app
runuser -u "$OWNER" -- env HOME="$OWNER_HOME" npm --prefix "$REPO" ci
runuser -u "$OWNER" -- env HOME="$OWNER_HOME" npm --prefix "$REPO" run build:gs

## 6. Root helper and sudoers
install -d -m 755 "$R/usr/local/sbin" "$R/etc/sudoers.d"
install -m 755 "$GS_DIR/gs-system.sh" "$R/usr/local/sbin/rpanion-gs-system"
visudo -cf "$GS_DIR/gs-sudoers"
install -m 440 "$GS_DIR/gs-sudoers" "$R/etc/sudoers.d/rpanion-gs"

## 7. Config directories and first-run files
install -d -m 755 "$CONF"
install -d -m 700 "$CONF/keys"
install -d -o rpanion -g rpanion -m 750 "$CONF/app"
TMP_CFG="$(mktemp)"
trap 'rm -f "$TMP_CFG"' EXIT
if [ ! -e "$CONF/app/gs.json" ]; then
    printf '%s\n' '{"radio":{"channel":165,"bandwidth":20,"region":"BO","mcs":1,"stbc":1,"ldpc":0,"short_gi":false},"link_prefix":"gs","power":{"source":"usb","txpower":500},"drones":[{"n":1,"codec":"H264"}]}' > "$TMP_CFG"
    install -o rpanion -g rpanion -m 640 "$TMP_CFG" "$CONF/app/gs.json"
fi
[ -e "$CONF/app/user.json" ] || install -o rpanion -g rpanion -m 640 "$REPO/config/user.json" "$CONF/app/user.json"
if [ ! -e "$CONF/app/settings.json" ]; then
    echo '{}' > "$TMP_CFG"
    install -o rpanion -g rpanion -m 640 "$TMP_CFG" "$CONF/app/settings.json"
fi

## 8. Services, keys and link
for u in rpanion-gs rpanion-gs-rtsp; do
    sed "s|@REPO@|$REPO|g" "$GS_DIR/systemd/$u.service" > "$TMP_CFG"
    install -D -m 644 "$TMP_CFG" "$R/etc/systemd/system/$u.service"
done
systemctl daemon-reload
systemctl enable rpanion-gs-rtsp rpanion-gs
NODE_ENV=production node "$GS_DIR/server/applyConfig.js"
systemctl restart rpanion-gs-rtsp
systemctl restart rpanion-gs

## 9. On-device check
RC=0
"$CHECK" || RC=$?
H="$(hostname)"
echo "Web:   http://$H.local"
echo "Video: rtsp://$H.local:8554/drone1"
echo "MAVLink: UDP $H.local:14551"
if [ -e "$R/run/reboot-required" ]; then
    echo "Reboot required: sudo reboot"
fi
exit "$RC"
