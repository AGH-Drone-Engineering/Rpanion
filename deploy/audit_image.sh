#!/bin/bash
# Usage:
#   audit_image.sh collect <root_mnt> <boot_mnt> > secrets.txt
#   audit_image.sh check [--release-image] <root_mnt> <boot_mnt> <secrets.txt>
# collect: secrets of a mounted image copy, run before deploy/clean_image.sh.
#   Extra patterns: file in $RPANION_IMAGE_SECRETS or ~/.config/rpanion-image-secrets
#   (home of $SUDO_USER under sudo), one per line.
# check: verifies the cleaned copy and scans it for the collected secrets.
#   Secret values are never printed. Exit 1 on any FAIL.
set -uo pipefail
export LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLEAN="$SCRIPT_DIR/clean_image.sh"
PRODUCT_NM_IDS="WiFiAP Ethernet-Client Ethernet-Server"
MIN_LEN=6

die() { echo "audit_image: $*" >&2; exit 1; }
usage() {
    sed -n '2,3p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
    exit 2
}

image_dirs() {
    local d
    for d in "$1" "$2"; do
        [ -d "$d" ] || die "$d is not a directory"
    done
    ROOT=$(realpath -e -- "$1")
    BOOT=$(realpath -e -- "$2")
    [ "$ROOT" != / ] || die "root_mnt resolves to /"
    [ "$(stat -c %d:%i "$ROOT")" != "$(stat -c %d:%i /)" ] || die "root_mnt is the running root filesystem"
    [ -f "$ROOT/etc/passwd" ] || die "$ROOT has no etc/passwd"
}

# Image defaults, read from clean_image.sh
clean_var() { sed -n "s/^$1=//p" "$CLEAN" | head -1 | tr -d "'\""; }
load_defaults() {
    [ -f "$CLEAN" ] || die "$CLEAN missing"
    HOST_DEFAULT=$(clean_var HOSTNAME_DEFAULT)
    AP_SSID=$(clean_var AP_SSID)
    AP_PSK=$(clean_var AP_PSK)
    REGDOM=$(clean_var REGDOM)
    DEFAULT_PI_HASH=$(clean_var PI_HASH)
    DEFAULT_USER_HASH=$(grep -o '"passwordhash": "[^"]*"' "$CLEAN" | head -1 | sed 's/.*: "\(.*\)"$/\1/')
    for v in HOST_DEFAULT AP_SSID AP_PSK REGDOM DEFAULT_PI_HASH DEFAULT_USER_HASH; do
        [ -n "${!v}" ] || die "cannot read $v from $CLEAN"
    done
}

nm_id() { awk '/^\[/ {s=$0; next} s=="[connection]" && /^id=/ {sub(/^id=/, ""); print; exit}' "$1"; }
nm_key() { awk -v sec="$1" -v key="$2=" '/^\[/ {s=$0; next} s==sec && index($0, key)==1 {print substr($0, length(key)+1)}' "$3"; }
NM_SECRET_KEYS='^(psk|password|pin|wep-key[0-9]|[a-z0-9-]*-password)='
is_product_id() { case " $PRODUCT_NM_IDS " in *" $1 "*) return 0 ;; esac; return 1; }

readable() { [ -r "$1" ] || die "cannot read $1 (run as root)"; }

collect_raw() {
    local R=$ROOT B=$BOOT f id b extra user home
    for f in "$R/etc/shadow" "$R/etc/shadow-"; do
        [ -e "$f" ] || continue
        readable "$f"
        awk -F: '$1=="pi" {print $2}' "$f"
    done
    if [ -f "$B/user-data" ]; then
        grep -E '^\s+passwd:' "$B/user-data" | awk '{print $2}' | tr -d "\"'"
    fi
    f="$R/etc/rpanion-server/config/user.json"
    if [ -f "$f" ]; then
        readable "$f"
        grep -oE '"[A-Za-z_]*[Pp]assword[A-Za-z_]*"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" | sed -E 's/.*:[[:space:]]*"(.*)"$/\1/'
    fi
    f="$R/etc/NetworkManager/system-connections"
    if [ -d "$f" ]; then
        readable "$f"
        for f in "$f"/* "$f"/.[!.]*; do
            [ -f "$f" ] || continue
            readable "$f"
            id=$(nm_id "$f")
            is_product_id "$id" && continue
            grep -E "$NM_SECRET_KEYS" "$f" | cut -d= -f2-
            nm_key '[wifi]' ssid "$f"
            # Generic ids written by Raspberry Pi Imager and NetworkManager
            case "$id" in preconfigured|"Wired connection "*) ;; *) printf '%s\n' "$id" ;; esac
        done
    fi
    for f in "$R"/etc/wireguard/*.conf; do
        [ -f "$f" ] || continue
        readable "$f"
        grep -E '^\s*(PrivateKey|PresharedKey)\s*=' "$f" | sed -E 's/^[^=]*=[[:space:]]*//'
    done
    if [ -f "$B/network-config" ]; then
        grep -v '^\s*#' "$B/network-config" | grep -oE "\"[^\"]{$MIN_LEN,}\"|'[^']{$MIN_LEN,}'" | tr -d "\"'"
        grep -v '^\s*#' "$B/network-config" | grep -E '^\s*password:' | sed -E 's/^\s*password:[[:space:]]*//' | tr -d "\"'"
    fi
    for f in "$R"/home/*/.ssh/authorized_keys "$R/root/.ssh/authorized_keys"; do
        [ -e "$f" ] || continue
        readable "$f"
        # Key blob and comment
        awk '{ for (i = 1; i < NF; i++) if ($i ~ /^(ssh-|ecdsa-|sk-)/) {
                   print $(i + 1); c = ""
                   for (j = i + 2; j <= NF; j++) c = c (j > i + 2 ? " " : "") $j
                   if (c != "") print c
                   break } }' "$f"
    done
    f="$R/etc/rpanion-server/config/ssh/id_rsa"
    if [ -e "$f" ]; then
        readable "$f"
        grep -v '^-----' "$f"
    fi
    f="$R/var/lib/zerotier-one"
    if [ -d "$f" ]; then
        if [ -e "$f/identity.public" ]; then
            readable "$f/identity.public"
            cut -d: -f1 "$f/identity.public"
        fi
        for b in "$f"/networks.d/*.conf; do
            [ -e "$b" ] || continue
            b=${b##*/}
            printf '%s\n' "${b%%.*}"
        done
    fi
    if [ -f "$R/etc/machine-id" ]; then
        cat "$R/etc/machine-id"
    fi

    extra=${RPANION_IMAGE_SECRETS:-}
    if [ -n "$extra" ]; then
        [ -r "$extra" ] || die "RPANION_IMAGE_SECRETS: cannot read $extra"
    else
        home=$HOME
        if [ -n "${SUDO_USER:-}" ]; then
            user=$SUDO_USER
            home=$(getent passwd "$user" | cut -d: -f6)
        fi
        [ -n "$home" ] && [ -f "$home/.config/rpanion-image-secrets" ] && extra="$home/.config/rpanion-image-secrets"
    fi
    if [ -n "$extra" ]; then
        grep -vE '^\s*(#|$)' "$extra"
    fi
    return 0
}

collect() {
    [ $# -eq 2 ] || usage
    image_dirs "$1" "$2"
    load_defaults
    [ ! -t 1 ] || die "stdout is a terminal; redirect it to a file"
    if [ -f /dev/stdout ]; then
        chmod 600 /dev/stdout || die "cannot set mode 600 on the output file"
    fi
    umask 077
    TMP=$(mktemp -d)
    trap 'rm -rf "$TMP"' EXIT
    printf '%s\n' "$DEFAULT_PI_HASH" "$DEFAULT_USER_HASH" "$AP_PSK" "$AP_SSID" > "$TMP/defaults"
    collect_raw > "$TMP/raw"
    tr -d '\r' < "$TMP/raw" | awk -v n="$MIN_LEN" 'length($0) >= n' | { grep -vxF -f "$TMP/defaults" || true; } | sort -u > "$TMP/out"
    cat "$TMP/out"
    echo "audit_image: $(grep -c '' "$TMP/out") secret patterns collected" >&2
}

## check
FAILS=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
t() {
    local name=$1
    shift
    if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
empty_dir() { [ ! -d "$1" ] || [ -z "$(find "$1" -mindepth 1 -print -quit)" ]; }
no_files() { [ ! -d "$1" ] || [ -z "$(find "$1" -type f -print -quit)" ]; }
no_host_keys() { ! compgen -G "$1/etc/ssh/ssh_host_*_key*" >/dev/null; }
is_raspberry() {
    local h=$1 salt
    # shellcheck disable=SC2016
    case "$h" in '$6$'*) ;; *) return 1 ;; esac
    salt=$(printf '%s' "$h" | cut -d'$' -f3)
    [ "$(openssl passwd -6 -salt "$salt" raspberry)" = "$h" ]
}
shadow_pi_ok() { [ -f "$1" ] && is_raspberry "$(awk -F: '$1=="pi" {print $2}' "$1")"; }
same_text() { [ -f "$1" ] && [ "$(tr -d '[:space:]' < "$1")" = "$2" ]; }
strip_root() { awk -v r="$ROOT" -v b="$BOOT" '{ if (index($0, r "/") == 1) print substr($0, length(r) + 1); else if (index($0, b "/") == 1) print "<boot>" substr($0, length(b) + 1); else print }'; }
# Path list with secret substrings replaced
masked() {
    awk 'NR == FNR { if (length($0)) s[++n] = $0; next }
         { for (i = 1; i <= n; i++) while ((p = index($0, s[i])) > 0) $0 = substr($0, 1, p - 1) "***" substr($0, p + length(s[i]))
           print "    " $0 }' "$SECRETS" -
}

nm_profiles_ok() {
    local dir=$1 f id ap=0
    for f in "$dir"/* "$dir"/.[!.]*; do
        [ -e "$f" ] || [ -L "$f" ] || continue
        [ -f "$f" ] && [ ! -L "$f" ] || return 1
        id=$(nm_id "$f")
        is_product_id "$id" || return 1
        [ "$id" != WiFiAP ] || ap=$((ap + 1))
    done
    [ "$ap" -eq 1 ]
}
nm_ap_file() { grep -lx 'id=WiFiAP' "$1"/* 2>/dev/null | head -1; }
nm_ap_value() { local f; f=$(nm_ap_file "$1"); [ -n "$f" ] && [ "$(nm_key "$2" "$3" "$f")" = "$4" ]; }
nm_no_other_secrets() { ! grep -rhE "$NM_SECRET_KEYS" "$1" | grep -qvx "psk=$AP_PSK"; }

userdata_one_passwd() { [ "$(grep -cE '^\s+passwd:' "$1")" -eq 1 ]; }
userdata_pi_ok() { is_raspberry "$(grep -E '^\s+passwd:' "$1" | awk '{print $2}' | tr -d "\"'")"; }
netconfig_no_wifi() { [ ! -f "$1" ] || ! grep -v '^\s*#' "$1" | grep -qiE 'wifi|password|psk|access-points'; }
user_json_factory() { cmp -s "$ROOT/etc/rpanion-server/config/user.json" "$CHECKOUT/config/user.json"; }
cg() { git -C "$CHECKOUT" -c safe.directory="$CHECKOUT" "$@"; }
checkout_master() { [ "$(cg symbolic-ref --short HEAD)" = master ]; }
checkout_clean() { [ -z "$(cg status --porcelain)" ]; }
checkout_refs() { ! cg for-each-ref --format='%(refname)' | grep -vxE 'refs/heads/master|refs/tags/(v[0-9].*|latest)' | grep -q .; }
checkout_remotes() { [ -z "$(cg remote | grep -vx origin)" ]; }
checkout_no_identity() { ! cg config --local --get-regexp '^user\.' >/dev/null; }
settings_empty() { local f="$ROOT/etc/rpanion-server/config/settings.json"; [ ! -e "$f" ] || same_text "$f" '{}'; }
cmdline_regdom() { grep -qE "(^|[[:space:]])cfg80211\.ieee80211_regdom=$REGDOM([[:space:]]|$)" "$1"; }
cmdline_ds_id() {
    local c m
    c=$(grep -oE 'ds=nocloud[^[:space:]]*' "$1/cmdline.txt" | sed -nE 's/.*;i=([^;[:space:]]*).*/\1/p')
    m=$(sed -nE 's/^instance-id:[[:space:]]*//p' "$1/meta-data" | tr -d '[:space:]')
    [ -n "$c" ] && [ "$c" = "$m" ]
}
cmdline_resize() { grep -qE '(^|[[:space:]])resize([[:space:]]|$)' "$1"; }
fstab_growfs() { awk '$2=="/" && $3=="ext4" {print $4}' "$1" | grep -q 'x-systemd\.growfs'; }

# ppp secrets files holding only empty or disabled ("*") passwords
ppp_defaults() { ! grep -vE '^\s*(#|$)' "$1" | awk '{print $3}' | grep -qvE '^"\*?"$'; }

check() {
    local RELEASE=0
    if [ "${1:-}" = --release-image ]; then
        RELEASE=1
        shift
    fi
    [ $# -eq 3 ] || usage
    image_dirs "$1" "$2"
    SECRETS=$3
    [ -f "$SECRETS" ] && [ -r "$SECRETS" ] || die "cannot read secrets file $SECRETS"
    command -v openssl >/dev/null || die "openssl missing"
    load_defaults
    TMP=$(mktemp -d)
    trap 'rm -rf "$TMP"' EXIT
    local R=$ROOT B=$BOOT p f hits keys tok rc

    ## Absent and empty
    for p in home/pi/.ssh/authorized_keys home/pi/.bash_history root/.bash_history \
        var/lib/zerotier-one/identity.secret var/lib/zerotier-one/identity.public \
        var/lib/zerotier-one/authtoken.secret var/lib/zerotier-one/metricstoken.secret \
        etc/rpanion-server/config/ssh/id_rsa var/lib/cloud/instances var/swap \
        etc/drone.key etc/wifibroadcast.cfg etc/systemd/system/multi-user.target.wants/wifibroadcast.service \
        etc/systemd/system/wifibroadcast.service.wants/wifibroadcast@drone.service; do
        t "absent:$p" absent "$R/$p"
    done
    t "empty:var/lib/zerotier-one/networks.d" empty_dir "$R/var/lib/zerotier-one/networks.d"
    t "empty:var/lib/zerotier-one/peers.d" empty_dir "$R/var/lib/zerotier-one/peers.d"
    t "absent:ssh-host-keys" no_host_keys "$R"
    t "absent:boot/System Volume Information" absent "$B/System Volume Information"
    t "empty:etc/machine-id" test ! -s "$R/etc/machine-id"
    t "empty:rpanion-logs" no_files "$R/etc/rpanion-server/logs"
    CHECKOUT="$R/home/pi/Rpanion-server"
    t "home/pi=etc/skel+Rpanion-server" diff -r --no-dereference -x Rpanion-server "$R/etc/skel" "$R/home/pi"
    t "checkout:present" test -d "$CHECKOUT/.git"
    t "checkout:master" checkout_master
    t "checkout:clean" checkout_clean
    t "checkout:refs=master,v*,latest" checkout_refs
    t "checkout:remotes=origin" checkout_remotes
    t "checkout:no-user-identity" checkout_no_identity

    ## NetworkManager
    local NM="$R/etc/NetworkManager/system-connections"
    t "nm:only-product-profiles" nm_profiles_ok "$NM"
    t "nm:ap-ssid=$AP_SSID" nm_ap_value "$NM" '[wifi]' ssid "$AP_SSID"
    t "nm:ap-psk=$AP_PSK" nm_ap_value "$NM" '[wifi-security]' psk "$AP_PSK"
    t "nm:no-other-secrets" nm_no_other_secrets "$NM"

    ## Identity and defaults
    t "hostname=$HOST_DEFAULT" same_text "$R/etc/hostname" "$HOST_DEFAULT"
    t "hosts:127.0.1.1=$HOST_DEFAULT" grep -Eq "^127\.0\.1\.1[[:space:]]+$HOST_DEFAULT([[:space:]]|\$)" "$R/etc/hosts"
    t "shadow:pi=raspberry" shadow_pi_ok "$R/etc/shadow"
    if [ -e "$R/etc/shadow-" ]; then
        t "shadow-:pi=raspberry" shadow_pi_ok "$R/etc/shadow-"
    fi
    t "user-data:one-passwd" userdata_one_passwd "$B/user-data"
    t "user-data:pi=raspberry" userdata_pi_ok "$B/user-data"
    t "user-data:no-manage_etc_hosts" not_grep manage_etc_hosts "$B/user-data"
    t "network-config:no-wifi" netconfig_no_wifi "$B/network-config"
    t "user.json=config/user.json of the checkout" user_json_factory
    t "settings.json={}" settings_empty
    t "etc/default/rpanion-wifi" same_text "$R/etc/default/rpanion-wifi" "AP_AUTO_RECONNECT=true"
    t "cmdline:regdom=$REGDOM" cmdline_regdom "$B/cmdline.txt"
    t "cmdline:ds-id=meta-data" cmdline_ds_id "$B"
    if [ "$RELEASE" -eq 1 ]; then
        t "cmdline:resize" cmdline_resize "$B/cmdline.txt"
        t "fstab:x-systemd.growfs" fstab_growfs "$R/etc/fstab"
    fi

    ## Collected secrets anywhere in the copy
    echo "secret patterns: $(grep -c . "$SECRETS")"
    if [ -s "$SECRETS" ]; then
        hits=$(grep -rIlF --devices=skip -f "$SECRETS" -- "$R" "$B" 2>"$TMP/grep.err")
        rc=$?
        if [ -n "$hits" ]; then
            fail "secrets-found:"
            printf '%s\n' "$hits" | strip_root | masked
        elif [ "$rc" -gt 1 ]; then
            fail "secrets-scan: read errors"
            head -5 "$TMP/grep.err" | masked
        else
            pass "no-collected-secrets"
        fi
    fi

    ## Private keys and secret-like files not owned by a package
    # Owned: package files, files of the checkout's commit, npm and pip dependencies
    {
        cat "$R"/var/lib/dpkg/info/*.list 2>/dev/null
        if [ -d "$CHECKOUT/.git" ]; then
            cg ls-files | sed 's|^|/home/pi/Rpanion-server/|'
            for d in node_modules python/.venv; do
                [ -d "$CHECKOUT/$d" ] && find "$CHECKOUT/$d" -type f | strip_root
            done
        fi
    } | sort -u > "$TMP/owned"
    keys=$(for p in etc home root var opt usr/local srv; do
               [ -d "$R/$p" ] && grep -rIlE --devices=skip -- '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----' "$R/$p" 2>/dev/null
           done | strip_root | grep -v '^/var/lib/dpkg/info/' | sort -u | comm -23 - "$TMP/owned")
    if [ -n "$keys" ]; then
        fail "unowned-private-keys:"
        printf '%s\n' "$keys" | masked
    else
        pass "no-unowned-private-keys"
    fi
    tok=$(for p in etc home root var/lib opt usr/local srv; do
              [ -d "$R/$p" ] && find "$R/$p" -xdev -type f \( -iname '*token*' -o -iname '*secret*' -o -iname '*oauth*' \
                  -o -iname '*credential*' -o -name '*.pem' -o -name 'id_*' \) 2>/dev/null
          done | strip_root | grep -v '^/var/lib/dpkg/info/' | sort -u | comm -23 - "$TMP/owned")
    for f in /etc/ppp/pap-secrets /etc/ppp/chap-secrets; do
        if printf '%s\n' "$tok" | grep -qxF "$f"; then
            if ppp_defaults "$R$f"; then
                tok=$(printf '%s\n' "$tok" | grep -vxF "$f")
                pass "ppp-defaults:$f"
            fi
        fi
    done
    if [ -n "$tok" ]; then
        fail "unowned-secret-like-files:"
        printf '%s\n' "$tok" | masked
    else
        pass "no-unowned-secret-like-files"
    fi

    if [ "$FAILS" -eq 0 ]; then
        echo "AUDIT OK"
    else
        echo "AUDIT FAILED: $FAILS"
        exit 1
    fi
}
not_grep() { ! grep -q "$1" "$2"; }

case "${1:-}" in
    collect) shift; collect "$@" ;;
    check) shift; check "$@" ;;
    *) usage ;;
esac
