# Rpanion-server

Companion-computer software for MAVLink drones. It runs on the drone's onboard computer and is configured
from a web UI: flight controller telemetry, networking, a wfb-ng radio link, camera streaming and recording, logs, a web terminal
and Python scripting of the drone.

Fork of [stephendade/Rpanion-server](https://github.com/stephendade/Rpanion-server).

## Quick start

1. Flash the [disk image](docs/installing.md) and boot.
2. Connect a laptop:
   - Wi-Fi access point `rpanion`, password `rpanion123` → `http://10.0.2.100`
   - or an Ethernet cable straight to the laptop: with no router on the cable the device becomes a DHCP server
     → `http://10.0.3.1`
   - or both on the same network → `http://rpanion.local`
3. Log in `admin` / `admin`. SSH: `pi` / `raspberry`. You can change both on the **System** page.

## Modules

**[Flight controller](docs/flight-controller.md)**
- FC over USB, UART or UDP; MAVLink routing with mavlink-router.
- Ground station outputs: UDP server 14550, extra UDP destinations, optional TCP 5760.
- Optional heartbeat, time sync to the FC, onboard computer status.

**[Network](docs/network.md)**
- Wi-Fi client networks with priorities.
- Access point fallback: no client network for 20 s → access point on; a known network back in range → client again.
- Ethernet: DHCP client to a router; without an answer within 5 s, DHCP server at 10.0.3.1 for a direct laptop cable.
- Static IP aliases on Ethernet for payloads; list of access point clients.
- Ad-hoc Wi-Fi page: not tested in this fork, Enable currently fails.

**[wfb-ng](docs/wfb-ng.md)**
- Radio link to one ground station on RTL8812EU / RTL8822EU cards: MAVLink, camera video and an IP tunnel for SSH and the web UI.
- Ground station: Raspberry Pi app in `ground-station/` with link status, radio settings, RTSP video and the GCS address.
- Pairing: bundle file downloaded on the ground station and uploaded on the **wfb-ng** page.

**[Camera and video](docs/video.md)**
- One CSI, USB or RTSP camera, one pipeline split into outputs:
  1. stream to the ground station: RTSP on port 8554 or RTP/UDP, H.264 / H.265;
  2. MP4 recording;
  3. shared frame buffer for onboard Python scripts.
- Camera page settings: camera mode, frame rate, rotation, stream size, rate, bitrate, codec, timestamp overlay,
  buffer size and pixel format, recording on start.
- Photos and recording from the UI or the MAVLink camera protocol.

**[Logs and media](docs/logging.md)**
- Telemetry `.tlog`, DataFlash `.bin` from the FC, KMZ tracks, photos, videos and terminal session logs
  under `/etc/rpanion-server/logs/`; server log download.
- **Logs & Media** page: browse, download, delete, logging on/off per type. Downloads need login.
- **Cloud Upload** page: rsync over SSH to a server, optionally only while disarmed.

**[Drone scripting](docs/drone-scripting.md)**
- `rpanion_drone` for scripts on the drone: `d.fc` for modes, takeoff, moves, waiting, missions and landing; `d.landing_target_pixel` and `d.track` for camera-guided flight;
  `d.camera` for frames and recording.
- Frame buffer protocol for other readers: [docs/vision-buffer.md](docs/vision-buffer.md).

```python
from rpanion_drone import Drone

with Drone() as d:
    d.fc.takeoff(5)
    d.fc.wait_done()
    d.fc.move(forward=2)
    d.fc.wait_done()
    d.fc.land()
    d.fc.wait_done()
```

**[ROS 2](ros/README.md)**: ROS 2 Jazzy with MAVROS in Docker; camera frames from the vision buffer.

**[SITL](sitl/README.md)**: ArduCopter and PX4 simulated on the Pi for facade scripts, with an example mission.

**[Terminal](docs/terminal.md)**
- Shell as `pi` in the browser, in tabs; programs keep running when the browser is closed or the session is broken (tmux).
- Session logs. Memory limits: a program that uses too much memory is stopped before the flight services.

**[System](docs/system.md)**
- Device name for hostname, `<name>.local` and optionally the access point; SSH password; web users.
- Overview page: FC and camera status, CPU, temperature, memory and disk charts. Reboot, shutdown.

**[VPN](docs/vpn.md)**: ZeroTier networks and WireGuard tunnels.

**[NTRIP](docs/ntrip.md)**: RTK corrections from an NTRIP caster sent to the FC.

**[PPP](docs/ppp.md)**: IP link to the FC over a UART for ArduPilot PPP. Not tested in this fork.

## Install, build, release

- Installing, supported boards: [docs/installing.md](docs/installing.md).
- Ground station for the wfb-ng link: [docs/wfb-ng.md](docs/wfb-ng.md#ground-station).
- Updating a device: `deploy/update.sh` in `/home/pi/Rpanion-server` updates the system packages and Rpanion-server,
  installs missing packages, restarts the service and runs the system check,
  see [docs/installing.md](docs/installing.md#updating).
- Development, tests: [docs/development.md](docs/development.md).
- Package, master device, disk images: [docs/releasing.md](docs/releasing.md).
- Full 1:1 backup of a device onto a USB disk, restored with Raspberry Pi Imager: `sudo deploy/create_image_ondevice.sh --backup <dir on USB>`,
  see [docs/releasing.md](docs/releasing.md#backup-and-restore).
- Changes: [CHANGELOG.md](CHANGELOG.md).
