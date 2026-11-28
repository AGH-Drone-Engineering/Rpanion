# PPP

The **PPP** page in the More menu runs `pppd` on a serial port to create an ArduPilot PPP IP link to the flight controller. The link appears as interface `ppp0` with a fixed local and remote address.

Not tested in this fork.

## Settings

| Control | Default | Notes |
| --- | --- | --- |
| **UART Port** | first detected serial device | list of detected serial devices; a saved port that is not connected is listed as `<port> (not connected)` |
| **Baudrate** | 921600 | 115200, 230400, 460800, 921600, 1.5 MBaud, 2 MBaud, 12.5 MBaud |
| **Local IP Address** | `192.168.144.14` | address of this device on `ppp0` |
| **Remote IP Address** | `192.168.144.15` | address of the flight controller |
| **Enable** / **Disable** | disabled | fields are locked while enabled |

`pppd` options: `<port> <baud> <local>:<remote> local noauth crtscts nodetach ktune`.

- `crtscts`: hardware flow control. The serial link needs RTS/CTS lines.
- `local`, `noauth`: no modem control lines, no authentication, no dialing. A modem that needs AT commands or a chat script is not supported.
- The flight controller's serial port must be set up for PPP with the same baud rate and matching addresses.

Settings are stored in `/etc/rpanion-server/config/settings.json` as `ppp.uart`, `ppp.baud`, `ppp.localIP`, `ppp.remoteIP` and `ppp.enabled`.

## Start, restart, stop

| Event | Behaviour |
| --- | --- |
| **Enable** | port and address checks, then `pppd` starts; PPP is saved as enabled |
| Server start / boot with PPP enabled | starts after serial device detection |
| Saved port missing at server start | PPP stays enabled; the ports are scanned again every 5 s and PPP starts when the port appears |
| `pppd` exits unexpectedly | restart after 5 s |
| Conflict check cannot run | retry after 5 s |
| Port or address conflict at boot | PPP is switched off and saved as disabled |
| **Disable** | stops `pppd` with `pkill -SIGTERM pppd`, which ends every pppd process on the device, saves PPP as disabled and cancels a pending start or retry |
| Rpanion-server stops | `pppd` is stopped |

## Conflicts

The serial port can be used by one service only.

| Rule | Message |
| --- | --- |
| Port used by flight controller telemetry | `Serial port <port> is already used by Flight controller telemetry. Stop Flight controller telemetry or select a different port.` |
| Telemetry started on the PPP port | refused the same way, with owner `PPP` |
| Local or remote address inside a static subnet: AP `10.0.2.0/24`, Ethernet-Server `10.0.3.0/24`, static profiles, Ethernet aliases | `PPP address <ip> is inside static subnet ...` |
| Static IP or Ethernet alias overlapping enabled PPP addresses | `Static IP ... overlaps PPP address ...` |

Different names for the same tty, such as `/dev/serial0` and `/dev/ttyAMA0`, count as the same port. Telemetry and PPP therefore need two separate serial ports to the flight controller.

## Status

Shown on the PPP page and on the Overview page, updated through the web socket.

| Status | Meaning |
| --- | --- |
| `Disconnected` | PPP off or `pppd` not running |
| `Disconnected (Baud rate not supported)` | `pppd` reported the speed as not supported; choose another baud rate |
| `Connected (PID: n), No data transfer` | `pppd` is running, no bytes counted on `ppp0` yet |
| `Connected (PID: n), RX: x B/s (y%), TX: ...` | traffic on `ppp0`; percentage of the serial bandwidth, baud / 8 |

`Connected` means the `pppd` process runs, not that the link negotiated. Check for RX/TX traffic or `ip addr show ppp0`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Invalid device selected` | port not connected; connect it and reload the page, or select a listed port |
| Port conflict message | stop telemetry on that port on the Flight Controller page, or use another port |
| Connected, no data transfer | flight controller PPP setup, baud rate, RTS/CTS wiring, swapped addresses |
| PPP off after reboot | a conflict at boot disabled it; see the log below |
| Log | `journalctl -u rpanion-server`, lines with `PPP Output:` / `PPP Error:` |
