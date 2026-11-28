# Rpanion-server

Companion-computer software for MAVLink drones (ArduPilot; PX4 for telemetry routing). It runs on the
drone's onboard computer (Raspberry Pi 5 / CM5) and is configured from a web UI: flight controller telemetry,
networking, camera streaming and recording, logs, a web terminal and Python scripting of the drone.

Fork of [stephendade/Rpanion-server](https://github.com/stephendade/Rpanion-server).

## Quick start

1. Flash the disk image ([installing.md](docs/installing.md)) and boot.
2. Connect a laptop:
   - Wi-Fi access point `rpanion`, password `rpanion123` → `http://10.0.2.100:3001`
   - or an Ethernet cable straight to the laptop: with no router on the cable the device becomes a DHCP server
     → `http://10.0.3.1:3001`
   - or both on the same network → `http://rpanion.local:3001`
3. Log in `admin` / `admin`. SSH: `pi` / `raspberry`. Change both on the **System** page.
4. **Flight Controller** page: select the serial port, Start Telemetry. A ground station connects to UDP 14550.

## Modules

**[Flight controller](docs/flight-controller.md)**
- FC over serial (USB or UART) or UDP; MAVLink routing with mavlink-router.
- Ground station outputs: UDP server 14550, extra UDP destinations, optional TCP 5760.
- Optional heartbeat, time sync to the FC, onboard computer status.

**[Network](docs/network.md)**
- Wi-Fi client networks with priorities.
- Access point fallback: no client network for 20 s → access point on; a known network back in range → client again.
- Ethernet: DHCP client to a router, or (no answer in 5 s) DHCP server at 10.0.3.1 for a direct laptop cable.
- Static IP aliases on Ethernet for payloads; list of access point clients.

**[Camera and video](docs/video.md)**
- One camera (CSI, USB or RTSP source), one pipeline split into four outputs:
  1. stream to the ground station: RTSP (port 8554) or RTP/UDP, H.264 / H.265;
  2. MP4 recording;
  3. shared frame buffer for onboard Python scripts;
  4. geotagged photos.
- Camera page settings: camera mode, frame rate, rotation, stream size, rate, bitrate, codec, timestamp overlay,
  buffer size and pixel format, recording on start.
- Photos and recording from the UI or the MAVLink camera protocol (ground station buttons).

**[Logs and media](docs/logging.md)**
- Telemetry `.tlog`, DataFlash `.bin` from the FC, KMZ tracks, photos, videos, terminal session logs,
  server log download; all under `/etc/rpanion-server/logs/`.
- **Logs & Media** page: browse, download, delete, logging on/off per type.
- Cloud upload to a server with rsync over SSH, optionally only while disarmed.

**[Drone scripting (Python)](packages/rpanion-drone/README.md)**
- `rpanion_drone`: `d.fc` (modes, arm, takeoff, moves, missions, landing target) and `d.camera` (frames, recording)
  for scripts on the drone. Works with `python3 script.py`, nothing to install.
- Frame buffer protocol for other readers: [packages/rpanion-vision/README.md](packages/rpanion-vision/README.md).

```python
from rpanion_drone import Drone, FlightMode

with Drone() as d:
    d.fc.set_mode(FlightMode.EXTERNAL)
    d.fc.arm()
    d.fc.takeoff(5)
    frame = d.camera.read(timeout=1.0)
    d.fc.move(forward=2, right=0, up=0)
    d.fc.land()
```

**[Terminal](docs/terminal.md)**
- Shell as `pi` in the browser, in tabs; programs keep running when the browser is closed.
- Session logs. Memory limits: a program that uses too much memory is stopped before the flight services.

**[System](docs/system.md)**
- Device name (hostname, `<name>.local`, optionally the access point name), SSH password, web users.
- Overview page: FC and camera status, CPU, temperature, memory and disk charts. Reboot, shutdown.

**[VPN](docs/vpn.md)**: ZeroTier networks and WireGuard tunnels.

**[NTRIP](docs/ntrip.md)**: RTK corrections from an NTRIP caster sent to the FC.

**[PPP](docs/ppp.md)**: IP link to the FC over a UART (ArduPilot PPP).

## Install, build, release

- Installing: [docs/installing.md](docs/installing.md) (disk image, `.deb`, supported boards).
- Development, tests: [docs/development.md](docs/development.md).
- Package, master device, disk images: [docs/releasing.md](docs/releasing.md).
- Changes: [CHANGELOG.md](CHANGELOG.md).
