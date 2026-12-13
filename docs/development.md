# Development

Rpanion-server is a Node.js server in `server/` on ports 80 and 3001, with a React frontend built with Vite in `src/`
and Python code in `python/`: the video pipeline `video-server.py` with `pipeline/`, and the libraries `python/lib/rpanion_drone` and `python/lib/rpanion_vision`. Python tests are in `python/tests`, with `drone/` and `vision/` subfolders.

## Setup

See [installing.md](installing.md#source-checkout). `npm ci` compiles `node-pty`, which needs `build-essential`.

## Service

The `rpanion-server` service runs `server/index.js` of the checkout it was installed from with
`deploy/install_from_source.sh`, as the `rpanion` user. On the disk image this is `/home/pi/Rpanion-server`.

| Change in | Then |
| --- | --- |
| `server/`, `python/` | `sudo systemctl restart rpanion-server` |
| `src/` | `npm run build`, then restart |
| `package.json` dependencies | `npm ci && npm run build`, then restart |
| `server/rpanion-sudoers`, `server/rpanion-system.sh`, `node_deb.dependencies` | `deploy/install_from_source.sh` |

The checked-out branch is the running code: switching branches changes the service at its next restart.
Update: `git pull`, then as for the changed files above.

## Running for development

```
npm run dev
```

Starts the server on port 3001 and the frontend at `http://<device IP>:3000`; code changes restart
the server. Login checks are skipped in this mode, so use it only for development. The terminal is disabled
in this mode.

## Tests and lint

```
npm run testback     # server and ground-station/server (mocha, coverage)
npm run testfront    # frontend and ground-station/src (vitest)
npm run testpython   # python/tests and ground-station/tests (unittest)
npm run lint
for t in deploy/tests/*.sh ground-station/tests/*.sh; do bash "$t"; done
```

On a device where the `rpanion-server` service runs, `server/index.test.js` reaches the live service on port 3001
and fails with 401.

## Ground station

```
npm run dev:gs
```

Starts the GS server on port 3002 and the GS frontend at `http://<device IP>:3000`. Settings are in `ground-station/dev-config/`, created on the first run. Login checks are skipped. Radio, key and link changes run the installed `/usr/local/sbin/rpanion-gs-system` through sudo, so they work only on a device with the GS installed.

The app in `ground-station/` imports these Rpanion files; a change to them also changes the GS. Each code file carries the header comment `Imported by ground-station/`.

| Area | Files |
| --- | --- |
| Server | `server/auth.js`, `server/routes/network.js`, `server/networkManager.js`, `server/networkClients.js`, `server/wfbLink.js`, `server/wfbStats.js`, `server/wfbCards.js`, `server/apiResponses.js` |
| UI | `src/login.jsx`, `src/networkconfig.jsx`, `src/components/shell/AppShell.jsx`, `src/components/DeviceName.jsx`, `src/components/ui/Section.jsx`, `src/components/ui/StatusDot.jsx`, `src/components/wfb/wfbModel.js`, `src/terminalKeys.js`, `src/css/theme.css` |
| Deploy | `deploy/install_wfb.sh`, `deploy/configure_wifi.sh`, `deploy/wifi_access_point.sh`, `deploy/configure_ethernet.sh`, `deploy/rpanion-wifi-watchdog.sh` |
| Config | `config/user.json`, copied by `install.sh` as the first users file |

## Releasing

1. `npx npm-check-updates -u` to update Node.js libraries.
2. `npm version minor` creates the release commit; add the `CHANGELOG.md` entry and amend it.
3. `git push --tags`.
4. Package, master device and disk image: [releasing.md](releasing.md).
