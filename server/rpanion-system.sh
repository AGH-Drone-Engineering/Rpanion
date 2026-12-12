#!/bin/bash
# Root helper for device settings, run through sudo by server/systemIdentity.js.
# Installed to /usr/local/sbin/rpanion-system (root-owned) because the
# rpanion user can write to the application directory.
#   rpanion-system hostname <name> [--ap]  hostname and mDNS name; --ap also sets the WiFiAP SSID
#   rpanion-system sshpassword      password on stdin, one line
#   rpanion-system factoryreset     image defaults: SSH password, VPN, logs, Wi-Fi watchdog; network
#                                   profiles and device name 3 s later, after the HTTP response
#   rpanion-system wfb apply <channel> <bandwidth> <region> <mcs> <stbc> <ldpc> <short_gi> <link_domain> <tunnel_ifaddr> <txpower>
#                                   render /etc/wifibroadcast.cfg from validated values
#   rpanion-system wfb install <same 10 values>   bundle: 64-byte drone key on stdin as /etc/drone.key,
#                                   /etc/wifibroadcast.cfg and enable; the previous files are restored on failure
#   rpanion-system wfb enable|disable|restart|stop   wifibroadcast services; stop keeps the boot setting
# RPANION_* variables exist for tests only; sudo env_reset removes them.
set -eu
export LC_ALL=C

SSH_USER=pi
AP_CON=WiFiAP
HOSTS_FILE=${RPANION_HOSTS_FILE:-/etc/hosts}
LOCK_FILE=${RPANION_LOCK_FILE:-/run/rpanion-system.lock}
LOGS_DIR=${RPANION_LOGS_DIR:-/etc/rpanion-server/logs}
WG_DIR=${RPANION_WG_DIR:-/etc/wireguard}
NM_CON_DIR=${RPANION_NM_CON_DIR:-/etc/NetworkManager/system-connections}
ETH_ALIAS_FILE=${RPANION_ETH_ALIAS_FILE:-/etc/default/rpanion-eth-alias}
WIFI_CONFIG=${RPANION_WIFI_CONFIG:-/etc/default/rpanion-wifi}
WIFI_STATE_DIR=${RPANION_WIFI_STATE_DIR:-/run/rpanion-wifi}
SSH_HOME=${RPANION_SSH_HOME:-/home/pi}
WFB_CFG=${RPANION_WFB_CFG:-/etc/wifibroadcast.cfg}
WFB_KEY=${RPANION_WFB_KEY:-/etc/drone.key}

# Image defaults, as deploy/clean_image.sh, wifi_access_point.sh and configure_ethernet.sh
DEFAULT_NAME=rpanion
DEFAULT_SSH_PASSWORD=raspberry
AP_PSK=rpanion123

# The device name can also become the AP SSID, which is limited to 32 bytes.
# All-digit names are read as IPv4 numbers by inet_aton().
valid_device_name() {
    [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]] &&
        [ "$1" != localhost ] &&
        ! [[ "$1" =~ ^[0-9]+$ ]]
}

# Prints the SSID of a saved non-AP Wi-Fi profile equal to $1 ignoring case; fails when none matches
client_ssid_matching() {
    local uuid type mode ssid
    while IFS=: read -r uuid type; do
        [ "$type" = 802-11-wireless ] || continue
        mode="" ssid=""
        { IFS= read -r mode || true; IFS= read -r ssid || true; } < <(nmcli -e no -g 802-11-wireless.mode,802-11-wireless.ssid connection show uuid "$uuid" 2>/dev/null)
        [ "$mode" = ap ] && continue
        if [ -n "$ssid" ] && [ "${ssid,,}" = "${1,,}" ]; then
            printf '%s\n' "$ssid"
            return 0
        fi
    done < <(nmcli -t -f UUID,TYPE connection show 2>/dev/null)
    return 1
}

update_hosts() {
    # sudo resolves the own hostname through the 127.0.1.1 entry
    if grep -q '^127\.0\.1\.1[[:space:]]' "$HOSTS_FILE"; then
        sed -i -E "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1 $1 $1/" "$HOSTS_FILE"
    else
        echo "127.0.1.1 $1 $1" >> "$HOSTS_FILE"
    fi
}

restart_avahi() {
    # Not installed or stopped: no mDNS to update
    if systemctl is-active --quiet avahi-daemon; then
        systemctl restart avahi-daemon
    fi
}

set_device_name() {
    local name=$1 update_ap=$2 old_name hosts_backup ap_exists=0 ap_active=0 old_ssid="" clash

    old_name=$(hostname)
    if [ "$update_ap" = 1 ] && nmcli -g connection.id connection show "$AP_CON" >/dev/null 2>&1; then
        ap_exists=1
        old_ssid=$(nmcli -g 802-11-wireless.ssid connection show "$AP_CON")
        if nmcli -g GENERAL.STATE connection show "$AP_CON" 2>/dev/null | grep -q activated; then
            ap_active=1
        fi
    fi
    # An AP with the SSID of a network this device or its users join breaks the fallback
    if [ "$ap_exists" = 1 ] && clash=$(client_ssid_matching "$name"); then
        echo "Access point SSID $name would match the saved Wi-Fi network $clash" >&2
        exit 4
    fi
    hosts_backup=$(mktemp)
    cp -p "$HOSTS_FILE" "$hosts_backup"

    if ! { hostnamectl set-hostname "$name" &&
           update_hosts "$name" &&
           { [ "$ap_exists" = 0 ] || nmcli connection modify "$AP_CON" 802-11-wireless.ssid "$name"; } &&
           restart_avahi; }; then
        echo "Changing device name failed, restoring $old_name" >&2
        hostnamectl set-hostname "$old_name" || true
        cp -p "$hosts_backup" "$HOSTS_FILE" || true
        if [ "$ap_exists" = 1 ]; then
            nmcli connection modify "$AP_CON" 802-11-wireless.ssid "$old_ssid" || true
        fi
        restart_avahi || true
        rm -f "$hosts_backup"
        exit 1
    fi
    rm -f "$hosts_backup"

    # A new SSID needs re-activation, which drops clients of the AP, possibly the
    # operator's own session. Delayed so the HTTP response is delivered first.
    # The AP is the fallback link: if it does not come up, restore the old SSID.
    if [ "$ap_active" = 1 ]; then
        if ! systemd-run --quiet --collect --on-active=3 /bin/sh -c \
            'nmcli connection up "$1" || { nmcli connection modify "$1" 802-11-wireless.ssid "$2"; nmcli connection up "$1"; }' \
            sh "$AP_CON" "$old_ssid" >/dev/null; then
            echo "Device name changed; $AP_CON keeps the old SSID until it is re-activated" >&2
        fi
    fi
}

# Truncated, not deleted: a logger may hold the file open and the owner and mode stay
replace_contents() {
    if [ -f "$1" ] && [ ! -L "$1" ]; then
        printf '%s' "$2" > "$1"
    fi
}

reset_vpn() {
    local id f
    if command -v zerotier-cli >/dev/null; then
        while read -r id; do
            zerotier-cli leave "$id" >/dev/null || echo "ZeroTier: leaving $id failed" >&2
        done < <(zerotier-cli listnetworks 2>/dev/null | awk '$1 == "200" && $3 ~ /^[0-9a-f]{16}$/ {print $3}')
    fi
    for f in "$WG_DIR"/*.conf; do
        [ -f "$f" ] || continue
        f=$(basename "$f" .conf)
        wg-quick down "$f" >/dev/null 2>&1 || true
        systemctl disable "wg-quick@$f" >/dev/null 2>&1 || true
    done
    if [ -d "$WG_DIR" ] && [ ! -L "$WG_DIR" ]; then
        find "$WG_DIR" -mindepth 1 -delete
    fi
}

reset_logs() {
    # Category directories are kept with their owner and mode
    if [ -d "$LOGS_DIR" ] && [ ! -L "$LOGS_DIR" ]; then
        find "$LOGS_DIR" -mindepth 1 -maxdepth 1 ! -type d -delete
        find "$LOGS_DIR" -mindepth 2 -delete
    fi
}

uint_in() {
    [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$1))" -ge "$2" ] && [ "$((10#$1))" -le "$3" ]
}

valid_ifaddr() {
    local re='^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$' i
    [[ "$1" =~ $re ]] || return 1
    for i in 1 2 3 4; do
        [ "$((10#${BASH_REMATCH[i]}))" -le 255 ] || return 1
    done
    [ "$((10#${BASH_REMATCH[5]}))" -ge 8 ] && [ "$((10#${BASH_REMATCH[5]}))" -le 30 ]
}

# Arguments: channel bandwidth region mcs stbc ldpc short_gi link_domain tunnel_ifaddr txpower
wfb_check() {
    local channel=$1 bandwidth=$2 region=$3 mcs=$4 stbc=$5 ldpc=$6 short_gi=$7 domain=$8 ifaddr=$9 txpower=${10}
    if ! { uint_in "$channel" 1 7125 &&
           { [ "$bandwidth" = 10 ] || [ "$bandwidth" = 20 ]; } &&
           [[ "$region" =~ ^[A-Z0-9]{2}$ ]] &&
           uint_in "$mcs" 0 7 && uint_in "$stbc" 0 3 && uint_in "$ldpc" 0 1 &&
           { [ "$short_gi" = True ] || [ "$short_gi" = False ]; } &&
           [[ "$domain" =~ ^[A-Za-z0-9_-]{1,32}$ ]] &&
           valid_ifaddr "$ifaddr" &&
           uint_in "$txpower" 0 3150; }; then
        echo "Invalid wfb setting" >&2
        exit 2
    fi
}

# Validated values to a new file next to $WFB_CFG; prints its path
wfb_render() {
    local channel=$1 bandwidth=$2 region=$3 mcs=$4 stbc=$5 ldpc=$6 short_gi=$7 domain=$8 ifaddr=$9 txpower=${10} tmp
    tmp=$(mktemp "$WFB_CFG.XXXXXX")
    cat > "$tmp" <<WFBCFG
[common]
wifi_channel = $((10#$channel))
wifi_region = '$region'
wifi_txpower = $((10#$txpower))

[base]
bandwidth = $bandwidth
mcs_index = $((10#$mcs))
stbc = $((10#$stbc))
ldpc = $((10#$ldpc))
short_gi = $short_gi

[mavlink]
inject_rssi = True
mavlink_sys_id = 3
fec_k = 1
fec_n = 2
fec_timeout = 30

[tunnel]
fec_k = 1
fec_n = 2
fec_timeout = 20

[video]
fec_k = 8
fec_n = 12

[drone]
link_domain = "$domain"

[drone_video]
peer = 'listen://127.0.0.1:5602'

[drone_mavlink]
peer = 'listen://127.0.0.1:14543'

[drone_tunnel]
ifaddr = '$ifaddr'
WFBCFG
    chmod 0644 "$tmp"
    echo "$tmp"
}

wfb_apply() {
    local tmp
    wfb_check "$@"
    tmp=$(wfb_render "$@")
    mv -f "$tmp" "$WFB_CFG"
}

wfb_install() {
    local key cfg f was_enabled=0
    wfb_check "$@"
    key=$(mktemp "$WFB_KEY.XXXXXX")
    head -c 65 > "$key" || true
    if [ "$(stat -c %s "$key")" != 64 ]; then
        rm -f "$key"
        echo "Invalid key" >&2
        exit 2
    fi
    chmod 0600 "$key"
    cfg=$(wfb_render "$@")
    ! systemctl is-enabled --quiet wifibroadcast@drone || was_enabled=1
    # A missing .prev after this loop means the file did not exist before
    for f in "$WFB_CFG" "$WFB_KEY"; do
        rm -f "$f.prev"
        [ ! -e "$f" ] || cp -p "$f" "$f.prev"
    done
    mv -f "$key" "$WFB_KEY"
    mv -f "$cfg" "$WFB_CFG"
    if ! { systemctl enable wifibroadcast.service && systemctl enable wifibroadcast@drone; }; then
        for f in "$WFB_CFG" "$WFB_KEY"; do
            if [ -e "$f.prev" ]; then mv -f "$f.prev" "$f"; else rm -f "$f"; fi
        done
        [ "$was_enabled" -eq 1 ] || systemctl disable wifibroadcast@drone wifibroadcast.service || true
        echo "wfb-ng enable failed, previous bundle kept" >&2
        exit 1
    fi
    rm -f "$WFB_CFG.prev" "$WFB_KEY.prev"
    systemctl restart wifibroadcast@drone || true
}

wfb_enable() {
    systemctl enable wifibroadcast.service
    systemctl enable wifibroadcast@drone
    systemctl restart wifibroadcast@drone || true
}

wfb_disable() {
    systemctl disable --now wifibroadcast@drone
    systemctl disable wifibroadcast.service
}

wfb_restart() {
    systemctl restart wifibroadcast@drone || true
}

wfb_stop() {
    systemctl stop wifibroadcast@drone
}

wfb_reset() {
    wfb_disable >/dev/null 2>&1 || true
    rm -f "$WFB_CFG" "$WFB_KEY" "$WFB_CFG.prev" "$WFB_KEY.prev"
}

factory_reset() {
    printf '%s:%s\n' "$SSH_USER" "$DEFAULT_SSH_PASSWORD" | chpasswd
    rm -f "$SSH_HOME/.ssh/authorized_keys"
    reset_vpn
    reset_logs
    wfb_reset
    replace_contents "$ETH_ALIAS_FILE" $'ETH_ALIASES=""\n'
    replace_contents "$WIFI_CONFIG" $'AP_AUTO_RECONNECT=true\n'
    rm -f "$WIFI_STATE_DIR/manual-hold"
    # Drops the link the request came over, so it runs after the HTTP response
    systemd-run --quiet --collect --on-active=3 "$(readlink -f "$0")" factoryreset-network >/dev/null
}

eth_iface() {
    local dev
    dev=$(nmcli -t -f DEVICE,TYPE device 2>/dev/null | awk -F: '$2 == "ethernet" {print $1; exit}')
    echo "${dev:-eth0}"
}

# Saved profiles are deleted and the three product profiles created as on a new image.
# Every step runs even when one fails: the AP and Ethernet are the only way back to the device.
factory_reset_network() {
    set +e
    local uuid file eth
    while IFS=: read -r uuid file; do
        case "$file" in "$NM_CON_DIR"/*) nmcli connection delete uuid "$uuid" >/dev/null || true ;; esac
    done < <(nmcli -t -f UUID,FILENAME connection show 2>/dev/null)
    eth=$(eth_iface)
    nmcli connection add type ethernet ifname "$eth" con-name Ethernet-Client \
        connection.autoconnect yes connection.autoconnect-priority 100 connection.autoconnect-retries 1 \
        ipv4.method auto ipv4.dhcp-timeout 5 ipv4.may-fail no >/dev/null || echo "Ethernet-Client not created" >&2
    nmcli connection add type ethernet ifname "$eth" con-name Ethernet-Server \
        connection.autoconnect yes connection.autoconnect-priority 50 \
        ipv4.method shared ipv4.addresses 10.0.3.1/24 >/dev/null || echo "Ethernet-Server not created" >&2
    # Brought up by the Wi-Fi watchdog: no client profile is left
    nmcli connection add type wifi ifname wlan0 con-name "$AP_CON" \
        802-11-wireless.ssid "$DEFAULT_NAME" 802-11-wireless.mode ap 802-11-wireless.band bg \
        ipv4.method shared ipv4.addresses 10.0.2.100/24 \
        802-11-wireless-security.key-mgmt wpa-psk 802-11-wireless-security.psk "$AP_PSK" \
        802-11-wireless-security.proto rsn 802-11-wireless-security.group ccmp \
        802-11-wireless-security.pairwise ccmp 802-11-wireless-security.wps-method 1 \
        connection.autoconnect no connection.autoconnect-priority 0 >/dev/null || echo "$AP_CON not created" >&2
    ( set -e; set_device_name "$DEFAULT_NAME" 0 )
}

exec 9>"$LOCK_FILE"
if ! flock -w 30 9; then
    echo "Another device settings change is in progress" >&2
    exit 75
fi

case "${1:-}" in
    hostname)
        name="${2:-}"
        case "${3:-}" in
            "") update_ap=0 ;;
            --ap) update_ap=1 ;;
            *) echo "Usage: $0 hostname <name> [--ap]" >&2; exit 64 ;;
        esac
        if ! valid_device_name "$name"; then
            echo "Invalid device name" >&2
            exit 2
        fi
        set_device_name "$name" "$update_ap"
        ;;
    sshpassword)
        IFS= read -r password || true
        if [ -z "$password" ] || [[ "$password" == *[[:cntrl:]]* ]]; then
            echo "Invalid password" >&2
            exit 2
        fi
        if ! getent passwd "$SSH_USER" >/dev/null; then
            echo "User $SSH_USER does not exist" >&2
            exit 3
        fi
        printf '%s:%s\n' "$SSH_USER" "$password" | chpasswd
        ;;
    wfb)
        case "${2:-}" in
            apply)
                [ "$#" -eq 12 ] || { echo "Invalid wfb setting" >&2; exit 2; }
                wfb_apply "${@:3}"
                ;;
            install)
                [ "$#" -eq 12 ] || { echo "Invalid wfb setting" >&2; exit 2; }
                wfb_install "${@:3}"
                ;;
            enable) wfb_enable ;;
            disable) wfb_disable ;;
            restart) wfb_restart ;;
            stop) wfb_stop ;;
            *) echo "Usage: $0 wfb apply|install <10 values> | enable | disable | restart | stop" >&2; exit 64 ;;
        esac
        ;;
    factoryreset)
        factory_reset
        ;;
    factoryreset-network)
        factory_reset_network
        ;;
    *)
        echo "Usage: $0 hostname <name> [--ap] | sshpassword | factoryreset | wfb ..." >&2
        exit 64
        ;;
esac
