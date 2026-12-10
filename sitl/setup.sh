#!/bin/bash
# Builds ArduCopter and/or PX4 SITL in this folder.
#   ./setup.sh           both
#   ./setup.sh --ardu    ArduCopter 4.6.3
#   ./setup.sh --px4     PX4 v1.18.0
set -e
cd "$(dirname "$0")"
D=$PWD
ARDU_TAG=Copter-4.6.3
PX4_TAG=v1.18.0

ARDU=0 PX4=0
[ $# -eq 0 ] && ARDU=1 PX4=1
for a in "$@"; do
    case $a in
        --ardu) ARDU=1 ;;
        --px4) PX4=1 ;;
        *) echo "usage: $0 [--ardu] [--px4]"; exit 1 ;;
    esac
done

MISSING=$(for p in git build-essential python3-venv; do
    dpkg -s $p >/dev/null 2>&1 || echo $p; done)
if [ -n "$MISSING" ]; then
    sudo apt-get update
    sudo apt-get install -y $MISSING
fi

# Build tools for both: empy 3 for the code generators; ArduPilot dronecangen imports pkg_resources, removed in setuptools 81
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install -q empy==3.3.4 future pexpect pyserial jinja2 jsonschema kconfiglib \
    packaging pyros-genmsg pyyaml numpy lxml "setuptools<81" cmake ninja
export PATH=$D/.venv/bin:$PATH VIRTUAL_ENV=$D/.venv

clone() {
    [ -d "$2/.git" ] && return
    git clone --depth 1 --branch "$3" --recurse-submodules --shallow-submodules -j3 "$1" "$2"
}

if [ $ARDU = 1 ]; then
    clone https://github.com/ArduPilot/ardupilot ardupilot $ARDU_TAG
    (cd ardupilot && ./waf configure --board sitl && nice -n 10 ./waf -j3 copter)
    echo "ArduCopter built: $D/ardupilot/build/sitl/bin/arducopter"
fi

if [ $PX4 = 1 ]; then
    clone https://github.com/PX4/PX4-Autopilot px4 $PX4_TAG
    (cd px4 && nice -n 10 make -j3 px4_sitl_default)
    echo "PX4 built: $D/px4/build/px4_sitl_default/bin/px4"
fi
