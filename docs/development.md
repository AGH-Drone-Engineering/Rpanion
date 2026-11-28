# Development

Rpanion-server is a Node.js server (`server/`, port 3001) with a React frontend (`src/`, Vite) and a Python
video pipeline (`python/`, `packages/`).

## Setup

1. Run the `deploy/` script for the board (e.g. `deploy/RasPi3-4-5-deploy.sh`).
2. `deploy/devExtras.sh` downloads a compiled `mavlink-routerd`.
3. `npm install` (compiles `node-pty`; needs `build-essential`).

## Running

```
npm run dev
```

Starts the server on port 3001 and the frontend on port 3000 (`http://<device IP>:3000`); code changes restart
the server. Login checks are skipped in this mode, so use it only for development. The terminal is disabled
in this mode because it needs the login.

## Tests and lint

```
npm run testback     # server (mocha, coverage)
npm run testfront    # frontend (vitest)
npm run testpython   # python/ and packages/ (unittest)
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
