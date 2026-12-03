# Terminal

The **Terminal** page opens a shell of user `pi` in the browser. The shell runs in a tmux session on the drone, so programs keep running when the browser is closed or the connection drops.

## Use

| Control | Action |
|---|---|
| Start session | starts `rpanion-terminal.service`, a tmux session of user `pi`, and attaches |
| Stop session | after confirmation, ends all programs started from the terminal; same as `sudo systemctl stop rpanion-terminal` |
| New session | shown after a stop; starts a new session |
| `+` | new tab, at most 8 |
| `×` | close tab; the last tab cannot be closed |
| double-click a tab, or right-click → Rename | rename, up to 32 characters; an empty name returns to the name of the running program |

- Shell: user `pi` with UID 1000, no password prompt, starts in the home directory.
- The session outlives the browser tab, a lost connection and a restart of Rpanion-server. Opening the page again attaches to the running session.
- Tabs are the windows of the tmux session `main`. They are shared by all browsers and SSH clients; each browser keeps its own selected tab.
- Ending the shell of the last tab with `exit` ends the session; the next connection starts a new one.
- Above the terminal: memory used by the whole system / total RAM and CPU use of the whole system as % of all cores (same values as on the Overview page), and the number of programs killed because memory ran out since boot.

### Keys and mouse

| Input | Action |
|---|---|
| Ctrl+C | SIGINT to the running program |
| Ctrl+Shift+C, Ctrl+Insert | copy selection |
| Ctrl+Shift+V, Shift+Insert | paste |
| drag | select text |
| mouse wheel | scroll the tmux history, or send arrow keys in full-screen programs; scrolling back to the bottom leaves the history view |

History: 5000 lines per pane.

### Same session over SSH

```
tmux -S /run/rpanion-terminal/tmux.sock attach
```

### Limits

| Limit | Value |
|---|---|
| Browsers connected at once | 10 |
| Tabs | 8 |
| Tab name | 32 characters |
| Lost connection detected after | about 10 s; the browser is detached, the session keeps running |
| Login | the terminal needs Web UI login; refused with `DISABLE_AUTH=1` and in development mode with `npm run dev` |
| Login expiry | a login is valid for 1 h; an open terminal is then disconnected with "Login expired"; log in again |

Logging out closes only the terminal connections opened with that login; other browsers of the same user stay connected. Deleting a Web UI user closes all terminal connections of that user. The session keeps running in all cases.

## Session logs

The output of every browser terminal pane is written to a file. SSH sessions outside tmux are not logged.

| Item | Value |
|---|---|
| Directory | `/etc/rpanion-server/logs/terminal/` |
| File name | `<YYYY-MM-DD>_<HH-MM-SS>_<tmux pid>_p<pane number>.log`, one file per pane |
| Content | raw terminal output, escape sequences included |
| Sync to card | every 5 s when data was written |
| File size | 20 MB; the next file gets the suffix `-2`, `-3`, ... |
| Free space | below 2 GiB on the card, logging pauses and the oldest logs not in use are deleted; `RPANION_TERMINAL_LOG_MIN_FREE` sets the limit in bytes |
| Default | on |

Page **Logs & Media** → **Terminal**:

- Disable / Enable: switches logging off and on; off is stored as the file `logs/terminal/.disabled`;
- Clear inactive logs: deletes logs of panes that no longer run;
- click a file name: download with escape sequences removed.

Logs are available only after login.

## Out of memory

Programs of user `pi` in `user-1000.slice`, from this terminal and SSH sessions, have no memory limit and can use all RAM. The settings below keep the flight-critical services running when memory runs out.

| Setting | Unit | Effect |
|---|---|---|
| `OOMScoreAdjust=-900` | `rpanion-server.service` and its children mavlink-router and video | the kernel OOM killer does not choose them |
| `MemoryLow=512M` | `rpanion-server.service` and `system.slice` | memory of Rpanion-server stays in RAM while the kernel reclaims memory before the kill |
| `MemorySwapMax=0` | `user-1000.slice` | programs of `pi` do not use swap; a leak reaches the OOM killer instead of first filling zram |
| `OOMPolicy=continue` | `rpanion-terminal.service` | the session keeps running after a kill |

What happens when memory runs out:

1. The kernel reclaims cache from all processes; the whole system can be slow for some seconds.
2. The OOM killer stops the process with the highest score, normally the one using the most memory.
3. The kill is counted on the Terminal page as "Killed when out of memory" and sent to the ground station as STATUSTEXT `Companion OOM: process killed` with severity WARNING.

A leak spread over many small processes is handled one process at a time.

CPU is not limited. The video process of Rpanion-server runs with `nice -n 10`, so mavlink-router is served first.

### Memory cgroup controller

`MemorySwapMax`, `MemoryLow` and the "Killed when out of memory" counter need the kernel memory cgroup controller. Jetson and plain Debian enable it by default. The Raspberry Pi firmware passes `cgroup_disable=memory`; `deploy/configure_system.sh` appends `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`; a reboot is required. `RPANION_SKIP_CMDLINE=1` skips the edit. Without it the page shows "Killed when out of memory: unavailable". Whether Jetson memory allocated through nvmap/CUDA is counted is not verified.

## Recommendations for programs run from the terminal

- Add a watchdog on the flight controller, for example a Lua script that checks a heartbeat of `main.py`. The `GUID_TIMEOUT` parameter does not cover position targets.
- Log to a file as well: terminal logs are deleted oldest first when free space drops below 2 GiB and can be switched off.
- Handle SIGHUP like SIGTERM. Stop session sends SIGTERM to all processes of the session, including `&`, `nohup` and `setsid` ones, and waits up to 13 s for them to exit before the rest is killed; use that time to clean up.

## Troubleshooting

| Message / symptom | Cause, fix |
|---|---|
| `Terminal requires authentication to be enabled` | `DISABLE_AUTH=1` or development mode |
| `At most 10 terminal clients at once` | close other terminal pages |
| `rpanion-terminal.service is not installed` | run `deploy/configure_system.sh`; the .deb installs only the sudoers rules and the helper |
| `Terminal is not available: ...` | `node-pty` native module missing; `npm install` needs `g++`, `make`, `python3` |
| `Login expired` | log in again |
| New client cannot connect after `apt` upgraded tmux | Stop session, then Start session |
| "Memory: unavailable" | memory cgroup controller off, see above |

## Installation details

- `deploy/configure_system.sh`, used for the disk images, installs the terminal files and units: `/etc/systemd/system/rpanion-terminal.service`, `/usr/local/lib/rpanion-terminal/` with `tmux.conf`, `stop.sh`, `log-pane.py` and `log.conf`, the memory drop-ins for `rpanion-server.service`, `system.slice` and `user-1000.slice`, and `loginctl enable-linger` for user 1000. The .deb package installs the sudoers rules and the helper only.
- Sudoers lets user `rpanion` run `systemctl start rpanion-terminal`, `systemctl stop --no-block rpanion-terminal` and `tmux -N -S /run/rpanion-terminal/tmux.sock *` as user 1000. The tab and pane lists are polled every 3 s per browser; those commands have `!log_allowed, !pam_session` in sudoers, so they add nothing to the journal. Other tmux commands to create, close, rename and select tabs are logged as usual.
- Each browser has its own tmux session `web-<id>` in the group `main`, removed when the browser disconnects.
- Session logging: `tmux.conf` sources `/usr/local/lib/rpanion-terminal/log.conf`, installed from `deploy/rpanion-terminal-log.conf`, if it exists; tmux starts `log-pane.py` for each pane through `pipe-pane -o` hooks. The directory belongs to root because tmux runs that file as user 1000.
- The log directory belongs to `rpanion` with the group of user 1000 and mode `2770`; `deploy/configure_system.sh` and the .deb postinst set that.
