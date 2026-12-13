# Releasing Rpanion-server

## Overview

A release goes through three stages:

```
repository (master)  ->  master device              ->  disk image
  version commit          checkout /home/pi/Rpanion-server   create_image_ondevice.sh
                          + install_from_source.sh
```

1. The release commit is on `master`: `version` in `package.json` and the `CHANGELOG.md` entry.
2. The master device, a Raspberry Pi 5 or CM5 with Raspberry Pi OS configured and tested as the product should ship,
   runs Rpanion-server from the checkout `/home/pi/Rpanion-server` on that commit, with `build/` built.
3. A disk image is made from the master device. The image is a cleaned copy: personal data, keys and
   per-device identity are removed and the product defaults are set. The checkout stays in the image, reduced to
   `master`. The master device itself is not changed.

The `.deb` package is built separately for installs on other systems.

Users install Rpanion-server in one of three ways:

| Method | Use it for | Contents |
| --- | --- | --- |
| Disk image | recommended for Raspberry Pi 5, CM5 | Complete system: Raspberry Pi OS, Rpanion-server running from `/home/pi/Rpanion-server`, access point, Ethernet profiles, default users |
| `.deb` package | An existing Raspberry Pi OS, Debian or Ubuntu system on any arm64 or amd64 board | Rpanion-server and its package dependencies; system configuration from the `deploy/` scripts is not included |
| Source checkout | Existing Raspberry Pi OS, development | Rpanion-server running from a git checkout, see [installing.md](installing.md#source-checkout) |

## Building the .deb

```
deploy/build_deb.sh            # output: dist/rpanion-server_<version>_<arch>.deb
deploy/build_deb.sh /some/dir  # other output directory
```

Run it as a normal user without sudo from a checkout of the commit to release. It:

1. clones the committed `HEAD` into a temporary directory; uncommitted changes, for example a local
   `config/user.json`, are not packaged; a note is printed when the working tree is dirty,
2. runs `npm ci` and `vite build`,
3. sets `node_deb.architecture` to `dpkg --print-architecture` in the clone,
4. downloads the aarch64 or x86_64 build of `mavlink-routerd` v4 into the package; `MAVLINK_ROUTERD=<path>` copies a
   local binary instead,
5. runs `npm prune --omit=dev` and `npm run package` with the `node-deb` version from `devDependencies`,
   installed in the temporary directory,
6. copies the `.deb` to `dist/` and prints the install command.

Requirements: `git`, `node`/`npm`, `curl`, `jq` for node-deb, and `build-essential` for `node-pty`.

CI builds the same package in `.github/workflows/package.yml` for amd64 and arm64, repacks it with xz,
checks it with lintian and attaches it to the GitHub release of a `v*` tag.

## Updating the master device

```
cd /home/pi/Rpanion-server
git checkout master
deploy/update.sh
```

See [installing.md](installing.md#updating) for the steps and options.

The configuration in `/etc/rpanion-server` is kept. The image cleanup resets the web users to `config/user.json`
of the checkout, so the master device can keep its own users.

## Pre-release check

```
deploy/check_system.sh
```

Run as `pi`. It checks services, the web UI, mavlink-routerd and the flight controller heartbeat,
GStreamer elements, camera, Python and Node modules, the `python/lib` import path, log conversion, network profiles, VPN tools, terminal
and sudoers, and runs the Python tests of the checkout, which take several minutes. Each check prints `PASS`, `FAIL`
or `SKIP`; the exit code is 1 on any `FAIL`. `SKIP` is used when a feature is not configured, for example
no flight controller set up or its serial device not connected, video streaming off, or no source checkout.

The environment variables `RPANION_APP`, `RPANION_REPO`, `RPANION_PORT`, `RPANION_SETTINGS` and `FC_UDP` are described in the script header.

## Making a disk image

There are two ways to make an image. Both copy the system, run `deploy/clean_image.sh` and
`deploy/audit_image.sh` on the copy, and leave the source unchanged.

| | Path A: on the device | Path B: from a Linux PC |
| --- | --- | --- |
| Script | `deploy/create_image_ondevice.sh` | `deploy/create_image.sh` |
| Source | the running master device | SD card in a card reader |
| Use for | recommended for CM5 with eMMC; any Pi 5 | Pi 5 with SD card |
| Needs | USB disk for the output; free space on `/` about the size of the copy | Linux PC, space for the full card image |
| Downtime | rpanion-server stopped for some minutes during the copy | device switched off |
| Shrink and first-boot resize | built in | `deploy/pishrink.sh` |
| Output | `rpanion-<version>-<date>.img.xz` or `.img.xz.partNN` above 3900 MB, `.SHA256SUMS` | `Rpanion-Server-X.Y.Z-RasPiOS.img.xz` |

### What the cleanup removes and sets

`deploy/clean_image.sh` works only on a mounted copy and refuses the running system. It removes:

- the home directory of `pi`, replaced by `/etc/skel` and the checkout `Rpanion-server`; shell histories and caches of `root`
- in the checkout: local changes, untracked and ignored files except `build/`, `node_modules/`, `python/.venv/` and
  `mavlink-routerd`; branches other than `master`, tags other than `v*` and `latest`, remotes other than `origin`,
  remote-tracking refs, stashes, reflogs, the git user name and e-mail
- Wi-Fi client and other NetworkManager profiles; only `WiFiAP`, `Ethernet-Client` and `Ethernet-Server` stay
- WireGuard profiles, ZeroTier identity, auth tokens, joined networks in `networks.d` and peers in `peers.d`
- the wfb-ng drone key `/etc/drone.key`, `/etc/wifibroadcast.cfg` and the link autostart
- SSH host keys, generated again on first boot; `machine-id`, systemd random seed and credential secret
- the Rpanion upload key in `config/ssh`, Rpanion settings, which are reset to `{}`, and all Rpanion logs and media
- cloud-init state, system logs, journal, apt caches and lists, `/tmp`, `/var/tmp`, the swap file

and sets the image defaults:

| Setting | Default |
| --- | --- |
| SSH | user `pi`, password `raspberry` |
| Web UI | user `admin`, password `admin` |
| Device name | `rpanion`, reachable as `rpanion.local` |
| Wi-Fi access point | SSID `rpanion`, password `rpanion123` |
| Wi-Fi country | `PL` |
| cloud-init | new instance id, so the first boot applies `user-data` |
| Root filesystem | grows to the card or eMMC size on first boot |

### Audit

`deploy/audit_image.sh` runs in two steps:

1. `collect`, before the cleanup: reads the secrets of the copy into a temporary file with mode 600: password
   hashes of `pi` and the web users, Wi-Fi passwords, SSIDs and names of non-product NetworkManager profiles,
   Wi-Fi data in `network-config`, SSH `authorized_keys`, the upload key, ZeroTier node and network ids,
   `machine-id`.
2. `check`, after the cleanup: verifies every item of the list above, then searches the whole copy for the
   collected strings, for private keys and for files named like tokens, secrets or credentials that are not
   owned by a Debian package, committed in the checkout or installed in its `node_modules/` or `python/.venv/`. It also
   checks that the checkout is on `master` without changes, with only `master`, `v*` and `latest` refs and the `origin` remote. It prints `PASS`/`FAIL` per check and file paths of findings, never the secret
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

The output directory must be on a USB stick or disk, not on the root filesystem. FAT32 works: the
compressed image is split into parts of 3900 MB. The script:

1. checks root, `/boot/firmware` and free space on `/`; the work image is in `/var/tmp`, excluded from the copy,
2. creates an image file with the Raspberry Pi OS layout and copies `/` and `/boot/firmware` with rsync;
   rpanion-server is stopped during the copy and started again, also on errors; of `/home/pi` only the checkout
   `Rpanion-server` and `authorized_keys`, for the audit, are copied; the checkout must be on `master` without changes,
3. runs `audit_image.sh collect`, `clean_image.sh`, adds the first-boot resize with `resize` in `cmdline.txt` and
   `x-systemd.growfs` for `/` in `fstab`, runs `audit_image.sh check --release-image` and `fstrim`, so the blocks of
   the deleted files read as zeros,
4. shrinks the root partition to the used size + 256 MiB,
5. writes the disk id of the master device into the image, so `PARTUUID`s in `fstab` and `cmdline.txt` match,
6. compresses with `xz -6`, writes `<name>.img.xz`, or `<name>.img.xz.partNN` parts of 3900 MB for FAT32 when larger,
   and `<name>.SHA256SUMS`, drops the page cache and
   verifies the checksums and the xz stream read back from the disk.

The name defaults to `rpanion-<version>-<YYYYMMDD>`, version from `package.json` of the checkout; a second argument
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

1. Only for parts: Linux `cat <name>.img.xz.part* > <name>.img.xz`,
   Windows `copy /b <name>.img.xz.part00+<name>.img.xz.part01 <name>.img.xz` with all parts in order.
2. Check the files: `sha256sum -c <name>.SHA256SUMS`.
3. Raspberry Pi Imager, Choose OS, Use custom, select `<name>.img.xz`. OS customisation is optional; it
   replaces the defaults in `user-data`.

## Backup and restore

```
sudo deploy/create_image_ondevice.sh --backup /mnt/usb/backup
```

A 1:1 copy of the running system for restoring the master device: no cleanup, no audit, no resize. The root
partition is the used size + 3 GiB, compressed with `xz -3`, with the disk id of the live disk. Output:
`rpanion-backup-<YYYYMMDD>.img.xz` or `.img.xz.partNN`, `.SHA256SUMS` and `.RESTORE.txt`. The backup holds all personal
data, keys and passwords of the device; keep it private.

Restore:

1. Join the parts and check them as in "Flashing an image".
2. Raspberry Pi Imager, Use custom, select the `.img.xz`. Do not apply OS customisation.
3. After the first boot, grow the root filesystem to the whole disk:
   `sudo raspi-config nonint do_expand_rootfs && sudo reboot`

## Notes

- The images are for Raspberry Pi 5 and CM5 only: the master device has only the Pi 5 kernel
  `kernel_2712.img`; the v8 kernel `kernel8.img` for Pi 3 and Pi 4 is removed.
- Version, changelog and tag: [release steps for the repository](development.md#releasing).
