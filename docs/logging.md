# Logging

The device records flight controller telemetry as `.tlog`, DataFlash logs as `.bin`, KMZ tracks, photos, videos and terminal sessions under `/etc/rpanion-server/logs/`. The "Logs & Media" page lists, downloads and deletes them; the "Cloud Upload" page copies them to a server with rsync over SSH.

## Files

| File | Created | Folder in `/etc/rpanion-server/logs/` | On / off |
|---|---|---|---|
| Telemetry log `YYYY-MM-DD_HH-MM-SS.tlog` | while telemetry runs, from the first FC heartbeat; new file after every disarm | `telemetry/` | "Logs & Media" > Tlog > Enable/Disable, default off |
| DataFlash log `YYYY-MM-DD_HH-MM-SS.bin` | when the FC starts streaming its log over MAVLink; new file 0.5 s after disarm | `bin/` | "Logs & Media" > Bin > Enable/Disable, default off |
| KMZ track `<tlog name>.tlog.kmz` | every 20 s for each finished `.tlog` | `kmz/` | "Logs & Media" > KMZ > Enable/Disable, default off |
| Photo `RPN<date>_<time>_<ms>.jpg` | "Take Photo" on the Camera page or MAVLink camera command | `media/[<Media Destination>/]` | on demand |
| Video `RPN<date>_<time>.mp4` | "Start Recording" / "Record on Start" on the Camera page or MAVLink camera command | `media/[<Media Destination>/]` | on demand |
| Terminal session log `<date>_<time>_<tmux pid>_p<pane>.log` | text of every browser terminal tab; SSH sessions are not logged | `terminal/` | "Logs & Media" > Terminal > Enable/Disable, default on |
| Server log `rpanion.log` | on download: last 1000 lines of the `rpanion-server` journal, tokens masked | not stored | "Logs & Media" > Server log > Download |

- `.tlog` / `.bin`: a name that already exists gets the suffix `-2`, `-3`, ...
- Details of photos and recording: [video.md](video.md). Details of terminal logs: [terminal.md](terminal.md#session-logs).
- An update moves files from the earlier `/etc/rpanion-server/flightlogs/` and `/etc/rpanion-server/media/` into this layout with `server/migrate-logs.sh`; existing files are not overwritten.

## Telemetry and DataFlash logs

- Written by `python/dflogger.py`, which reads the [router endpoint](flight-controller.md#reserved-internal-ports) 127.0.0.1:14541. It runs only while telemetry runs and survives router reconnects. Stopping telemetry closes the files.
- `.tlog`: the FC telemetry and broadcast messages the router forwards to the logger, with timestamps, except DataFlash data blocks.
- `.bin`: the logger asks the FC every second to start streaming until data arrives. The FC must send its DataFlash log over MAVLink: on ArduPilot, `LOG_BACKEND_TYPE` must include value 2, MAVLink. After a disarm the next `.bin` is opened at once and stays empty until the FC sends data again.
- Files are flushed to the card every 5 s.
- Changing a toggle while telemetry runs restarts the logger: current files are closed and new ones opened.
- Status next to the toggle: `Disabled`; `Waiting for telemetry` when enabled without a file yet; `Recording`.

## Logs & Media page

- Views: Tlog, Bin, KMZ, Terminal, Media, Server log; each button shows the file count. The selected view is remembered in the browser.
- Lists: newest first, 20 per page, file name, size, modified time. A list reloads when a new `.tlog`, `.bin`, KMZ or media file appears; the terminal list on page load. Top line: disk use of the card.
- Download: click the file name. Media: images open in a viewer with Previous / Next, arrow keys, Esc and Download; videos download.
- Delete has no confirmation and no single-file delete:

| Button | Deletes |
|---|---|
| Tlog / Bin: "Clear inactive logs" | all `.tlog` / `.bin` files except the ones being written |
| KMZ: "Clear KMZ files" | everything in `kmz/` |
| Terminal: "Clear inactive logs" | all terminal logs except the file each open tab is writing |
| Media: "Delete all media" | everything in `media/`, including subfolders |

- Download URLs: `/logdownload/telemetry/`, `/logdownload/bin/`, `/logdownload/kmz/`, `/media/` on ports 80 and 3001. They need login, like terminal logs: the `Authorization: Bearer <token>` header or the `rpanion_token` cookie. Login sets the cookie as HttpOnly, SameSite=Strict with the 1 h login expiry; logout deletes it. Without login the server answers 401. With `DISABLE_AUTH=1` or in development mode no login is needed.

## KMZ converter

- Every 20 s while enabled: each `.tlog` directly in `telemetry/` without a KMZ is converted with the pymavlink `mavtogpx.py` and `gpsbabel`, then zipped. The KMZ holds `<tlog name>.tlog.kml`. The intermediate `.gpx` and `.kml` are deleted. A new run does not start while one is running.
- The newest `.tlog` is skipped as in use, so the KMZ of the last flight appears after the next `.tlog` starts.
- Status next to the toggle: `Disabled`, `Waiting for run`, `Running`, `Success, last run <HH:MM:SS>` in device time, `Error: <reason>`. A `.tlog` that fails to convert is retried on every run and keeps the status at `Error`.

## Cloud upload

Page "Cloud Upload". Copies files with rsync over SSH.

| Control | Effect | Default |
|---|---|---|
| Rsync Destination | `user@host:/path`; characters `;` `'` `"` not allowed | empty |
| Sync file deletions | `--delete`: files deleted on the device are deleted on the server | off |
| Destination is Windows | `-rtvP --chmod=ugo=rwX` instead of `-avzP` | off |
| Only upload while disarmed | upload only while telemetry is connected and the vehicle is disarmed | off |
| Upload logs | `.tlog` and `.bin` to `<path>/`, KMZ to `<path>/kmzlogs/` | on |
| Upload media | `media/` to `<path>/media/` | on |
| Enable / Disable | saves the settings and starts or stops automatic upload; fields are locked while enabled | off |
| Upload Now | saves the settings and uploads once, ignoring Enable and disarmed state; needs a destination | |

- Schedule: every 20 s while enabled. A category still uploading is skipped. One rsync run is killed after 10 minutes; a dead connection is detected after about 45 s.
- Terminal logs are not uploaded.
- SSH key: created on first start as `id_rsa` and `id_rsa.pub` in `/etc/rpanion-server/config/ssh/`. The public key is shown under "Public keys"; add it to `~/.ssh/authorized_keys` of the destination user. The server needs `rsync`. The server host key is not checked; `known_hosts` is in the same folder.
- Status: `Disabled`, `Waiting for first run`, `Running`, `Success`, `Error: <rsync output>`, `Paused - vehicle armed`, `Paused - vehicle state unknown` without telemetry, `Nothing selected to upload`.

## Disk space

| File | Behaviour when the card fills |
|---|---|
| `.tlog`, `.bin`, KMZ | no check; written until the card is full |
| Photos, videos | refused / recording stopped below 200 MB free |
| Terminal logs | below 2 GiB free the oldest inactive terminal logs are deleted; logging pauses if that is not enough; max 20 MB per file |

Delete old logs on the "Logs & Media" page.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Tlog/Bin status `Waiting for telemetry` | telemetry not started on the "Flight Controller" page, or no FC heartbeat yet |
| No `.bin` files | FC does not stream DataFlash over MAVLink; check `LOG_BACKEND_TYPE` |
| "files in use were kept" after clearing | files being written are never deleted; disable logging or stop telemetry first |
| No KMZ for the last flight | newest `.tlog` is skipped until the next one starts |
| Cloud `Error: … Permission denied` | public key not in `authorized_keys` of the destination user |
| Cloud `Paused - vehicle state unknown` | "Only upload while disarmed" needs a connected FC; use "Upload Now" |
