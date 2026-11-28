# Flight Controller

The "Flight Controller" page connects the flight controller (FC) over a serial port or UDP and starts `mavlink-router`, which passes MAVLink between the FC, ground stations, Rpanion-server and scripts on the drone.

## Connecting the FC

Section "Input", then "Start Telemetry". All fields are locked while telemetry runs ("Stop telemetry first to change this").

| Field | Values | Default |
|---|---|---|
| Input Type | `UART` (serial) or `UDP Server` | `UART` |
| Serial Device | detected ports (UART only) | first detected port |
| Baud Rate | 9600 … 1500000 (UART only) | 57600 |
| UDP Input Port (NET_Pn_PORT) | port the FC sends to (UDP only); 14540-14542 refused | 9000 |
| MAVLink Version | 1.0 / 2.0 | 2.0 |

- Serial devices: USB devices are listed as `<name> (<path>)`, for example `Pixhawk1-1M (/dev/ttyACM0)`. The selection is stored as the USB ID (the `/dev/serial/by-id` name), so a different `/dev/ttyACMx` after a reboot does not matter. Also listed when present: `/dev/serial0`, `/dev/ttyAMA0`-`4` (Raspberry Pi; Pi 5 GPIO UART is `/dev/ttyAMA0`), `/dev/ttyS0` (Pi with Ubuntu), `/dev/ttyTHS1`-`3` (Jetson), `/dev/ttyS5`, `/dev/ttyAS5` (Orange Pi).
- The port list is read when the page loads. Reload the page after plugging in a USB FC.
- UDP input: the router listens on `0.0.0.0:<port>`; set the FC network port (ArduPilot `NET_Pn_*`) to send to the device IP and this port.
- MAVLink Version applies to messages Rpanion-server itself sends (messages with ID > 255 always use 2.0).
- Settings are saved in `/etc/rpanion-server/config/settings.json` (`flightcontroller.*`).

## Outputs for ground stations

Section "Telemetry destinations". The router forwards MAVLink between the FC and all endpoints.

| Output | Setting | Ground station side |
|---|---|---|
| UDP Server | "Enable UDP Server", port (default on, 14550) | GCS connects to `<device-ip>:14550` (router answers the address that sent to it) |
| UDP Client | table "UDP Client": "Add new destination" `IP:port` + description (max 64 chars), "Add" | router sends to that IP:port; GCS listens on it |
| TCP Server | "Enable TCP Server at port 5760" (default off) | GCS connects to `<device-ip>:5760` |

- UDP client destinations need an IP address, not a host name. Duplicates are ignored. "Add" is locked while telemetry runs; "Delete" works at any time and restarts the router.
- UDP server ports 14540-14542 are refused.

## Reserved internal ports

Loopback UDP endpoints created by Rpanion-server. Do not use them for anything else.

| Port | Used by | What it gives the user |
|---|---|---|
| 127.0.0.1:14540 | Rpanion-server | FC page status, options below, NTRIP corrections, MAVLink camera, arming state for cloud upload |
| 127.0.0.1:14541 | DataFlash/telemetry logger | `.tlog` and `.bin` logs, see [logging.md](logging.md) |
| 127.0.0.1:14542 | drone facade (`rpanion_drone`) | Python scripts on the drone; the router learns the script address from its first packet |

14540 and 14542 are shown as "Built-in" rows in the UDP Client table and cannot be removed.

## Options

Section "Options", locked while telemetry runs, applied on "Start Telemetry". All default off.

| Option | Sends to the FC |
|---|---|
| Enable MAVLink heartbeats | `HEARTBEAT` every 1 s as onboard controller (component 191) |
| Enable SYSTEM_TIME messages | the device clock (`SYSTEM_TIME`) every 10 s |
| Enable companion health messages | `ONBOARD_COMPUTER_STATUS` every 1 s: per-core CPU load, RAM, CPU temperature, root disk use |

Messages are sent only after the first packet from the router arrived.

## Status section

Updated every second.

| Item | Content |
|---|---|
| Status | `Connected`, `Connection lost for N seconds` (no packet for 5 s), `Not connected` |
| Vehicle, Firmware | from the FC heartbeat and `AUTOPILOT_VERSION`, for example `Quadcopter`, `APM 4.6.2-official` |
| Packets, Data rate | packets and bytes/s received from the FC |
| Drone-facade | `Connected (1/192)` while a script's facade heartbeat arrives (within 3.5 s) |
| Position, Altitude, Heading | from `GLOBAL_POSITION_INT`; `No fix` at 0,0 |
| Console Output | `STATUSTEXT` messages with local time |

"Reboot Flight Controller" (enabled while telemetry runs) sends a reboot command to the FC.

## Start-up and reconnect

- Telemetry that was running when the service stopped is started again at service start. For UART only if the saved device is detected at that moment; otherwise it stays stopped until "Start Telemetry" is pressed or the service restarts. An FC plugged in after the service started is not picked up automatically.
- Link lost after it was connected (no packet for 5 s, e.g. cable or FC reboot): the router is restarted every second until packets arrive again. The logger keeps running.
- A link that never received a packet is not restarted. Check device, baud rate and FC serial settings, then "Stop Telemetry" / "Start Telemetry".
- The `/dev` path for the reconnect comes from the last port scan (service start or page load). If a USB FC returns under a different `/dev/ttyACMx`, reload the page or stop and start telemetry.

## Scripting

Python scripts use the drone facade on 127.0.0.1:14542: [packages/rpanion-drone/README.md](../packages/rpanion-drone/README.md).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Start Telemetry" disabled | no serial port detected; reload the page after connecting the FC |
| Error "ModemManager package is installed" | `sudo apt remove modemmanager` |
| Error "Serial port … is already used by PPP" | the same port is selected for PPP; stop PPP or use another port |
| "Could not find mavlink-routerd" | `mavlink-routerd` missing from `PATH` and from the app directory |
| "UDP … ports 14540-14542 are reserved" | choose another port |
| Not connected on a GPIO UART | wrong baud rate, or serial console still active on the UART (disable it with `raspi-config`) |
| GCS on UDP server gets nothing | the GCS must send first (connect to `<device-ip>:14550`); or add a UDP Client destination instead |
