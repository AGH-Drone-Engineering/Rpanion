#!/bin/bash
# Runs one SITL with fresh parameters.
#   ./play.sh --ardu | --px4   start
#   ./play.sh stop             stop
# Script link: udpin:127.0.0.1:14650. Ground station: TCP <ip>:5793.
cd "$(dirname "$0")"
D=$PWD
RUN=$D/run

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

stop() {
    for p in ardu px4 gcs; do
        alive $RUN/$p.pid && kill "$(cat $RUN/$p.pid)" && echo "stopped $p"
        rm -f $RUN/$p.pid
    done
}

case $1 in
    --ardu) AP=ardu ;;
    --px4) AP=px4 ;;
    stop) stop; exit 0 ;;
    *) echo "usage: $0 --ardu | --px4 | stop"; exit 1 ;;
esac

for p in ardu px4; do
    alive $RUN/$p.pid && { echo "$p is running, run $0 stop first"; exit 1; }
done

if [ $AP = ardu ]; then
    BIN=$D/ardupilot/build/sitl/bin/arducopter
    [ -x $BIN ] || { echo "ArduCopter not built, run ./setup.sh --ardu"; exit 1; }
    rm -rf $RUN/ardu && mkdir -p $RUN/ardu && cd $RUN/ardu
    # Instance 3 moves the TCP ports by 30: SERIAL1 5792, SERIAL2 5793 for the ground station.
    # SERIAL0 is the script link, sent to 14650.
    # SITL exits when its parent exits, so a subshell waits for it.
    (
        nice -n 10 $BIN --model + --speedup 1 -I 3 --wipe \
            --defaults $D/ardupilot/Tools/autotest/default_params/copter.parm,$D/copter.parm \
            --home -35.363261,149.165230,584,353 --serial0 udpclient:127.0.0.1:14650 \
            < /dev/null > $RUN/ardu.log 2>&1 &
        echo $! > $RUN/ardu.pid
        wait
    ) > /dev/null 2>&1 &
else
    B=$D/px4/build/px4_sitl_default
    [ -x $B/bin/px4 ] || { echo "PX4 not built, run ./setup.sh --px4"; exit 1; }
    # px4 links etc in the working dir to the -d copy
    rm -rf $RUN/px4 $RUN/px4-etc && mkdir -p $RUN/px4
    cp -r $B/etc $RUN/px4-etc
    # Stock ports collide with Rpanion's router (GCS 14550) and MAVROS (14543).
    # GCS link: local 18673, remote 14653 (gcs_tcp.py). Script link: remote 14650.
    M=$RUN/px4-etc/init.d-posix/px4-rc.mavlink
    sed -i -e 's/^udp_gcs_port_local=.*/udp_gcs_port_local=18673/' \
        -e 's/^\(mavlink start -x -u \$udp_gcs_port_local -r 4000000 -f\)/\1 -o 14653/' \
        -e 's/^udp_offboard_port_remote=.*/udp_offboard_port_remote=14650/' $M
    grep -q -- '-f -o 14653' $M && grep -q '^udp_gcs_port_local=18673$' $M \
        && grep -q '^udp_offboard_port_remote=14650$' $M || { echo "port patch failed"; exit 1; }
    # Facade requirements (COM_OBL_RC_ACT to VTE_EN), then a shorter RTL
    export PX4_SIM_MODEL=sihsim_quadx PX4_SIMULATOR=sihsim \
        PX4_PARAM_COM_OBL_RC_ACT=5 PX4_PARAM_RTL_PLD_MD=0 PX4_PARAM_PLD_SRCH_TOUT=0 \
        PX4_PARAM_RTL_LAND_DELAY=0 PX4_PARAM_COM_DISARM_LAND=2 PX4_PARAM_NAV_ACC_RAD=2 \
        PX4_PARAM_VTE_EN=0 PX4_PARAM_RTL_RETURN_ALT=15 PX4_PARAM_RTL_DESCEND_ALT=10
    cd $RUN/px4
    setsid nice -n 10 $B/bin/px4 -i 3 -d $RUN/px4-etc -s etc/init.d-posix/rcS -w $RUN/px4 \
        < /dev/null > $RUN/px4.log 2>&1 &
    echo $! > $RUN/px4.pid
    setsid python3 $D/gcs_tcp.py < /dev/null > $RUN/gcs.log 2>&1 &
    echo $! > $RUN/gcs.pid
fi

sleep 2
alive $RUN/$AP.pid || { echo "$AP exited, see $RUN/$AP.log"; exit 1; }
echo "$AP SITL running"
echo "  ground station: TCP $(hostname -I | awk '{print $1}'):5793"
echo "  script:         python3 $D/mission.py"
echo "  stop:           $0 stop"
