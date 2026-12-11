#!/bin/bash
# Usage: sudo deploy/create_image_ondevice.sh [--backup] <output-dir> [name]
# Disk image of the running Raspberry Pi, written to <output-dir> as <name>.img.xz, or as xz parts
# of 3900 MB when larger (FAT32).
#   default   release image: deploy/clean_image.sh, deploy/audit_image.sh, root grows on first boot;
#             needs the checkout /home/pi/Rpanion-server on master without changes
#   --backup  1:1 copy for restore, nothing removed
# The running system is not changed; rpanion-server is stopped during the copy.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKOUT=/home/pi/Rpanion-server
LIVE_BOOT=/boot/firmware
PART_SIZE=3900M
# Raspberry Pi OS layout: p1 FAT32 512 MiB at 8 MiB, p2 ext4
P1_START=16384
P1_SIZE=1048576
P2_START=$((P1_START + P1_SIZE))
TMP_DISK_ID=0x0badc0de

die() { echo "create_image_ondevice: $*" >&2; exit 1; }
log() { echo "[$(date +%H:%M:%S)] $*"; }
usage() {
    sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    exit "${1:-2}"
}

MODE=release
while [ $# -gt 0 ]; do
    case "$1" in
        --backup) MODE=backup; shift ;;
        -h|--help) usage 0 ;;
        --) shift; break ;;
        -*) echo "unknown option $1" >&2; usage ;;
        *) break ;;
    esac
done
[ $# -ge 1 ] && [ $# -le 2 ] || usage
[ -d "$1" ] || die "output dir $1 does not exist"
OUT=$(realpath -e -- "$1")
NAME=${2:-}
if [ -n "$NAME" ]; then
    [[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "name may contain only letters, digits, '.', '_' and '-'"
fi

[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"

boot_mounted() { findmnt -n "$LIVE_BOOT" >/dev/null || die "$LIVE_BOOT is not mounted"; }
boot_mounted
for c in rsync sfdisk losetup mkfs.ext4 mkfs.vfat fsck.vfat e2fsck resize2fs dumpe2fs xz split sha256sum findmnt lsblk openssl; do
    command -v "$c" >/dev/null || die "$c missing"
done

## Output dir must not be part of the copied root filesystem
ROOT_DEV=$(stat -c %d /)
[ "$(stat -c %d "$OUT")" != "$ROOT_DEV" ] || die "output dir $OUT is on the root filesystem; mount a USB disk and use a directory on it"
[ "$(stat -c %d "$OUT")" != "$(stat -c %d "$LIVE_BOOT")" ] || die "output dir $OUT is on $LIVE_BOOT"
[ -w "$OUT" ] || die "output dir $OUT is not writable"

## Live disk id: image fstab and cmdline.txt refer to PARTUUID=<id>-01 and -02
ROOT_SRC=$(findmnt -n -o SOURCE /)
DISK=/dev/$(lsblk -no PKNAME "$ROOT_SRC" | head -1)
[ -b "$DISK" ] || die "cannot find the disk of $ROOT_SRC"
LIVE_DISK_ID=$(sfdisk --disk-id "$DISK")
[[ "$LIVE_DISK_ID" =~ ^0x[0-9a-f]{8}$ ]] || die "$DISK: disk id $LIVE_DISK_ID is not a DOS disk id"
PARTUUID_BASE=${LIVE_DISK_ID#0x}
[ "$(findmnt -n -o PARTUUID /)" = "$PARTUUID_BASE-02" ] || die "/ is not partition 2 of $DISK"
[ "$(findmnt -n -o PARTUUID "$LIVE_BOOT")" = "$PARTUUID_BASE-01" ] || die "$LIVE_BOOT is not partition 1 of $DISK"
[ "$LIVE_DISK_ID" != "$TMP_DISK_ID" ] || TMP_DISK_ID=0x0badc0df

if [ -z "$NAME" ]; then
    if [ "$MODE" = backup ]; then
        NAME="rpanion-backup-$(date +%Y%m%d)"
    else
        [ -f "$CHECKOUT/package.json" ] || die "$CHECKOUT/package.json missing"
        VERSION=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$CHECKOUT/package.json" | head -1)
        [ -n "$VERSION" ] || die "no version in $CHECKOUT/package.json"
        NAME="rpanion-$VERSION-$(date +%Y%m%d)"
    fi
fi
if compgen -G "$OUT/$NAME.*" >/dev/null; then
    die "$OUT already has files named $NAME.*"
fi

if [ "$MODE" = release ]; then
    g() { git -C "$CHECKOUT" -c safe.directory="$CHECKOUT" "$@"; }
    [ "$(g symbolic-ref --short HEAD 2>/dev/null)" = master ] || die "$CHECKOUT is not on master"
    [ -z "$(g status --porcelain)" ] || die "$CHECKOUT has uncommitted or untracked files"
    [ -f "$CHECKOUT/build/index.html" ] || die "$CHECKOUT/build missing: npm run build"
fi

## Work dir on the root filesystem, excluded from the copy
USED_MB=$(( $(df --output=used -k / | tail -1) / 1024 ))
if [ "$MODE" = release ] && [ -d /home/pi ]; then
    # /home/pi is reset to /etc/skel in the release image; only the checkout is copied
    USED_MB=$((USED_MB - $(du -sxm /home/pi | cut -f1) + $(du -sxm "$CHECKOUT" | cut -f1)))
fi
BOOT_USED_MB=$(( $(df --output=used -k "$LIVE_BOOT" | tail -1) / 1024 ))
[ "$BOOT_USED_MB" -lt $((P1_SIZE / 2048 - 16)) ] || die "$LIVE_BOOT uses ${BOOT_USED_MB} MiB, more than the image boot partition"
WORK_PARENT=/var/tmp
[ "$(stat -c %d "$WORK_PARENT")" = "$ROOT_DEV" ] || die "$WORK_PARENT is not on the root filesystem"
NEED_MB=$((USED_MB + USED_MB / 20 + 1536))
FREE_MB=$(( $(df --output=avail -k "$WORK_PARENT" | tail -1) / 1024 ))
[ "$FREE_MB" -ge "$NEED_MB" ] || die "need ${NEED_MB} MiB free on / for the work image (root uses ${USED_MB} MiB), have ${FREE_MB} MiB"
OUT_FREE_MB=$(( $(df --output=avail -k "$OUT" | tail -1) / 1024 ))
[ "$OUT_FREE_MB" -ge $((USED_MB / 2)) ] || log "WARNING: ${OUT_FREE_MB} MiB free in $OUT, the parts may not fit"

if [ "$MODE" = backup ]; then
    ROOT_MB=$((USED_MB + USED_MB / 20 + 3072))
else
    ROOT_MB=$((USED_MB + USED_MB / 20 + 1024))
fi

WORK=""
LOOP=""
SERVICE_STOPPED=0
R=""
B=""
detach() {
    if [ -n "$B" ]; then umount "$B" 2>/dev/null || true; fi
    if [ -n "$R" ]; then umount "$R" 2>/dev/null || true; fi
    if [ -n "$LOOP" ]; then losetup -d "$LOOP" 2>/dev/null || true; fi
    LOOP=""
}
cleanup() {
    local rc=$?
    set +e
    detach
    if [ "$SERVICE_STOPPED" -eq 1 ]; then
        systemctl start rpanion-server && SERVICE_STOPPED=0
    fi
    if [ -n "$WORK" ] && [ -d "$WORK" ]; then
        if mountpoint -q "$R" || mountpoint -q "$B"; then
            echo "create_image_ondevice: $WORK still mounted, not removed" >&2
        else
            rm -rf --one-file-system -- "$WORK"
        fi
    fi
    findmnt -n "$LIVE_BOOT" >/dev/null || echo "create_image_ondevice: WARNING: $LIVE_BOOT is not mounted" >&2
    [ "$rc" -eq 0 ] || echo "create_image_ondevice: FAILED" >&2
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

WORK=$(mktemp -d "$WORK_PARENT/rpanion-image.XXXXXX")
IMG="$WORK/image.img"
R="$WORK/root"
B="$WORK/boot"
mkdir -p "$R" "$B"

## TMP_DISK_ID while attached: a loop partition with the live PARTUUID makes systemd unmount the live boot partition
attach() {
    [ "$(sfdisk --disk-id "$IMG")" = "$TMP_DISK_ID" ] || die "image disk id is not $TMP_DISK_ID"
    LOOP=$(losetup --find --show --partscan "$IMG")
    udevadm settle || true
    boot_mounted
}

log "$MODE image $NAME: root uses ${USED_MB} MiB, image root ${ROOT_MB} MiB, work dir $WORK"
truncate -s $(( (P2_START + ROOT_MB * 2048) * 512 )) "$IMG"
sfdisk -q "$IMG" <<EOF
label: dos
label-id: $TMP_DISK_ID
unit: sectors
start=$P1_START, size=$P1_SIZE, type=c
start=$P2_START, type=83
EOF
attach
mkfs.vfat -F 32 -n bootfs "${LOOP}p1" >/dev/null
mkfs.ext4 -q -L rootfs "${LOOP}p2"
mount "${LOOP}p2" "$R"
mount "${LOOP}p1" "$B"

## Copy
if systemctl is-active --quiet rpanion-server; then
    log "stopping rpanion-server"
    SERVICE_STOPPED=1
    systemctl stop rpanion-server
fi
EXCLUDES=(--exclude=/lost+found --exclude="$WORK/")
if [ "$MODE" = release ]; then
    # authorized_keys only, read by audit_image.sh collect
    EXCLUDES+=(--exclude=/var/swap --include=/home/pi/.ssh/ --include=/home/pi/.ssh/authorized_keys
        --exclude='/home/pi/.ssh/*' --include=/home/pi/Rpanion-server/ --exclude='/home/pi/*')
fi
log "rsync /"
# 24: files vanished during the copy
rsync -aHAXx --numeric-ids "${EXCLUDES[@]}" / "$R"/ || [ $? -eq 24 ]
log "rsync $LIVE_BOOT"
rsync -rt --modify-window=1 "$LIVE_BOOT"/ "$B"/
if [ "$SERVICE_STOPPED" -eq 1 ]; then
    systemctl start rpanion-server
    SERVICE_STOPPED=0
    log "rpanion-server started"
fi

if [ "$MODE" = release ]; then
    SECRETS_DIR=$(mktemp -d "$WORK/secrets.XXXXXX")
    log "audit_image.sh collect"
    (umask 077; "$SCRIPT_DIR/audit_image.sh" collect "$R" "$B" > "$SECRETS_DIR/secrets.txt")
    log "clean_image.sh"
    "$SCRIPT_DIR/clean_image.sh" "$R" "$B"
    ## First boot: initramfs grows p2, systemd grows the root filesystem
    grep -qE '(^|[[:space:]])resize([[:space:]]|$)' "$B/cmdline.txt" || sed -i '1 s/[[:space:]]*$/ resize/' "$B/cmdline.txt"
    sed -i -E '/^[^#][^[:space:]]*[[:space:]]+\/[[:space:]]+ext4[[:space:]]/ { /x-systemd\.growfs/! s/(ext4[[:space:]]+)([^[:space:]]+)/\1\2,x-systemd.growfs/ }' "$R/etc/fstab"
    log "audit_image.sh check"
    if ! "$SCRIPT_DIR/audit_image.sh" check --release-image "$R" "$B" "$SECRETS_DIR/secrets.txt"; then
        rm -rf "$SECRETS_DIR"
        die "audit failed, no image written"
    fi
    rm -rf "$SECRETS_DIR"
    # Blocks of the files clean_image.sh deleted still hold their data; discard on the loop device zeroes them
    log "fstrim"
    fstrim "$R" || die "fstrim failed, deleted files stay readable in the image"
fi

umount "$B"
umount "$R"
log "fsck"
e2fsck -f -y "${LOOP}p2" >/dev/null || [ $? -le 1 ]
fsck.vfat -n "${LOOP}p1" >/dev/null

if [ "$MODE" = release ]; then
    ## Shrink p2 to the used size + 256 MiB
    log "shrink"
    resize2fs -M "${LOOP}p2" > "$WORK/resize.log" 2>&1 || { cat "$WORK/resize.log" >&2; die "resize2fs -M failed"; }
    BLOCKS=$(dumpe2fs -h "${LOOP}p2" 2>/dev/null | awk -F: '/^Block count/ {gsub(/ /, "", $2); print $2}')
    BSIZE=$(dumpe2fs -h "${LOOP}p2" 2>/dev/null | awk -F: '/^Block size/ {gsub(/ /, "", $2); print $2}')
    FS_SECT=$((BLOCKS * BSIZE / 512 + 524288))
    resize2fs "${LOOP}p2" "${FS_SECT}s" > "$WORK/resize.log" 2>&1 || { cat "$WORK/resize.log" >&2; die "resize2fs failed"; }
    e2fsck -f -y "${LOOP}p2" >/dev/null || [ $? -le 1 ]
    losetup -d "$LOOP"
    LOOP=""
    echo "start=$P2_START, size=$FS_SECT, type=83" | sfdisk -q -N 2 "$IMG"
    truncate -s $(( (P2_START + FS_SECT) * 512 )) "$IMG"
    attach
    e2fsck -f -n "${LOOP}p2" >/dev/null
fi
losetup -d "$LOOP"
LOOP=""
boot_mounted

## Final disk id, matching fstab and cmdline.txt; no loop device from here on
sfdisk -q --disk-id "$IMG" "$LIVE_DISK_ID"
[ "$(sfdisk --disk-id "$IMG")" = "$LIVE_DISK_ID" ] || die "cannot set disk id $LIVE_DISK_ID"
log "image $(du -h --apparent-size "$IMG" | cut -f1), disk id $LIVE_DISK_ID"

## Compress, split, checksums
LEVEL=-6
[ "$MODE" = release ] || LEVEL=-3
log "xz $LEVEL -> $OUT/$NAME.img.xz.part*"
xz -T0 "$LEVEL" -c "$IMG" | split -b "$PART_SIZE" -d - "$OUT/$NAME.img.xz.part"
rm -f "$IMG"
PARTS=("$OUT/$NAME".img.xz.part*)
if [ "${#PARTS[@]}" -eq 1 ]; then
    mv "${PARTS[0]}" "$OUT/$NAME.img.xz"
fi
( cd "$OUT" && sha256sum "$NAME".img.xz* > "$NAME.SHA256SUMS" )

if [ "$MODE" = backup ]; then
    if [ -f "$OUT/$NAME.img.xz" ]; then
        JOIN="1. One file, nothing to join."
    else
        PARTS=$(cd "$OUT" && printf '%s\n' "$NAME".img.xz.part* | paste -sd+)
        JOIN="1. Join the parts into one file:
   Windows (cmd):  copy /b $PARTS $NAME.img.xz
   Linux:          cat $NAME.img.xz.part* > $NAME.img.xz"
    fi
    cat > "$OUT/$NAME.RESTORE.txt" <<EOF
Rpanion backup $NAME, $(date '+%Y-%m-%d %H:%M'), $(hostname)

$JOIN
2. Check the files: sha256sum -c $NAME.SHA256SUMS
3. Raspberry Pi Imager -> Choose OS -> Use custom -> $NAME.img.xz
   Do NOT apply OS customisation.
4. The root partition is ${ROOT_MB} MiB. To use the whole disk after the first boot:
   sudo raspi-config nonint do_expand_rootfs && sudo reboot
EOF
fi
sync

## Read back from the disk, not from the page cache
echo 3 > /proc/sys/vm/drop_caches
log "verify sha256"
( cd "$OUT" && sha256sum -c --quiet "$NAME.SHA256SUMS" )
log "verify xz"
cat "$OUT/$NAME".img.xz* | xz -t -T0
boot_mounted
ls -l "$OUT/$NAME".*
log "DONE $OUT/$NAME"
