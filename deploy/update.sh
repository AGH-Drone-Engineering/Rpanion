#!/bin/bash
# Usage: deploy/update.sh [--no-upgrade] [--venv] [--no-check]   (as the owner of the checkout; uses sudo)
# Updates the system packages and the Rpanion-server checkout, reinstalls the service and checks the system:
#   1. apt-get update and apt-get full-upgrade; --no-upgrade skips full-upgrade
#   2. git pull --ff-only of the checked-out branch
#   3. npm ci and npm run build
#   4. python/setup-venv.sh, only with --venv: recreates python/.venv with the current pymavlink
#   5. deploy/install_from_source.sh: missing apt packages, service files, service restart
#   6. deploy/check_system.sh; --no-check skips it
# The configuration in /etc/rpanion-server is kept. Exit code: 1 when a step or a check fails.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "update: $*" >&2; exit 1; }
step() { echo; echo "== $*"; }
usage() { sed -n '2,10s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

UPGRADE=1
VENV=0
CHECK=1
for a in "$@"; do
    case "$a" in
        --no-upgrade) UPGRADE=0 ;;
        --venv) VENV=1 ;;
        --no-check) CHECK=0 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

[ "$(id -u)" -ne 0 ] || die "run as the owner of $REPO, not as root"
cd "$REPO"
# Checked before apt: git pull refuses local changes
git diff --quiet HEAD -- || die "uncommitted changes in $REPO: commit or stash them first"
version() { node -p "require('./package.json').version" 2>/dev/null || echo unknown; }
OLD="$(version) $(git rev-parse --short HEAD)"

step "System packages"
sudo apt-get update
if [ "$UPGRADE" -eq 1 ]; then
    sudo apt-get full-upgrade -y
fi

step "Rpanion-server checkout"
git pull --ff-only

step "Node modules and web UI"
npm ci
npm run build

if [ "$VENV" -eq 1 ]; then
    step "Python venv"
    python/setup-venv.sh
fi

step "Service"
deploy/install_from_source.sh
# The restarted service answers HTTP about 1 s later
for _ in $(seq 1 60); do
    curl -sf -o /dev/null http://127.0.0.1/ && break
    sleep 1
done

NEW="$(version) $(git rev-parse --short HEAD)"
echo
echo "Rpanion-server $OLD -> $NEW"
if [ -e /var/run/reboot-required ]; then
    echo "Reboot required by the updated packages: sudo reboot"
fi

if [ "$CHECK" -eq 1 ]; then
    step "System check"
    deploy/check_system.sh
fi
