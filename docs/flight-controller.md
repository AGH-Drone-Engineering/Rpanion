# Flight Controller

The "Flight Controller" page connects the flight controller, FC below, over a serial port or UDP and starts `mavlink-router`, which passes MAVLink between the FC, ground stations, Rpanion-server and scripts on the drone.

## Connecting the FC

Section "Input", then "Start Telemetry". All fields are locked while telemetry runs.

| Field | Values | Default |
|---|---|---|
| Input Type | `UART` or `UDP Server` | `UART` |
| Serial Device | detected ports, UART only | first detected port |
| Baud Rate | 9600 … 1500000, UART only | 57600 |
| UDP Input Port (NET_Pn_PORT) | port the FC sends to, UDP only; 14540-14543 and 5602 refused | 9000 |
| MAVLink Version | 1.0 / 2.0 | 2.0 |

- Serial devices: USB devices are listed as `<name> (<path>)`, for example `Pixhawk1-1M (/dev/ttyACM0)`. The selection is stored as the `/dev/serial/by-id` name, so a different `/dev/ttyACMx` after a reboot does not matter. Also listed when present: `/dev/serial0`; on Raspberry Pi `/dev/ttyAMA0`-`4`, where the Pi 5 GPIO UART is `/dev/ttyAMA0`; `/dev/ttyS0` on a Pi with Ubuntu; `/dev/ttyTHS1`-`3` on Jetson; `/dev/ttyS5` and `/dev/ttyAS5` on Orange Pi.
- The port list is read when the page loads. A saved device that is not connected is listed as `<name> (not connected)`; "Start Telemetry" with it fails until it is plugged in.
- Device, baud rate, MAVLink version and the options stay saved after "Stop Telemetry" and after a failed start; the page and the Overview "Start Telemetry" use the saved values.
- UDP input: the router listens on `0.0.0.0:<port>`; set the ArduPilot `NET_Pn_*` network port on the FC to send to the device IP and this port.
- MAVLink Version applies to messages Rpanion-server itself sends; messages with ID > 255 always use 2.0.
- Settings are saved in `/etc/rpanion-server/config/settings.json` under `flightcontroller.*`.

## Outputs for ground stations

Section "Telemetry destinations". The router forwards MAVLink between the FC and all endpoints.

| Output | Setting | Ground station side |
|---|---|---|
| UDP Server | "Enable UDP Server", port 14550, on by default | GCS connects to `<device-ip>:14550`; the router answers the address that sent to it |
| UDP Client | table "UDP Client": "Add new destination" `IP:port` + description, max 64 chars, "Add" | router sends to that IP:port; GCS listens on it |
| TCP Server | "Enable TCP Server at port 5760", off by default | GCS connects to `<device-ip>:5760` |

- UDP client destinations need an IP address, not a host name. Duplicates are ignored. "Add" is locked while telemetry runs; "Delete" works at any time and restarts the router.
- UDP server ports 14540-14543 and 5602 are refused.

## Reserved internal ports

Loopback UDP endpoints created by Rpanion-server. Do not use them for anything else.

| Port | Used by | What it gives the user |
|---|---|---|
| 127.0.0.1:14540 | Rpanion-server | FC page status, options below, NTRIP corrections, MAVLink camera, arming state for cloud upload |
| 127.0.0.1:14541 | DataFlash/telemetry logger | `.tlog` and `.bin` logs, see [logging.md](logging.md) |
| 127.0.0.1:14542 | drone facade `rpanion_drone` | Python scripts on the drone; the router learns the script address from its first packet |
| 127.0.0.1:14543 | wfb-ng `drone_mavlink` | MAVLink to the ground station while the wfb-ng link is enabled, see [wfb-ng.md](wfb-ng.md) |
| 127.0.0.1:5602 | wfb-ng `drone_video` | camera stream with transport `wfb-ng` |

All five are shown as "Built-in" rows in the UDP Client table. They cannot be added as outputs or used as the UDP server or UDP input port.

## Options

Section "Options", locked while telemetry runs, applied on "Start Telemetry". All default off.

| Option | Sends to the FC |
|---|---|
| Enable MAVLink heartbeats | `HEARTBEAT` every 1 s as onboard controller, component 191 |
| Enable SYSTEM_TIME messages | `SYSTEM_TIME` with the device clock every 10 s |
| Enable companion health messages | `ONBOARD_COMPUTER_STATUS` every 1 s: per-core CPU load, RAM, CPU temperature, root disk use |

Messages are sent only after the first packet from the router arrived.

## Status section

Updated every second.

| Item | Content |
|---|---|
| Status | `Connected`, `Connection lost for N seconds` after 5 s without a packet, `Not connected` |
| Vehicle, Firmware | from the FC heartbeat and `AUTOPILOT_VERSION`, for example `Quadcopter`, `APM 4.6.2-official` |
| Flight mode | from the heartbeat `custom_mode`: ArduPilot mode names per vehicle type (`LOITER`, `AUTO`, `HOLD`), PX4 main mode or AUTO sub mode (`POSCTL`, `MISSION`); `Mode N` for an unknown number |
| Battery | from `SYS_STATUS`: voltage, current and remaining charge, for example `12.4 V · 3.2 A · 76%`; values the FC does not report are omitted |
| Packets, Data rate | packets and bytes/s received from the FC |
| Drone-facade | `Connected (1/192)` while a script's facade heartbeat arrived within the last 3.5 s |
| Position, Altitude, Heading | from `GLOBAL_POSITION_INT`; `No fix` at 0,0 |
| Console Output | `STATUSTEXT` messages with local time |

"Reboot Flight Controller" sends a reboot command to the FC; it is enabled while telemetry runs.

## Start-up and reconnect

- Telemetry that was running when the service stopped is started again at service start. If the saved UART device is missing, telemetry stays on and waits: the link opens within 1 s of the device appearing.
- A USB FC is opened through its `/dev/serial/by-id` link, so the router always gets the current `/dev/ttyACMx`.
- Link lost after it was connected, with no packet for 5 s: the router is restarted every second until packets arrive again; while the by-id link of a USB FC is missing, it is not restarted. The logger keeps running.
- A link that never received a packet is not restarted. Check device, baud rate and FC serial settings, then "Stop Telemetry" / "Start Telemetry".
- A start error, for example "Could not find mavlink-routerd", leaves the saved settings unchanged.

## Scripting

Python scripts use the drone facade on 127.0.0.1:14542: [drone-scripting.md](drone-scripting.md).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Start Telemetry" disabled | no serial port detected and none saved; reload the page after connecting the FC |
| Error "Serial device … is not connected" | the saved USB FC is unplugged; plug it in and press "Start Telemetry" again |
| Error "ModemManager package is installed" | `sudo apt remove modemmanager` |
| Error "Serial port … is already used by PPP" | the same port is selected for PPP; stop PPP or use another port |
| "Could not find mavlink-routerd" | `mavlink-routerd` missing from `PATH` and from the app directory |
| "UDP … ports 14540-14543 and 5602 are reserved" | choose another port |
| Not connected on a GPIO UART | wrong baud rate, or serial console still active on the UART; disable it with `raspi-config` |
| GCS on UDP server gets nothing | the GCS must send first by connecting to `<device-ip>:14550`, or add a UDP Client destination instead |
