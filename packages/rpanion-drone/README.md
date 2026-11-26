# Drone facade

`rpanion_drone` is a Python package for scripts that run on the drone. `d.fc` talks to the autopilot through the Rpanion MAVLink router (pymavlink). `d.camera` reads frames from the onboard vision buffer (see [video.md](../../docs/video.md)).

```python
from rpanion_drone import Drone, FlightMode

with Drone() as d:
    d.fc.set_mode(FlightMode.EXTERNAL)
    d.fc.arm()
    d.fc.takeoff(5)
    frame = d.camera.read(timeout=1.0)
    pose = d.fc.pose_at(frame.stamp)
    d.fc.move(forward=2, right=0, up=0)
    d.fc.land()
```

Contents:

1. [Running scripts](#running-scripts)
2. [Connection and exclusivity](#connection-and-exclusivity)
3. [API](#api)
4. [Autopilot setup](#autopilot-setup)
5. [When the script dies](#when-the-script-dies)
6. [Missions](#missions)
7. [Security](#security)
8. [Working from a repository checkout](#working-from-a-repository-checkout)

## Running scripts

Nothing is installed on the drone. The `.deb` adds `.pth` files for `packages/rpanion-drone/src` and `packages/rpanion-vision/src` under `/usr/share/rpanion-server/app`, so `python3 script.py` imports `rpanion_drone` in any directory. Dependencies (`python3-numpy`, `python3-opencv`, `python3-yaml`, pymavlink) come from apt and the `.deb`; `cv2` is imported only when `Frame.bgr()`, `Frame.gray()` or `d.landing_target_pixel()` is called.

## Connection and exclusivity

- `d.fc` connects to the router output `facade` (`udpout:127.0.0.1:14542`, Server mode, always on) as system 1, component 192, and sends a 1 Hz heartbeat (`MAV_TYPE_ONBOARD_CONTROLLER`). The Flight Controller page shows "Drone facade: Connected (1/192)" while it is heard. Port 14542 cannot be used for a user UDP output or input.
- One process at a time can use `d.fc`. The lock is `flock` on `/run/lock/rpanion-drone-fc.lock`, taken at the first use of `d.fc`. A second process gets `FcError` with the PID of the holder.
- `d.camera` has no such limit: any number of processes can read frames.
- `d.fc` and `d.camera` open on first access. `Drone.close()` and leaving the `with` block release resources only.
- The autopilot is found from a heartbeat of component 1 with `autopilot != INVALID`. Only multicopters are accepted; other vehicle types give `FcError` on commands. Commands target the system and component of that heartbeat.
- Test arguments: `Drone(fc_url=..., fc_lock_path=...)`.

## API

### Types

- `Pose(stamp, north, east, down, roll, pitch, yaw)`: local NED in metres, angles in radians, yaw clockwise from north.
- `GeoPoint(lat, lon, alt_msl, alt_rel)`; `alt_rel` is above home.
- `Stamp(mono_ns)`: monotonic clock of the Pi.
- `FcState(connected, armed, mode, battery)`; `Battery(voltage, percentage)` with percentage 0..1; `mode` is `None` before the first autopilot heartbeat.
- `FlightMode`: `EXTERNAL` (ArduCopter GUIDED, 4), `AUTO` (3), `LOITER` (5), `RTL` (6), `LAND` (9); other modes are `OTHER(<number>)`.
- Errors: `FcError`, `ControlLost` (subclass of `FcError`), `CameraError`, `CalibrationError`.

### Reading (`d.fc`)

| Member | Meaning |
|---|---|
| `state` | `FcState`; `connected` means an autopilot heartbeat in the last 2 s |
| `pose` | latest `Pose` or `None` |
| `gps` | latest `GeoPoint` or `None` |
| `pose_at(stamp)` | pose at a frame capture time (a `Stamp` or monotonic ns), or `None` outside the last 5 s of telemetry |
| `mission_progress` | index of the current item in the uploaded list, `None` before `MISSION_CURRENT` |
| `control_lost` | `True` after someone else changed the flight mode |

`pose_at` interpolates `LOCAL_POSITION_NED` linearly and `ATTITUDE` spherically. The autopilot `time_boot_ms` is converted to the Pi monotonic clock; an autopilot restart clears the history.

### Modes and arming

`set_mode(FlightMode.X)` (returns when a heartbeat shows the mode), `arm()`, `disarm()`, `land()`, `rtl()`, `start_mission()` (`MAV_CMD_MISSION_START`, ArduCopter switches to AUTO), `precision_loiter(on)` (`MAV_CMD_DO_AUX_FUNCTION`, function 39; ArduCopter applies it in LOITER only, not in AUTO).

Commands wait for `COMMAND_ACK` matched by command. `IN_PROGRESS` extends the wait, any rejection raises `FcError`, and a timeout is retried 3 times at 1 s.

### Motion

These require `EXTERNAL` and raise `FcError` in another mode:

- `takeoff(alt)`: metres above home.
- `goto_local(north, east, down, yaw=None)`: `SET_POSITION_TARGET_LOCAL_NED` in `MAV_FRAME_LOCAL_NED`; `yaw` is absolute, `None` keeps the current heading.
- `move(forward=0, right=0, up=0, yaw=None)`: `MAV_FRAME_BODY_OFFSET_NED`; `yaw` turns relative to the current heading, `None` means no turn. `move(up=2)` climbs 2 m, `move(yaw=math.pi / 2)` turns 90° clockwise in place.

Yaw is always sent so ArduPilot does not turn the drone towards the target.

If the flight mode is changed by someone else (RC, Mission Planner), the next motion command raises `ControlLost`. Reading, `landing_target`, `land`, `rtl` and mode changes keep working; a `set_mode` call of the script clears the state.

### Sensors

`d.landing_target_pixel(u, v, distance=None)` sends `LANDING_TARGET` for the target centre at pixel `(u, v)` of the buffer image (`d.camera.read()` frames; x right, y down). `d.fc.landing_target(angle_x, angle_y, distance=None)` takes angles from another source. Both use `MAV_FRAME_BODY_FRD` (radians, metres), are measurements and work in any mode, and return the distance source.

- `landing_target_pixel` needs a calibration file (`Drone(calibration=...)`) that fits the buffer: otherwise `CalibrationError`, and `CameraError` before the camera info is available. There is no fallback to the image centre or a field of view. The top of the buffer image must point to the nose (set the rotation on the Video page).
- Angles are image angles of a downward camera with the top of the image towards the nose, not rotations about the FRD axes. ArduPilot takes the direction to the target as `(-tan(angle_y), tan(angle_x), 1)` in body FRD: `angle_x > 0` is right of the drone, `angle_y < 0` is ahead of it.
- Do not correct for `PLND_YAW_ALIGN` or `PLND_CAM_POS_*` in the script; ArduPilot applies them. `PLND_LAG` covers the camera latency.

| Distance source | Condition | Sent | Returns |
|---|---|---|---|
| given | `distance` is not `None` | `distance` | `"given"` |
| rangefinder | downward `DISTANCE_SENSOR` (`MAV_SENSOR_ROTATION_PITCH_270`), last message < 0.5 s old, readings between min and max distance for the last 0.5 s | 0 (ArduPilot uses its rangefinder) | `"rangefinder"` |
| altitude | otherwise | line-of-sight distance from `GLOBAL_POSITION_INT.relative_alt` and `ATTITUDE` | `"altitude"` |

- The altitude source assumes the target at home elevation. On a roof or a slope pass `distance`. It raises `FcError` when altitude or attitude is older than 1 s, or when the target is not below the drone.
- The facade sends distance 0 only for `"rangefinder"`.

### Missions

`upload_mission([...])` with `Takeoff(alt)`, `Waypoint(lat, lon, alt, hold=0)`, `LoiterTime(seconds, lat, lon, alt)`, `Land(lat, lon)` and `ReturnToLaunch()`. Positions use `MAV_FRAME_GLOBAL_RELATIVE_ALT_INT`. The facade inserts a home placeholder at sequence 0, so user items start at 1; `mission_progress` accounts for it.

### Camera (`d.camera`)

`read(timeout)` returns the newest unread frame or `None`; `connected`; `info` (`CameraInfo`: source, capture and buffer modes, stream, rotation, calibration); `start_recording()`, `stop_recording()`. Frames: see `packages/rpanion-vision/README.md`. A calibration file passed as `Drone(calibration="file.yaml")` is loaded with `calibration.py` (needs `python3-yaml`).

## Autopilot setup

Rpanion and the facade do not change autopilot parameters and do not send `REQUEST_DATA_STREAM` or `SET_MESSAGE_INTERVAL`. The user configures:

- Stream rates: `SRn_*` up to ArduCopter 4.6 (`n` is the serial port: `SR0_*` on USB, `SR1_*` on TELEM1), `MAVn_*` from 4.7 (`n` counts the MAVLink ports from 1 in serial port order: `MAV1_*` on USB). A firmware update to 4.7 converts the stored values; `SRn_*` lines in a parameter file are skipped by 4.7 without a warning. Without them `pose_at`, the Flight Controller page status and photo geotags have no data. `LOCAL_POSITION_NED`, `ATTITUDE`, `GLOBAL_POSITION_INT`, `SYS_STATUS`, `MISSION_CURRENT` and `DISTANCE_SENSOR` (`MAVn_EXTRA3` / `SRn_EXTRA3`, rangefinder) are used.
- Mission Planner and QGroundControl connected through the router also request streams and override these rates while they are connected.
- `PLND_*` for precision landing (`landing_target`, `precision_loiter`).
- `GUID_TIMEOUT` and `FS_*` (see below).

The facade does not check parameters.

## When the script dies

The facade does nothing on exit, exception or signal. After the script dies the drone continues to the last position target and hovers in GUIDED until the RC pilot or the GCS takes over.

- `GUID_TIMEOUT` applies only to velocity control; the facade sends position targets.
- `FS_GCS_*` reacts only to the GCS heartbeat (system 255); the facade heartbeat does not count.

## Missions

The last uploaded mission wins, including uploads from Mission Planner.

## Security

Anyone on the drone's Wi-Fi can already command it over MAVLink through the router. The facade adds no access control; change the default passwords (see the README).

## Working from a repository checkout

From the repository root:

```bash
export PYTHONPATH=packages/rpanion-drone/src:packages/rpanion-vision/src
python3 script.py
```

Tests: `npm run testpython` (`unittest`, a fake autopilot over UDP on localhost). `pyproject.toml` in each package is for `pip install -e` on a PC with SITL.
