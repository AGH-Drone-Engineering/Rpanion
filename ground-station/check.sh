#!/bin/bash
# Usage: sudo ground-station/check.sh
# Functional checks of the installed ground station; prints PASS/FAIL per check and a summary, exit 1 on any FAIL.
set -u

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
NPASS=0
NFAIL=0

# Services restarted by install.sh need time to bind; WAIT=1 retries up to CHECK_TRIES times
chk() {
    local name=$1 try=1 rc=0
    shift
    while true; do
        timeout 30 bash -c "$*" >"$TMP/out" 2>&1 && { rc=0; break; } || rc=1
        [ -n "${WAIT:-}" ] && [ "$try" -lt "${CHECK_TRIES:-15}" ] || break
        try=$((try + 1))
        sleep "${CHECK_STEP:-2}"
    done
    if [ "$rc" -eq 0 ]; then
        echo "PASS $name"
        NPASS=$((NPASS + 1))
    else
        echo "FAIL $name :: $(tail -c 300 "$TMP/out" | tr '\n' ' ')"
        NFAIL=$((NFAIL + 1))
    fi
}
fail() {
    echo "FAIL $1 :: $2"
    NFAIL=$((NFAIL + 1))
}

## Network
chk "net:wifi" "nmcli -t -f DEVICE,STATE device | grep -qx 'wlan0:connected' || nmcli -t -f NAME connection show --active | grep -qx WiFiAP"
chk "service:rpanion-wifi-watchdog" "systemctl is-active --quiet rpanion-wifi-watchdog"

## Radio
CARDS=$(wfb-nics 2>/dev/null)
if [ -z "$CARDS" ]; then
    fail "wfb-ng card" "none found"
else
    echo "PASS wfb-ng card"
    NPASS=$((NPASS + 1))
fi
for c in $CARDS; do
    chk "net:unmanaged:$c" "nmcli -t -f DEVICE,STATE device | grep -qx '$c:unmanaged'"
    # rfkill lists wiphy devices, not interfaces
    chk "rfkill:$c" "phy=phy\$(iw dev $c info | awk '/wiphy/ {print \$2}'); ! rfkill -n -o DEVICE,SOFT | awk -v p=\$phy '\$1 == p && \$2 == \"blocked\" {f = 1} END {exit !f}'"
done
chk "driver:8812eu" "modinfo -k $(uname -r) 8812eu"

## Link
if [ -z "$CARDS" ]; then
    fail "service:wifibroadcast@gs1" "no card"
    fail "net:gs-wfb1" "no card"
else
    WAIT=1 chk "service:wifibroadcast@gs1" "systemctl is-active --quiet wifibroadcast@gs1"
    WAIT=1 chk "net:gs-wfb1" "ip -4 addr show gs-wfb1 | grep -q 'inet 10.5.1.1/'"
fi

## Endpoints
WAIT=1 chk "listen:udp14551" "ss -lun | awk '\$4 ~ /:14551\$/ {f = 1} END {exit !f}'"
WAIT=1 chk "listen:tcp8554" "ss -ltn | awk '\$4 ~ /:8554\$/ {f = 1} END {exit !f}'"
WAIT=1 chk "web:80" "[ \"\$(curl -s -o /dev/null -w %{http_code} http://127.0.0.1/)\" = 200 ]"

echo "SUMMARY: $NPASS passed, $NFAIL failed"
[ "$NFAIL" -eq 0 ]
