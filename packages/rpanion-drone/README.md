# rpanion_drone

Python API for scripts on the drone. `d.fc`: ArduCopter over MAVLink. `d.camera`: frames from the onboard vision buffer ([video.md](../../docs/video.md)).

```python
from rpanion_drone import Drone, FlightMode

with Drone(calibration="cam.yaml") as d:
    d.fc.set_mode(FlightMode.EXTERNAL)
    d.fc.arm()
    d.fc.takeoff(5)
    d.fc.move(forward=2)
    d.fc.land()
    while d.fc.state.armed:
        frame = d.camera.read(timeout=0.2)
        hit = detect(frame)                    # (u, v) or None, user code
        if hit:
            d.landing_target_pixel(*hit)
```

## Before you start

- **Running:** `python3 script.py` in any directory on the drone.
- **Units:** metres and radians. Local frame NED (north, east, down) from the EKF origin; yaw clockwise from north. Missions: degrees and metres above home.
- **One `d.fc` per drone:** the first process that uses `d.fc` holds the lock; another one gets `FcError` with its PID. `d.camera` has no limit.
- **Autopilot parameters** are set by the user; the facade never sets them and never requests streams:

  | Stream (`MAVn_*` from 4.7, USB = `MAV1`; `SRn_*` up to 4.6, USB = `SR0`) | Messages | Needed for |
  |---|---|---|
  | `POSITION` | `LOCAL_POSITION_NED`, `GLOBAL_POSITION_INT` | `pose`, `gps`, `pose_at`, landing target |
  | `EXTRA1` | `ATTITUDE` | `pose`, `pose_at`, landing target |
  | `EXT_STAT` | `SYS_STATUS`, `MISSION_CURRENT` | battery, `mission_progress` |
  | `EXTRA3` | `DISTANCE_SENSOR` | rangefinder as landing target distance |

  10 Hz is enough. 4.7 skips `SRn_*` lines in a parameter file without a warning (a firmware update converts stored values). Mission Planner or QGroundControl connected through the router override the rates while connected. Precision landing needs `PLND_*`.
- **Someone else changes the mode** (RC, GCS) after the script took control (its first `set_mode` or motion command): motion commands raise `ControlLost` until the script calls `set_mode`. The connection stays; reading, `landing_target`, `land`, `rtl` keep working. A script may wait for the pilot to switch to GUIDED (`d.fc.state.mode == FlightMode.EXTERNAL`) and then command motion.
- **Script dies:** the facade does nothing. The drone flies to the last target and hovers in GUIDED until the pilot or GCS takes over. `GUID_TIMEOUT` does not apply (position targets); `FS_GCS_*` reacts only to a GCS heartbeat (system 255).
- **Security:** no access control; anyone on the drone's network can already send MAVLink through the router.

## Drone

| Member | Description |
|---|---|
| `Drone(calibration=None, *, fc_url, fc_lock_path, vision_path, vision_ctl_path)` | `calibration`: camera calibration file (OpenCV or ROS `camera_info` YAML). Other arguments are for tests. Context manager. |
| `d.fc` → `FlightController` | opened on first access (takes the lock) |
| `d.camera` → `Camera` | opened on first access |
| `d.landing_target_pixel(u, v, distance=None)` → `str` | see [Precision landing](#precision-landing) |
| `d.close()` | releases resources; does not change the flight |

## d.fc: state

| Member | Type | Description |
|---|---|---|
| `state` | `FcState` | `connected`: autopilot heartbeat within 2 s; `mode` is `None` before the first one |
| `pose` | `Pose \| None` | latest position and attitude |
| `gps` | `GeoPoint \| None` | latest global position |
| `pose_at(stamp)` | `Pose \| None` | pose at a frame capture time (`Stamp` or monotonic ns), interpolated; `None` outside the last 5 s |
| `mission_progress` | `int \| None` | index of the current item in the uploaded list; `None` before the first `MISSION_CURRENT` and after the mission |
| `control_lost` | `bool` | `True` after someone else changed the mode |

## d.fc: modes and commands

Each waits for `COMMAND_ACK` (timeout retried 3 times at 1 s). Rejection: `FcError`.

| Member | Description |
|---|---|
| `set_mode(mode: FlightMode)` | returns when a heartbeat shows the mode; clears `control_lost` |
| `arm()`, `disarm()` | |
| `land()`, `rtl()` | `set_mode(LAND)`, `set_mode(RTL)` |
| `start_mission()` | `MAV_CMD_MISSION_START`; the autopilot switches to AUTO |
| `precision_loiter(on: bool)` | aux function 39; works in LOITER, not in AUTO |
| `upload_mission(items)` | replaces the mission, see [Missions](#missions) |

## d.fc: motion

Require `EXTERNAL`, otherwise `FcError`; `ControlLost` after a mode change by someone else. Yaw is always sent, so the drone does not turn towards the target.

| Member | Description |
|---|---|
| `takeoff(alt)` | `alt` above home |
| `goto_local(north, east, down, yaw=None)` | point in the local frame; `yaw` absolute, `None` keeps the heading |
| `move(forward=0, right=0, up=0, yaw=None)` | offset from the current position in the drone's frame; `yaw` relative (+ clockwise), `None` no turn |

## Precision landing

| Member | Input | Returns | Raises |
|---|---|---|---|
| `d.landing_target_pixel(u, v, distance=None)` | target centre in buffer image pixels (x right, y down) | distance source | `CalibrationError` (no or unfitting calibration), `CameraError`, `FcError` |
| `d.fc.landing_target(angle_x, angle_y, distance=None)` | angles from the optical axis: `angle_x > 0` right, `angle_y < 0` ahead | distance source | `FcError` |

Sends one `LANDING_TARGET` per call, in any mode; ArduPilot steers to it while landing (LAND, RTL, AUTO landing) and in LOITER with `precision_loiter(True)`. `distance` is the line-of-sight distance in metres.

| Distance source | When | Sent |
|---|---|---|
| `"given"` | `distance` passed | `distance` |
| `"rangefinder"` | downward `DISTANCE_SENSOR` < 0.5 s old and within its range for 0.5 s | 0, ArduPilot uses its rangefinder |
| `"altitude"` | otherwise | from altitude above home and attitude; `FcError` if either is older than 1 s or the target is not below the drone |

- `"altitude"` assumes the target at home elevation; on a roof or slope pass `distance`.
- The top of the buffer image must point to the nose (rotation on the Camera page).
- `PLND_YAW_ALIGN`, `PLND_CAM_POS_*` and `PLND_LAG` are applied by ArduPilot; do not correct for them in the script.

## Missions

`d.fc.upload_mission([...])`. Positions: degrees, altitude above home. A home placeholder is inserted at sequence 0; `mission_progress` counts from the first item. The last upload wins, also one from Mission Planner.

| Item | Notes |
|---|---|
| `Takeoff(alt)` | |
| `Waypoint(lat, lon, alt, hold=0)` | `hold` in seconds |
| `LoiterTime(seconds, lat=0, lon=0, alt=0)` | 0: current position / altitude |
| `Land(lat=0, lon=0)` | 0: current position |
| `ReturnToLaunch()` | |

## d.camera

| Member | Description |
|---|---|
| `read(timeout)` → `Frame \| None` | newest unread frame; `timeout=0` does not wait, `None` waits without limit; `None` while the producer is off |
| `connected` | `bool` |
| `info` → `CameraInfo \| None` | source, capture and buffer modes, stream, rotation, calibration; `None` before the first `read()` |
| `start_recording()`, `stop_recording()` → `dict` | recording by the camera producer; `CameraError` when unreachable or refused |

`Frame`: `image` (numpy), `format` (`NV12`, `GRAY8`, `BGR`), `width`, `height`, `seq`, `stamp` (`Stamp`), `gray()`, `bgr()` (OpenCV). Buffer layout: [rpanion-vision](../rpanion-vision/README.md).

## Types

| Type | Fields |
|---|---|
| `Pose` | `stamp, north, east, down, roll, pitch, yaw` |
| `GeoPoint` | `lat, lon, alt_msl, alt_rel` (`alt_rel` above home) |
| `Stamp` | `mono_ns` (Pi monotonic clock) |
| `FcState` | `connected, armed, mode, battery` |
| `Battery` | `voltage, percentage` (0..1, either may be `None`) |
| `FlightMode` | `EXTERNAL` (GUIDED), `AUTO`, `LOITER`, `RTL`, `LAND`, `OTHER(n)` |
| Errors | `FcError`, `ControlLost` (`FcError`), `CameraError`, `CalibrationError` (`CameraError`) |

## Internals

- `d.fc` connects to the router output `facade` (`udpout:127.0.0.1:14542`, reserved) as 1/192 with a 1 Hz heartbeat; the Flight Controller page shows "Drone-facade: Connected (1/192)".
- Lock: `flock` on `/run/lock/rpanion-drone-fc.lock`.
- Autopilot: heartbeat from component 1 with `autopilot != INVALID`; multicopters only.
- `pose_at`: linear interpolation of position, spherical of attitude; autopilot time converted to the Pi clock, history cleared on autopilot restart.
- Dependencies: `python3-numpy`, `python3-yaml` (calibration), `python3-opencv` (only `gray()`, `bgr()`, `landing_target_pixel`), pymavlink from the `.deb`.
- From a repository checkout: `export PYTHONPATH=packages/rpanion-drone/src:packages/rpanion-vision/src`.
- Tests: `npm run testpython` (fake autopilot over UDP).
