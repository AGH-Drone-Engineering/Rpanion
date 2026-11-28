# Development

Rpanion-server is a Node.js server in `server/` on port 3001, with a React frontend built with Vite in `src/`
and Python code in `python/`: the video pipeline `video-server.py` with `pipeline/`, and the libraries `python/lib/rpanion_drone` and `python/lib/rpanion_vision`. Python tests are in `python/tests`, with `drone/` and `vision/` subfolders.

## Setup

1. Run the `deploy/` script for the board, for example `deploy/RasPi3-4-5-deploy.sh`.
2. `deploy/devExtras.sh` downloads a compiled `mavlink-routerd`.
3. `npm install`. It compiles `node-pty`, which needs `build-essential`.

## Running

```
npm run dev
```

Starts the server on port 3001 and the frontend at `http://<device IP>:3000`; code changes restart
the server. Login checks are skipped in this mode, so use it only for development. The terminal is disabled
in this mode.

## Tests and lint

```
npm run testback     # server (mocha, coverage)
npm run testfront    # frontend (vitest)
npm run testpython   # python/tests (unittest)
npm run lint
for t in deploy/tests/*.sh; do bash "$t"; done
```

On a device where the `rpanion-server` service runs, `server/index.test.js` reaches the live service on port 3001
and fails with 401.

## Releasing

1. `npx npm-check-updates -u` to update Node.js libraries.
2. `npm version minor` creates the release commit; add the `CHANGELOG.md` entry and amend it.
3. `git push --tags`.
4. Package, master device and disk image: [releasing.md](releasing.md).
