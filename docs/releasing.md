# Releasing Rpanion-server

## Overview

A release goes through four stages:

```
repository (master)  ->  .deb package  ->  master device  ->  disk image
  git tag / commit       build_deb.sh      apt install        create_image_ondevice.sh
                         or CI             + configuration     or create_image.sh
```

1. The `.deb` is built from a commit of this repository (`deploy/build_deb.sh` locally, or CI).
2. The `.deb` is installed on a master device: a Raspberry Pi 5 or CM5 with Raspberry Pi OS that is
   configured and tested as the product should ship.
3. A disk image is made from the master device. The image is a cleaned copy: personal data, keys and
   per-device identity are removed and the product defaults are set. The master device itself is not changed.

Users install Rpanion-server in one of three ways:

| Method | Use it for | Contents |
| --- | --- | --- |
| Disk image (recommended) | Raspberry Pi 5, CM5 | Complete system: Raspberry Pi OS, Rpanion-server, access point, Ethernet profiles, default users |
| `.deb` package | An existing Raspberry Pi OS, Debian or Ubuntu system (any arm64 or amd64 board) | Rpanion-server and its package dependencies; system configuration from the `deploy/` scripts is not included |
| `deploy/` scripts from source | Development, other boards (Jetson, x86, Ubuntu) | Development setup of the repository, see [development.md](development.md) |

## Building the .deb

```
deploy/build_deb.sh            # output: dist/rpanion-server_<version>_<arch>.deb
deploy/build_deb.sh /some/dir  # other output directory
```

Run it as a normal user (no sudo) from a checkout of the commit to release. It:

1. clones the committed `HEAD` into a temporary directory; uncommitted changes, for example a local
   `config/user.json`, are not packaged (a note is printed when the working tree is dirty),
2. runs `npm ci` and `vite build`,
3. sets `node_deb.architecture` to `dpkg --print-architecture` in the clone,
4. downloads `mavlink-routerd` v4 (aarch64 or x86_64) into the package; `MAVLINK_ROUTERD=<path>` copies a
   local binary instead,
5. runs `npm prune --omit=dev` and `npm run package` with the `node-deb` version from `devDependencies`,
   installed in the temporary directory,
6. copies the `.deb` to `dist/` and prints the install command.

Requirements: `git`, `node`/`npm`, `curl`, `jq` (used by node-deb: `sudo apt install jq`) and a C++ toolchain
for `node-pty` (`build-essential`).

CI builds the same package in `.github/workflows/package.yml` for amd64 and arm64, repacks it with xz,
checks it with lintian and attaches it to the GitHub release of a `v*` tag.

## Updating the master device

```
sudo apt install -o Dpkg::Options::=--force-confold ./dist/rpanion-server_<version>_arm64.deb
```

`--force-confold` keeps the installed configuration files without a prompt, in particular
`/etc/rpanion-server/config/user.json` (web users and passwords). The image cleanup resets this file to the
packaged version, so the master device can keep its own users.

## Pre-release check

```
deploy/check_system.sh
```

Run as `pi`. It checks services, the web UI, mavlink-routerd and the flight controller heartbeat,
GStreamer elements, camera, Python and Node modules, log conversion, network profiles, VPN tools, terminal
and sudoers, and runs the Python tests of the checkout (several minutes). Each check prints `PASS`, `FAIL`
or `SKIP`; the exit code is 1 on any `FAIL`. `SKIP` is used when a feature is not configured, for example
no flight controller set up or its serial device not connected, video streaming off, or no source checkout.

Environment: `RPANION_APP`, `RPANION_REPO`, `RPANION_PORT`, `RPANION_SETTINGS`, `FC_UDP` (see the script header).

## Making a disk image

There are two ways to make an image. Both copy the system, run `deploy/clean_image.sh` and
`deploy/audit_image.sh` on the copy, and leave the source unchanged.

| | Path A: on the device | Path B: from a Linux PC |
| --- | --- | --- |
| Script | `deploy/create_image_ondevice.sh` | `deploy/create_image.sh` |
| Source | the running master device | SD card in a card reader |
| Use for | CM5 with eMMC (recommended), any Pi 5 | Pi 5 with SD card |
| Needs | USB disk for the output; free space on `/` about the size of the copy | Linux PC, space for the full card image |
| Downtime | rpanion-server stopped during the copy (minutes) | device switched off |
| Shrink and first-boot resize | built in | `deploy/pishrink.sh` |
| Output | `rpanion-<version>-<date>.img.xz.partNN`, `.SHA256SUMS` | `Rpanion-Server-X.Y.Z-RasPiOS.img.xz` |

### What the cleanup removes and sets

`deploy/clean_image.sh` works only on a mounted copy and refuses the running system. It removes:

- the home directory of `pi` (replaced by `/etc/skel`), shell histories and caches of `root`
- Wi-Fi client and other NetworkManager profiles; only `WiFiAP`, `Ethernet-Client` and `Ethernet-Server` stay
- WireGuard profiles, ZeroTier identity, auth tokens, joined networks (`networks.d`) and peers (`peers.d`)
- SSH host keys (generated again on first boot), `machine-id`, systemd random seed and credential secret
- the Rpanion upload key (`config/ssh`), Rpanion settings (reset to `{}`) and all Rpanion logs and media
- cloud-init state, system logs, journal, apt caches and lists, `/tmp`, `/var/tmp`, the swap file

and sets the image defaults:

| Setting | Default |
| --- | --- |
| SSH | user `pi`, password `raspberry` |
| Web UI | user `admin`, password `admin` |
| Device name | `rpanion` (`rpanion.local`) |
| Wi-Fi access point | SSID `rpanion`, password `rpanion123` |
| Wi-Fi country | `PL` |
| cloud-init | new instance id, so the first boot applies `user-data` |
| Root filesystem | grows to the card or eMMC size on first boot |

### Audit

`deploy/audit_image.sh` runs in two steps:

1. `collect`, before the cleanup: reads the secrets of the copy (password hashes of `pi` and the web users,
   Wi-Fi passwords, SSIDs and names of non-product NetworkManager profiles, Wi-Fi data in `network-config`,
   SSH `authorized_keys`, the upload key, ZeroTier node and network ids, `machine-id`) into a temporary file
   with mode 600.
2. `check`, after the cleanup: verifies every item of the list above, then searches the whole copy for the
   collected strings, for private keys and for files named like tokens, secrets or credentials that are not
   owned by a Debian package. It prints `PASS`/`FAIL` per check and file paths of findings, never the secret
   values. Any `FAIL` stops the image.

Strings that are not stored in the system, for example your e-mail address or other personal names, go into
an optional file, one per line, at least 6 characters, `#` for comments:

```
~/.config/rpanion-image-secrets
```

Under sudo the file is read from the home of the invoking user. `RPANION_IMAGE_SECRETS=<file>` selects
another file. Keep it out of the repository.

### Path A: on the device

```
sudo mount /dev/sda1 /mnt/usb
sudo deploy/create_image_ondevice.sh /mnt/usb/images
```

The output directory must be on another disk than the root filesystem (USB stick or disk). FAT32 works: the
compressed image is split into parts of 3900 MB. The script:

1. checks root, `/boot/firmware` and free space on `/` (work image in `/var/tmp`, excluded from the copy),
2. creates an image file with the Raspberry Pi OS layout and copies `/` and `/boot/firmware` with rsync;
   rpanion-server is stopped during the copy and started again, also on errors; `/home/pi` is not copied
   (reset to `/etc/skel`), except `authorized_keys` for the audit,
3. runs `audit_image.sh collect`, `clean_image.sh`, adds the first-boot resize (`resize` in `cmdline.txt`,
   `x-systemd.growfs` for `/` in `fstab`) and runs `audit_image.sh check --release-image`,
4. shrinks the root partition to the used size + 256 MiB,
5. writes the disk id of the master device into the image, so `PARTUUID`s in `fstab` and `cmdline.txt` match,
6. compresses with `xz -6`, writes `<name>.img.xz.partNN` and `<name>.SHA256SUMS`, drops the page cache and
   verifies the checksums and the xz stream read back from the disk.

The name defaults to `rpanion-<version>-<YYYYMMDD>`, version from the installed package; a second argument
sets another name.

While the image file is attached to a loop device it has the temporary disk id `0x0badc0de`. A loop
partition with the `PARTUUID` of the live disk makes systemd unmount the live `/boot/firmware`. The script
checks that `/boot/firmware` stays mounted.

### Path B: from a Linux PC

Insert the SD card of the master device into a card reader, set `DEVICE` in `deploy/create_image.sh` if the
card is not `/dev/mmcblk0`, then run:

```
deploy/create_image.sh
```

It copies the card with `dd`, runs `audit_image.sh collect`, `clean_image.sh` and `audit_image.sh check` on the
copy, then `deploy/pishrink.sh -Zpa` shrinks it, sets up the first-boot resize and compresses it with xz.

### Flashing an image

1. Join the parts: Linux `cat <name>.img.xz.part* > <name>.img.xz`,
   Windows `copy /b <name>.img.xz.part00+<name>.img.xz.part01 <name>.img.xz` (all parts in order).
2. Check: `sha256sum -c <name>.SHA256SUMS` (on the parts).
3. Raspberry Pi Imager, Choose OS, Use custom, select `<name>.img.xz`. OS customisation is optional; it
   replaces the defaults in `user-data`.

## Backup and restore

```
sudo deploy/create_image_ondevice.sh --backup /mnt/usb/backup
```

A 1:1 copy of the running system for restoring the master device: no cleanup, no audit, no resize. The root
partition is the used size + 3 GiB, compressed with `xz -3`, with the disk id of the live disk. Output:
`rpanion-backup-<YYYYMMDD>.img.xz.partNN`, `.SHA256SUMS` and `.RESTORE.txt`. The backup holds all personal
data, keys and passwords of the device; keep it private.

Restore:

1. Join the parts and check them as in "Flashing an image".
2. Raspberry Pi Imager, Use custom, select the `.img.xz`. Do not apply OS customisation.
3. After the first boot, grow the root filesystem to the whole disk:
   `sudo raspi-config nonint do_expand_rootfs && sudo reboot`

## Notes

- The images are for Raspberry Pi 5 and CM5 only: the master device has only the Pi 5 kernel
  (`kernel_2712.img`); the v8 kernel for Pi 3 and Pi 4 (`kernel8.img`) is removed.
- Release steps for the repository (version, changelog, tag): [development.md](development.md#releasing).
