#!/bin/bash
# Root helper for the ground station, run through sudo by the GS app.
# Installed to /usr/local/sbin/rpanion-gs-system (root-owned).
#   rpanion-gs-system apply <channel> <bandwidth> <region> <mcs> <stbc> <ldpc> <short_gi> <txpower> <prefix> <drone>...
#                                   <drone> = N:H264|H265, N 1-254, 1-8 drones;
#                                   render wifibroadcast.cfg and the RTSP mount list, restart changed services
#   rpanion-gs-system newkey <N>    run wfb_keygen in <keys>/droneN
#   rpanion-gs-system dronekey <N>  print drone.key of drone N as base64; exit 3 when the key is missing
#   rpanion-gs-system link stop|restart <profiles>   wifibroadcast@<profiles>, e.g. gs1; stop keeps the boot setting
# RPANION_GS_* variables exist for tests only; sudo env_reset removes them.
set -eu
export LC_ALL=C

WFB_CFG=${RPANION_GS_WFB_CFG:-/etc/wifibroadcast.cfg}
RTSP_CFG=${RPANION_GS_RTSP_CFG:-/etc/rpanion-gs/rtsp.json}
KEYS=${RPANION_GS_KEYS:-/etc/rpanion-gs/keys}

uint_in() {
    [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$1))" -ge "$2" ] && [ "$((10#$1))" -le "$3" ]
}

invalid() {
    echo "Invalid gs setting" >&2
    exit 2
}

# Prints the three stream entries of master.cfg [gs] for drone $1
render_streams() {
    local n=$1
    printf 'streams = ['
    printf "{'name': 'video',   'stream_rx': 0x00, 'stream_tx': None, 'service_type': 'udp_direct_rx', 'profiles': ['base', 'gs%s_base', 'video', 'gs%s_video']},\n" "$n" "$n"
    printf "           {'name': 'mavlink', 'stream_rx': 0x10, 'stream_tx': 0x90, 'service_type': 'mavlink', 'profiles': ['base', 'gs%s_base', 'mavlink', 'gs%s_mavlink']},\n" "$n" "$n"
    printf "           {'name': 'tunnel',  'stream_rx': 0x20, 'stream_tx': 0xa0, 'service_type': 'tunnel',  'profiles': ['base', 'gs%s_base', 'tunnel', 'gs%s_tunnel']}]\n" "$n" "$n"
}

render_wfb() {
    local n
    cat <<WFBCFG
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
WFBCFG
    for n in "${ns[@]}"; do
        printf '\n[gs%s]\n' "$n"
        render_streams "$n"
        cat <<WFBDRONE
stats_port = $((8000 + n))
api_port = $((8100 + n))
link_domain = "$prefix$n"

[gs${n}_base]
keypair = '$KEYS/drone$n/gs.key'

[gs${n}_mavlink]
peer = 'listen://0.0.0.0:$((14550 + n))'

[gs${n}_tunnel]
ifname = 'gs-wfb$n'
ifaddr = '10.5.$n.1/24'
default_route = False
WFBDRONE
        printf "\n[gs%s_video]\npeer = 'connect://127.0.0.1:%s'\n" "$n" "$((5600 + n))"
    done
}

render_rtsp() {
    local n sep=""
    printf '['
    for n in "${ns[@]}"; do
        printf '%s{"n":%s,"port":%s,"codec":"%s"}' "$sep" "$n" "$((5600 + n))" "${codec[$n]}"
        sep=,
    done
    printf ']\n'
}

# Installs $2 as $1 with mode 0644; sets changed=1 when the content differs or $1 is missing
install_if_changed() {
    changed=0
    if ! cmp -s "$2" "$1"; then
        changed=1
        chmod 0644 "$2"
        mv -f "$2" "$1"
    else
        rm -f "$2"
    fi
}

gs_apply() {
    [ $# -ge 10 ] && [ $# -le 17 ] || invalid
    local channel=$1 bandwidth=$2 region=$3 mcs=$4 stbc=$5 ldpc=$6 short_gi=$7 txpower=$8 prefix=$9 d n rest
    shift 9
    uint_in "$channel" 1 7125 || invalid
    { [ "$bandwidth" = 10 ] || [ "$bandwidth" = 20 ]; } || invalid
    [[ "$region" =~ ^[A-Z0-9]{2}$ ]] || invalid
    uint_in "$mcs" 0 7 && uint_in "$stbc" 0 3 && uint_in "$ldpc" 0 1 || invalid
    { [ "$short_gi" = True ] || [ "$short_gi" = False ]; } || invalid
    uint_in "$txpower" 0 3150 || invalid
    [[ "$prefix" =~ ^[A-Za-z0-9_-]{1,28}$ ]] || invalid

    declare -A codec=()
    local -a ns=()
    for d in "$@"; do
        [[ "$d" =~ ^([0-9]{1,3}):(H264|H265)$ ]] || invalid
        n=$((10#${BASH_REMATCH[1]}))
        [ "$n" -ge 1 ] && [ "$n" -le 254 ] || invalid
        [ -z "${codec[$n]+x}" ] || invalid
        codec[$n]=${BASH_REMATCH[2]}
        ns+=("$n")
    done
    mapfile -t ns < <(printf '%s\n' "${ns[@]}" | sort -n)

    local profiles="" wfb_tmp rtsp_tmp changed wfb_changed rtsp_changed unit inst current
    for n in "${ns[@]}"; do
        profiles+=${profiles:+:}gs$n
    done
    current=$profiles

    mkdir -p "$(dirname "$WFB_CFG")" "$(dirname "$RTSP_CFG")"
    wfb_tmp=$(mktemp "$WFB_CFG.XXXXXX")
    rtsp_tmp=$(mktemp "$RTSP_CFG.XXXXXX")
    render_wfb > "$wfb_tmp"
    render_rtsp > "$rtsp_tmp"
    install_if_changed "$WFB_CFG" "$wfb_tmp"
    wfb_changed=$changed
    install_if_changed "$RTSP_CFG" "$rtsp_tmp"
    rtsp_changed=$changed

    systemctl enable wifibroadcast.service "wifibroadcast@$current"
    while read -r unit rest; do
        inst=${unit#wifibroadcast@}
        inst=${inst%.service}
        [ -n "$inst" ] && [ "$inst" != "$current" ] || continue
        systemctl disable --now "wifibroadcast@$inst"
    done < <(systemctl list-units --all --plain --no-legend 'wifibroadcast@gs*')
    if [ "$wfb_changed" != 0 ] && ! systemctl restart "wifibroadcast@$current"; then
        echo "wifibroadcast@$current not started" >&2
    fi
    [ "$rtsp_changed" = 0 ] || systemctl restart rpanion-gs-rtsp
}

drone_number() {
    uint_in "${1:-}" 1 254 || invalid
    n=$((10#$1))
}

gs_newkey() {
    local n dir
    drone_number "$1"
    dir=$KEYS/drone$n
    install -d -m 0700 "$KEYS" "$dir"
    (cd "$dir" && wfb_keygen)
    chmod 0600 "$dir/gs.key" "$dir/drone.key"
}

gs_dronekey() {
    local n
    drone_number "$1"
    [ -f "$KEYS/drone$n/drone.key" ] || { echo "No drone key" >&2; exit 3; }
    base64 -w0 "$KEYS/drone$n/drone.key"
}

gs_link() {
    [ $# = 2 ] || invalid
    [[ "$2" =~ ^gs[0-9]{1,3}(:gs[0-9]{1,3}){0,7}$ ]] || invalid
    case "$1" in
        stop) systemctl stop "wifibroadcast@$2" ;;
        restart) systemctl restart "wifibroadcast@$2" ;;
        *) invalid ;;
    esac
}

case "${1:-}" in
    apply) gs_apply "${@:2}" ;;
    link) gs_link "${@:2}" ;;
    newkey) [ $# = 2 ] || invalid; gs_newkey "$2" ;;
    dronekey) [ $# = 2 ] || invalid; gs_dronekey "$2" ;;
    *)
        echo "Usage: $0 apply <9 values> <drone>... | newkey <N> | dronekey <N> | link stop|restart <profiles>" >&2
        exit 64
        ;;
esac
