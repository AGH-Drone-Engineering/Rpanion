#!/usr/bin/env python3
"""Example mission on play.sh SITL: d.fc calls one after another, precision landing with d.track."""
import math
import time

from rpanion_drone import Drone, Land, ReturnToLaunch, Waypoint
from sim_camera import SimCamera, target_pixel

EARTH_R = 6378137.0

# SITL link of play.sh; Drone() without fc_url is the flight controller connected to Rpanion
d = Drone(fc_url="udpin:127.0.0.1:14650")
d._camera = SimCamera()
fc = d.fc
try:
    end = time.monotonic() + 60
    while not (fc.state.connected and fc.pose is not None and fc.gps is not None):
        if time.monotonic() > end:
            raise RuntimeError("no telemetry from SITL, is play.sh running?")
        time.sleep(0.2)

    start, pad = fc.gps, fc.pose
    # degrees per metre north and east of the start
    dlat = math.degrees(1 / EARTH_R)
    dlon = dlat / math.cos(math.radians(start.lat))

    def detect():
        # on the drone: detection on the current camera frame
        return target_pixel(fc.pose, pad.north, pad.east, pad.down)

    print("start: takeoff to 5 m")
    fc.takeoff(5)
    fc.wait_done(timeout=60)
    print("done:  takeoff, %.1f m" % (pad.down - fc.pose.down))

    print("start: move, 5 m square")
    fc.move(forward=5)
    fc.wait_done(timeout=30)
    fc.move(right=5)
    fc.wait_done(timeout=30)
    fc.move(forward=-5)
    fc.wait_done(timeout=30)
    fc.move(right=-5)
    fc.wait_done(timeout=30)
    print("done:  move")

    print("start: goto, 10 m square at 6 m")
    fc.goto(start.lat + 10 * dlat, start.lon, 6)
    fc.wait_done(timeout=60)
    fc.goto(start.lat + 10 * dlat, start.lon + 10 * dlon, 6)
    fc.wait_done(timeout=60)
    fc.goto(start.lat, start.lon + 10 * dlon, 6)
    fc.wait_done(timeout=60)
    fc.goto(start.lat, start.lon, 6)
    fc.wait_done(timeout=60)
    print("done:  goto")

    print("start: goto_from_home, 3 m north, 3 m east, 6 m up")
    fc.goto_from_home(3, 3, 6)
    fc.wait_done(timeout=60)
    print("done:  goto_from_home")

    print("start: land on the pad with track")
    fc.land()
    d.track(detect)
    print("done:  land, %.2f m off the pad" % math.hypot(fc.pose.north - pad.north, fc.pose.east - pad.east))

    print("start: takeoff and mission with RTL")
    fc.takeoff(5)
    fc.wait_done(timeout=60)
    fc.upload_mission([
        Waypoint(start.lat, start.lon + 15 * dlon, 8, hold=2),
        Waypoint(start.lat + 15 * dlat, start.lon + 15 * dlon, 8, hold=2),
        ReturnToLaunch(),
    ])
    fc.start_mission()
    fc.wait_done(timeout=300)
    print("done:  mission with RTL")

    print("start: takeoff and rtl with track")
    fc.takeoff(5)
    fc.wait_done(timeout=60)
    fc.rtl()
    d.track(detect)
    print("done:  rtl, %.2f m off the pad" % math.hypot(fc.pose.north - pad.north, fc.pose.east - pad.east))

    print("start: takeoff and mission with Land")
    fc.takeoff(5)
    fc.wait_done(timeout=60)
    fc.upload_mission([
        Waypoint(start.lat + 10 * dlat, start.lon, 8, hold=2),
        Land(),
    ])
    fc.start_mission()
    fc.wait_done(timeout=300)
    print("done:  mission with Land")
finally:
    d.close()
