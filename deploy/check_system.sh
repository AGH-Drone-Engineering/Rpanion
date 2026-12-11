#!/bin/bash
# Usage: deploy/check_system.sh   (as the pi user; uses sudo -n where root is needed)
# Functional checks of the running Rpanion system before making an image.
# Prints PASS/FAIL/SKIP per check and a summary; exit 1 on any FAIL.
# Environment:
#   RPANION_REPO  checkout the service runs from (default: the checkout holding this script)
#   RPANION_APP   app dir (default RPANION_REPO; /usr/share/rpanion-server/app for the .deb)
#   RPANION_PORT  web port (default 3001)
#   FC_UDP        MAVLink UDP endpoint of mavlink-routerd (default 127.0.0.1:14550)
#   RPANION_SETTINGS  settings.json (default /etc/rpanion-server/config/settings.json)
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO=${RPANION_REPO:-$(cd "$SCRIPT_DIR/.." && pwd)}
APP=${RPANION_APP:-$REPO}
PORT=${RPANION_PORT:-3001}
FC_UDP=${FC_UDP:-127.0.0.1:14550}
SETTINGS=${RPANION_SETTINGS:-/etc/rpanion-server/config/settings.json}
LOGS=/etc/rpanion-server/logs

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
NPASS=0
NFAIL=0
NSKIP=0

chk() {
    local name=$1
    shift
    if timeout "${TO:-60}" bash -c "$*" >"$TMP/out" 2>&1; then
        echo "PASS $name"
        NPASS=$((NPASS + 1))
    else
        # unittest prints the failed test names before the output of the last tests
        local why
        why=$(grep -E '^(FAIL|ERROR): ' "$TMP/out" | head -5 | tr '\n' ' ')
        [ -n "$why" ] || why=$(tail -c 300 "$TMP/out" | tr '\n' ' ')
        echo "FAIL $name :: $why"
        NFAIL=$((NFAIL + 1))
    fi
}
skip() {
    echo "SKIP $1 ($2)"
    NSKIP=$((NSKIP + 1))
}
unit_exists() { systemctl list-unit-files --no-legend "$1.service" 2>/dev/null | grep -q .; }
setting() {
    python3 -c 'import json, sys
d = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    d = d.get(k) if isinstance(d, dict) else None
print("" if d is None else d)' "$SETTINGS" "$1" 2>/dev/null
}

## Services
for u in rpanion-server NetworkManager avahi-daemon ssh; do
    chk "service:$u" "systemctl is-active --quiet $u"
done
for u in rpanion-wifi-watchdog zerotier-one; do
    if unit_exists "$u"; then
        chk "service:$u" "systemctl is-active --quiet $u"
    else
        skip "service:$u" "not installed"
    fi
done

## Web UI
chk "http:ui" "curl -sf -o /dev/null http://127.0.0.1:$PORT/"
chk "http:ui-port-80" "curl -sf -o /dev/null http://127.0.0.1:80/"
chk "http:login-endpoint" "[ \"\$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{\"username\":\"xx\",\"password\":\"xx\"}' http://127.0.0.1:$PORT/api/login)\" -ge 400 ]"

## Flight controller
FC_ACTIVE=$(setting flightcontroller.active)
FC_TYPE=$(setting flightcontroller.activeDevice.inputType)
FC_SERIAL=$(setting flightcontroller.activeDevice.serial)
FC_REASON=""
if [ "$FC_ACTIVE" != True ] || [ -z "$FC_TYPE" ]; then
    FC_REASON="no flight controller configured"
elif [ "$FC_TYPE" = UART ]; then
    case "$FC_SERIAL" in
        /*) FC_DEV=$FC_SERIAL ;;
        *) FC_DEV=/dev/serial/by-id/$FC_SERIAL ;;
    esac
    [ -e "$FC_DEV" ] || [ -e "/dev/$FC_SERIAL" ] || FC_REASON="FC serial device not present"
fi
if [ -n "$FC_REASON" ]; then
    skip "proc:mavlink-routerd" "$FC_REASON"
    skip "fc:heartbeat" "$FC_REASON"
else
    chk "proc:mavlink-routerd" "pgrep -x mavlink-routerd"
    TO=30 chk "fc:heartbeat" "python3 -c \"
from pymavlink import mavutil
import time
m = mavutil.mavlink_connection('udpout:$FC_UDP')
end = time.time() + 15
while time.time() < end:
    m.mav.heartbeat_send(6, 8, 0, 0, 0)
    hb = m.recv_match(type='HEARTBEAT', blocking=True, timeout=1)
    if hb and hb.get_srcComponent() == 1 and hb.type != 6:
        raise SystemExit(0)
raise SystemExit(1)\""
fi
if [ -z "$FC_REASON" ] && { [ "$(setting flightcontroller.logTlog)" = True ] || [ "$(setting flightcontroller.logBin)" = True ]; }; then
    chk "proc:dflogger" "pgrep -f dflogger.py"
else
    skip "proc:dflogger" "logging off or no flight controller"
fi
if [ "$(setting camera.active)" = True ]; then
    chk "proc:video-server" "pgrep -f video-server.py"
else
    skip "proc:video-server" "video stream off"
fi

## Video
for e in libcamerasrc v4l2src avdec_h264 avdec_h265 x264enc rtph264pay; do
    chk "gst:$e" "gst-inspect-1.0 --exists $e"
done
chk "gst:rtsp-gir" "python3 -c \"import gi; gi.require_version('GstRtspServer','1.0'); from gi.repository import GstRtspServer\""
chk "cam:list" "rpicam-hello --list-cameras 2>&1 | grep -q ':' || v4l2-ctl --list-devices | grep -q /dev/video"

## Python and Node
chk "py:imports" "python3 -c 'import rpanion_drone, rpanion_vision, pymavlink, numpy, cv2, yaml, gi, picamera2, libcamera'"
chk "py:lib-path" "cd / && python3 -c 'import rpanion_drone, rpanion_vision; assert rpanion_drone.__file__.startswith(\"$APP/python/lib/\"), rpanion_drone.__file__; assert rpanion_vision.__file__.startswith(\"$APP/python/lib/\"), rpanion_vision.__file__'"
chk "py:no-app-modules" "cd / && ! python3 -c 'import pipeline' 2>/dev/null && ! python3 -c 'import gstcaps' 2>/dev/null"
chk "py:piexif" "python3 -c 'import piexif'"
chk "py:venv-imports" "$APP/python/.venv/bin/python3 -c 'import pymavlink, fastcrc, numpy, gi'"
chk "node:server-deps" "cd $APP && node -e \"for (const d of ['express','socket.io','node-mavlink','settings-store','systeminformation','express-validator','ntrip-client','app-root-path','bcryptjs','compression','express-fileupload','jsonwebtoken','express-rate-limit','@serialport/bindings-cpp','node-pty']) require(d)\""

## Logs: tlog2kmz skips the newest file, so two are copied
TLOGS=$(sudo -n ls -S "$LOGS/telemetry" 2>/dev/null | grep tlog | tail -2)
if [ "$(echo "$TLOGS" | wc -w)" -eq 2 ]; then
    mkdir -p "$TMP/tlog" "$TMP/kmz"
    for t in $TLOGS; do sudo -n cp -p "$LOGS/telemetry/$t" "$TMP/tlog/"; done
    sudo -n chown -R "$(id -u)" "$TMP/tlog"
    chk "logs:tlog2kmz" "$APP/python/.venv/bin/python3 $APP/python/tlog2kmz.py $TMP/tlog $TMP/kmz && ls $TMP/kmz | grep -q kmz"
else
    skip "logs:tlog2kmz" "fewer than two tlogs or no sudo"
fi
chk "bin:gpsbabel" "gpsbabel -V"
chk "bin:zip" "zip -v"

## Network
chk "net:nmcli" "nmcli -t -f NAME con show | grep -qx WiFiAP"
chk "net:eth-profiles" "nmcli -t -f NAME con show | grep -qx Ethernet-Client && nmcli -t -f NAME con show | grep -qx Ethernet-Server"
chk "net:iw" "iw dev"
chk "net:iwlist" "command -v iwlist"
chk "net:ifconfig" "ifconfig -a"
chk "net:dnsmasq-bin" "command -v dnsmasq"
if command -v zerotier-cli >/dev/null; then
    chk "vpn:zerotier" "sudo -n zerotier-cli info"
else
    skip "vpn:zerotier" "not installed"
fi
chk "vpn:wg" "command -v wg && command -v wg-quick"
chk "ppp:pppd" "command -v pppd"
chk "cloud:rsync" "rsync --version"
chk "cloud:ssh-keygen" "command -v ssh-keygen"

## Terminal and helpers
chk "term:tmux" "tmux -V"
chk "term:unit" "systemctl cat rpanion-terminal"
chk "sudoers:rpanion-system" "sudo -n -l -U rpanion | grep -q rpanion-system"

## Python tests of the source checkout
if [ -f "$REPO/package.json" ] && [ -d "$REPO/python/tests" ]; then
    TO=900 chk "testpython" "cd '$REPO' && RPANION_PYTHON=/usr/bin/python3 npm run -s testpython"
else
    skip "testpython" "no source checkout at $REPO"
fi

echo "SUMMARY: $NPASS passed, $NFAIL failed, $NSKIP skipped"
[ "$NFAIL" -eq 0 ]
