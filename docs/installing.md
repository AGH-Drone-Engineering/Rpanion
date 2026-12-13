# Installing

Three ways to install Rpanion-server. The disk image is the complete system for a Raspberry Pi 5 or CM5 and the recommended
method for them; the `.deb` adds Rpanion-server to an existing system.

| Method | For | Contents |
| --- | --- | --- |
| Disk image | Raspberry Pi 5, CM5 | Raspberry Pi OS + Rpanion-server running from `/home/pi/Rpanion-server`, access point, Ethernet profiles, default users |
| `.deb` package | existing Raspberry Pi OS, Debian or Ubuntu on arm64 or amd64 | Rpanion-server and its package dependencies only |
| Source checkout | existing Raspberry Pi OS, development | Rpanion-server running from a git checkout, system setup from `deploy/` |

## Disk image

Flash with Raspberry Pi Imager using "Use custom". Root grows to the card size on first boot.
Defaults and first login: [system.md](system.md#image-defaults). How images are made: [releasing.md](releasing.md).

Rpanion-server runs from the git checkout `/home/pi/Rpanion-server`. Changing and updating it: [development.md](development.md).

## Source checkout

Node.js 24 from NodeSource, as for the `.deb`, then:

```
git clone https://github.com/AGH-Drone-Engineering/Rpanion.git ~/Rpanion-server
cd ~/Rpanion-server/deploy
./RasPi3-4-5-deploy.sh      # system setup: access point, Ethernet profiles, terminal, memory limits; reboots, log in again to continue
cd ~/Rpanion-server/deploy
./devExtras.sh              # mavlink-routerd into the checkout root
cd ~/Rpanion-server
npm ci && npm run build
deploy/install_from_source.sh
```

`deploy/install_from_source.sh` installs the package dependencies listed in `package.json`, on Raspberry Pi OS also
the camera plugin `gstreamer1.0-libcamera`, creates the `rpanion` user,
`python/.venv`, `/etc/rpanion-server`, the wfb-ng driver and package, the sudoers rules and the `rpanion-server` systemd unit, which runs
`node server/index.js` from the checkout. The web UI is then at `http://<device IP>`; login `admin` / `admin`.

## Updating

On a device installed from the disk image or a source checkout, as `pi`:

```
cd /home/pi/Rpanion-server
deploy/update.sh
```

| Step | Command |
| --- | --- |
| System packages | `apt-get update`, `apt-get full-upgrade` |
| Rpanion-server code | `git pull --ff-only` of the checked-out branch |
| Node modules, web UI | `npm ci`, `npm run build` |
| Missing packages, service files, service restart | `deploy/install_from_source.sh` |
| System check | `deploy/check_system.sh`, each check `PASS`, `FAIL` or `SKIP` |

| Option | Effect |
| --- | --- |
| `--venv` | recreates `python/.venv` with the current pymavlink |
| `--no-check` | no system check |

The device needs internet access. The configuration in `/etc/rpanion-server` is kept. The script stops on uncommitted
changes in the checkout and on the first failed step; the exit code is 1 when a step or a check fails. When the updated
packages need a reboot, the script prints it.

## .deb package

Dependencies listed in the package are installed by apt. Before that, add Node.js 24 from NodeSource:

```
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
```

Raspberry Pi OS: camera support, installed separately:

```
sudo apt install -y gstreamer1.0-libcamera python3-picamera2 python3-libcamera python3-kms++
```

NVIDIA Jetson Orin: hardware GStreamer elements:

```
sudo apt install -y nvidia-l4t-gstreamer
```

Optional [VPNs](vpn.md):

```
curl -s https://install.zerotier.com | sudo bash
sudo apt install -y wireguard wireguard-tools
```

Install the package with `apt`, which also installs the dependencies:

```
sudo apt install ./rpanion-server_<version>_<arch>.deb
```

The web UI is then at `http://<device IP>`; login `admin` / `admin`. The package does not create the access point, Ethernet
profiles, memory limits or the terminal service; the board's `deploy/` script, for example `deploy/RasPi3-4-5-deploy.sh`, does.

## Supported boards

The disk image is built and tested on Raspberry Pi 5 / CM5 only. Upstream Rpanion-server lists:

| Board | OS |
| --- | --- |
| Raspberry Pi 3B or later | Raspberry Pi OS, Ubuntu 22.04 LTS |
| NVIDIA Jetson Orin | Ubuntu 22.04 LTS |
| Orange Pi Zero 3 | Ubuntu 24.04 LTS |
| Libre Computer Le Potato | [Libre Computer flavour](https://distro.libre.computer/ci/raspbian/) of Raspberry Pi OS |

### Raspberry Pi notes

- The first-generation Pi Zero W and the Pi 2 are not supported since 0.10.0.
- CSI cameras do not work on Ubuntu 22.04 / 24.04. GPIO UARTs do not work on Ubuntu 24.04.
- Pi 3B+ UART issues: https://github.com/stephendade/Rpanion-server/issues/215#issuecomment-2049058406
- CM4: poor access point range with the internal antenna, use an external one; CSI cameras are not autodetected,
  see the [forum thread](https://forums.raspberrypi.com/viewtopic.php?t=352540).

### Le Potato notes

A USB-serial adapter may need permissions: `sudo chmod 666 /dev/ttyACM0` until the next reboot, or a
[udev rule](https://www.xmodulo.com/change-usb-device-permission-linux.html).
