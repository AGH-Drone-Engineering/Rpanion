#!/bin/bash
# Runs deploy/audit_image.sh collect, deploy/clean_image.sh and audit_image.sh check
# on a fake root and boot tree; no root needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUDIT="$DIR/../audit_image.sh"
CLEAN="$DIR/../clean_image.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
has() { if grep -qxF -- "$3" "$2"; then ok "$1"; else fail "$1 ('$3' missing)"; fi; }
lacks() { if grep -qF -- "$3" "$2"; then fail "$1 ('$3' present)"; else ok "$1"; fi; }

# Planted secrets of the source system (fake values)
# shellcheck disable=SC2016
PI_OLD='$6$plantsalt$plantedshadowhashplantedshadowhash'
# shellcheck disable=SC2016
USER_OLD='$2b$10$plantedwebuserhashplantedwebuserhash'
PSK=plantedpsk1
NM_ID=PlantedNet
NET_PASS=plantedwifipass
KEY_BLOB=AAAAC3plantedkeyblob
KEY_COMMENT=dev@example.invalid
RSA_LINE=plantedrsabodyline0123
ZT_NODE=a1b2c3d4e5
ZT_NET=0123456789abcdef
MACHINE_ID=fedcba9876543210fedcba9876543210
EXTRA=person@example.invalid

export HOME="$TMP/home"
unset SUDO_USER RPANION_IMAGE_SECRETS
mkdir -p "$HOME/.config"
printf '# comment\n%s\n\nshort\n' "$EXTRA" > "$HOME/.config/rpanion-image-secrets"

make_tree() {
    rm -rf "${TMP:?}/root" "${TMP:?}/boot"
    R="$TMP/root" B="$TMP/boot"
    mkdir -p "$R"/etc/{skel,ssh,NetworkManager/system-connections,default,systemd/system/ssh.service.d,ssl/private,ppp} \
        "$R"/etc/rpanion-server/config/ssh "$R"/etc/rpanion-server/logs/telemetry \
        "$R"/home/pi/.ssh "$R"/root/.ssh "$R"/opt "$R"/usr/local "$R"/var/lib/dpkg/info \
        "$R"/var/lib/{zerotier-one/networks.d,zerotier-one/peers.d,cloud/instances/old} "$R"/var/log "$B"

    printf 'root:x:0:0:root:/root:/bin/bash\npi:x:1000:1000:,,,:/home/pi:/bin/bash\nrpanion:x:999:988::/nonexistent:/usr/sbin/nologin\n' > "$R/etc/passwd"
    printf 'root:*:20000:0:99999:7:::\npi:%s:20100:0:99999:7:::\n' "$PI_OLD" > "$R/etc/shadow"
    cp "$R/etc/shadow" "$R/etc/shadow-"
    echo master > "$R/etc/hostname"
    printf '127.0.0.1\tlocalhost\n127.0.1.1\tmaster\n' > "$R/etc/hosts"
    echo "$MACHINE_ID" > "$R/etc/machine-id"
    echo 'PARTUUID=1-02  /  ext4  defaults,noatime  0  1' > "$R/etc/fstab"
    echo key > "$R/etc/ssh/ssh_host_ed25519_key"
    : > "$R/etc/systemd/system/ssh.service.d/rpanion-hostkeys.conf"
    printf 'stock bashrc\n' > "$R/etc/skel/.bashrc"
    echo AP_AUTO_RECONNECT=false > "$R/etc/default/rpanion-wifi"

    local nm="$R/etc/NetworkManager/system-connections"
    printf '[connection]\nid=WiFiAP\ntype=wifi\n\n[wifi]\nmode=ap\nssid=masterap\n\n[wifi-security]\nkey-mgmt=wpa-psk\npsk=masterpsk1\n' > "$nm/WiFiAP.nmconnection"
    printf '[connection]\nid=%s\ntype=wifi\n\n[wifi]\nssid=%s\n\n[wifi-security]\npsk=%s\n' "$NM_ID" "$NM_ID" "$PSK" > "$nm/home.nmconnection"
    printf '[connection]\nid=preconfigured\ntype=wifi\n' > "$nm/preconfigured.nmconnection"
    printf '[connection]\nid=Ethernet-Client\ntype=ethernet\n' > "$nm/Ethernet-Client.nmconnection"
    printf '[connection]\nid=Ethernet-Server\ntype=ethernet\n' > "$nm/Ethernet-Server.nmconnection"

    local cfg="$R/etc/rpanion-server/config"
    printf '[\n  {\n    "username": "me",\n    "passwordhash": "%s"\n  }\n]' "$USER_OLD" > "$cfg/user.json"
    echo '{"cloud":{}}' > "$cfg/settings.json"
    printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\n%s\n-----END OPENSSH PRIVATE KEY-----\n' "$RSA_LINE" > "$cfg/ssh/id_rsa"
    echo log > "$R/etc/rpanion-server/logs/telemetry/a.tlog"

    printf 'ssh-ed25519 %s %s\n' "$KEY_BLOB" "$KEY_COMMENT" > "$R/home/pi/.ssh/authorized_keys"
    printf '[user]\n  email = %s\n' "$EXTRA" > "$R/home/pi/.gitconfig"
    echo history > "$R/home/pi/.bash_history"

    printf '%s:0:pubkey\n' "$ZT_NODE" > "$R/var/lib/zerotier-one/identity.public"
    echo secret > "$R/var/lib/zerotier-one/identity.secret"
    echo net > "$R/var/lib/zerotier-one/networks.d/$ZT_NET.conf"
    echo peer > "$R/var/lib/zerotier-one/peers.d/$ZT_NODE.peer"
    echo inst > "$R/var/lib/cloud/instances/old/x"

    # Rpanion checkout on master with the factory user.json and a key fixture of a dependency
    local c="$R/home/pi/Rpanion-server"
    mkdir -p "$c/config" "$c/node_modules/dep/test"
    cp "$DIR/../../config/user.json" "$c/config/user.json"
    printf '/node_modules/\n' > "$c/.gitignore"
    printf -- '-----BEGIN RSA PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----\n' > "$c/node_modules/dep/test/key.pem"
    git -C "$c" init -q -b master
    git -C "$c" add -A
    git -C "$c" -c user.name=t -c user.email=t@t commit -qm one
    git -C "$c" remote add origin https://example.com/a.git
    # Package-owned key and secret files
    printf -- '-----BEGIN PRIVATE KEY-----\nowned\n-----END PRIVATE KEY-----\n' > "$R/etc/ssl/private/owned.pem"
    printf '/etc/ssl/private/owned.pem\n' > "$R/var/lib/dpkg/info/owned.list"
    printf '# Secrets for authentication using PAP\n*\thostname\t""\t*\nguest\thostname\t"*"\t-\n' > "$R/etc/ppp/pap-secrets"

    printf '#cloud-config\nhostname: master\nmanage_etc_hosts: true\nuser:\n  name: pi\n  passwd: %s\n' "$PI_OLD" > "$B/user-data"
    printf '# example\n#   "commentedssid":\nnetwork:\n  wifis:\n    wlan0:\n      access-points:\n        "%s":\n          password: "%s"\n' "$NM_ID" "$NET_PASS" > "$B/network-config"
    echo 'instance-id: rpi-imager-111' > "$B/meta-data"
    printf 'console=tty1 root=PARTUUID=1-02 rootwait ds=nocloud;i=rpi-imager-111 cfg80211.ieee80211_regdom=AU' > "$B/cmdline.txt"
    echo 'arm_64bit=1' > "$B/config.txt"
}

collect() { (umask 022; bash "$AUDIT" collect "$R" "$B" > "$S" 2>"$TMP/collect.err"); }
clean() { bash "$CLEAN" "$R" "$B" > "$TMP/clean.out" 2>&1 || { cat "$TMP/clean.out"; fail "clean_image.sh failed"; }; }
audit() { bash "$AUDIT" check "$@" "$R" "$B" "$S" > "$TMP/out" 2>&1; }
# Fresh tree, secrets collected, cleaned
prepare() { make_tree; collect; clean; }
no_values_in_output() {
    local v
    for v in "$PI_OLD" "$USER_OLD" "$PSK" "$NM_ID" "$NET_PASS" "$KEY_BLOB" "$KEY_COMMENT" "$RSA_LINE" "$ZT_NODE" "$ZT_NET" "$MACHINE_ID" "$EXTRA"; do
        if grep -qF -- "$v" "$TMP/out"; then fail "$1: output contains a secret value"; return; fi
    done
    ok "$1: no secret values in output"
}

S="$TMP/secrets.txt"

## collect
make_tree
collect; check "collect exits 0" "$?" 0
check "collect output mode 600" "$(stat -c %a "$S")" 600
has "collect: shadow hash" "$S" "$PI_OLD"
has "collect: web user hash" "$S" "$USER_OLD"
has "collect: NM psk" "$S" "$PSK"
has "collect: NM id" "$S" "$NM_ID"
has "collect: network-config password" "$S" "$NET_PASS"
has "collect: authorized_keys blob" "$S" "$KEY_BLOB"
has "collect: authorized_keys comment" "$S" "$KEY_COMMENT"
has "collect: id_rsa body" "$S" "$RSA_LINE"
has "collect: zerotier node id" "$S" "$ZT_NODE"
has "collect: zerotier network id" "$S" "$ZT_NET"
has "collect: machine-id" "$S" "$MACHINE_ID"
has "collect: extra secrets file" "$S" "$EXTRA"
lacks "collect: product AP psk skipped" "$S" "rpanion123"
lacks "collect: generic NM id skipped" "$S" "preconfigured"
lacks "collect: masterpsk1 of WiFiAP skipped" "$S" "masterpsk1"
lacks "collect: commented network-config skipped" "$S" "commentedssid"
lacks "collect: extra file comment skipped" "$S" "# comment"
check "collect: short patterns dropped" "$(awk 'length($0) < 6' "$S" | wc -l)" 0
check "collect: sorted unique" "$(LC_ALL=C sort -u "$S" | cmp -s - "$S"; echo $?)" 0
lacks "collect: stdout carries no log" "$S" "audit_image"
RPANION_IMAGE_SECRETS="$TMP/missing" bash "$AUDIT" collect "$R" "$B" > "$TMP/x" 2>&1; check "collect: missing RPANION_IMAGE_SECRETS refused" "$?" 1
printf 'otherpattern\n' > "$TMP/extra"
RPANION_IMAGE_SECRETS="$TMP/extra" bash "$AUDIT" collect "$R" "$B" > "$TMP/x" 2>/dev/null
has "collect: RPANION_IMAGE_SECRETS used" "$TMP/x" otherpattern
lacks "collect: RPANION_IMAGE_SECRETS replaces default file" "$TMP/x" "$EXTRA"
bash "$AUDIT" collect / "$B" > "$TMP/x" 2>&1; check "collect: / refused" "$?" 1

## check on the cleaned tree
clean
audit; rc=$?
check "check: clean tree passes" "$rc" 0
[ "$rc" -eq 0 ] || cat "$TMP/out"
has "check: AUDIT OK" "$TMP/out" "AUDIT OK"
has "check: owned private key accepted" "$TMP/out" "PASS no-unowned-private-keys"
has "check: default ppp secrets accepted" "$TMP/out" "PASS ppp-defaults:/etc/ppp/pap-secrets"
lacks "check: no resize checks without flag" "$TMP/out" "cmdline:resize"
audit --release-image; check "check --release-image: no resize fails" "$?" 1
has "check --release-image: resize reported" "$TMP/out" "FAIL cmdline:resize"
sed -i '1 s/$/ resize/' "$B/cmdline.txt"
sed -i 's/defaults,noatime/defaults,noatime,x-systemd.growfs/' "$R/etc/fstab"
audit --release-image; check "check --release-image: resize and growfs pass" "$?" 0

## Leaks after cleaning
leak() {
    local name=$1 expect=$2
    audit; rc=$?
    check "$name: exits 1" "$rc" 1
    has "$name: reported" "$TMP/out" "$expect"
    no_values_in_output "$name"
}

prepare; echo "note $PSK" > "$R/opt/notes.txt"
leak "secret in a random file" "FAIL secrets-found:"
has "secret in a random file: path listed" "$TMP/out" "    /opt/notes.txt"

prepare; echo x > "$R/opt/$NM_ID.txt"; echo "$MACHINE_ID" >> "$R/opt/$NM_ID.txt"
leak "secret in file and path" "FAIL secrets-found:"
has "secret in path: masked" "$TMP/out" "    /opt/***.txt"

prepare; echo "$EXTRA" > "$B/notes.txt"
leak "extra pattern on boot" "FAIL secrets-found:"
has "extra pattern on boot: path listed" "$TMP/out" "    <boot>/notes.txt"

prepare; printf '[connection]\nid=Other\ntype=wifi\n' > "$R/etc/NetworkManager/system-connections/Other.nmconnection"
leak "extra NM profile" "FAIL nm:only-product-profiles"

prepare; printf '[connection]\nid=Ethernet-Server\n\n[802-1x]\npassword=x\n' > "$R/etc/NetworkManager/system-connections/Ethernet-Server.nmconnection"
leak "secret in product NM profile" "FAIL nm:no-other-secrets"

prepare; awk -F: -v OFS=: -v h="$(openssl passwd -6 -salt othersalt other)" '$1=="pi" {$2=h} {print}' "$R/etc/shadow" > "$TMP/shadow"
cat "$TMP/shadow" > "$R/etc/shadow"
leak "wrong pi hash" "FAIL shadow:pi=raspberry"

prepare; sed -i 's/^\(  passwd: \).*/\1x/' "$B/user-data"
leak "wrong user-data hash" "FAIL user-data:pi=raspberry"

prepare; printf -- '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n' > "$R/root/.ssh/stray"
leak "unowned private key" "FAIL unowned-private-keys:"
has "unowned private key: path listed" "$TMP/out" "    /root/.ssh/stray"

prepare; echo x > "$R/usr/local/api-token.txt"
leak "unowned token file" "FAIL unowned-secret-like-files:"

prepare; printf 'me\t*\t"realpass"\t*\n' >> "$R/etc/ppp/pap-secrets"
leak "ppp password" "FAIL unowned-secret-like-files:"

prepare; echo net > "$R/var/lib/zerotier-one/networks.d/1111222233334444.conf"
leak "networks.d entry" "FAIL empty:var/lib/zerotier-one/networks.d"

prepare; echo key > "$R/etc/ssh/ssh_host_rsa_key"
leak "ssh host key" "FAIL absent:ssh-host-keys"

prepare; echo key > "$R/etc/drone.key"
leak "wfb-ng drone key" "FAIL absent:etc/drone.key"

prepare; mkdir -p "$R/etc/systemd/system/wifibroadcast.service.wants"; ln -s /x "$R/etc/systemd/system/wifibroadcast.service.wants/wifibroadcast@drone.service"
leak "wfb-ng link autostart" "FAIL absent:etc/systemd/system/wifibroadcast.service.wants/wifibroadcast@drone.service"

prepare; echo '[]' > "$R/etc/rpanion-server/config/user.json"
leak "user.json changed" "FAIL user.json=config/user.json of the checkout"

prepare; echo master > "$R/etc/hostname"
leak "hostname" "FAIL hostname=rpanion"

prepare; echo x > "$R/home/pi/.bash_history"
leak "home not skel" "FAIL home/pi=etc/skel+Rpanion-server"

prepare; echo x > "$R/home/pi/Rpanion-server/notes.txt"
leak "checkout not clean" "FAIL checkout:clean"

prepare; git -C "$R/home/pi/Rpanion-server" branch dev
leak "checkout branch" "FAIL checkout:refs=master,v*,latest"

prepare; git -C "$R/home/pi/Rpanion-server" remote add upstream https://example.com/b.git
leak "checkout remote" "FAIL checkout:remotes=origin"

prepare; git -C "$R/home/pi/Rpanion-server" config user.email x@example.com
leak "checkout identity" "FAIL checkout:no-user-identity"

prepare; printf -- '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n' > "$R/home/pi/Rpanion-server/config/key.pem"
git -C "$R/home/pi/Rpanion-server" add config/key.pem
leak "key staged in the checkout" "FAIL checkout:clean"

prepare; echo "$MACHINE_ID" > "$R/etc/machine-id"
leak "machine-id" "FAIL empty:etc/machine-id"

prepare; echo 'instance-id: other' > "$B/meta-data"
leak "instance-id mismatch" "FAIL cmdline:ds-id=meta-data"

prepare; printf '  wifis:\n' >> "$B/network-config"
leak "network-config wifi" "FAIL network-config:no-wifi"

## Usage
bash "$AUDIT" > "$TMP/x" 2>&1; check "no subcommand: exit 2" "$?" 2
bash "$AUDIT" check "$R" "$B" > "$TMP/x" 2>&1; check "check without secrets file: exit 2" "$?" 2
bash "$AUDIT" check "$R" "$B" "$TMP/missing" > "$TMP/x" 2>&1; check "check with missing secrets file: exit 1" "$?" 1

if [ "$FAILS" -eq 0 ]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
