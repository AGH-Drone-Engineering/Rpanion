#!/bin/bash
# Runs deploy/clean_image.sh on a fake root and boot tree; no root needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$DIR/../clean_image.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
gone() { if [ ! -e "$2" ] && [ ! -L "$2" ]; then ok "$1"; else fail "$1 ($2 exists)"; fi; }
kept() { if [ -e "$2" ]; then ok "$1"; else fail "$1 ($2 missing)"; fi; }

OLD_HASH='$6$oldsalt$personalhashpersonalhashpersonalhash'
FACTORY_BCRYPT='$2b$10$v/Z9nAyBRIlkYm889dh6OehBV64/E9V34q9sn1fjw03LBQoy0Ckwi'

# Checkout on master with dev leftovers: branch, tags, stash, remotes, user identity, local changes
make_checkout() {
    local c=$1
    mkdir -p "$c"
    g() { git -C "$c" -c user.name=t -c user.email=t@t "$@"; }
    g init -q -b master
    printf '/build/\n/node_modules/\n/python/.venv/\n/config/settings.json\n/mavlink-routerd\n' > "$c/.gitignore"
    mkdir -p "$c/config" "$c/build" "$c/node_modules/m" "$c/python/.venv/bin" "$c/.superpowers"
    echo factory > "$c/config/user.json"
    g add -A && g commit -qm one
    g tag v1.0.0 && g tag history/old && g tag latest
    g branch feature
    echo two > "$c/config/user.json" && g commit -qam two
    echo stash > "$c/config/user.json" && g stash -q
    echo local > "$c/config/user.json"
    echo '{}' > "$c/config/settings.json"
    echo built > "$c/build/index.html"
    echo dep > "$c/node_modules/m/index.js"
    echo py > "$c/python/.venv/bin/python3"
    echo bin > "$c/mavlink-routerd"
    echo notes > "$c/.superpowers/notes.md"
    echo scratch > "$c/scratch.txt"
    g remote add origin https://example.com/a.git
    g remote add upstream https://example.com/b.git
    g update-ref refs/remotes/upstream/master HEAD
    g config user.email me@example.com
}

make_tree() {
    rm -rf "${TMP:?}/root" "${TMP:?}/boot" "${TMP:?}/outside"
    R="$TMP/root" B="$TMP/boot"
    mkdir -p "$R"/etc/{skel,ssh,NetworkManager/system-connections,default,systemd/system/ssh.service.d,wireguard} \
        "$R"/etc/rpanion-server/config/ssh "$R"/etc/rpanion-server/logs/{telemetry,bin,kmz,terminal,media/sub} \
        "$R"/home/pi/{.claude,.vscode-server/bin,.ssh,Rpanion-server} "$R"/root/{.cache,.ssh,.local/share/nano} \
        "$R"/var/lib/{zerotier-one/networks.d,zerotier-one/peers.d,cloud/instances/old,dbus,systemd,NetworkManager,apt/lists/partial} \
        "$R"/var/log/{journal/0123abcd,apt} "$R"/var/cache/apt/archives/partial "$R"/var/tmp/stale \
        "$R"/usr/lib/rpi-swap/bin "$B"

    printf 'root:x:0:0:root:/root:/bin/bash\npi:x:1000:1000:,,,:/home/pi:/bin/bash\nrpanion:x:999:988::/nonexistent:/usr/sbin/nologin\n' > "$R/etc/passwd"
    printf 'root:*:20000:0:99999:7:::\npi:%s:20100:0:99999:7:::\nrpanion:!:20000::::::\n' "$OLD_HASH" > "$R/etc/shadow"
    cp "$R/etc/shadow" "$R/etc/shadow-"
    echo master > "$R/etc/hostname"
    printf '127.0.0.1\tlocalhost\n127.0.1.1 master master\n' > "$R/etc/hosts"
    echo 0123abcd > "$R/etc/machine-id"
    echo 0123abcd > "$R/var/lib/dbus/machine-id"
    echo seed > "$R/var/lib/systemd/random-seed"
    echo key > "$R/etc/ssh/ssh_host_ed25519_key"
    echo pub > "$R/etc/ssh/ssh_host_ed25519_key.pub"
    : > "$R/etc/systemd/system/ssh.service.d/rpanion-hostkeys.conf"
    printf 'stock bashrc\n' > "$R/etc/skel/.bashrc"
    printf 'stock profile\n' > "$R/etc/skel/.profile"

    printf '[connection]\nid=WiFiAP\ntype=wifi\n\n[wifi]\nmode=ap\nssid=masterap\n\n[wifi-security]\nkey-mgmt=wpa-psk\npsk=masterpsk\n\n[ipv4]\nmethod=shared\n' \
        > "$R/etc/NetworkManager/system-connections/WiFiAP.nmconnection"
    printf '[connection]\nid=HomeNet\ntype=wifi\n\n[wifi]\nssid=HomeNet\n\n[wifi-security]\npsk=homesecret\n' \
        > "$R/etc/NetworkManager/system-connections/HomeNet.nmconnection"
    printf '[connection]\nid=Ethernet-Client\ntype=ethernet\n' > "$R/etc/NetworkManager/system-connections/Ethernet-Client.nmconnection"
    printf '[connection]\nid=Ethernet-Server\ntype=ethernet\n' > "$R/etc/NetworkManager/system-connections/Ethernet-Server.nmconnection"
    chmod 600 "$R"/etc/NetworkManager/system-connections/*
    echo backup > "$R/etc/NetworkManager/NetworkManager.conf.bak"
    echo secret > "$R/var/lib/NetworkManager/secret_key"
    echo bssids > "$R/var/lib/NetworkManager/seen-bssids"
    echo AP_AUTO_RECONNECT=false > "$R/etc/default/rpanion-wifi"
    echo '[Interface]' > "$R/etc/wireguard/wg0.conf"
    mkdir -p "$R"/etc/systemd/system/{multi-user.target.wants,wifibroadcast.service.wants}
    echo key > "$R/etc/drone.key"
    echo cfg > "$R/etc/wifibroadcast.cfg"
    ln -s /lib/systemd/system/wifibroadcast.service "$R/etc/systemd/system/multi-user.target.wants/wifibroadcast.service"
    ln -s /lib/systemd/system/wifibroadcast@.service "$R/etc/systemd/system/wifibroadcast.service.wants/wifibroadcast@drone.service"

    echo '{"cloud":{"binUploadLink":"me@host:/x"}}' > "$R/etc/rpanion-server/config/settings.json"
    echo '[{"username":"me","passwordhash":"x"}]' > "$R/etc/rpanion-server/config/user.json"
    echo private > "$R/etc/rpanion-server/config/ssh/id_rsa"
    echo public > "$R/etc/rpanion-server/config/ssh/id_rsa.pub"
    echo host > "$R/etc/rpanion-server/config/ssh/known_hosts"
    echo log > "$R/etc/rpanion-server/logs/telemetry/a.tlog"
    echo log > "$R/etc/rpanion-server/logs/terminal/session.log"
    echo img > "$R/etc/rpanion-server/logs/media/sub/p.jpg"
    chmod 2770 "$R/etc/rpanion-server/logs/terminal"

    chmod 700 "$R/home/pi"
    make_checkout "$R/home/pi/Rpanion-server"
    echo history > "$R/home/pi/.bash_history"
    echo '{}' > "$R/home/pi/.claude.json"
    echo creds > "$R/home/pi/.claude/credentials"
    echo server > "$R/home/pi/.vscode-server/bin/x"
    echo ssh-ed25519 > "$R/home/pi/.ssh/authorized_keys"
    echo history > "$R/root/.bash_history"
    echo cache > "$R/root/.cache/x"
    mkdir -p "$R/root/.docker/buildx" "$R/root/.npm/_logs"
    echo seed > "$R/root/.docker/.token_seed"
    echo log > "$R/root/.npm/_logs/debug.log"
    echo h > "$R/root/.local/share/nano/search_history"
    echo host > "$R/root/.ssh/known_hosts"
    : > "$R/root/.ssh/authorized_keys"
    echo stock > "$R/root/.bashrc"

    for f in identity.public identity.secret authtoken.secret metricstoken.secret planet; do echo "$f" > "$R/var/lib/zerotier-one/$f"; done
    echo network > "$R/var/lib/zerotier-one/networks.d/0123456789abcdef.conf"
    echo local > "$R/var/lib/zerotier-one/networks.d/0123456789abcdef.local.conf"
    echo peer > "$R/var/lib/zerotier-one/peers.d/0123456789.peer"
    echo inst > "$R/var/lib/cloud/instances/old/x"
    echo log > "$R/var/log/cloud-init.log"
    echo log > "$R/var/log/cloud-init-output.log"
    echo syslog > "$R/var/log/dpkg.log"
    echo old > "$R/var/log/dpkg.log.1"
    echo old > "$R/var/log/apt/history.log.1.gz"
    echo j > "$R/var/log/journal/0123abcd/system.journal"
    echo deb > "$R/var/cache/apt/archives/x.deb"
    echo bin > "$R/var/cache/apt/pkgcache.bin"
    : > "$R/var/lib/apt/lists/lock"
    echo list > "$R/var/lib/apt/lists/deb_Packages"
    echo t > "$R/var/tmp/stale/x"
    echo swap > "$R/var/swap"
    echo '#!/bin/sh' > "$R/usr/lib/rpi-swap/bin/rpi-resize-swap-file"
    echo 'PARTUUID=1-02  /  ext4  defaults  0  1' > "$R/etc/fstab"

    printf '#cloud-config\nuser:\n  passwd: %s\n' "$OLD_HASH" > "$B/user-data"
    printf 'network:\n  wifis:\n    wlan0:\n      access-points:\n        HomeNet:\n          password: homesecret\n' > "$B/network-config"
    echo 'instance-id: rpi-imager-111' > "$B/meta-data"
    printf 'console=tty1 root=PARTUUID=1-02 rootwait ds=nocloud;i=rpi-imager-111 cfg80211.ieee80211_regdom=AU cgroup_enable=memory' > "$B/cmdline.txt"
    echo 'arm_64bit=1' > "$B/config.txt"
    mkdir -p "$B/System Volume Information"
    echo x > "$B/System Volume Information/IndexerVolumeGuid"
}

make_tree
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; rc=$?
check "exits 0" "$rc" 0
[ "$rc" -eq 0 ] || cat "$TMP/out"

NM="$R/etc/NetworkManager/system-connections"
gone "personal NM profile removed" "$NM/HomeNet.nmconnection"
kept "Ethernet-Client kept" "$NM/Ethernet-Client.nmconnection"
kept "Ethernet-Server kept" "$NM/Ethernet-Server.nmconnection"
check "WiFiAP ssid" "$(grep '^ssid=' "$NM/WiFiAP.nmconnection")" "ssid=rpanion"
check "WiFiAP psk" "$(grep '^psk=' "$NM/WiFiAP.nmconnection")" "psk=rpanion123"
check "WiFiAP mode 600" "$(stat -c %a "$NM/WiFiAP.nmconnection")" 600
check "WiFiAP other keys kept" "$(grep -c '^key-mgmt=wpa-psk$\|^method=shared$' "$NM/WiFiAP.nmconnection")" 2
gone "NetworkManager.conf.bak removed" "$R/etc/NetworkManager/NetworkManager.conf.bak"
gone "NM secret_key removed" "$R/var/lib/NetworkManager/secret_key"
check "rpanion-wifi reset" "$(cat "$R/etc/default/rpanion-wifi")" "AP_AUTO_RECONNECT=true"
gone "wireguard profile removed" "$R/etc/wireguard/wg0.conf"
gone "wfb-ng drone key removed" "$R/etc/drone.key"
gone "wfb-ng config removed" "$R/etc/wifibroadcast.cfg"
gone "wfb-ng autostart removed" "$R/etc/systemd/system/multi-user.target.wants/wifibroadcast.service"
gone "wfb-ng drone link autostart removed" "$R/etc/systemd/system/wifibroadcast.service.wants/wifibroadcast@drone.service"

check "hostname" "$(cat "$R/etc/hostname")" rpanion
check "hosts 127.0.1.1" "$(grep '^127.0.1.1' "$R/etc/hosts")" "$(printf '127.0.1.1\trpanion')"
check "hosts localhost kept" "$(grep -c '^127.0.0.1' "$R/etc/hosts")" 1

PI_LINE=$(grep '^pi:' "$R/etc/shadow")
PI_HASH=$(echo "$PI_LINE" | cut -d: -f2)
SALT=$(echo "$PI_HASH" | cut -d'$' -f3)
check "shadow pi hash verifies 'raspberry'" "$(openssl passwd -6 -salt "$SALT" raspberry)" "$PI_HASH"
check "shadow pi other fields kept" "$(echo "$PI_LINE" | cut -d: -f3-)" "20100:0:99999:7:::"
check "shadow- matches shadow" "$(cat "$R/etc/shadow-")" "$(cat "$R/etc/shadow")"
check "shadow root line kept" "$(grep '^root:' "$R/etc/shadow")" "root:*:20000:0:99999:7:::"

check "home reset to skel and checkout" "$(cd "$R/home/pi" && find . -mindepth 1 -maxdepth 1 | sort | tr '\n' ' ')" "./.bashrc ./.profile ./Rpanion-server "
check "home mode kept" "$(stat -c %a "$R/home/pi")" 700
check "skel content copied" "$(cat "$R/home/pi/.bashrc")" "stock bashrc"
gone "root bash_history removed" "$R/root/.bash_history"
gone "root cache removed" "$R/root/.cache"
gone "root Docker CLI state removed" "$R/root/.docker"
gone "root npm cache removed" "$R/root/.npm"
gone "root nano history removed" "$R/root/.local/share/nano"
gone "root known_hosts removed" "$R/root/.ssh/known_hosts"
kept "root bashrc kept" "$R/root/.bashrc"

check "machine-id empty" "$(stat -c %s "$R/etc/machine-id")" 0
gone "dbus machine-id removed" "$R/var/lib/dbus/machine-id"
gone "random-seed removed" "$R/var/lib/systemd/random-seed"
gone "ssh host keys removed" "$R/etc/ssh/ssh_host_ed25519_key"
gone "zerotier identity.secret removed" "$R/var/lib/zerotier-one/identity.secret"
gone "zerotier identity.public removed" "$R/var/lib/zerotier-one/identity.public"
gone "zerotier authtoken removed" "$R/var/lib/zerotier-one/authtoken.secret"
gone "zerotier metricstoken removed" "$R/var/lib/zerotier-one/metricstoken.secret"
kept "zerotier planet kept" "$R/var/lib/zerotier-one/planet"
check "zerotier networks.d emptied" "$(find "$R/var/lib/zerotier-one/networks.d" -mindepth 1 | wc -l)" 0
check "zerotier peers.d emptied" "$(find "$R/var/lib/zerotier-one/peers.d" -mindepth 1 | wc -l)" 0
kept "zerotier networks.d kept" "$R/var/lib/zerotier-one/networks.d"

C="$R/etc/rpanion-server/config"
check "user.json factory" "$(grep -o '"username": "[a-z]*"\|"passwordhash": "[^"]*"' "$C/user.json" | tr '\n' ' ')" \
    "\"username\": \"admin\" \"passwordhash\": \"$FACTORY_BCRYPT\" "
check "user.json matches config/user.json of the repository" "$(md5sum < "$C/user.json")" "$(md5sum < "$DIR/../../config/user.json")"
check "settings.json reset" "$(cat "$C/settings.json")" "{}"
gone "app ssh key removed" "$C/ssh/id_rsa"
gone "app ssh pubkey removed" "$C/ssh/id_rsa.pub"
gone "app known_hosts removed" "$C/ssh/known_hosts"
kept "app ssh dir kept" "$C/ssh"
G="$R/home/pi/Rpanion-server"
cg() { git -C "$G" -c safe.directory="$G" "$@"; }
check "checkout: local change reset" "$(cat "$G/config/user.json")" two
check "checkout: clean work tree" "$(cg status --porcelain)" ""
gone "checkout: dev-mode settings removed" "$G/config/settings.json"
gone "checkout: untracked file removed" "$G/scratch.txt"
gone "checkout: ignored notes removed" "$G/.superpowers"
kept "checkout: build kept" "$G/build/index.html"
kept "checkout: node_modules kept" "$G/node_modules/m/index.js"
kept "checkout: venv kept" "$G/python/.venv/bin/python3"
kept "checkout: mavlink-routerd kept" "$G/mavlink-routerd"
check "checkout: refs" "$(cg for-each-ref --format='%(refname)' | tr '\n' ' ')" "refs/heads/master refs/tags/latest refs/tags/v1.0.0 "
check "checkout: remotes" "$(cg remote)" origin
check "checkout: no user identity" "$(cg config --local --get-regexp '^user\.' | wc -l)" 0
check "checkout: no reflog" "$(cg reflog | wc -l)" 0
L="$R/etc/rpanion-server/logs"
check "logs emptied" "$(find "$L" -type f | wc -l)" 0
check "log dirs kept" "$(cd "$L" && find . -mindepth 1 -maxdepth 1 -type d | sort | tr '\n' ' ')" "./bin ./kmz ./media ./telemetry ./terminal "
check "terminal log dir mode kept" "$(stat -c %a "$L/terminal")" 2770

gone "cloud-init state removed" "$R/var/lib/cloud/instances"
gone "cloud-init log removed" "$R/var/log/cloud-init.log"
ID=$(sed -n 's/^instance-id: //p' "$B/meta-data")
case "$ID" in rpanion-image-*) ok "new instance-id ($ID)" ;; *) fail "new instance-id ($ID)" ;; esac
check "cmdline" "$(cat "$B/cmdline.txt")" \
    "console=tty1 root=PARTUUID=1-02 rootwait ds=nocloud;i=$ID cfg80211.ieee80211_regdom=PL cgroup_enable=memory"
check "cmdline no trailing newline" "$(tail -c 1 "$B/cmdline.txt" | od -An -c | tr -d ' ')" "y"
if grep -qF "$OLD_HASH" "$B/user-data"; then fail "user-data old hash removed"; else ok "user-data old hash removed"; fi
check "user-data has pi hash" "$(grep -c "passwd: '$PI_HASH'" "$B/user-data")" 1
check "user-data hostname" "$(grep '^hostname:' "$B/user-data")" "hostname: rpanion"
check "user-data rfkill line" "$(grep -c 'echo 0 > \\"$f\\"; done" ]$' "$B/user-data")" 1
if python3 -c 'import yaml' 2>/dev/null; then
    check "user-data valid YAML" "$(python3 -c 'import sys,yaml; d=yaml.safe_load(open(sys.argv[1])); print(d["user"]["name"], d["user"]["lock_passwd"], len(d["runcmd"]))' "$B/user-data")" "pi False 3"
fi
if grep -qi "wifis\|homesecret" "$B/network-config"; then fail "network-config has no Wi-Fi"; else ok "network-config has no Wi-Fi"; fi
gone "System Volume Information removed" "$B/System Volume Information"

check "var/log truncated" "$(stat -c %s "$R/var/log/dpkg.log")" 0
gone "rotated log removed" "$R/var/log/dpkg.log.1"
gone "compressed log removed" "$R/var/log/apt/history.log.1.gz"
gone "journal file removed" "$R/var/log/journal/0123abcd"
kept "journal dir kept" "$R/var/log/journal"
gone "apt deb removed" "$R/var/cache/apt/archives/x.deb"
gone "apt bin cache removed" "$R/var/cache/apt/pkgcache.bin"
gone "apt lists removed" "$R/var/lib/apt/lists/deb_Packages"
kept "apt lists lock kept" "$R/var/lib/apt/lists/lock"
kept "apt lists partial kept" "$R/var/lib/apt/lists/partial"
gone "var/tmp emptied" "$R/var/tmp/stale"
gone "swap file removed" "$R/var/swap"
if [ "$(id -u)" -eq 0 ]; then
    check "home owner from image passwd" "$(stat -c %u:%g "$R/home/pi" "$R/home/pi/.bashrc" | sort -u)" "1000:1000"
    check "WiFiAP owner root" "$(stat -c %u:%g "$NM/WiFiAP.nmconnection")" "0:0"
fi

# Second run on the cleaned tree
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; check "second run exits 0" "$?" 0

# Checkout not on master
make_tree
git -C "$R/home/pi/Rpanion-server" checkout -q feature 2>/dev/null || git -C "$R/home/pi/Rpanion-server" checkout -qf feature
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; check "checkout not on master: exits 1" "$?" 1
check "checkout not on master: tree unchanged" "$(cat "$R/etc/hostname")" master

# cmdline without regdom; swap listed in fstab
make_tree
printf 'console=tty1 rootwait ds=nocloud;i=rpi-imager-111' > "$B/cmdline.txt"
echo '/var/swap none swap sw 0 0' >> "$R/etc/fstab"
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; check "no regdom: exits 0" "$?" 0
ID=$(sed -n 's/^instance-id: //p' "$B/meta-data")
check "no regdom: appended" "$(cat "$B/cmdline.txt")" "console=tty1 rootwait ds=nocloud;i=$ID cfg80211.ieee80211_regdom=PL"
kept "swap in fstab: kept" "$R/var/swap"

# WiFiAP without psk line (agent-owned secret)
make_tree
printf '[connection]\nid=WiFiAP\n\n[wifi]\nmode=ap\nssid=x\n\n[wifi-security]\nkey-mgmt=wpa-psk\npsk-flags=1\n\n[ipv4]\nmethod=shared\n' \
    > "$R/etc/NetworkManager/system-connections/WiFiAP.nmconnection"
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; check "psk missing: exits 0" "$?" 0
AP="$R/etc/NetworkManager/system-connections/WiFiAP.nmconnection"
check "psk missing: added in [wifi-security]" "$(awk '/^\[/{s=$0} s=="[wifi-security]" && /^psk=/' "$AP")" "psk=rpanion123"
check "psk missing: psk-flags dropped" "$(grep -c '^psk-flags' "$AP")" 0

# Guards: running system, symlinks out of the tree
make_tree
bash "$SCRIPT" / "$B" > "$TMP/out" 2>&1; check "root / refused" "$?" 1
ln -s / "$TMP/rootlink"
bash "$SCRIPT" "$TMP/rootlink" "$B" > "$TMP/out" 2>&1; check "symlink to / refused" "$?" 1
bash "$SCRIPT" "$R" /boot/firmware > "$TMP/out" 2>&1; check "boot /boot/firmware refused" "$?" 1
bash "$SCRIPT" "$R" "$R" > "$TMP/out" 2>&1; check "same dirs refused" "$?" 1
bash "$SCRIPT" "$R" "$TMP/missing" > "$TMP/out" 2>&1; check "missing boot refused" "$?" 1
bash "$SCRIPT" "$R" > "$TMP/out" 2>&1; check "one argument refused" "$?" 1
check "refused runs left tree unchanged" "$(cat "$R/etc/hostname")" master
mkdir -p "$TMP/outside"
echo outside > "$TMP/outside/hostname"
rm "$R/etc/hostname"
ln -s "$TMP/outside/hostname" "$R/etc/hostname"
bash "$SCRIPT" "$R" "$B" > "$TMP/out" 2>&1; check "symlink out of tree: exits 1" "$?" 1
check "symlink out of tree: target unchanged" "$(cat "$TMP/outside/hostname")" outside

[ "$FAILS" -eq 0 ] && echo "all passed" || { echo "$FAILS failed"; exit 1; }
