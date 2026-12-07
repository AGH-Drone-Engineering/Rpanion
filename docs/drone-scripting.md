# rpanion_drone

Python API for scripts on the drone. `d.fc`: ArduCopter or PX4 over MAVLink. `d.camera`: frames from the [onboard vision buffer](video.md#onboard-scripts).

```python
from rpanion_drone import Drone

with Drone() as d:
    d.fc.takeoff(5)
    d.fc.wait_done()
    d.fc.move(forward=2)
    d.fc.wait_done()
    d.fc.land()
    d.fc.wait_done()
```

## Before you start

- **Running:** `python3 script.py` in any directory on the drone.
- **Units:** metres and radians. Local frame NED, north-east-down, from the EKF origin; yaw clockwise from north. `goto` and missions: degrees and metres above home. `goto_from_home`: metres north and east of home and metres above home.
- **One `d.fc` per drone:** the first process that uses `d.fc` holds the lock; another one gets `FcError` with its PID. `d.camera` has no limit.
- **Autopilot parameters** are set by the user; the facade never sets them. It reads the parameters listed under [Required parameters](#required-parameters). It requests `HOME_POSITION` with `MAV_CMD_REQUEST_MESSAGE` after the arm and when it needs it. It changes one stream rate: on ArduPilot it requests `EXTENDED_SYS_STATE` every 200 ms with `MAV_CMD_SET_MESSAGE_INTERVAL`. Stream rate parameters: ArduPilot `MAVn_*` from 4.7 with USB as `MAV1`, `SRn_*` up to 4.6 with USB as `SR0`; PX4 `MAV_n_*`.

  | Stream | Messages | Needed for |
  |---|---|---|
  | `POSITION` | `LOCAL_POSITION_NED`, `GLOBAL_POSITION_INT` | `pose`, `gps`, `pose_at`, `goto`, `wait_done`, camera calls |
  | `EXTRA1` | `ATTITUDE` | `pose`, `pose_at`, camera calls |
  | `EXT_STAT` | `SYS_STATUS`, `MISSION_CURRENT` | battery, `mission_progress`, `wait_done` after `start_mission` |
  | `EXTRA3` | `DISTANCE_SENSOR` | rangefinder |
  | none; ArduPilot: requested by the facade | `EXTENDED_SYS_STATE` | `state.landed` |
  | none | `HOME_POSITION` | `goto`, `goto_from_home`, requested by the facade |
  | none | `STATUSTEXT` | `FcError.detail` |

  10 Hz is enough. ArduPilot 4.7 skips `SRn_*` lines in a parameter file without a warning; a firmware update converts stored values. Mission Planner or QGroundControl connected through the router override the rates while connected. PX4 sends `EXTENDED_SYS_STATE` by default in every MAVLink mode except Iridium. ArduCopter 4.6 sends it in no stream. The facade asks ArduPilot for it every 200 ms on its link, once per connection and again after an autopilot reboot; without the message `state.landed` is `None`. `STATUSTEXT` is sent by the autopilot without a rate setting. PX4 sends it on a link only while a GCS heartbeat arrives on that link, for example from QGroundControl through the router.
- **Mode changes:** the facade changes the mode only in `set_mode`, `takeoff`, `land`, `rtl` and `start_mission`, on ArduCopter in `d.hover`, and on PX4 at the first `landing_target_pixel` after `land` or `rtl`. Every other call checks that mode and arm state are what it needs and raises `FcError(WRONG_STATE)` otherwise. The same check runs during every wait.
- **Arming:** only `takeoff` arms. There is no `arm()`. `takeoff` sets `EXTERNAL` itself before the arm, also after a landing or a disarm. This holds on both autopilots.
- **Script dies in `EXTERNAL`:**
  - ArduPilot: the facade does nothing. The drone flies to the last target and hovers in GUIDED until the pilot or GCS takes over. `GUID_TIMEOUT` does not apply to position targets; `FS_GCS_*` reacts only to a GCS heartbeat from system 255.
  - PX4: the setpoint stream stops with the script. PX4 leaves OFFBOARD after `COM_OF_LOSS_T` and `COM_OBL_RC_ACT = 5` makes it hold. `d.close()` and leaving the `with` block stop the stream the same way.
- **Pilot sticks:** ArduPilot ignores the sticks in GUIDED and AUTO. During `d.hover` ArduCopter is in LOITER, where the sticks act when RC is connected: roll and pitch move the drone and the throttle stick sets the climb rate. The throttle stick must be centred for the drone to hold altitude. See [Pilot](#pilot).
- **Security:** no access control; anyone on the drone's network can already send MAVLink through the router.

## Drone

| Member | Description |
|---|---|
| `Drone(calibration=None, rangefinder_id=None, *, fc_url, fc_lock_path, vision_path, vision_ctl_path)` | `calibration`: camera calibration file, OpenCV FileStorage or `camera_info` YAML. `rangefinder_id`: `DISTANCE_SENSOR` id of the downward rangefinder; `None` takes the first downward sensor seen after the connection. Other arguments are for tests. Context manager. |
| `d.fc` → `FlightController` | opened on first access, takes the lock |
| `d.camera` → `Camera` | opened on first access |
| `d.hover(detect, seconds, alt=None)` | see [d.hover](#dhover) |
| `d.landing_target_pixel(u, v, height=None)` → `str` | see [Camera calls](#camera-calls) |
| `d.track(detect, timeout=None)` | see [Camera calls](#camera-calls) |
| `d.close()` | releases resources; does not change the flight |

## d.fc: state

| Member | Type | Description |
|---|---|---|
| `state` | `FcState` | `connected`: autopilot heartbeat within 3 s; `armed`, `mode`, `battery` and `landed` are `None` while not connected |
| `state.landed` | `bool \| None` | from `EXTENDED_SYS_STATE`: on the ground `True`; in the air, taking off or landing `False`; `None` when the autopilot reports undefined, no message for 2 s or not connected |
| `pose` | `Pose \| None` | latest position and attitude; on PX4 it can jump when the autopilot resets the local frame origin |
| `gps` | `GeoPoint \| None` | latest global position from the EKF, not the raw GPS fix |
| `pose_at(stamp)` | `Pose \| None` | pose at a frame capture time given as `Stamp` or monotonic ns, interpolated; `None` outside the last 5 s |
| `mission_progress` | `int \| None` | index of the current item in the uploaded list, 0 for the first item on both autopilots; `None` when `state.mode` is not `AUTO`, while disarmed, while `state.landed` is `True`, before the first `MISSION_CURRENT`, while the autopilot reports no mission or the mission not started, and when it reports the mission complete |

## d.fc: modes and commands

Rejection by the autopilot: `FcError(REJECTED)` with `detail`, see [Errors](#errors). A command that gets no `COMMAND_ACK` is sent again 3 times at 1 s. A mode command is sent again only while the heartbeat shows the mode at the call or the requested mode. Each blocking wait ends with `NOT_CONNECTED` after 3 s without a heartbeat, `WRONG_STATE` when mode or arm state leave what the call needs, and `TIMEOUT` at its limit.

| Call | Returns | Needs, otherwise `WRONG_STATE` | ArduCopter | PX4 |
|---|---|---|---|---|
| `set_mode(EXTERNAL)` | heartbeat shows the mode | disarmed, or armed in the air | GUIDED | setpoint stream at the current position, then OFFBOARD |
| `set_mode(LOITER)` | heartbeat shows the mode | none | LOITER | AUTO.LOITER |
| `takeoff(alt)` | after the arm and the takeoff command | disarmed, not in the air | GUIDED, arm, then `MAV_CMD_NAV_TAKEOFF` to `alt` | setpoint stream at the current position, OFFBOARD, stream target `alt` above the current position, then arm; PX4 climbs to the target |
| `goto(lat, lon, alt, yaw=None)` | after sending | `EXTERNAL`, armed, not on the ground | target converted to local NED from `gps` and `pose`; `alt` above home | as ArduCopter |
| `goto_from_home(north, east, alt, yaw=None)` | after sending | as `goto` | target `north`, `east` metres from home and `alt` metres above home, converted to local NED with `HOME_POSITION` | as ArduCopter |
| `move(forward=0, right=0, up=0, yaw=None)` | after sending | as `goto` | target from the current `pose` | as ArduCopter |
| `land()` | heartbeat shows the mode | armed | LAND | AUTO.LAND |
| `rtl()` | heartbeat shows the mode | armed | RTL | AUTO.RTL |
| `disarm()` | heartbeat shows disarmed | none | none | none |
| `wait_done(timeout=None, radius=0.5)` | the operation ends, see [wait_done](#wait_done) | none | none | none |
| `wait_until_mode(mode, timeout=None)` | `state.mode == mode` | none | none | none |
| `upload_mission(items)` | mission uploaded | items as in [Missions](#missions) | home placeholder at sequence 0 | no placeholder |
| `start_mission()` | heartbeat shows `AUTO` | armed; the uploaded mission does not start with `Takeoff` while in the air | `MAV_CMD_MISSION_START` | `MAV_CMD_MISSION_START` |

- `set_mode` accepts `EXTERNAL` and `LOITER`; any other mode raises `FcError(REJECTED)`.
- `alt` of `takeoff` is measured from the take-off position. Both autopilots set home at the arm, so afterwards `alt` of `goto` above home is the same height. `takeoff` requests a new `HOME_POSITION` after the arm.
- `takeoff` first sets `EXTERNAL` the way `set_mode(EXTERNAL)` does, also when the mode already is `EXTERNAL`. The facade checks disarmed and not in the air again together with the start of the setpoint stream and the mode command, so a pilot arm before the switch raises `WRONG_STATE` and no mode command is sent. A refused or unconfirmed mode command raises and the facade does not arm. A mode change between the switch and the arm raises `WRONG_STATE`.
- On ArduPilot a `MAV_CMD_NAV_TAKEOFF` that is rejected or times out makes the facade disarm.
- On PX4 a failed arm moves the stream target back to the current position.
- `goto_from_home` uses the last `HOME_POSITION` received, at every call. Home is the point of the last arm. Without `HOME_POSITION` within 2 s it raises `FcError(NO_TELEMETRY)` and sends nothing.
- Yaw is always sent, so the drone does not turn towards the target. `yaw` of `goto` and `goto_from_home` is absolute, `None` keeps the heading. `yaw` of `move` is relative, positive clockwise, `None` makes no turn.
- `move` is computed from the pose at the call.

### wait_done

The facade keeps the current operation. `takeoff`, `goto`, `goto_from_home`, `move`, `land`, `rtl` and `start_mission` set it. `set_mode`, `disarm` and the end or failure of a wait clear it.

| Last call | `wait_done` returns | Allowed state during the wait |
|---|---|---|
| `takeoff(alt)` | the drone is closer than `radius` to the take-off point at height `alt` | armed, `EXTERNAL` |
| `goto`, `goto_from_home`, `move` | the drone is closer than `radius` to the target, distance in 3D | armed, `EXTERNAL` |
| `land`, `rtl` | the drone disarmed; `radius` is ignored | mode LAND or RTL while armed |
| `start_mission()` | mission uploaded with `upload_mission` on this `d.fc` and ending with `Land` or `ReturnToLaunch`: the drone disarmed. Other missions: the autopilot reports the mission complete in `MISSION_CURRENT`, the drone disarmed, or on PX4 the mode changes to `LOITER` while the last uploaded item is current. `radius` is ignored | mode AUTO, RTL or LAND while armed |
| none | at once | none |

- `landing_target_pixel` does not change the operation.
- After `d.hover` there is no operation, so `wait_done` returns at once.
- `d.track` without a `land()` or `rtl()` operation raises `WRONG_STATE` at once and leaves the operation unchanged. Its loop waits for the end of `land()` or `rtl()` the same way and clears the operation when the loop returns or raises.
- A new target set during the wait replaces the old one; `wait_done` waits for the new one.
- A pilot mode change during the wait raises `FcError(WRONG_STATE)`.
- `timeout` in seconds; `TIMEOUT` when it runs out.
- Landing and RTL always end with a disarm, so `wait_done` after them returns. ArduCopter disarms after a landing in LAND and in RTL.
- After `start_mission` a complete mission counts only once the autopilot has reported another mission state, so the complete state of the previous mission does not end the wait.

### PX4 setpoint stream

`EXTERNAL` on PX4 is OFFBOARD. `set_mode(EXTERNAL)` starts a thread that sends `SET_POSITION_TARGET_LOCAL_NED` at 10 Hz, first with the current position and heading. In the air the target stays where it is. The motion commands replace the target.

The stream stops when:

- the heartbeat shows a mode other than `EXTERNAL`, apart from the time of the switch to `EXTERNAL`;
- the drone changes from armed to disarmed;
- no heartbeat arrives for 3 s;
- `close()` is called.

The stream does not start again by itself. On the ground the drone is disarmed, so the target does not matter. `takeoff` sends the target at the climb height and arms after that, so the drone is never armed and waiting for a target. After a disarm PX4 returns to OFFBOARD, but the stream is stopped; the next `takeoff` starts it again and sets OFFBOARD before the arm.

## Camera calls

| Call | Returns | Action |
|---|---|---|
| `d.landing_target_pixel(u, v, height=None)` | the height source `str` | sends one `LANDING_TARGET` to the autopilot. Height: `height` gives `"given"`, the rangefinder `"rangefinder"`, altitude above home `"altitude"`, in that order. PX4: the first target during `land()` or `rtl()` then switches to AUTO.PRECLAND, see [Precision landing](#precision-landing) |
| `d.hover(detect, seconds, alt=None)` | `None` after `seconds`; with `alt` after the climb and `seconds` | holds over the point `detect()` reports, see [d.hover](#dhover) |
| `d.track(detect, timeout=None)` | `None` when the drone disarms after `land()` or `rtl()` | calls `detect()` up to 20 times a second. For each `(u, v)` it returns, `track` calls `landing_target_pixel(u, v)`; for `None` it sends nothing. Needs `land()` or `rtl()` as the last operation, otherwise `FcError(WRONG_STATE)` at once. During the loop: `NOT_CONNECTED` after 3 s without a heartbeat, `WRONG_STATE` when the mode leaves LAND and RTL before the disarm, `TIMEOUT` after `timeout` seconds. Errors of `detect` and `landing_target_pixel` end the call, for example `REJECTED` when PX4 refuses AUTO.PRECLAND |

`u, v` is the target centre in buffer image pixels, x right, y down. `detect` is the script's detector: a function without arguments that reads the current camera frame and returns `(u, v)` or `None`. The calls raise `CalibrationError` for a missing or unfitting calibration, `CameraError` and `FcError`. `height` is the height of the camera above the target in metres; `height` 0 or less raises `FcError(TARGET_NOT_BELOW)`, as does a line of sight that does not point below the drone.

Rangefinder: a downward `DISTANCE_SENSOR` with the `id` of `Drone(rangefinder_id=...)`. The reading must be younger than 0.5 s and within the sensor range for 0.5 s. Readings of other sensors are skipped, so two downward sensors are not mixed.

| Height source | ArduPilot sends | PX4 sends |
|---|---|---|
| `"given"` | angles and the distance from `height` and the attitude | the target position in `MAV_FRAME_LOCAL_NED` from `height`, attitude and `pose` |
| `"rangefinder"` | angles, distance 0; ArduPilot uses its own rangefinder | the target position in `MAV_FRAME_LOCAL_NED` from the `DISTANCE_SENSOR` distance, attitude and `pose` |
| `"altitude"` | angles and the distance from altitude above home and attitude; `FcError` when either is older than 1 s | the target position in `MAV_FRAME_LOCAL_NED` from altitude above home, attitude and `pose` |

- `"altitude"` takes the target at home elevation; on a roof or slope pass `height`.
- The top of the buffer image must point to the nose; set the rotation on the Camera page.
- ArduPilot applies `PLND_YAW_ALIGN`, `PLND_CAM_POS_*` and `PLND_LAG`; the script does not correct for them.
- PX4: the facade takes the camera at the centre of the drone. PX4 uses the position without a landing target estimator; `LTEST_*` parameters have no effect.
- PX4 uses the `LANDING_TARGET` time from the Pi monotonic clock only after MAVLink `TIMESYNC` has converged on the facade's link; before that it uses the time of reception. Another component on the same link that answers `TIMESYNC` with a different clock shifts the target times.

### d.hover

`d.hover(detect, seconds, alt=None)` blocks for `seconds`. During that time the drone holds over the point `detect()` reports; `detect()` is called up to 20 times a second. While it returns `None` the drone holds its position. `d.hover` needs `EXTERNAL`, armed and in the air, as `goto` does, and checks the [required parameters](#required-parameters). `seconds` and `alt` must be finite and above 0 and `detect` callable, otherwise `ValueError`.

With `alt` the drone first flies in `EXTERNAL` to `alt` metres above home over its current position. The hover starts when the drone is within 0.5 m of that point.

ArduCopter uses its precision loiter:

1. The facade switches to LOITER.
2. It sends `MAV_CMD_DO_AUX_FUNCTION` with function 39, `PRECISION_LOITER`, switch high. A refusal raises `FcError(REJECTED)`.
3. For each pixel it sends `landing_target_pixel`. LOITER uses the target with `PLND_ENABLED = 1`.
4. At the end and after an error, also when the LOITER confirmation times out, it sends function 39 switch low if it sent switch high. If it sent the LOITER command and the mode is still LOITER with the drone armed, it switches back to `EXTERNAL`. A mode change by the pilot before the LOITER command raises `FcError(WRONG_STATE)` and the facade sends nothing.

With RC connected the pilot's sticks act in LOITER: roll and pitch move the drone and the throttle stick sets the climb rate. The throttle stick must be centred for the drone to hold altitude.

A mode change or a disarm during the hover raises `FcError(WRONG_STATE)`. The facade then sends switch low and leaves the mode as it is.

PX4 has no precision loiter, so the drone stays in `EXTERNAL`. At the start the stream target moves to the current position at the altitude of the current target, or at `alt`. For each pixel the target moves over the point seen in the pixel at that altitude. The height of the camera above the point comes from the rangefinder, otherwise from the altitude above home, as for `landing_target_pixel`. A mode change or a disarm raises `FcError(WRONG_STATE)`.

```python
def detect():
    frame = d.camera.read(timeout=0.2)
    return None if frame is None else find_marker(frame)   # (u, v) or None, user code

d.hover(detect, 10, alt=8)
```

## Precision landing

Precision landing happens only while the script sends `landing_target_pixel` during `land()` or `rtl()`. `d.track` after `land()` or `rtl()` sends the targets until the disarm on both autopilots. The `Land` item of a mission uses the target when the script sends one on ArduPilot.

- ArduPilot has no precision mode: LAND and RTL use the target with `PLND_ENABLED = 1` at any time.
- PX4 `land()` uses AUTO.LAND and `rtl()` AUTO.RTL, both land vertically without a target. PX4 precision landing uses a target only when one arrives as the landing starts. The first `landing_target_pixel` after `land()` or `rtl()` sends the target and then switches to AUTO.PRECLAND, while the mode is still the one `land()` or `rtl()` set. That call returns when the heartbeat shows AUTO.PRECLAND. The first `landing_target_pixel` during `rtl()` ends the return flight on PX4 wherever the drone is, and the drone lands where it is when the target is lost because `PLD_SRCH_TOUT = 0`; ArduPilot keeps returning and uses the target in the final descent. The first target call raises `REJECTED`, `TIMEOUT`, `NOT_CONNECTED` or `WRONG_STATE` on PX4. A refusal raises `FcError(REJECTED)` once and the drone goes on landing in its mode; later targets are sent without a new switch. Each new `land()` or `rtl()` allows one switch.
- `state.mode` shows AUTO.PRECLAND as `LAND`, so `wait_done` after `land()` or `rtl()` keeps waiting for the disarm.

```python
def detect():
    frame = d.camera.read(timeout=0.2)
    return None if frame is None else find_marker(frame)   # (u, v) or None, user code

d.fc.rtl()
d.track(detect)
```

### Required parameters

The facade reads these parameters and never sets them. The check runs at the first call of `takeoff`, `set_mode(EXTERNAL)`, `goto`, `goto_from_home`, `move`, `d.hover` and `start_mission`. It never runs for `disarm`, `land`, `rtl`, `set_mode(LOITER)`, `landing_target_pixel`, `d.track` and `wait_*`, so those work on a drone that the script finds in the air.

| ArduPilot | PX4 |
|---|---|
| `PLND_ENABLED = 1`, `PLND_TYPE = 1`, `RTL_ALT_FINAL = 0` | `COM_OBL_RC_ACT = 5`, `RTL_PLD_MD = 0`, `PLD_SRCH_TOUT = 0`, `RTL_LAND_DELAY ≥ 0`, `COM_DISARM_LAND > 0`, `NAV_ACC_RAD ≤ 2`, `VTE_EN = 0` when the parameter exists |

A wrong value raises `FcError(NOT_CONFIGURED)` with all wrong parameters in `detail`. A passed check is kept; a failed read repeats the check at the next call.

- `COM_OBL_RC_ACT = 5` makes PX4 hold when the script dies in OFFBOARD, with no RC connected.
- `RTL_PLD_MD = 0` makes PX4 RTL land vertically until the facade switches to AUTO.PRECLAND. `PLD_SRCH_TOUT = 0` makes AUTO.PRECLAND land on the target when one is sent and vertically when none is.
- `NAV_ACC_RAD ≤ 2` makes PX4 accept a waypoint within 2 m, as ArduCopter does with the default `WPNAV_RADIUS`. The PX4 default is 10 m.
- `VTE_EN` exists on PX4 builds with `vision_target_estimator`, for example the PX4 SITL build. With `VTE_EN = 1` that module publishes its own target position and in SITL the drone landed 1.2 to 10.6 m from the target. Default PX4 builds for flight controller boards do not include it; PX4 answers the read with `PARAM_ERROR` and the facade goes on.

### Target lost during precision landing

The autopilot decides what happens when the target is no longer reported. The facade sends nothing for a lost target. Default values are those of ArduCopter 4.6.3 and PX4 1.18.0. The results are from SITL with the target lost at 4 m.

ArduPilot:

| Parameter | Default | Controls |
|---|---|---|
| `PLND_STRICT` | 1 | after losing the target: 0 lands vertically, 1 retries the landing, 2 hovers and does not land |
| `PLND_TIMEOUT` | 4 s | time the vehicle keeps descending after the target is lost, before the `PLND_STRICT` behaviour applies |
| `PLND_RET_MAX` | 4 | number of landing retries; 0 disables retries |
| `PLND_RET_BEHAVE` | 0 | where a retry goes: 0 the last position where the target was seen, 1 towards the estimated target position |
| `PLND_ALT_MIN` | 0.75 m | below this rangefinder height the vehicle keeps landing vertically without a retry |
| `PLND_ALT_MAX` | 8 m | above this rangefinder height a lost target starts no retry |
| `PLND_XY_DIST_MAX` | 2.5 m | the vehicle does not descend while the target is farther than this horizontally; 0 always descends |

- `PLND_ALT_MIN` and `PLND_ALT_MAX` need a downward rangefinder. Without one and with either of them not 0 the vehicle never retries and lands vertically after losing the target.
- Default values: the vehicle descended for `PLND_TIMEOUT`, climbed back to the height where the target was lost, did not see the target and landed vertically.
- `PLND_STRICT = 0`: the vehicle landed vertically where it lost the target.
- Target never seen: LAND lands vertically where the landing started.

PX4:

| Parameter | Default | Controls |
|---|---|---|
| `PLD_BTOUT` | 5 s | time without a measurement after which the target counts as lost |
| `PLD_HACC_RAD` | 0.2 m | horizontal distance to the target below which the descent starts |
| `PLD_FAPPR_ALT` | 0.1 m | height above the target of the final approach; there the target counts as lost after 0.5 s |
| `PLD_SRCH_ALT` | 10 m | height above home of the search for a lost target |
| `PLD_SRCH_TOUT` | 10 s | duration of one search; 0 lands without searching |
| `PLD_MAX_SRCH` | 3 | number of searches |

- `PLD_SRCH_TOUT = 0` is a required parameter, so PX4 lands without a search when the target is lost and when it is never seen.

## Pilot

A mode change by the pilot is not an error. The next call that needs another state raises `FcError(WRONG_STATE)`, and so does a wait during which the state changes. The connection stays; `land`, `rtl`, `disarm`, `set_mode(LOITER)` and reading keep working.

The script waits for the pilot's signal with `wait_until_mode(...)` and takes control back with `set_mode(EXTERNAL)`. On PX4 the pilot cannot enter OFFBOARD from the RC without a stream, so the common signal for a handover is `LOITER`.

```python
d.fc.wait_until_mode(FlightMode.LOITER)   # the pilot flies
d.fc.set_mode(FlightMode.EXTERNAL)        # the script flies again from the current position
d.fc.goto(lat, lon, 10)
d.fc.wait_done()
```

In PX4 moving the RC sticks can switch to `POSITION`, depending on `MAN_OVERRIDE_SPD`.

## Missions

`d.fc.upload_mission([...])`. Positions: degrees, altitude above home. ArduPilot gets a home placeholder at sequence 0; `mission_progress` counts from the first item on both autopilots. The last upload wins, also one from Mission Planner or QGroundControl.

| Item | Notes |
|---|---|
| `Takeoff(alt)` | climbs at the current position; the facade fills in lat and lon from `gps` at the upload on both autopilots; without a `gps` younger than 1 s `FcError(NO_TELEMETRY)` |
| `Waypoint(lat, lon, alt, hold=0)` | `hold` in seconds; lat and lon both 0 raise `ValueError` |
| `Land(lat=0, lon=0)` | lat and lon 0: the facade fills in the position of the previous item on both autopilots; without a previous item `ValueError` |
| `ReturnToLaunch()` | return and landing; PX4 shows the mode RTL during it |

- A mission that starts with `Takeoff` is started on the ground by the pilot from the RC.
- `start_mission()` needs the drone armed, so a script calls it after `takeoff`. A mission uploaded by the script that starts with `Takeoff` then raises `WRONG_STATE`: ArduCopter runs `Takeoff` in the air in place and PX4 flies to the position of the upload.
- `Land` in a mission behaves the same whether or not the script sends `landing_target_pixel`: ArduPilot with `PLND_ENABLED = 1` uses `LANDING_TARGET`, PX4 does not.
- After the last item of a mission that does not land, ArduPilot stays in `AUTO` and PX4 switches to `AUTO.LOITER`, so `state.mode` is `LOITER`.
- `ReturnToLaunch` in a mission: PX4 changes the mode to RTL, ArduCopter stays in `AUTO`.
- `wait_done` after `start_mission()` for a mission uploaded on this `d.fc` with `Land` or `ReturnToLaunch` as the last item returns when the drone disarms. PX4 reports the mission complete when it reaches a `ReturnToLaunch` item and flies home in RTL after that.
- For other missions `wait_done` returns when the autopilot reports the mission complete or the drone disarms. On PX4 it also returns when the mode changes to `LOITER` while the last uploaded item is current, because the heartbeat with `LOITER` can arrive before the complete state.
- A mode other than AUTO, RTL and LAND during the mission raises `WRONG_STATE`, for example the pilot switching to LOITER before the last item. A mission from Mission Planner, QGroundControl or a failed upload counts as not uploaded on this `d.fc`.

```python
from rpanion_drone import Drone, ReturnToLaunch, Waypoint

with Drone() as d:
    d.fc.takeoff(5)
    d.fc.wait_done()
    d.fc.upload_mission([Waypoint(50.0612, 19.9370, 5), Waypoint(50.0614, 19.9374, 5), ReturnToLaunch()])
    d.fc.start_mission()
    d.fc.wait_done()
```

## Example

Take-off, waypoints, landing and a second take-off, then a hover over a target and an RTL with a landing target.

```python
from rpanion_drone import Drone

with Drone(calibration="cam.yaml") as d:
    def detect():
        frame = d.camera.read(timeout=0.2)
        return None if frame is None else find_marker(frame)   # (u, v) or None, user code

    fc = d.fc
    fc.takeoff(5)
    fc.wait_done()
    for lat, lon in [(50.0612, 19.9370), (50.0614, 19.9374)]:
        fc.goto(lat, lon, 5)
        fc.wait_done(timeout=60)
    fc.land()
    fc.wait_done()

    fc.takeoff(8)
    fc.wait_done()

    d.hover(detect, 10, alt=5)

    fc.rtl()
    d.track(detect)
```

## d.camera

| Member | Description |
|---|---|
| `read(timeout)` → `Frame \| None` | newest unread frame; `timeout=0` does not wait, `None` waits without limit; `None` while the producer is off |
| `connected` | `bool` |
| `info` → `CameraInfo \| None` | source, capture and buffer modes, stream, rotation, calibration; `None` before the first `read()` |
| `start_recording()`, `stop_recording()` → `dict` | recording by the camera producer; `CameraError` when unreachable or refused |

`Frame`: numpy `image`; `format` `NV12`, `GRAY8` or `BGR`; `width`, `height`, `seq`; `stamp` as `Stamp`; `gray()` and `bgr()`, which need OpenCV. Buffer layout: [rpanion_vision](vision-buffer.md).

## Flight modes

`state.mode` and `set_mode` use these names. `OTHER` carries the autopilot's own mode name in `fc_name`; `str(mode)` gives `OTHER(CIRCLE)`.

| Name | ArduCopter | PX4 | Set by |
|---|---|---|---|
| `EXTERNAL` | GUIDED, GUIDED_NOGPS | OFFBOARD | `set_mode`, `takeoff` |
| `AUTO` | AUTO | AUTO.MISSION | `start_mission` |
| `LOITER` | LOITER, BRAKE | AUTO.LOITER | `set_mode` |
| `RTL` | RTL, SMART_RTL, AUTO_RTL | AUTO.RTL | `rtl` |
| `LAND` | LAND | AUTO.LAND, AUTO.PRECLAND | `land` |
| `POSITION` | POSHOLD | POSCTL | none |
| `ALTITUDE` | ALT_HOLD | ALTCTL | none |
| `STABILIZED` | STABILIZE | STABILIZED, MANUAL | none |
| `ACRO` | ACRO | ACRO | none |
| `OTHER` | other modes, for example `CIRCLE` | other modes, for example `TAKEOFF` | none |

## Errors

`FcError.reason` is an `FcReason`; `FcError.detail` is the autopilot's own text or `None`. For `REJECTED` it is the `STATUSTEXT` received after the command was sent, for example `PreArm: GPS not healthy`; the facade waits up to 0.5 s after the refusal for it, because ArduPilot sends the text after the refusal. Without one it is the last `STATUSTEXT` from the last 2 s.

| `reason` | When |
|---|---|
| `NOT_CONNECTED` | no autopilot heartbeat for 3 s |
| `IN_USE` | another process holds the `d.fc` lock |
| `UNSUPPORTED_VEHICLE` | autopilot other than ArduPilot or PX4, or not a multicopter |
| `NOT_CONFIGURED` | a parameter from [Required parameters](#required-parameters) has the wrong value |
| `WRONG_STATE` | mode or arm state are not what the call needs, at the call or during a wait; `set_mode(EXTERNAL)` armed on the ground |
| `REJECTED` | `COMMAND_ACK` other than accepted; `set_mode` with a mode other than `EXTERNAL` and `LOITER` |
| `TIMEOUT` | no `COMMAND_ACK`, no mission reply, no parameter reply, mode or arm not confirmed within 3 s, or a wait ran out of `timeout` |
| `NO_TELEMETRY` | data needed for the call is missing or older than 1 s: pose, attitude, global position, `HOME_POSITION` within 2 s of the request |
| `TARGET_NOT_BELOW` | the line of sight does not point below the drone; `height` 0 or less |

NaN or infinity in a position, offset, yaw, altitude, angle, pixel, height or mission item value raises `ValueError` before anything is sent.

## Differences between ArduPilot and PX4

| Situation | ArduPilot | PX4 |
|---|---|---|
| `EXTERNAL` | GUIDED, one message per command | OFFBOARD, setpoint stream at 10 Hz |
| `takeoff` | GUIDED, arm, then `MAV_CMD_NAV_TAKEOFF`; a failed takeoff command disarms | stream, OFFBOARD, stream target at the climb height, then arm |
| `land()` | LAND | AUTO.LAND |
| `d.hover` | LOITER with precision loiter, then GUIDED | stays in OFFBOARD, stream target over the point |
| Target during `land()` or `rtl()` | used in LAND and RTL | used after the facade switches to AUTO.PRECLAND at the first target |
| Script dies in `EXTERNAL` | stays in GUIDED and hovers at the last target | holds after `COM_OF_LOSS_T` with `COM_OBL_RC_ACT = 5` |
| Link loss | stays in GUIDED; the next motion command works | holds; the next motion command raises `WRONG_STATE` |
| First target during `rtl()` | the return flight goes on; the target is used in the final descent | switches to AUTO.PRECLAND at once and ends the return flight; the drone lands where it is when the target is lost |
| Target lost during precision landing | `PLND_*` | `PLD_*` |
| Camera offset | `PLND_CAM_POS_*` | none |
| `LANDING_TARGET` message | angles and distance | target position in `MAV_FRAME_LOCAL_NED` |
| `pose` | continuous | can jump after an EKF reset |
| Mission home placeholder | inserted at sequence 0 | none |
| Mission ends without a landing | stays in `AUTO` | switches to `LOITER` |
| `ReturnToLaunch` in a mission | stays in `AUTO` | switches to RTL |
| `Land` item in a mission | uses `LANDING_TARGET` with `PLND_ENABLED = 1` | does not use it |
| `state.mode` after a landing | `LAND` | `EXTERNAL`, disarmed, without a stream |
| `FcError.detail` | ArduPilot texts | PX4 texts |
| `OTHER` names | ArduPilot mode names | PX4 mode names |
| Telemetry rates | `SRn_*` or `MAVn_*` | `MAV_n_*` |
| Disarm reason | not sent | `Disarmed by <reason>` while a GCS is connected on the link |

## Types

| Type | Fields |
|---|---|
| `Pose` | `stamp, north, east, down, roll, pitch, yaw` |
| `GeoPoint` | `lat, lon, alt_msl, alt_rel`; `alt_rel` is above home |
| `Stamp` | `mono_ns`, Pi monotonic clock |
| `FcState` | `connected, armed, mode, battery, landed` |
| `Battery` | `voltage, percentage`; percentage 0..1, either may be `None`; ArduPilot reports no percentage without a battery capacity |
| `FlightMode` | `EXTERNAL`, `AUTO`, `LOITER`, `RTL`, `LAND`, `POSITION`, `ALTITUDE`, `STABILIZED`, `ACRO`, `OTHER`; see [Flight modes](#flight-modes) |
| `FcReason` | reason of an `FcError`, see [Errors](#errors) |
| Errors | `FcError(message, reason, detail)`, `CameraError`, `CalibrationError` subclass of `CameraError` |

## Internals

- `d.fc` connects to the reserved router output `facade`, `udpout:127.0.0.1:14542`, as 1/192 with a 1 Hz heartbeat; the Flight Controller page shows "Drone-facade: Connected (1/192)".
- Lock: `flock` on `/run/lock/rpanion-drone-fc.lock`.
- Autopilot: heartbeat from component 1 with `autopilot` ArduPilot or PX4; multicopters only.
- `pose_at`: linear interpolation of position, spherical of attitude; autopilot time converted to the Pi clock, history cleared on autopilot restart.
- Dependencies: `python3-numpy`, `python3-yaml` for calibration, `python3-opencv` for `gray()`, `bgr()` and `landing_target_pixel` only, pymavlink from the `.deb`.
- Import path: the .deb installs `/usr/lib/python3/dist-packages/rpanion.pth`, which adds `/usr/share/rpanion-server/app/python/lib` to the system `python3`. From a repository checkout: `export PYTHONPATH=python/lib`.
- Tests: `npm run testpython`, with a fake autopilot over UDP.
