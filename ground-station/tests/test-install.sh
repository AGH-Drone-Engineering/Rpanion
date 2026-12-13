#!/bin/bash
# Checks ground-station/install.sh and check.sh with stubbed commands and a prefix for written files; no root needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GS="$(cd "$DIR/.." && pwd)"
REPO="$(cd "$GS/.." && pwd)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0

ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
logged() { if grep -qxF -- "$2" "$TMP/calls.log"; then ok "$1"; else fail "$1 (missing '$2')"; fi; }
not_logged() { if grep -qF -- "$2" "$TMP/calls.log"; then fail "$1 (found '$2')"; else ok "$1"; fi; }
line_of() { grep -nxF -- "$1" "$TMP/calls.log" | head -1 | cut -d: -f1; }

REAL_INSTALL=$(command -v install)
OWNER=$(stat -c %U "$REPO")
OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
mkdir -p "$TMP/bin" "$TMP/deploy" "$TMP/root"

stub() {
    cat > "$TMP/bin/$1" <<STUB
#!/bin/bash
echo "$1 \$*" >> "$TMP/calls.log"
STUB
    chmod +x "$TMP/bin/$1"
}
for c in apt-mark systemctl nmcli npm visudo curl runuser chmod; do stub "$c"; done
cat > "$TMP/bin/apt-get" <<STUB
#!/bin/bash
echo "apt-get \$*" >> "$TMP/calls.log"
echo "\${DEBIAN_FRONTEND:-unset}" >> "$TMP/apt-frontend.log"
STUB
cat > "$TMP/bin/id" <<'STUB'
#!/bin/bash
echo 0
STUB
cat > "$TMP/bin/node" <<STUB
#!/bin/bash
echo "node \$*" >> "$TMP/calls.log"
[ "\$1" = -p ] && echo "\${STUB_NODE_VERSION:-24.11.0}"
exit 0
STUB
cat > "$TMP/bin/dpkg-query" <<'STUB'
#!/bin/bash
printf 'linux-image-rpi-2712 installed\nlinux-headers-rpi-2712 installed\nlinux-image-rpi-v8 config-files\nlinux-headers-rpi-v8 not-installed\n'
STUB
# the real install without ownership options, which need root
cat > "$TMP/bin/install" <<STUB
#!/bin/bash
echo "install \$*" >> "$TMP/calls.log"
args=()
while [ \$# -gt 0 ]; do
    case "\$1" in -o|-g) shift 2 ;; *) args+=("\$1"); shift ;; esac
done
exec $REAL_INSTALL "\${args[@]}"
STUB
chmod +x "$TMP/bin/"*
mkdir -p "$TMP/root/usr/bin"
cp "$TMP/bin/node" "$TMP/bin/npm" "$TMP/root/usr/bin/"
for s in install_wfb.sh configure_ethernet.sh wifi_access_point.sh configure_wifi.sh; do
    cat > "$TMP/deploy/$s" <<STUB
#!/bin/bash
echo "$s \$*" >> "$TMP/calls.log"
STUB
    chmod +x "$TMP/deploy/$s"
done
cat > "$TMP/check.sh" <<STUB
#!/bin/bash
echo "check.sh" >> "$TMP/calls.log"
exit \${STUB_CHECK_RC:-0}
STUB
chmod +x "$TMP/check.sh"

run_install() {
    PATH="$TMP/bin:$PATH" SUDO_USER=pi RPANION_GS_ROOT="$TMP/root" RPANION_GS_DEPLOY="$TMP/deploy" \
        RPANION_GS_CHECK="$TMP/check.sh" bash "$GS/install.sh" > "$TMP/out.log" 2>&1
}

## install.sh first run
: > "$TMP/calls.log"
: > "$TMP/apt-frontend.log"
run_install; check "install exits 0" "$?" "0"
logged "apt packages" "apt-get install -y curl ca-certificates python3-gi python3-gst-1.0 gir1.2-gst-rtsp-server-1.0 gstreamer1.0-plugins-good avahi-daemon network-manager dnsmasq-base iw rfkill"
check "apt-get runs non-interactive" "$(sort -u "$TMP/apt-frontend.log")" "noninteractive"
logged "wfb installed for gs role" "install_wfb.sh --role gs"
logged "AP profile without activation" "wifi_access_point.sh --no-up"
grep -qxF "wifi_access_point.sh " "$TMP/calls.log" && fail "bare wifi_access_point.sh call" || ok "no bare wifi_access_point.sh"
logged "ethernet profiles" "configure_ethernet.sh "
logged "wifi watchdog" "configure_wifi.sh "
not_logged "kernel not held" "apt-mark hold linux-"
logged "npm ci as repo owner" "runuser -u $OWNER -- env HOME=$OWNER_HOME npm --prefix $REPO ci"
logged "build:gs as repo owner" "runuser -u $OWNER -- env HOME=$OWNER_HOME npm --prefix $REPO run build:gs"
logged "keys and link applied as root" "node $REPO/ground-station/server/applyConfig.js"
logged "services enabled" "systemctl enable rpanion-gs-rtsp rpanion-gs"
logged "rtsp restarted" "systemctl restart rpanion-gs-rtsp"
logged "app restarted" "systemctl restart rpanion-gs"
logged "check run" "check.sh"
grep -q "rtsp://.*:8554/drone1" "$TMP/out.log" && ok "URLs printed" || fail "URLs printed"

order=""
for l in "apt-get install -y curl ca-certificates python3-gi python3-gst-1.0 gir1.2-gst-rtsp-server-1.0 gstreamer1.0-plugins-good avahi-daemon network-manager dnsmasq-base iw rfkill" \
    "install_wfb.sh --role gs" "configure_ethernet.sh " \
    "wifi_access_point.sh --no-up" "configure_wifi.sh " "runuser -u $OWNER -- env HOME=$OWNER_HOME npm --prefix $REPO ci" \
    "runuser -u $OWNER -- env HOME=$OWNER_HOME npm --prefix $REPO run build:gs" "systemctl daemon-reload" \
    "node $REPO/ground-station/server/applyConfig.js" "systemctl restart rpanion-gs-rtsp" "systemctl restart rpanion-gs" "check.sh"; do
    order="$order $(line_of "$l")"
done
sorted=$(echo $order | tr ' ' '\n' | sort -n | tr '\n' ' ')
check "steps in listed order" "$(echo $order)" "$(echo $sorted)"

R="$TMP/root"
[ -x "$R/usr/local/sbin/rpanion-gs-system" ] && ok "helper installed" || fail "helper installed"
[ -f "$R/etc/sudoers.d/rpanion-gs" ] && ok "sudoers installed" || fail "sudoers installed"
logged "sudoers syntax checked" "visudo -cf $GS/gs-sudoers"
check "gs.json default" "$(cat "$R/etc/rpanion-gs/app/gs.json")" '{"radio":{"channel":165,"bandwidth":20,"region":"BO","mcs":1,"stbc":1,"ldpc":0,"short_gi":false},"link_prefix":"gs","power":{"source":"usb","txpower":500},"drones":[{"n":1,"codec":"H264"}]}'
check "settings.json empty" "$(cat "$R/etc/rpanion-gs/app/settings.json")" "{}"
cmp -s "$REPO/config/user.json" "$R/etc/rpanion-gs/app/user.json" && ok "user.json is the default admin user" || fail "user.json is the default admin user"
check "keys dir mode" "$(stat -c %a "$R/etc/rpanion-gs/keys")" "700"
check "app dir mode" "$(stat -c %a "$R/etc/rpanion-gs/app")" "750"
check "config dir mode" "$(stat -c %a "$R/etc/rpanion-gs")" "755"
for u in rpanion-gs rpanion-gs-rtsp; do
    f="$R/etc/systemd/system/$u.service"
    if grep -q "$REPO/ground-station" "$f" && ! grep -q '@REPO@' "$f"; then ok "$u unit has repo path"; else fail "$u unit has repo path"; fi
done

## second run keeps state
mkdir -p "$R/etc/rpanion-gs/keys/drone1"
echo key > "$R/etc/rpanion-gs/keys/drone1/gs.key"
echo '{"custom":1}' > "$R/etc/rpanion-gs/app/gs.json"
echo '[{"username":"x"}]' > "$R/etc/rpanion-gs/app/user.json"
echo '{"a":1}' > "$R/etc/rpanion-gs/app/settings.json"
before=$(cat "$R/etc/rpanion-gs/keys/drone1/gs.key" "$R/etc/rpanion-gs/app/"*.json | sha256sum)
run_install; check "second install exits 0" "$?" "0"
after=$(cat "$R/etc/rpanion-gs/keys/drone1/gs.key" "$R/etc/rpanion-gs/app/"*.json | sha256sum)
check "second run keeps keys, gs.json, users, settings" "$after" "$before"

## check failure is the installer exit status
STUB_CHECK_RC=1 run_install; check "install exits 1 when check fails" "$?" "1"
grep -q "rtsp://" "$TMP/out.log" && ok "URLs printed after failed check" || fail "URLs printed after failed check"
grep -q "Reboot required" "$TMP/out.log" && fail "no reboot notice without new kernel" || ok "no reboot notice without new kernel"

## new kernel from install_wfb.sh
mkdir -p "$TMP/root/run"; echo "*** System restart required ***" > "$TMP/root/run/reboot-required"
run_install
grep -qx "Reboot required: sudo reboot" "$TMP/out.log" && ok "reboot notice after new kernel" || fail "reboot notice after new kernel"
rm -f "$TMP/root/run/reboot-required"

## Node install when missing, old or without npm
node_case() {
    : > "$TMP/calls.log"
    STUB_NODE_VERSION=$2 run_install
    if [ "$3" = setup ]; then logged "$1" "curl -fsSL https://deb.nodesource.com/setup_24.x"; else not_logged "$1" "setup_24.x"; fi
}
node_case "node 24 kept" 24.11.0 keep
node_case "node 22.12 kept" 22.12.0 keep
node_case "node 20.19 kept" 20.19.2 keep
node_case "node 18 replaced" 18.20.4 setup
node_case "node 20.18 replaced" 20.18.1 setup
node_case "node 22.11 replaced" 22.11.0 setup
node_case "node 21 replaced" 21.7.3 setup
rm "$R/usr/bin/npm"
node_case "node without npm replaced" 24.11.0 setup
cp "$TMP/bin/npm" "$R/usr/bin/npm"; rm "$R/usr/bin/node"
node_case "node outside /usr/bin replaced" 24.11.0 setup
cp "$TMP/bin/node" "$R/usr/bin/node"

## not root
cat > "$TMP/bin/id" <<'STUB'
#!/bin/bash
echo 1000
STUB
run_install; check "install refuses non-root" "$?" "1"
cat > "$TMP/bin/id" <<'STUB'
#!/bin/bash
echo 0
STUB

## check.sh
CK="$TMP/ck"
mkdir -p "$CK"
cat > "$CK/nmcli" <<'STUB'
#!/bin/bash
case "$*" in
    *"DEVICE,STATE device"*) printf 'wlan0:connected\n%s' "${STUB_NM_NIC:-wlan1:unmanaged}"; echo ;;
    *"connection show --active"*) echo "WiFiAP:802-11-wireless" ;;
esac
STUB
cat > "$CK/systemctl" <<'STUB'
#!/bin/bash
[ "$1" = is-active ] && { [ -n "${STUB_CARD:-}" ] || [ "${*: -1}" != wifibroadcast@gs1 ]; }
STUB
cat > "$CK/wfb-nics" <<'STUB'
#!/bin/bash
[ -n "${STUB_CARD:-}" ] && echo wlan1
exit 0
STUB
cat > "$CK/iw" <<'STUB'
#!/bin/bash
echo "Interface wlan1"
echo "	wiphy 1"
STUB
cat > "$CK/rfkill" <<'STUB'
#!/bin/bash
printf 'phy0 %s\nphy1 %s\n' unblocked "${STUB_RFKILL:-unblocked}"
STUB
cat > "$CK/modinfo" <<'STUB'
#!/bin/bash
exit 0
STUB
cat > "$CK/uname" <<'STUB'
#!/bin/bash
echo 6.12.47+rpt-rpi-2712
STUB
cat > "$CK/ss" <<'STUB'
#!/bin/bash
case "$1" in
    -lun) echo "UNCONN 0 0 0.0.0.0:14551 0.0.0.0:*" ;;
    -ltn) echo "LISTEN 0 4096 0.0.0.0:8554 0.0.0.0:*" ;;
esac
STUB
cat > "$CK/ip" <<'STUB'
#!/bin/bash
echo "    inet 10.5.1.1/24 scope global gs-wfb1"
STUB
cat > "$CK/curl" <<'STUB'
#!/bin/bash
if [ -n "${STUB_HTTP_FAILS:-}" ]; then
    n=$(cat "$STUB_HTTP_FAILS" 2>/dev/null || echo 0)
    echo $((n + 1)) > "$STUB_HTTP_FAILS"
    [ "$n" -lt 2 ] && { printf 000; exit 0; }
fi
printf '%s' "${STUB_HTTP:-200}"
STUB
chmod +x "$CK"/*
run_check() { CHECK_STEP=0 CHECK_TRIES=3 PATH="$CK:$PATH" bash "$GS/check.sh" > "$TMP/check.out" 2>&1; }

run_check; check "check.sh without card exits 1" "$?" "1"
grep -q '^FAIL wfb-ng card' "$TMP/check.out" && ok "no card reported as FAIL wfb-ng card" || fail "no card reported as FAIL wfb-ng card"
grep -q '^FAIL service:wifibroadcast@gs1' "$TMP/check.out" && ok "link service FAIL without card" || fail "link service FAIL without card"
grep -q '^FAIL net:gs-wfb1' "$TMP/check.out" && ok "tunnel address FAIL without card" || fail "tunnel address FAIL without card"

STUB_CARD=1 run_check; check "check.sh healthy exits 0" "$?" "0"
grep -q '^SUMMARY: .* 0 failed' "$TMP/check.out" && ok "healthy summary" || fail "healthy summary"

STUB_CARD=1 STUB_NM_NIC="wlan1:disconnected" run_check; check "managed card exits 1" "$?" "1"
grep -q '^FAIL net:unmanaged:wlan1' "$TMP/check.out" && ok "managed card reported" || fail "managed card reported"
STUB_CARD=1 STUB_RFKILL=blocked run_check; check "blocked card exits 1" "$?" "1"
grep -q '^FAIL rfkill:wlan1' "$TMP/check.out" && ok "blocked card reported" || fail "blocked card reported"
STUB_CARD=1 STUB_HTTP=502 run_check; check "bad HTTP code exits 1" "$?" "1"

STUB_CARD=1 STUB_HTTP_FAILS="$TMP/http-count" run_check; check "web check retried until it passes" "$?" "0"
check "web check called three times" "$(cat "$TMP/http-count")" "3"

echo
[ "$FAILS" -eq 0 ] && echo "all ok" || { echo "$FAILS failed"; exit 1; }
