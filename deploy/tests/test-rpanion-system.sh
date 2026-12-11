#!/bin/bash
# Checks server/rpanion-system.sh with stubbed system commands; no root needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$DIR/../../server/rpanion-system.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0

ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }

mkdir -p "$TMP/bin"

# State lives in files under $TMP/state; FAIL_* variables inject failures
cat > "$TMP/bin/hostnamectl" <<'EOF'
#!/bin/bash
[ "${FAIL_HOSTNAMECTL:-}" = 1 ] && exit 1
[ "$1" = set-hostname ] && echo "$2" > "$STATE/hostname"
EOF
cat > "$TMP/bin/hostname" <<'EOF'
#!/bin/bash
cat "$STATE/hostname"
EOF
cat > "$TMP/bin/nmcli" <<'EOF'
#!/bin/bash
echo "$*" >> "$STATE/nmcli.log"
[ -f "$STATE/ap_ssid" ] || { [ "$1" = -g ] && exit 10; }
case "$*" in
    # $STATE/profiles: uuid:type:mode:ssid per line
    "-t -f UUID,TYPE connection show") cut -d: -f1,2 "$STATE/profiles" 2>/dev/null ;;
    "-e no -g 802-11-wireless.mode,802-11-wireless.ssid connection show uuid "*)
        grep "^$8:" "$STATE/profiles" | cut -d: -f3,4 | tr ':' '\n' ;;
    "-g connection.id connection show WiFiAP") echo WiFiAP ;;
    "-g 802-11-wireless.ssid connection show WiFiAP") cat "$STATE/ap_ssid" ;;
    "-g GENERAL.STATE connection show WiFiAP") cat "$STATE/ap_state" ;;
    "connection up WiFiAP")
        echo "up $(cat "$STATE/ap_ssid")" >> "$STATE/up.log"
        [ "${FAIL_NMCLI_UP:-}" = 1 ] && [ "$(cat "$STATE/ap_ssid")" != "$(cat "$STATE/ssid_before")" ] && exit 1
        exit 0 ;;
    "-t -f UUID,FILENAME connection show") cat "$STATE/saved" 2>/dev/null ;;
    "-t -f DEVICE,TYPE device") printf 'wlan0:wifi\nend0:ethernet\nlo:loopback\n' ;;
    "connection delete uuid "*) echo "$4" >> "$STATE/deleted" ;;
    "connection add "*)
        [ "${FAIL_NMCLI_ADD:-}" = 1 ] && exit 1
        echo "$*" >> "$STATE/added" ;;
    "connection modify WiFiAP 802-11-wireless.ssid "*)
        [ "${FAIL_NMCLI_MODIFY:-}" = 1 ] && [ "$5" != "$(cat "$STATE/ssid_before")" ] && exit 1
        echo "$5" > "$STATE/ap_ssid" ;;
esac
EOF
cat > "$TMP/bin/systemctl" <<'EOF'
#!/bin/bash
echo "$*" >> "$STATE/systemctl.log"
case "$*" in
    "is-active --quiet avahi-daemon") [ "${AVAHI_ACTIVE:-1}" = 1 ] ;;
    "restart avahi-daemon")
        echo restart >> "$STATE/avahi.log"
        [ "${FAIL_AVAHI:-}" = 1 ] && [ "$(cat "$STATE/hostname")" != "$(cat "$STATE/hostname_before")" ] && exit 1
        exit 0 ;;
esac
EOF
cat > "$TMP/bin/systemd-run" <<'EOF'
#!/bin/bash
echo "$*" >> "$STATE/systemd-run.log"
# RUN_SCHEDULED=1: run the scheduled command now (options dropped)
if [ "${RUN_SCHEDULED:-}" = 1 ]; then
    while [ "${1#--}" != "$1" ]; do shift; done
    "$@"
fi
EOF
cat > "$TMP/bin/chpasswd" <<'EOF'
#!/bin/bash
cat > "$STATE/chpasswd"
EOF
cat > "$TMP/bin/zerotier-cli" <<'EOF'
#!/bin/bash
case "$1" in
    listnetworks) printf '200 listnetworks <nwid> <name> <mac> <status> <type> <dev> <ZT assigned ips>\n'
                  printf '200 listnetworks 8056c2e21c000001 net1 aa:bb OK PRIVATE zt0 10.1.0.2/24\n'
                  printf '200 listnetworks 1c33c1ced0000002 net2 aa:cc OK PRIVATE zt1 -\n' ;;
    leave) echo "$2" >> "$STATE/zt_left"; echo "200 leave OK" ;;
esac
EOF
cat > "$TMP/bin/wg-quick" <<'EOF'
#!/bin/bash
echo "$*" >> "$STATE/wg.log"
EOF
chmod +x "$TMP/bin/"*

# setup <hostname> <ap: none|inactive|active>
setup() {
    export STATE="$TMP/state"
    rm -rf "$STATE"; mkdir -p "$STATE"
    echo "$1" > "$STATE/hostname"; echo "$1" > "$STATE/hostname_before"
    printf '127.0.0.1 localhost\n127.0.1.1 %s %s\n' "$1" "$1" > "$STATE/hosts"
    cp "$STATE/hosts" "$STATE/hosts_before"
    if [ "$2" != none ]; then
        echo "$1" > "$STATE/ap_ssid"; echo "$1" > "$STATE/ssid_before"
        [ "$2" = active ] && echo activated > "$STATE/ap_state" || echo "" > "$STATE/ap_state"
        echo "ap1:802-11-wireless:ap:$1" > "$STATE/profiles"
    fi
}

run() {
    PATH="$TMP/bin:$PATH" RPANION_HOSTS_FILE="$STATE/hosts" RPANION_LOCK_FILE="$STATE/lock" \
        bash "$HELPER" "$@" >"$STATE/out" 2>&1
}

# Success with an active AP
setup rpanion active
run hostname rpanion-07 --ap; check "rename exits 0" "$?" 0
check "hostname set" "$(cat "$STATE/hostname")" rpanion-07
check "hosts entry updated" "$(grep '^127.0.1.1' "$STATE/hosts")" "127.0.1.1 rpanion-07 rpanion-07"
check "localhost line kept" "$(grep -c '^127.0.0.1 localhost$' "$STATE/hosts")" 1
check "AP SSID follows name" "$(cat "$STATE/ap_ssid")" rpanion-07
check "avahi restarted" "$(wc -l < "$STATE/avahi.log")" 1
grep -q "on-active=3 /bin/sh -c" "$STATE/systemd-run.log" 2>/dev/null \
    && ok "active AP re-activation scheduled" || fail "active AP re-activation scheduled"

# Scheduled re-activation: new SSID comes up
setup rpanion active
RUN_SCHEDULED=1 run hostname drone-1 --ap; check "re-activation: exits 0" "$?" 0
check "re-activation: AP up with the new SSID" "$(cat "$STATE/up.log")" "up drone-1"
check "re-activation: SSID kept" "$(cat "$STATE/ap_ssid")" drone-1

# Scheduled re-activation fails: old SSID restored and brought up, hostname kept
setup rpanion active
FAIL_NMCLI_UP=1 RUN_SCHEDULED=1 run hostname drone-1 --ap; check "failed re-activation: exits 0" "$?" 0
check "failed re-activation: SSID restored" "$(cat "$STATE/ap_ssid")" rpanion
check "failed re-activation: AP up with the old SSID" "$(tr '\n' ' ' < "$STATE/up.log")" "up drone-1 up rpanion "
check "failed re-activation: hostname kept" "$(cat "$STATE/hostname")" drone-1

# AP SSID matching a saved Wi-Fi client network (ignoring case) is refused before any change
setup rpanion active
printf 'e1:802-3-ethernet::\nc1:802-11-wireless:infrastructure:Bajer\n' >> "$STATE/profiles"
run hostname bajer --ap; check "SSID clash: exits 4" "$?" 4
check "SSID clash: hostname kept" "$(cat "$STATE/hostname")" rpanion
check "SSID clash: SSID kept" "$(cat "$STATE/ap_ssid")" rpanion
grep -q "would match the saved Wi-Fi network Bajer" "$STATE/out" && ok "SSID clash: message names the network" || fail "SSID clash: message names the network"
grep -q "connection modify" "$STATE/nmcli.log" && fail "SSID clash: nothing modified" || ok "SSID clash: nothing modified"
run hostname bajer; check "SSID clash, hostname only: exits 0" "$?" 0
check "SSID clash, hostname only: hostname set" "$(cat "$STATE/hostname")" bajer
setup rpanion active
run hostname rpanion-2 --ap; check "own AP profile and Ethernet do not clash" "$?" 0

# Inactive AP: SSID changed, no re-activation
setup rpanion inactive
run hostname drone-2 --ap; check "inactive AP: exits 0" "$?" 0
check "inactive AP: SSID changed" "$(cat "$STATE/ap_ssid")" drone-2
[ -f "$STATE/systemd-run.log" ] && fail "inactive AP: no re-activation" || ok "inactive AP: no re-activation"

# No AP profile
setup rpanion none
run hostname drone-3 --ap; check "no AP: exits 0" "$?" 0
check "no AP: hostname set" "$(cat "$STATE/hostname")" drone-3

# avahi not running: skipped, not an error
setup rpanion inactive
AVAHI_ACTIVE=0 run hostname drone-4 --ap; check "avahi inactive: exits 0" "$?" 0
[ -f "$STATE/avahi.log" ] && fail "avahi inactive: not restarted" || ok "avahi inactive: not restarted"

# Without --ap the AP profile is not touched
setup rpanion active
run hostname drone-5; check "hostname only: exits 0" "$?" 0
check "hostname only: hostname set" "$(cat "$STATE/hostname")" drone-5
check "hostname only: SSID kept" "$(cat "$STATE/ap_ssid")" rpanion
grep -q "WiFiAP" "$STATE/nmcli.log" 2>/dev/null && fail "hostname only: AP profile not read" || ok "hostname only: AP profile not read"
[ -f "$STATE/systemd-run.log" ] && fail "hostname only: no re-activation" || ok "hostname only: no re-activation"

setup rpanion active
run hostname drone-6 --bogus; check "unknown option exits 64" "$?" 64
check "unknown option: hostname kept" "$(cat "$STATE/hostname")" rpanion

# Rollback when each step fails
for step in HOSTNAMECTL NMCLI_MODIFY AVAHI; do
    setup rpanion active
    export "FAIL_$step=1"
    run hostname drone-9 --ap; rc=$?
    unset "FAIL_$step"
    check "$step failure: exits 1" "$rc" 1
    check "$step failure: hostname restored" "$(cat "$STATE/hostname")" rpanion
    cmp -s "$STATE/hosts" "$STATE/hosts_before" && ok "$step failure: hosts restored" || fail "$step failure: hosts restored"
    check "$step failure: SSID restored" "$(cat "$STATE/ap_ssid")" rpanion
    [ -f "$STATE/systemd-run.log" ] && fail "$step failure: no re-activation" || ok "$step failure: no re-activation"
done

# Invalid names never reach the system
for name in "" Rpanion -x x- a_b localhost 1234 "$(printf 'a%.0s' {1..33})" "a b" "a;reboot"; do
    setup rpanion active
    run hostname "$name"; rc=$?
    if [ "$rc" = 2 ] && [ "$(cat "$STATE/hostname")" = rpanion ] && [ ! -f "$STATE/nmcli.log" ]; then
        ok "rejects '$name'"
    else
        fail "rejects '$name' (exit $rc)"
    fi
done
setup rpanion none
run hostname "$(printf 'a%.0s' {1..32})"; check "accepts 32 characters" "$?" 0
run hostname 7drones; check "accepts digits with letters" "$?" 0

# sshpassword input checks (exit before chpasswd)
setup rpanion none
printf '' | run sshpassword; check "empty password rejected" "$?" 2
printf 'a\tb\n' | run sshpassword; check "control character rejected" "$?" 2

run bogus; check "unknown command exits 64" "$?" 64

# Factory reset: system part
reset_env() {
    setup drone-1 active
    mkdir -p "$STATE/logs/telemetry/2026" "$STATE/logs/terminal" "$STATE/logs/media" "$STATE/wg" "$STATE/home/.ssh" "$STATE/wifi-run"
    touch "$STATE/logs/telemetry/a.tlog" "$STATE/logs/telemetry/2026/b.tlog" "$STATE/logs/terminal/s.log" \
        "$STATE/logs/media/p.jpg" "$STATE/logs/old.log" "$STATE/wg/wg0.conf" "$STATE/wg/home.conf" "$STATE/wg/key" \
        "$STATE/home/.ssh/authorized_keys" "$STATE/home/.ssh/known_hosts" "$STATE/wifi-run/manual-hold" "$STATE/wifi-run/other"
    echo 'ETH_ALIASES="192.168.5.2/24"' > "$STATE/eth-alias"
    echo 'AP_AUTO_RECONNECT=false' > "$STATE/wifi"
}
run_reset() {
    PATH="$TMP/bin:$PATH" RPANION_HOSTS_FILE="$STATE/hosts" RPANION_LOCK_FILE="$STATE/lock" \
        RPANION_LOGS_DIR="$STATE/logs" RPANION_WG_DIR="$STATE/wg" RPANION_NM_CON_DIR=/etc/nm \
        RPANION_ETH_ALIAS_FILE="$STATE/eth-alias" RPANION_WIFI_CONFIG="$STATE/wifi" \
        RPANION_WIFI_STATE_DIR="$STATE/wifi-run" RPANION_SSH_HOME="$STATE/home" \
        bash "$HELPER" "$@" >"$STATE/out" 2>&1
}
reset_env
run_reset factoryreset; check "factoryreset exits 0" "$?" 0
check "SSH password" "$(cat "$STATE/chpasswd")" "pi:raspberry"
[ -e "$STATE/home/.ssh/authorized_keys" ] && fail "authorized_keys removed" || ok "authorized_keys removed"
[ -e "$STATE/home/.ssh/known_hosts" ] && ok "known_hosts kept" || fail "known_hosts kept"
check "ZeroTier networks left" "$(tr '\n' ' ' < "$STATE/zt_left")" "8056c2e21c000001 1c33c1ced0000002 "
check "WireGuard profiles down" "$(sort "$STATE/wg.log" | tr '\n' ' ')" "down home down wg0 "
grep -q "disable wg-quick@wg0" "$STATE/systemctl.log" && ok "WireGuard autostart disabled" || fail "WireGuard autostart disabled"
check "WireGuard dir emptied" "$(ls -A "$STATE/wg")" ""
check "log files removed" "$(cd "$STATE/logs" && find . -mindepth 1 ! -type d | sort | tr '\n' ' ')" ""
check "log category dirs kept" "$(cd "$STATE/logs" && find . -mindepth 1 -type d | sort | tr '\n' ' ')" "./media ./telemetry ./terminal "
check "Ethernet aliases cleared" "$(cat "$STATE/eth-alias")" 'ETH_ALIASES=""'
check "AP auto reconnect on" "$(cat "$STATE/wifi")" "AP_AUTO_RECONNECT=true"
[ -e "$STATE/wifi-run/manual-hold" ] && fail "manual hold cleared" || ok "manual hold cleared"
grep -q "on-active=3 .*rpanion-system.sh factoryreset-network$" "$STATE/systemd-run.log" \
    && ok "network reset scheduled" || fail "network reset scheduled"
check "network untouched before the schedule" "$(cat "$STATE/nmcli.log" 2>/dev/null | grep -c connection)" 0
check "hostname untouched before the schedule" "$(cat "$STATE/hostname")" drone-1

# Factory reset: network part
reset_env
printf 'u1:/etc/nm/home.nmconnection\nu2:/run/NetworkManager/system-connections/lo.nmconnection\nu3:/etc/nm/Ethernet-Client.nmconnection\nu4:/etc/nm/WiFiAP.nmconnection\n' > "$STATE/saved"
run_reset factoryreset-network; check "network reset exits 0" "$?" 0
check "saved profiles deleted, runtime kept" "$(tr '\n' ' ' < "$STATE/deleted")" "u1 u3 u4 "
check "three profiles created" "$(grep -o 'con-name [A-Za-z-]*' "$STATE/added" | tr '\n' ' ')" "con-name Ethernet-Client con-name Ethernet-Server con-name WiFiAP "
grep -q "ifname end0 con-name Ethernet-Client" "$STATE/added" && ok "Ethernet on the detected interface" || fail "Ethernet on the detected interface"
grep -q "con-name WiFiAP 802-11-wireless.ssid rpanion .*psk rpanion123 " "$STATE/added" && ok "AP rpanion/rpanion123" || fail "AP rpanion/rpanion123"
check "device name" "$(cat "$STATE/hostname")" rpanion
check "hosts entry" "$(grep '^127.0.1.1' "$STATE/hosts")" "127.0.1.1 rpanion rpanion"

reset_env
printf 'u1:/etc/nm/home.nmconnection\n' > "$STATE/saved"
FAIL_NMCLI_ADD=1 run_reset factoryreset-network
check "failed profile creation: device name still set" "$(cat "$STATE/hostname")" rpanion
check "failed profile creation: all three attempted" "$(grep -c "not created" "$STATE/out")" 3

[ "$FAILS" -eq 0 ] && echo "all passed" || { echo "$FAILS failed"; exit 1; }
