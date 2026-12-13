#!/bin/bash
# Usage: sudo deploy/install_wfb.sh [--force-driver] [--role drone|gs]
# Installs the RTL8812EU/RTL8822EU DKMS driver and the pinned wfb-ng package for the wfb-ng radio link.
# Pins are in deploy/wfb/versions.env. Safe to run again; --force-driver rebuilds an installed driver.
# --role gs keeps the ground station link enabled; the default role is drone.
# RPANION_WFB_ROOT and RPANION_OS_RELEASE exist for tests only.
# Imported by ground-station/
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
R="${RPANION_WFB_ROOT:-}"
OS_RELEASE="${RPANION_OS_RELEASE:-/etc/os-release}"
die() { echo "install_wfb: $*" >&2; exit 1; }
log() { echo "install_wfb: $*"; }

FORCE_DRIVER=0
ROLE=drone
usage() { die "usage: $0 [--force-driver] [--role drone|gs]"; }
while [ $# -gt 0 ]; do
    case "$1" in
        --force-driver) FORCE_DRIVER=1 ;;
        --role) [ $# -ge 2 ] || usage; ROLE="$2"; shift ;;
        *) usage ;;
    esac
    shift
done
case "$ROLE" in drone|gs) ;; *) usage ;; esac
[ -n "$R" ] || [ "$(id -u)" -eq 0 ] || die "run as root"

# shellcheck source=wfb/versions.env
. "$HERE/wfb/versions.env"

CODENAME=$(. "$OS_RELEASE" && echo "${VERSION_CODENAME:-}")
case " $WFB_RELEASES " in
    *" $CODENAME "*) WFB_VERSION="$WFB_UPSTREAM_VERSION-0~$CODENAME" ;;
    *) die "unsupported release '$CODENAME', need one of: $WFB_RELEASES" ;;
esac

KVER=$(uname -r)
DRIVER_SRC="$R/usr/src/wfb-driver-src"
KEYRING="$R/usr/share/keyrings/wfb-ng.gpg"
APT_LIST="$R/etc/apt/sources.list.d/wfb-ng.list"

## Build tools
# bc: the driver Makefile adds -Wno-date-time only after a gcc version check with bc
apt-get install -y build-essential bc dkms git gnupg ca-certificates curl

## Kernel headers
# Flavour = kernel release without the version: rpi-2712, rpi-v8, amd64, arm64, generic, raspi, tegra
FLAVOUR=$(echo "$KVER" | sed -E 's/^[0-9.]+(\+[a-z0-9]+)?(-[0-9]+)*-//')
[ "$FLAVOUR" != "$KVER" ] || FLAVOUR=
apt_has() { apt-cache show "$1" >/dev/null 2>&1; }

case "$KVER" in
    *+) EXTRA_HEADERS=raspberrypi-kernel-headers ;;
    *-tegra) EXTRA_HEADERS=nvidia-l4t-kernel-headers ;;
    *) EXTRA_HEADERS= ;;
esac
if [ ! -e "$R/lib/modules/$KVER/build" ]; then
    for headers in "linux-headers-$KVER" $EXTRA_HEADERS; do
        apt_has "$headers" || continue
        log "Installing $headers"
        if apt-get install -y "$headers" && [ -e "$R/lib/modules/$KVER/build" ]; then
            break
        fi
    done
fi

# Kernel and headers meta-packages of the flavour keep headers installed for later kernels, so DKMS
# rebuilds the driver on kernel upgrades. The headers meta-package depends on the matching kernel
# version, so both are installed together; this upgrades the kernel when a newer one is available.
# Jetson L4T kernels have no meta-package; nvidia-l4t-kernel-headers follows the kernel package.
IMAGE_META=
if [ -n "$FLAVOUR" ]; then
    IMAGE_META=$(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' "linux-image-*$FLAVOUR*" 2>/dev/null \
        | awk '$1 == "ii" && $2 !~ /[0-9]+\.[0-9]+\.[0-9]+/ { print $2; exit }' || true)
    [ -n "$IMAGE_META" ] || ! apt_has "linux-image-$FLAVOUR" || IMAGE_META="linux-image-$FLAVOUR"
fi
if [ -n "$IMAGE_META" ]; then
    HEADERS_META="linux-headers-${IMAGE_META#linux-image-}"
    if apt_has "$HEADERS_META"; then
        log "Installing $IMAGE_META $HEADERS_META"
        apt-get install -y "$IMAGE_META" "$HEADERS_META" || log "$HEADERS_META not installed, driver is not rebuilt for later kernels"
    fi
fi

# Running kernel first, then other kernels of the same flavour with headers, e.g. one installed above
KERNELS=
[ -e "$R/lib/modules/$KVER/build" ] && KERNELS="$KVER"
if [ -n "$FLAVOUR" ]; then
    for build in "$R"/lib/modules/*-"$FLAVOUR"/build; do
        k=$(basename "$(dirname "$build")")
        if [ -e "$build" ] && [ "$k" != "$KVER" ]; then KERNELS="$KERNELS $k"; fi
    done
fi
KERNELS="${KERNELS# }"
[ -n "$KERNELS" ] || die "no kernel headers package provides $R/lib/modules/$KVER/build"
NEWEST=$(printf '%s\n' $KERNELS | sort -V | tail -1)
if [ "$NEWEST" != "$KVER" ]; then
    REBOOT=1
    [ -e "$R/lib/modules/$KVER/build" ] || log "no headers for the running kernel $KVER, driver built for $NEWEST"
else
    REBOOT=0
fi

## Driver
dkms_field() { grep -E "^$1=" "$DRIVER_SRC/dkms.conf" | head -1 | sed -E 's/^[A-Z_]+="?([^"]*)"?/\1/' || true; }

# Module options apply on the next load; interface names already assigned stay until a reboot
OPTIONS_REBOOT=0
install_driver_conf() {
    if [ -d "$R/sys/module/8812eu" ] && ! cmp -s "$HERE/wfb/10-wfb-rtl88x2eu.conf" "$R/etc/modprobe.d/10-wfb-rtl88x2eu.conf"; then
        OPTIONS_REBOOT=1
    fi
    install -D -m 644 "$HERE/wfb/10-wfb-rtl88x2eu.conf" "$R/etc/modprobe.d/10-wfb-rtl88x2eu.conf"
    install -D -m 644 "$HERE/wfb/99-wfb-unmanaged.conf" "$R/etc/NetworkManager/conf.d/99-wfb-unmanaged.conf"
    systemctl reload NetworkManager 2>/dev/null || true
}

driver_installed() { dkms status 2>/dev/null | grep -F -e ", $1," -e ", $1:" | grep -q 'rtl88x2eu.*installed'; }
MISSING=
for k in $KERNELS; do driver_installed "$k" || MISSING="$MISSING $k"; done

if [ "$FORCE_DRIVER" -eq 0 ] && [ -z "$MISSING" ]; then
    log "Driver already installed for $KERNELS"
    install_driver_conf
else
    if [ -d "$DRIVER_SRC/.git" ]; then
        git -C "$DRIVER_SRC" fetch --depth 1 origin "$DRIVER_COMMIT"
        git -C "$DRIVER_SRC" checkout --detach FETCH_HEAD
    else
        git clone --branch "$DRIVER_BRANCH" "$DRIVER_REPO" "$DRIVER_SRC"
        git -C "$DRIVER_SRC" checkout --detach "$DRIVER_COMMIT"
    fi
    pkg_name=$(dkms_field PACKAGE_NAME)
    pkg_ver=$(dkms_field PACKAGE_VERSION)
    [ -n "$pkg_name" ] && [ -n "$pkg_ver" ] || die "PACKAGE_NAME/PACKAGE_VERSION missing in $DRIVER_SRC/dkms.conf"

    # The Makefile default I386_PC sets ARCH from uname -m, which is wrong for arm kernels
    case "$(dpkg --print-architecture)" in
        amd64) PLATFORM=I386_PC ;;
        arm64) PLATFORM=ARM64_RPI ;;
        armhf) PLATFORM=ARM_RPI ;;
        *) die "unsupported architecture $(dpkg --print-architecture)" ;;
    esac
    sed -i -E "s/^CONFIG_PLATFORM_(I386_PC|ARM_RPI|ARM64_RPI) = y/CONFIG_PLATFORM_\1 = n/; s/^CONFIG_PLATFORM_${PLATFORM} = n/CONFIG_PLATFORM_${PLATFORM} = y/" "$DRIVER_SRC/Makefile"
    grep -q "^CONFIG_PLATFORM_${PLATFORM} = y" "$DRIVER_SRC/Makefile" || die "Makefile platform switch not found"

    dest="$R/usr/src/${pkg_name}-${pkg_ver}"
    dkms remove "${pkg_name}/${pkg_ver}" --all || true
    rm -rf "$dest"
    mkdir -p "$dest"
    cp -a "$DRIVER_SRC"/. "$dest"/

    dkms add -m "$pkg_name" -v "$pkg_ver"
    for k in $KERNELS; do
        log "Building driver for $k"
        dkms build -m "$pkg_name" -v "$pkg_ver" -k "$k" || die "driver build for $k failed, see /var/lib/dkms/$pkg_name/$pkg_ver/build/make.log"
        dkms install -m "$pkg_name" -v "$pkg_ver" -k "$k" || die "driver install for $k failed"
    done
    install_driver_conf
    modprobe -r 8812eu 2>/dev/null || true
    if [ -e "$R/lib/modules/$KVER/build" ]; then
        modprobe 8812eu || log "modprobe 8812eu failed, replug the card or reboot"
    fi
fi

## wfb-ng package
if [ ! -f "$KEYRING" ] || [ ! -f "$APT_LIST" ]; then
    mkdir -p "$(dirname "$KEYRING")" "$(dirname "$APT_LIST")"
    curl -fsSL "${WFB_APT_URL}public.asc" | gpg --dearmor --yes -o "$KEYRING"
    echo "deb [signed-by=/usr/share/keyrings/wfb-ng.gpg] $WFB_APT_URL $CODENAME $WFB_APT_COMPONENT" > "$APT_LIST"
fi
apt-get update -qq
# The package is held; a different pin needs --allow-change-held-packages
apt-get install -y --allow-change-held-packages "wfb-ng=$WFB_VERSION" || die "wfb-ng=$WFB_VERSION not available, check: apt-cache madison wfb-ng"
apt-mark hold wfb-ng

## Rpanion starts the link itself; a configured link stays enabled
if [ "$ROLE" = gs ]; then
    systemctl disable --now wifibroadcast@drone || true
else
    [ -f "$R/etc/drone.key" ] || systemctl disable --now wifibroadcast@drone wifibroadcast.service || true
fi

log "done: wfb-ng $WFB_VERSION, driver for $KERNELS"
if [ "$OPTIONS_REBOOT" -eq 1 ]; then
    echo "*** System restart required ***" > "$R/run/reboot-required"
    log "reboot required: driver options changed"
fi
if [ "$REBOOT" -eq 1 ]; then
    echo "*** System restart required ***" > "$R/run/reboot-required"
    grep -qxF "linux-image-$NEWEST" "$R/run/reboot-required.pkgs" 2>/dev/null || echo "linux-image-$NEWEST" >> "$R/run/reboot-required.pkgs"
    log "reboot required: kernel $NEWEST installed, running $KVER"
fi
