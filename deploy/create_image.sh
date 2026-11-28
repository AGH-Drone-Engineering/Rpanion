#!/bin/bash

## Create a disk image of the Pi's SD card
## This should be run on a host computer with
## the Pi's SD card inserted
set -e
set -x

#TIMESTAMP="$(date -u '+%Y%m%d%H%M%S')"
FILENAME="Rpanion-Server-X.Y.Z-RasPiOS.img"
DEVICE=/dev/mmcblk0
time (sudo dd status=progress if=$DEVICE of=$FILENAME status=progress) # ~1G/minute

## Remove personal data and per-device identity from the image
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_MNT=$(mktemp -d)
BOOT_MNT=$(mktemp -d)
SECRETS_DIR=$(mktemp -d)
LOOP=$(sudo losetup --find --show --partscan "$FILENAME")
cleanup() {
    sudo umount "$BOOT_MNT" 2>/dev/null || true
    sudo umount "$ROOT_MNT" 2>/dev/null || true
    sudo losetup -d "$LOOP" 2>/dev/null || true
    rmdir "$BOOT_MNT" "$ROOT_MNT" 2>/dev/null || true
    rm -rf "$SECRETS_DIR"
}
trap cleanup EXIT
sudo mount "${LOOP}p2" "$ROOT_MNT"
sudo mount "${LOOP}p1" "$BOOT_MNT"
## Secrets of the card, then clean and audit the copy
# shellcheck disable=SC2024
(umask 077; sudo env "RPANION_IMAGE_SECRETS=${RPANION_IMAGE_SECRETS:-}" "$SCRIPT_DIR/audit_image.sh" collect "$ROOT_MNT" "$BOOT_MNT" > "$SECRETS_DIR/secrets.txt")
sudo "$SCRIPT_DIR/clean_image.sh" "$ROOT_MNT" "$BOOT_MNT"
sudo "$SCRIPT_DIR/audit_image.sh" check "$ROOT_MNT" "$BOOT_MNT" "$SECRETS_DIR/secrets.txt"
cleanup
trap - EXIT

sudo "$SCRIPT_DIR/pishrink.sh" -Zpa "$FILENAME" # from https://github.com/Drewsif/PiShrink
#date; time xz --verbose -e "$FILENAME"  #~47m
#COMPRESSED="$FILENAME.xz"
#ls -l --si "$COMPRESSED" # ~870MB
