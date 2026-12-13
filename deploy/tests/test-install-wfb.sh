#!/bin/bash
# Checks deploy/install_wfb.sh with stubbed commands and a prefix for written files; no root needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$DIR/../install_wfb.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0

ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
logged() { if grep -qxF -- "$2" "$TMP/calls.log"; then ok "$1"; else fail "$1 (missing '$2')"; fi; }
not_logged() { if grep -qF -- "$2" "$TMP/calls.log"; then fail "$1 (found '$2')"; else ok "$1"; fi; }

REAL_INSTALL=$(command -v install)
mkdir -p "$TMP/bin" "$TMP/root"
for c in apt-get apt-mark dkms git systemctl uname install curl gpg modprobe dpkg dpkg-query apt-cache; do
    cat > "$TMP/bin/$c" <<STUB
#!/bin/bash
echo "$c \$*" >> "$TMP/calls.log"
STUB
    chmod +x "$TMP/bin/$c"
done
cat > "$TMP/bin/uname" <<STUB
#!/bin/bash
echo "uname \$*" >> "$TMP/calls.log"
case "\$1" in -m) echo aarch64 ;; *) cat "$TMP/kver" ;; esac
STUB
cat > "$TMP/bin/install" <<STUB
#!/bin/bash
echo "install \$*" >> "$TMP/calls.log"
exec $REAL_INSTALL "\$@"
STUB
cat > "$TMP/bin/dkms" <<STUB
#!/bin/bash
echo "dkms \$*" >> "$TMP/calls.log"
[ "\$1" = status ] && [ -e "$TMP/dkms-added" ] && echo "realtek-rtl88x2eu/5.15.0.1~20230815, added"
[ "\$1" = status ] && [ -e "$TMP/dkms-installed" ] && echo "realtek-rtl88x2eu/5.15.0.1~20230815, 6.12.47+rpt-rpi-2712, aarch64: installed"
[ "\$1" = status ] && [ -e "$TMP/dkms-installed-new" ] && echo "realtek-rtl88x2eu/5.15.0.1~20230815, 6.12.75+rpt-rpi-2712, aarch64: installed"
exit 0
STUB
cat > "$TMP/bin/git" <<STUB
#!/bin/bash
echo "git \$*" >> "$TMP/calls.log"
if [ "\$1" = clone ]; then
    dest="\${@: -1}"
    mkdir -p "\$dest/.git"
    printf 'PACKAGE_NAME="realtek-rtl88x2eu"\nPACKAGE_VERSION="5.15.0.1~20230815"\n' > "\$dest/dkms.conf"
    printf 'CONFIG_PLATFORM_I386_PC = y\nCONFIG_PLATFORM_ARM64_RPI = n\n' > "\$dest/Makefile"
fi
exit 0
STUB
cat > "$TMP/bin/gpg" <<STUB
#!/bin/bash
echo "gpg \$*" >> "$TMP/calls.log"
while [ \$# -gt 0 ]; do [ "\$1" = -o ] && : > "\$2"; shift; done
cat > /dev/null
STUB
cat > "$TMP/bin/dpkg" <<STUB
#!/bin/bash
echo "dpkg \$*" >> "$TMP/calls.log"
[ "\$1" = --print-architecture ] && cat "$TMP/arch"
exit 0
STUB
cat > "$TMP/bin/apt-cache" <<STUB
#!/bin/bash
[ -e "$TMP/apt-\$2" ]
STUB
cat > "$TMP/bin/dpkg-query" <<STUB
#!/bin/bash
[ -e "$TMP/dpkg-query.out" ] && cat "$TMP/dpkg-query.out"
exit 0
STUB
cat > "$TMP/bin/apt-get" <<STUB
#!/bin/bash
echo "apt-get \$*" >> "$TMP/calls.log"
if [ "\$3" = linux-image-rpi-2712 ]; then
    [ -e "$TMP/kernel-upgrade" ] && mkdir -p "$TMP/root/lib/modules/6.12.75+rpt-rpi-2712/build" "$TMP/root/lib/modules/6.12.75+rpt-rpi-v8/build"
    exit 0
fi
case "\$3" in
    linux-headers-*|raspberrypi-kernel-headers|nvidia-l4t-kernel-headers)
        [ "\$#" -eq 3 ] || exit 0
        mkdir -p "$TMP/root/lib/modules/\$(cat "$TMP/kver")/build" ;;
esac
exit 0
STUB
echo 6.12.47+rpt-rpi-2712 > "$TMP/kver"
echo arm64 > "$TMP/arch"
mkdir -p "$TMP/root/run"
touch "$TMP/apt-linux-headers-6.12.47+rpt-rpi-2712" "$TMP/apt-linux-image-rpi-2712" "$TMP/apt-linux-headers-rpi-2712"
chmod +x "$TMP/bin/"*
printf 'ID=debian\nVERSION_CODENAME=trixie\n' > "$TMP/os-release"

run() {
    : > "$TMP/calls.log"
    PATH="$TMP/bin:$PATH" RPANION_WFB_ROOT="$TMP/root" RPANION_OS_RELEASE="$TMP/os-release" bash "$SCRIPT" "$@" >"$TMP/out" 2>&1
}

run; rc=$?; check "first run: exits 0" "$rc" 0
logged "apt pin" "apt-get install -y --allow-change-held-packages wfb-ng=26.8.27.51673-0~trixie"
logged "apt hold" "apt-mark hold wfb-ng"
grep -qF "checkout --detach 934f0dc0b842ec09886a1d50a71cb271d7561d23" "$TMP/calls.log" && ok "driver commit" || fail "driver commit"
logged "build tools" "apt-get install -y build-essential bc dkms git gnupg ca-certificates curl"
logged "headers exact version first" "apt-get install -y linux-headers-6.12.47+rpt-rpi-2712"
logged "headers: kernel and headers meta-packages together" "apt-get install -y linux-image-rpi-2712 linux-headers-rpi-2712"
logged "dkms remove before add" "dkms remove realtek-rtl88x2eu/5.15.0.1~20230815 --all"
logged "dkms add" "dkms add -m realtek-rtl88x2eu -v 5.15.0.1~20230815"
logged "dkms build" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"
logged "dkms install" "dkms install -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"
logged "NetworkManager reloaded" "systemctl reload NetworkManager"
logged "no key: wifibroadcast disabled" "systemctl disable --now wifibroadcast@drone wifibroadcast.service"
not_logged "no dkms-install.sh" "dkms-install"
check "Makefile i386 off" "$(grep -c '^CONFIG_PLATFORM_I386_PC = n' "$TMP/root/usr/src/wfb-driver-src/Makefile")" 1
check "Makefile arm64 on" "$(grep -c '^CONFIG_PLATFORM_ARM64_RPI = y' "$TMP/root/usr/src/wfb-driver-src/Makefile")" 1
check "dkms source tree" "$([ -f "$TMP/root/usr/src/realtek-rtl88x2eu-5.15.0.1~20230815/dkms.conf" ] && echo yes)" yes
check "modprobe conf" "$(grep -v "^#" "$TMP/root/etc/modprobe.d/10-wfb-rtl88x2eu.conf")" "options 8812eu rtw_regd_src=1 rtw_tx_pwr_by_rate=0 rtw_tx_pwr_lmt_enable=0 ifname=wfb%d"
check "NetworkManager conf" "$(cat "$TMP/root/etc/NetworkManager/conf.d/99-wfb-unmanaged.conf")" "$(printf '[keyfile]\nunmanaged-devices=driver:rtl88x2eu')"
check "no reboot notice" "$([ -e "$TMP/root/run/reboot-required" ] && echo yes)" ""
not_logged "no legacy headers" "raspberrypi-kernel-headers"
check "apt list" "$(cat "$TMP/root/etc/apt/sources.list.d/wfb-ng.list")" "deb [signed-by=/usr/share/keyrings/wfb-ng.gpg] https://apt.wfb-ng.org/ trixie master"

mkdir -p "$TMP/root/etc"; : > "$TMP/root/etc/drone.key"
run; check "key present: exits 0" "$?" 0
not_logged "key present: wifibroadcast not disabled" "systemctl disable"
rm -f "$TMP/root/etc/drone.key"

run --role gs; check "role gs: exits 0" "$?" 0
logged "role gs: drone link disabled" "systemctl disable --now wifibroadcast@drone"
not_logged "role gs: aggregate service kept" "wifibroadcast.service"

run --role drone; check "role drone: exits 0" "$?" 0
logged "role drone: wifibroadcast disabled" "systemctl disable --now wifibroadcast@drone wifibroadcast.service"

run --role x; check "role x: exits 1" "$?" 1
grep -q usage "$TMP/out" && ok "role x: usage printed" || fail "role x: usage printed"
run --role; check "role without value: exits 1" "$?" 1
not_logged "role x: nothing installed" "apt-get install"

# driver loaded with older options: names change only after a reboot
touch "$TMP/dkms-installed"; mkdir -p "$TMP/root/sys/module/8812eu"
echo "options 8812eu rtw_regd_src=1" > "$TMP/root/etc/modprobe.d/10-wfb-rtl88x2eu.conf"
run; check "options changed: exits 0" "$?" 0
check "options changed: reboot-required" "$([ -e "$TMP/root/run/reboot-required" ] && echo yes)" yes
grep -qF "driver options changed" "$TMP/out" && ok "options changed: message" || fail "options changed: message"
rm -f "$TMP/root/run/reboot-required"
run; check "options unchanged: no reboot notice" "$([ -e "$TMP/root/run/reboot-required" ] && echo yes)" ""
rm -rf "$TMP/root/sys"

touch "$TMP/dkms-installed"
run; check "second run: exits 0" "$?" 0
not_logged "second run: no dkms build" "dkms build"
not_logged "second run: no dkms add" "dkms add"
logged "second run: NetworkManager reloaded" "systemctl reload NetworkManager"
logged "second run: still pinned" "apt-get install -y --allow-change-held-packages wfb-ng=26.8.27.51673-0~trixie"
run --force-driver; check "force: exits 0" "$?" 0
logged "force: dkms build" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"

# failed earlier build: added, not installed
rm -f "$TMP/dkms-installed"; touch "$TMP/dkms-added"
run; check "added state: exits 0" "$?" 0
logged "added state: remove" "dkms remove realtek-rtl88x2eu/5.15.0.1~20230815 --all"
logged "added state: add" "dkms add -m realtek-rtl88x2eu -v 5.15.0.1~20230815"
logged "added state: build" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"
logged "added state: install" "dkms install -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"
rm -f "$TMP/dkms-added"

# meta-packages bring a newer kernel: driver built for both kernels of the running flavour
touch "$TMP/kernel-upgrade" "$TMP/dkms-installed"
run; check "kernel upgrade: exits 0" "$?" 0
logged "kernel upgrade: meta-packages" "apt-get install -y linux-image-rpi-2712 linux-headers-rpi-2712"
logged "kernel upgrade: running kernel built" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.47+rpt-rpi-2712"
logged "kernel upgrade: new kernel built" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.75+rpt-rpi-2712"
logged "kernel upgrade: new kernel installed" "dkms install -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.75+rpt-rpi-2712"
not_logged "kernel upgrade: other flavour not built" "-k 6.12.75+rpt-rpi-v8"
check "kernel upgrade: reboot-required" "$(cat "$TMP/root/run/reboot-required")" "*** System restart required ***"
check "kernel upgrade: reboot-required.pkgs" "$(cat "$TMP/root/run/reboot-required.pkgs")" "linux-image-6.12.75+rpt-rpi-2712"
grep -qF "reboot required: kernel 6.12.75+rpt-rpi-2712 installed, running 6.12.47+rpt-rpi-2712" "$TMP/out" && ok "kernel upgrade: reboot message" || fail "kernel upgrade: reboot message"
touch "$TMP/dkms-installed-new"
run; check "both kernels done: exits 0" "$?" 0
not_logged "both kernels done: no dkms build" "dkms build"
rm -rf "$TMP/dkms-installed" "$TMP/dkms-installed-new" "$TMP/root/lib/modules" "$TMP/root/run/"*

# headers of the running kernel gone from the archive: driver for the new kernel, reboot notice
rm -f "$TMP/apt-linux-headers-6.12.47+rpt-rpi-2712"
run; check "running headers gone: exits 0" "$?" 0
not_logged "running headers gone: exact not installed" "apt-get install -y linux-headers-6.12.47+rpt-rpi-2712"
logged "running headers gone: new kernel built" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 6.12.75+rpt-rpi-2712"
not_logged "running headers gone: running kernel not built" "-k 6.12.47+rpt-rpi-2712"
not_logged "running headers gone: no modprobe" "modprobe 8812eu"
check "running headers gone: reboot-required" "$([ -e "$TMP/root/run/reboot-required" ] && echo yes)" yes
rm -rf "$TMP/kernel-upgrade" "$TMP/root/lib/modules" "$TMP/root/run/"*

# no package provides the headers
rm -f "$TMP/apt-linux-image-rpi-2712"
run; check "no headers: exits 1" "$?" 1
not_logged "no headers: driver not built" "dkms build"
touch "$TMP/apt-linux-headers-6.12.47+rpt-rpi-2712" "$TMP/apt-linux-image-rpi-2712"
rm -rf "$TMP/root/lib/modules"

# Debian amd64: installed meta-package from dpkg, i386 platform in the Makefile
echo 6.12.48+deb13-amd64 > "$TMP/kver"; echo amd64 > "$TMP/arch"
printf 'ii  linux-image-6.12.48+deb13-amd64\nii  linux-image-amd64\n' > "$TMP/dpkg-query.out"
touch "$TMP/apt-linux-headers-6.12.48+deb13-amd64" "$TMP/apt-linux-headers-amd64"
run --force-driver; check "debian amd64: exits 0" "$?" 0
logged "debian amd64: running headers" "apt-get install -y linux-headers-6.12.48+deb13-amd64"
logged "debian amd64: meta-packages" "apt-get install -y linux-image-amd64 linux-headers-amd64"
check "debian amd64: Makefile i386 on" "$(grep -c '^CONFIG_PLATFORM_I386_PC = y' "$TMP/root/usr/src/wfb-driver-src/Makefile")" 1
check "debian amd64: Makefile arm64 off" "$(grep -c '^CONFIG_PLATFORM_ARM64_RPI = n' "$TMP/root/usr/src/wfb-driver-src/Makefile")" 1
rm -rf "$TMP/root/lib/modules"

# Ubuntu HWE: the installed HWE meta-package, not the generic one
echo 6.8.0-45-generic > "$TMP/kver"; echo arm64 > "$TMP/arch"
printf 'ii  linux-image-6.8.0-45-generic\nii  linux-image-generic-hwe-24.04\n' > "$TMP/dpkg-query.out"
touch "$TMP/apt-linux-headers-6.8.0-45-generic" "$TMP/apt-linux-headers-generic-hwe-24.04" "$TMP/apt-linux-image-generic"
run --force-driver; check "ubuntu hwe: exits 0" "$?" 0
logged "ubuntu hwe: hwe meta-packages" "apt-get install -y linux-image-generic-hwe-24.04 linux-headers-generic-hwe-24.04"
check "ubuntu hwe: Makefile arm64 on" "$(grep -c '^CONFIG_PLATFORM_ARM64_RPI = y' "$TMP/root/usr/src/wfb-driver-src/Makefile")" 1
rm -rf "$TMP/root/lib/modules" "$TMP/dpkg-query.out"

# Jetson L4T: headers from nvidia-l4t-kernel-headers, no kernel meta-package
echo 5.15.148-tegra > "$TMP/kver"
touch "$TMP/apt-nvidia-l4t-kernel-headers"
run --force-driver; check "jetson: exits 0" "$?" 0
logged "jetson: l4t headers" "apt-get install -y nvidia-l4t-kernel-headers"
not_logged "jetson: no kernel meta-package" "apt-get install -y linux-image"
logged "jetson: driver built" "dkms build -m realtek-rtl88x2eu -v 5.15.0.1~20230815 -k 5.15.148-tegra"
rm -rf "$TMP/root/lib/modules"

# old Raspberry Pi OS kernel naming
echo 6.1.21-v8+ > "$TMP/kver"
touch "$TMP/apt-raspberrypi-kernel-headers"
run --force-driver; check "legacy pi kernel: exits 0" "$?" 0
logged "legacy pi kernel: raspberrypi-kernel-headers" "apt-get install -y raspberrypi-kernel-headers"
rm -rf "$TMP/root/lib/modules"
echo 6.12.47+rpt-rpi-2712 > "$TMP/kver"

printf 'ID=debian\nVERSION_CODENAME=bookworm\n' > "$TMP/os-release"
run; check "bookworm: exits 0" "$?" 0
logged "bookworm pin" "apt-get install -y --allow-change-held-packages wfb-ng=26.8.27.51673-0~bookworm"

printf 'ID=ubuntu\nVERSION_CODENAME=jammy\n' > "$TMP/os-release"
run; check "jammy: exits 0" "$?" 0
logged "jammy pin" "apt-get install -y --allow-change-held-packages wfb-ng=26.8.27.51673-0~jammy"

printf 'ID=debian\nVERSION_CODENAME=bullseye\n' > "$TMP/os-release"
run; check "other codename: exits 1" "$?" 1
not_logged "other codename: nothing installed" "apt-get install"

[ "$FAILS" -eq 0 ] && echo "all passed" || { echo "$FAILS failed"; exit 1; }
