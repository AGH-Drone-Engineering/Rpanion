# System

Device-level settings and status: login, the **Overview** dashboard, and the **System** page (device name, SSH password, Web UI users, hardware and software info, reboot/shutdown, settings reset). The Web UI is at `http://<device name>.local:3001` or `http://<IP address>:3001`.

## Image defaults

| Setting | Default | Change on |
|---|---|---|
| Device name | `rpanion` (`rpanion.local`) | System → Device |
| SSH | user `pi`, password `raspberry` | System → SSH |
| Web UI | user `admin`, password `admin` | System → Web UI users |
| Wi-Fi access point | SSID `rpanion`, password `rpanion123`, device address `10.0.2.100` | Network page ([network.md](network.md)); SSID also from System → Device |
| Time zone | `Europe/Warsaw` (file names and logs) | `sudo timedatectl set-timezone <zone>` |

Change the passwords on first use. If the Web UI is not reachable, the name and the `pi` password can be changed on the SD card before the first boot: edit `user-data` on the boot partition (`hostname:` and `user:`).

## Login

- The login page shows the device name. A login is valid for 1 h; after that the next page change shows the login page again.
- Restarting Rpanion-server ends all logins (the signing key is generated at start unless `RPANION_SECRET_KEY` is set).
- Log out: sidebar, or **More** on a phone. Logging out also closes the terminal connections opened with that login.
- Access control covers the Web UI and its API only, not the MAVLink or video streams.
- `DISABLE_AUTH=1` in the environment of the node process (for example in `rpanion-server.service`) turns off the login, for trusted networks or when access is controlled otherwise. The Terminal page then does not work.
- All requests: at most 120 per minute per client ("Too many requests, please try again later.").

## Overview page

| Card | Content | Controls |
|---|---|---|
| Flight Controller | connection status, vehicle, firmware, packets, data rate | Start Telemetry / Stop Telemetry (saved settings of the Flight Controller page) |
| Camera | camera status (inactive, streaming, recording, restarting) | Start Camera / Stop Camera (saved settings of the Camera page, else defaults for the first camera) |
| Network | interfaces and IP addresses | |
| NTRIP, PPP, Cloud Upload | status; shown only while the service is not idle | |

System monitor, sampled every 2 s, history of 5 min:

| Chart | Source | Colour |
|---|---|---|
| CPU usage | all cores, plus a chart per core | amber from 80 %, red from 90 % |
| CPU temperature | `/sys/class/thermal/thermal_zone0/temp` | amber from 70 °C, red from 80 °C (Pi 5 throttles at 85 °C) |
| RAM used | MemTotal − MemAvailable (as `free`), GB used / total | amber from 80 %, red from 90 % |
| Disk used (/) | root file system, percent as `df` | amber from 80 %, red from 90 % |

## System page

### Device name

One name for hostname, mDNS name (`<name>.local`) and, optionally, the SSID of the `WiFiAP` access point.

- Rules: 1–32 characters, lowercase letters, digits and hyphens, not starting or ending with a hyphen, not only digits, not `localhost`. Upper case is converted to lower case.
- Save asks "Also change the access point SSID to `<name>`? (recommended)".
- Refused when `<name>.local` already answers from another device on the network, and when the new SSID equals a saved Wi-Fi network this device joins.
- The change is applied as a whole or rolled back (hostname, `/etc/hosts`, AP SSID, avahi restart).
- An active access point restarts with the new SSID about 3 s later, which disconnects its clients (possibly your own browser). If it does not come up, the old SSID is restored.
- Afterwards the UI is at `http://<new name>.local:3001`.

Give each drone on the same network its own name. Two drones that both boot as `rpanion` are renamed by mDNS to `rpanion.local` and `rpanion-2.local` in start-up order. Configure new drones one at a time.

### SSH

"SSH password (user pi)": 8–64 characters, no control characters, entered twice. Applies to user `pi` immediately (`chpasswd`).

### Web UI users

| Action | Note |
|---|---|
| Add User | username and password 2–20 characters |
| Change Password | 2–20 characters, entered twice |
| Delete | the last user cannot be deleted; open terminal connections of that user are closed |

- All users have the same rights.
- Stored in `/etc/rpanion-server/config/user.json` (bcrypt hashes; `config/user.json` in development mode).
- Forgotten password: copy `config/user.json` of this repository (as shipped in the .deb) to `/etc/rpanion-server/config/user.json`; the users are then `admin` / `admin`.

### Hardware and Software

| Section | Fields |
|---|---|
| Hardware | System (board model), CPU, RAM, Disk space of `/`, HAT (product, vendor, version; only when a HAT EEPROM is present) |
| Software | Hostname, OS version, Node.js, Rpanion-server (installed .deb version), link to the upstream documentation |

The UI has no software update function; install a new .deb ([releasing.md](releasing.md)).

### Power

Reboot and Shutdown, each with a confirmation. They run `sudo shutdown -r now` and `sudo shutdown now`.

### Reset settings

Replaces `/etc/rpanion-server/config/settings.json` with an empty file: flight controller, camera, PPP, NTRIP, cloud upload, Ethernet alias, adhoc Wi-Fi and log conversion settings return to defaults. Not affected: Web UI users, device name, SSH password, NetworkManager connections, logs and media. Takes effect after a restart of Rpanion-server (reboot, or `sudo systemctl restart rpanion-server`).

## Resource conflict checks

Rpanion-server refuses settings that would make two services fight over one resource:

- one serial port for flight controller telemetry and PPP: "Serial port ... is already used by ...". Different names of the same tty (for example `/dev/serial0` → `/dev/ttyAMA0`) count as one port.
- PPP addresses inside a static IPv4 subnet, or a static subnet that contains a PPP address.

## Files

| Path | Content |
|---|---|
| `/etc/rpanion-server/config/user.json` | Web UI users |
| `/etc/rpanion-server/config/settings.json` | all page settings |
| `/etc/rpanion-server/logs/` | `telemetry`, `bin`, `kmz`, `terminal`, `media` |
| `/usr/local/sbin/rpanion-system` | root helper for device name and SSH password (from `server/rpanion-system.sh`), installed by the .deb and by `deploy/configure_system.sh` |
| `/etc/sudoers.d/` | rules that let user `rpanion` run the helper, `shutdown`, `nmcli` and the terminal commands |
| `/etc/systemd/system/ssh.service.d/rpanion-hostkeys.conf` | generates missing SSH host keys at boot (`deploy/configure_system.sh`); `deploy/clean_image.sh` removes host keys from an image only when this drop-in is present |

Service: `rpanion-server.service`, user `rpanion`, port 3001 (`PORT` overrides).

## Troubleshooting

| Symptom | Check |
|---|---|
| `<name>.local` does not resolve | client needs mDNS (Bonjour/avahi); use the IP address; check for another device with the same name (`<name>-2.local`) |
| Login page reappears | login older than 1 h, or Rpanion-server restarted |
| Device name or SSH change fails with a sudo error | helper or sudoers rules missing: reinstall the .deb or run `deploy/configure_system.sh` |
| "Another device settings change is in progress" | wait and retry (one change at a time, 30 s lock) |
| Lost connection after renaming | the access point restarted with the new SSID; reconnect to it |
| Settings unchanged after Reset settings | restart Rpanion-server |
| Server log | Logs & Media → Server log (last 1000 lines of `rpanion-server.service`) |
