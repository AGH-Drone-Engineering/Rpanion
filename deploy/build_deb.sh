#!/bin/bash
# Usage: deploy/build_deb.sh [output-dir]   (normal user, default output-dir <repo>/dist)
# Builds the rpanion-server .deb from a clean clone of the committed HEAD, like .github/workflows/package.yml.
#   MAVLINK_ROUTERD=<path>  use a local mavlink-routerd binary instead of the v4 download
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/.." && pwd)"
MAVLINK_ROUTER_VERSION=4
MAVLINK_ROUTER_URL="https://github.com/mavlink-router/mavlink-router/releases/download/v$MAVLINK_ROUTER_VERSION"

die() { echo "build_deb: $*" >&2; exit 1; }
log() { echo "[$(date +%H:%M:%S)] $*"; }
usage() {
    sed -n '2,4p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    exit "${1:-2}"
}

case "${1:-}" in
    -h|--help) usage 0 ;;
    -*) echo "unknown option $1" >&2; usage ;;
esac
[ $# -le 1 ] || usage
OUT_ARG=${1:-$REPO/dist}
START_DIR=$PWD

[ "$(id -u)" -ne 0 ] || die "run as a normal user, not root"
command -v jq >/dev/null || die "install jq: sudo apt install jq"
for c in git node npm dpkg; do
    command -v "$c" >/dev/null || die "$c missing"
done
if [ -n "${MAVLINK_ROUTERD:-}" ]; then
    [ -f "$MAVLINK_ROUTERD" ] || die "MAVLINK_ROUTERD: $MAVLINK_ROUTERD not found"
else
    command -v curl >/dev/null || die "curl missing"
fi
ARCH=$(dpkg --print-architecture)
case "$ARCH" in
    arm64) ROUTER_ARCH=aarch64 ;;
    amd64) ROUTER_ARCH=x86_64 ;;
    *) [ -n "${MAVLINK_ROUTERD:-}" ] || die "no mavlink-routerd download for $ARCH; set MAVLINK_ROUTERD" ;;
esac

git -C "$REPO" rev-parse --verify -q HEAD >/dev/null || die "$REPO is not a git checkout"
COMMIT=$(git -C "$REPO" rev-parse HEAD)
if [ -n "$(git -C "$REPO" status --porcelain)" ]; then
    echo "build_deb: note: uncommitted changes are not packaged; building $(git -C "$REPO" rev-parse --short HEAD)"
fi
mkdir -p "$OUT_ARG"
OUT=$(realpath -e -- "$OUT_ARG")

WORK=$(mktemp -d "${TMPDIR:-/var/tmp}/rpanion-deb.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
SRC="$WORK/src"

log "clone $COMMIT"
git clone -q --no-hardlinks "$REPO" "$SRC"
git -C "$SRC" checkout -q --detach "$COMMIT"
cd "$SRC"

log "npm ci"
npm ci --no-audit --no-fund

jq --arg arch "$ARCH" '.node_deb.architecture = $arch' package.json > package.json.tmp
mv package.json.tmp package.json

APP_DIR=additional/usr/share/rpanion-server/app
mkdir -p "$APP_DIR"
if [ -n "${MAVLINK_ROUTERD:-}" ]; then
    log "mavlink-routerd from $MAVLINK_ROUTERD"
    cp -- "$MAVLINK_ROUTERD" "$APP_DIR/mavlink-routerd"
else
    log "download mavlink-routerd v$MAVLINK_ROUTER_VERSION $ROUTER_ARCH"
    curl -fsSL -o "$APP_DIR/mavlink-routerd" "$MAVLINK_ROUTER_URL/mavlink-routerd-glibc-$ROUTER_ARCH"
fi
chmod 755 "$APP_DIR/mavlink-routerd"

log "vite build"
npm run build

NODE_DEB_VERSION=$(node -p "require('./package.json').devDependencies['node-deb']")
log "node-deb $NODE_DEB_VERSION"
npm install --prefix "$WORK/tools" --no-save --no-audit --no-fund "node-deb@$NODE_DEB_VERSION"

npm prune --omit=dev --no-audit --no-fund
# node-gyp leaves native addons 0755; lintian requires 0644 for shared libraries
find node_modules -name '*.node' -type f -exec chmod 0644 {} +

log "npm run package"
PATH="$WORK/tools/node_modules/.bin:$PATH" npm run package

shopt -s nullglob
DEBS=(rpanion-server_*.deb)
[ "${#DEBS[@]}" -eq 1 ] || die "expected one rpanion-server_*.deb, found ${#DEBS[@]}"
cp -- "${DEBS[0]}" "$OUT/"
DEB="$OUT/${DEBS[0]}"
case "$DEB" in
    "$START_DIR"/*) DEB="./${DEB#"$START_DIR"/}" ;;
esac
log "built $DEB"
echo "Install: sudo apt install -o Dpkg::Options::=--force-confold $DEB"
