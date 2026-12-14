# System

Device-level settings and status: login, the **Overview** dashboard, and the **System** page with device name, SSH password, Web UI users, hardware and software info, reboot/shutdown and settings reset. The Web UI is at `http://<device name>.local` or `http://<IP address>`, also on port 3001.

## Image defaults

| Setting | Default | Change on |
|---|---|---|
| Device name | `rpanion`, reachable as `rpanion.local` | System → Device |
| SSH | user `pi`, password `raspberry` | System → SSH |
| Web UI | user `admin`, password `admin` | System → Web UI users |
| Wi-Fi access point | SSID `rpanion`, password `rpanion123`, device address `10.0.2.100` | [Network page](network.md); SSID also from System → Device |
| Wi-Fi country | `PL` | `cfg80211.ieee80211_regdom=` in `/boot/firmware/cmdline.txt` |
| Time zone | `Europe/Warsaw`, used in file names and logs | `sudo timedatectl set-timezone <zone>` |

Change the passwords on first use. If the Web UI is not reachable, the name and the `pi` password can be changed on the SD card before the first boot: edit `hostname:` and `user:` in `user-data` on the boot partition.

## Login

- The login page shows the device name. A login is valid for 1 h; after that the next page change shows the login page again.
- Restarting Rpanion-server ends all logins unless `RPANION_SECRET_KEY` is set.
- Log out: sidebar, or **More** on a phone. Logging out also closes the terminal connections opened with that login.
- Log and media downloads need the same login: the browser sends the `rpanion_token` cookie set at login, see [logging.md](logging.md#logs--media-page).
- Access control covers the Web UI and its API only, not the MAVLink or video streams.
- `DISABLE_AUTH=1` in the environment of the node process, for example in `rpanion-server.service`, turns off the login. The Terminal page then does not work.
- All requests: at most 120 per minute per client; above that the answer is "Too many requests, please try again later."

## Overview page

| Card | Content | Controls |
|---|---|---|
| Flight Controller | connection status, flight mode, battery, packets, data rate | Start Telemetry / Stop Telemetry with the saved settings of the Flight Controller page |
| Camera | camera status: inactive, streaming, recording, restarting; while streaming also the protocol: RTSP, RTP or wfb-ng | Start Camera / Stop Camera with the saved settings of the Camera page, else defaults for the first camera |
| Network | interfaces and IP addresses, updated every 10 s; data received and sent per second, updated every second; wfb-ng as one row: the tunnel address and the total of the wfb-ng cards | |
| NTRIP, PPP, Cloud Upload | status; shown only while the service is not idle | |

System monitor, sampled every 2 s, history of 5 min:

| Chart | Source | Colour |
|---|---|---|
| CPU usage | all cores, plus a chart per core | amber from 80 %, red from 90 % |
| CPU temperature | `/sys/class/thermal/thermal_zone0/temp` | amber from 70 °C, red from 80 °C; Pi 5 throttles at 85 °C |
| RAM used | MemTotal − MemAvailable as in `free`, GB used / total | amber from 80 %, red from 90 % |
| Disk used (/) | root file system, percent as `df` | amber from 80 %, red from 90 % |

## System page

### Device name

One name for hostname, mDNS name `<name>.local` and optionally the SSID of the `WiFiAP` access point.

- Rules: 1–32 characters, lowercase letters, digits and hyphens, not starting or ending with a hyphen, not only digits, not `localhost`. Upper case is converted to lower case.
- Save asks "Also change the access point SSID to `<name>`? (recommended)".
- Refused when `<name>.local` already answers from another device on the network, and when the new SSID equals a saved Wi-Fi network this device joins.
- Hostname, `/etc/hosts`, AP SSID and avahi restart are applied together or rolled back together.
- An active access point restarts with the new SSID about 3 s later, which disconnects its clients. If it does not come up, the old SSID is restored.
- Afterwards the UI is at `http://<new name>.local`.

Give each drone on the same network its own name. Two drones that both boot as `rpanion` are renamed by mDNS to `rpanion.local` and `rpanion-2.local` in start-up order. Configure new drones one at a time.

### SSH

"SSH password (user pi)": 8–64 characters, no control characters, entered twice. Applies to user `pi` immediately through `chpasswd`.

### Web UI users

| Action | Note |
|---|---|
| Add User | username and password 2–20 characters |
| Change Password | 2–20 characters, entered twice |
| Delete | the last user cannot be deleted; open terminal connections of that user are closed |

- All users have the same rights.
- Stored as bcrypt hashes in `/etc/rpanion-server/config/user.json`, in development mode in `config/user.json`.
- Forgotten password: copy `config/user.json` of this repository to `/etc/rpanion-server/config/user.json`; the users are then `admin` / `admin`.

### Hardware and Software

| Section | Fields |
|---|---|
| Hardware | System with the board model, CPU, RAM, Disk space of `/`, HAT product, vendor and version when a HAT EEPROM is present |
| Software | Hostname, OS version, Node.js, installed Rpanion-server .deb version, link to the upstream documentation |

The UI has no software update function; install a new .deb as described in [releasing.md](releasing.md).

### Power

Reboot and Shutdown, each with a confirmation. They run `sudo shutdown -r now` and `sudo shutdown now`.

### Reset settings

Returns the device to the image defaults:

| | After the reset |
|---|---|
| Rpanion settings | `settings.json` empty: flight controller, camera, PPP, NTRIP, cloud upload, Ethernet aliases, adhoc Wi-Fi and log conversion at their defaults; cloud upload key removed |
| Web UI users | `admin` / `admin` |
| Device name | `rpanion`, `rpanion.local` |
| SSH | password `raspberry` for `pi`; `/home/pi/.ssh/authorized_keys` removed |
| Networks | saved NetworkManager profiles deleted; `Ethernet-Client`, `Ethernet-Server` and the access point `rpanion` / `rpanion123` created as on a new image; AP auto reconnect on |
| VPN | ZeroTier networks left, WireGuard profiles removed |
| Logs and media | deleted |
| wfb-ng | link disabled; bundle removed: `/etc/wifibroadcast.cfg` and `/etc/drone.key` |

Rpanion-server restarts at once, the network 3 s later through `rpanion-system factoryreset`. The connection to the page drops: connect to the access point `rpanion` or to Ethernet. Without the sudoers rules only the Rpanion settings and Web UI users are reset and the page shows the error.

## Resource conflict checks

Rpanion-server refuses settings that would make two services fight over one resource:

- one serial port for flight controller telemetry and PPP: "Serial port ... is already used by ...". Different names of the same tty, such as the link `/dev/serial0` to `/dev/ttyAMA0`, count as one port.
- PPP addresses inside a static IPv4 subnet, or a static subnet that contains a PPP address.

## Files

| Path | Content |
|---|---|
| `/etc/rpanion-server/config/user.json` | Web UI users |
| `/etc/rpanion-server/config/settings.json` | all page settings |
| `/etc/rpanion-server/logs/` | `telemetry`, `bin`, `kmz`, `terminal`, `media` |
| `/usr/local/sbin/rpanion-system` | root helper for device name and SSH password from `server/rpanion-system.sh`, installed by the .deb and by `deploy/configure_system.sh` |
| `/etc/sudoers.d/` | rules that let user `rpanion` run the helper, `shutdown`, `nmcli` and the terminal commands |
| `/etc/systemd/system/ssh.service.d/rpanion-hostkeys.conf` | installed by `deploy/configure_system.sh`; generates missing SSH host keys at boot; `deploy/clean_image.sh` removes host keys from an image only when this drop-in is present |

Service: `rpanion-server.service`, user `rpanion`, ports 80 and 3001; `PORT` overrides 3001. Port 80 needs `AmbientCapabilities=CAP_NET_BIND_SERVICE` in the unit.

## Troubleshooting

| Symptom | Check |
|---|---|
| `<name>.local` does not resolve | client needs mDNS, Bonjour or avahi; use the IP address; check for another device with the same name, one of them is then `<name>-2.local` |
| Login page reappears | login older than 1 h, or Rpanion-server restarted |
| Device name or SSH change fails with a sudo error | helper or sudoers rules missing: reinstall the .deb or run `deploy/configure_system.sh` |
| "Another device settings change is in progress" | wait and retry; one change at a time, 30 s lock |
| Lost connection after renaming | the access point restarted with the new SSID; reconnect to it |
| "Restart Rpanion-server for the changes to take effect" after Reset settings | sudoers rule missing: reinstall the .deb or run `deploy/configure_system.sh`; meanwhile run `sudo systemctl restart rpanion-server` |
| "Device name, SSH password, networks, VPN and logs were not reset" after Reset settings | `rpanion-system factoryreset` not installed or not in sudoers: run `deploy/install_from_source.sh` |
| Server log | Logs & Media → Server log, last 1000 lines of `rpanion-server.service` |
