# NTRIP

The **NTRIP** page in the More menu connects to an NTRIP caster and forwards the RTCM correction data to the flight controller over MAVLink, for RTK GPS. The flight controller's GPS position is sent to the caster.

## Settings

| Control | Default | Rule |
| --- | --- | --- |
| **Host** | empty | caster host name or IP, required, at most 253 characters, printable ASCII without spaces |
| **Port** | 2101 | valid TCP port |
| **Use TLS** | off | TLS connection to the caster |
| **Mountpoint** | empty | required, at most 100 characters, printable ASCII without spaces |
| **Username** | empty | optional, at most 256 characters |
| **Password** | empty | optional, at most 256 characters; **Show Password** reveals it |
| **Enable** / **Disable** | disabled | fields are locked while enabled |

Required fields and the port are checked on Enable only. Disable works with any stored values. With empty user name and password the request still contains an `Authorization: Basic` header with empty credentials.

Settings are stored in `/etc/rpanion-server/config/settings.json` as `ntrip.host`, `ntrip.port`, `ntrip.mountpoint`, `ntrip.username`, `ntrip.password`, `ntrip.active` and `ntrip.useTls`; the password is stored in plain text. With NTRIP enabled, the client starts again when Rpanion-server starts.

## Data flow

1. Request to the caster with header `Ntrip-Version: Ntrip/2.0`, user agent `NTRIP Rpanion-server`.
2. Position: from MAVLink `GPS_RAW_INT` once the flight controller reports at least a 2D fix; sent to the caster every 2 s.
3. RTCM data is sent to the flight controller as `GPS_RTCM_DATA` messages: blocks split into 180-byte fragments, at most 4 fragments. Blocks larger than 720 bytes are dropped; the status shows the number of dropped blocks and the log has a `[NTRIP]` warning at most every 10 s.

Requirement: flight controller telemetry running on the **Flight Controller** page.

## Status

Shown on the NTRIP page and on the Overview page as `<state> (<connection>)`.

| State | Meaning |
| --- | --- |
| `Not active` | NTRIP disabled |
| `Waiting for flight controller packets` | enabled, no MAVLink received yet |
| `Waiting for GPS lock` | MAVLink received, no 2D fix in `GPS_RAW_INT` |
| `No RTCM server connection` | GPS fix, but no RTCM data in the last 2 s |
| `Active - receiving RTCM packets` | RTCM data received within the last 2 s |
| `Error - unable to connect to NTRIP server` | network or caster error; the client keeps retrying |

Connection part: `Offline` when started without data yet, `Online` once data is received, `Network Error: <details>`. After a dropped RTCM block it ends with `, <n> RTCM blocks over 720 bytes dropped`; the count resets on Enable.

## TLS

Certificates are verified. A caster with a self-signed certificate needs `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment of the Rpanion-server service; this turns off certificate checks for all outgoing TLS connections of the server.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Enable does nothing / validation error | rules above |
| `Network Error: Unauthorized (401). Incorrect credentials?` | user name, password |
| `Network Error: Mountpoint not found (404)` | mountpoint |
| `Network Error: Connection failed` | caster refused the request with another HTTP code or an unexpected response; the response text is only in the log |
| `Error - unable to connect` | host, port, Use TLS, internet access of the device |
| Stays at `Waiting for flight controller packets` | telemetry not running on the Flight Controller page |
| Stays at `Waiting for GPS lock` | GPS has no 2D fix |
| `Active`, but no RTK fix | flight controller GPS / RTCM settings; mountpoint message types |
| Log | `journalctl -u rpanion-server`, lines with `[NTRIP]` |
