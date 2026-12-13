# SITL

ArduCopter 4.6.3 and PX4 v1.18.0 simulated on the Pi, for running facade scripts without a flight controller. Files: [`sitl/`](../sitl/); commands run in `sitl/`.

## Setup

```sh
cd sitl
./setup.sh          # both
./setup.sh --ardu   # ArduCopter only
./setup.sh --px4    # PX4 only
```

Clones and builds the autopilots into `sitl/ardupilot/` and `sitl/px4/`. Both take about 20 minutes on a CM5 and use about 4 GB.

## Run

```sh
./play.sh --ardu    # or --px4
python3 mission.py
./play.sh stop
```

`play.sh` starts the simulator with the parameters the facade needs, set fresh on every start. One autopilot runs at a time. Nothing starts at boot.

Ground station: TCP `<pi-ip>:5793`, for example in Mission Planner or QGroundControl.

## Scripts

A script connects to SITL with:

```python
d = Drone(fc_url="udpin:127.0.0.1:14650")
```

`Drone()` without `fc_url` connects to the flight controller through Rpanion. The rest of the script is the same.

`mission.py` runs takeoff, move, goto, goto_from_home, land and RTL with `d.track`, and two missions. It prints the start and end of each part. `sim_camera.py` replaces the camera: it computes the landing pad pixel from the drone pose.

## Remove

```sh
rm -rf .venv ardupilot px4 run
```
