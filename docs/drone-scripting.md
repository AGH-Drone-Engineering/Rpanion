# rpanion_drone

Python API for scripts on the drone. `d.fc`: ArduCopter or PX4 over MAVLink. `d.camera`: frames from the [onboard vision buffer](video.md#onboard-scripts).

```python
import time

from rpanion_drone import Drone, FlightMode

with Drone(calibration="cam.yaml") as d:
    d.fc.set_mode(FlightMode.EXTERNAL)
    d.fc.arm()
    d.fc.takeoff(5)
    while d.fc.gps.alt_rel < 4.5:              # takeoff() returns before the climb
        time.sleep(0.2)
    d.fc.move(forward=2)
    time.sleep(5)                              # move() returns before the drone arrives
    d.fc.land(precision=True)
    while d.fc.state.landed is not True:
        frame = d.camera.read(timeout=0.2)
        hit = detect(frame)                    # (u, v) or None, user code
        if hit:
            d.landing_target_pixel(*hit)
```

## Before you start

- **Running:** `python3 script.py` in any directory on the drone.
- **Units:** metres and radians. Local frame NED, north-east-down, from the EKF origin; yaw clockwise from north. Missions: degrees and metres above home.
- **One `d.fc` per drone:** the first process that uses `d.fc` holds the lock; another one gets `FcError` with its PID. `d.camera` has no limit.
- **Autopilot parameters** are set by the user; the facade never sets them. It reads the parameters listed under [Required parameters](#required-parameters). It requests `HOME_POSITION` once with `MAV_CMD_REQUEST_MESSAGE` when it needs it. It changes one stream rate: on ArduPilot it requests `EXTENDED_SYS_STATE` every 200 ms with `MAV_CMD_SET_MESSAGE_INTERVAL`. Stream rate parameters: ArduPilot `MAVn_*` from 4.7 with USB as `MAV1`, `SRn_*` up to 4.6 with USB as `SR0`; PX4 `MAV_n_*`.

  | Stream | Messages | Needed for |
  |---|---|---|
  | `POSITION` | `LOCAL_POSITION_NED`, `GLOBAL_POSITION_INT` | `pose`, `gps`, `pose_at`, landing target, vertical speed for `pilot_override` |
  | `EXTRA1` | `ATTITUDE` | `pose`, `pose_at`, landing target |
  | `EXT_STAT` | `SYS_STATUS`, `MISSION_CURRENT` | battery, `mission_progress` |
  | `EXTRA3` | `DISTANCE_SENSOR` | rangefinder as landing target distance |
  | none; ArduPilot: requested by the facade | `EXTENDED_SYS_STATE` | `state.landed` |
  | none | `HOME_POSITION` | `rtl(precision=True)`, `takeoff` on PX4 |
  | none | `STATUSTEXT` | `FcError.detail`, PX4 disarm reason for `pilot_override` |

  10 Hz is enough. ArduPilot 4.7 skips `SRn_*` lines in a parameter file without a warning; a firmware update converts stored values. Mission Planner or QGroundControl connected through the router override the rates while connected. PX4 sends `EXTENDED_SYS_STATE` by default in every MAVLink mode except Iridium, for example 5 Hz in Onboard and 1 Hz in Normal. ArduCopter 4.6 sends it in no stream. The facade asks ArduPilot for it every 200 ms on the facade's link, once per connection and again after an autopilot reboot; without the message `state.landed` is `None`. `STATUSTEXT` is sent by the autopilot without a rate setting. PX4 sends it on a link only while a GCS heartbeat arrives on that link, for example from QGroundControl through the router. `HOME_POSITION` is requested by the facade.
- **Someone else takes control:** see [Pilot override](#pilot-override). Motion commands and `arm()` raise `PilotOverride` until the script calls `set_mode`, `land`, `rtl` or `start_mission`. The connection stays; reading, `land`, `rtl` keep working. A script may wait for the pilot to switch to `EXTERNAL`, `d.fc.state.mode == FlightMode.EXTERNAL`, and then call `set_mode(FlightMode.EXTERNAL)`.
- **Script dies in `EXTERNAL`:**
  - ArduPilot: the facade does nothing. The drone flies to the last target and hovers in GUIDED until the pilot or GCS takes over. `GUID_TIMEOUT` does not apply to position targets; `FS_GCS_*` reacts only to a GCS heartbeat from system 255.
  - PX4: the setpoint stream stops with the script. After `COM_OF_LOSS_T` PX4 leaves OFFBOARD and applies its failsafe. `d.close()` and leaving the `with` block stop the stream the same way.
- **Pilot sticks:** in PX4 moving the RC sticks can switch to `POSITION` and sets `pilot_override`, depending on `MAN_OVERRIDE_SPD`. In ArduPilot GUIDED and AUTO ignore the sticks.
- **Blocking:** `set_mode`, `arm`, `disarm`, `land`, `rtl`, `upload_mission` and `start_mission` return after the autopilot confirmed the change; `rtl(precision=True)` returns when the drone is over home. `goto_local`, `move` and `landing_target` return after sending. `takeoff` on ArduPilot returns after `COMMAND_ACK` and can raise `REJECTED` or `TIMEOUT`; on PX4 it sets the setpoint target and returns. No call waits for the drone to reach its target or altitude: after `takeoff` wait for the altitude, for example with `gps.alt_rel`, before `goto_local` or `move`. Called at once after `takeoff`, they raise `FcError(REJECTED)` while `state.landed` is still `True`, and the climb goes on. Properties return the latest value.
- **Security:** no access control; anyone on the drone's network can already send MAVLink through the router.

## Drone

| Member | Description |
|---|---|
| `Drone(calibration=None, *, fc_url, fc_lock_path, vision_path, vision_ctl_path)` | `calibration`: camera calibration file, OpenCV FileStorage or `camera_info` YAML. Other arguments are for tests. Context manager. |
| `d.fc` → `FlightController` | opened on first access, takes the lock |
| `d.camera` → `Camera` | opened on first access |
| `d.landing_target_pixel(u, v, height=None)` → `str` | see [Precision landing](#precision-landing) |
| `d.close()` | releases resources; does not change the flight |

## d.fc: state

| Member | Type | Description |
|---|---|---|
| `state` | `FcState` | `connected`: autopilot heartbeat within 3 s; `armed`, `mode`, `battery` and `landed` are `None` while not connected |
| `state.landed` | `bool \| None` | from `EXTENDED_SYS_STATE`: on the ground `True`; in the air, taking off or landing `False`; `None` when the autopilot reports undefined, no message for 2 s or not connected |
| `pose` | `Pose \| None` | latest position and attitude; on PX4 it can jump when the autopilot resets the local frame origin |
| `gps` | `GeoPoint \| None` | latest global position from the EKF, not the raw GPS fix |
| `pose_at(stamp)` | `Pose \| None` | pose at a frame capture time given as `Stamp` or monotonic ns, interpolated; `None` outside the last 5 s |
| `mission_progress` | `int \| None` | index of the current item in the uploaded list, 0 for the first item on both autopilots; `None` when `state.mode` is not `AUTO`, while disarmed, while `state.landed` is `True`, before the first `MISSION_CURRENT`, while the autopilot reports no mission or the mission not started, and when it reports the mission complete. On PX4 after the facade's switch to `AUTO.PRECLAND` at a `Land(precision=True)` item it stays that item's index while `state.mode` is `LAND` |
| `pilot_override` | `bool` | `True` after someone else took control, see [Pilot override](#pilot-override); cleared when a heartbeat shows the mode of `set_mode`, `land`, `rtl` or `start_mission` |

## d.fc: modes and commands

Each waits for `COMMAND_ACK`; a timeout is retried 3 times at 1 s. Rejection: `FcError` with `reason` and `detail`, see [Errors](#errors).

| Member | Description |
|---|---|
| `set_mode(mode: FlightMode)` | `EXTERNAL`, `AUTO`, `LOITER`, `RTL` or `LAND`; returns when a heartbeat shows the mode. Other modes: `FcError(REJECTED)`. `EXTERNAL` without `pose`: `FcError(NO_TELEMETRY)`. `LAND` and `RTL` are `land()` and `rtl()` |
| `arm()`, `disarm()` | return when a heartbeat shows the new state, otherwise `FcError(ARM_NOT_CONFIRMED)` after 3 s. `arm()` raises `PilotOverride` while `pilot_override` is `True`; call `set_mode` first |
| `land(precision=False)` | `LAND`; on PX4 `AUTO.LAND`. With `precision=True` the facade accepts `landing_target`, ArduPilot `LAND` and PX4 `AUTO.PRECLAND` |
| `rtl(precision=False)` | requires `armed`, otherwise `FcError(REJECTED)`; `RTL`. With `precision=True` the call waits until the drone is less than 2 m horizontally from `HOME_POSITION`, then switches to `land(precision=True)`. The wait ends with `FcError(TIMEOUT)` after 30 s plus 2 s per metre of the distance to home at the call, with `PilotOverride` when `pilot_override` becomes `True` and with `FcError(NOT_CONNECTED)` when the link is lost |
| `start_mission()` | requires `armed`, otherwise `FcError(REJECTED)`; `MAV_CMD_MISSION_START`; the autopilot switches to AUTO |
| `upload_mission(items)` | replaces the mission, see [Missions](#missions) |

Precision landing is active from `land(precision=True)` or `rtl(precision=True)` until the drone is on the ground, is disarmed, `pilot_override` becomes `True`, or the script calls another mode command. In a mission it is active in `AUTO` while `mission_progress` is a `Land(precision=True)` item. On PX4 the facade then switches to `AUTO.PRECLAND` itself, see [Missions](#missions); from there it is active as after `land(precision=True)`.

## d.fc: motion

Require `EXTERNAL`, otherwise `FcError(WRONG_MODE)`; `PilotOverride` while `pilot_override` is `True`. `goto_local` and `move` also require the drone armed and in the air: `FcError(REJECTED)` while not armed or while `state.landed` is `True`, with `detail` `not armed, call arm() and takeoff() first` or `on the ground, call takeoff() first`. Yaw is always sent, so the drone does not turn towards the target.

On PX4 `EXTERNAL` is OFFBOARD. `set_mode(EXTERNAL)` starts a thread that sends `SET_POSITION_TARGET_LOCAL_NED` at 10 Hz, first with the current position and heading. On the ground, disarmed or with `state.landed` `True`, the first target is 2 m below the current position: PX4 starts a takeoff when the target is above its position estimate, and the estimate drifts on the ground. The motors stay idle until `takeoff`, and PX4 disarms after `COM_DISARM_PRFLT` without one. The motion commands only replace the target. At a disarm in `EXTERNAL` the target moves to 2 m below the current position, so the next `arm()` does not climb. `set_mode(EXTERNAL)` while `EXTERNAL` is already set keeps the current target in the air, as ArduPilot does; on the ground or disarmed it sets the target 2 m below the current position. The stream stops when the mode is not `EXTERNAL`, when `pilot_override` becomes `True`, when no autopilot heartbeat arrives for 3 s, two missed PX4 heartbeats, on `land`, `rtl`, any other `set_mode` and `close()`. After a link loss of 3 s or more PX4 stays in its failsafe mode; a motion command or `set_mode(EXTERNAL)` starts the stream again. Apart from it, the facade transmits without a call from the script only the switch to `AUTO.PRECLAND` at a mission `Land(precision=True)` item and, on ArduPilot, the `EXTENDED_SYS_STATE` interval request. `move` is computed from the pose at the call.

| Member | Description |
|---|---|
| `takeoff(alt)` | `alt` above home; requires `armed`, otherwise `FcError(REJECTED)`, and `FcError(REJECTED)` when `state.landed` is `False`. ArduPilot: sends `MAV_CMD_NAV_TAKEOFF` and waits for `COMMAND_ACK`. PX4: sets the setpoint target at the current north and east, altitude from `HOME_POSITION` |
| `goto_local(north, east, down, yaw=None)` | point in the local frame; `yaw` absolute, `None` keeps the heading |
| `move(forward=0, right=0, up=0, yaw=None)` | offset from the current position in the drone's frame; `yaw` relative, positive clockwise, `None` no turn |

## Pilot override

The facade watches the autopilot from the script's first `set_mode`, `land`, `rtl`, `start_mission` or motion command. From then on `pilot_override` becomes `True` when:

- someone else changes the mode while the drone is armed, by RC, a GCS or an autopilot failsafe;
- the drone is disarmed without `disarm()` from the script, also when the link was down at that moment. This includes a disarm by RC, a GCS, a kill switch, crash detection, a failsafe and the autopilot's automatic disarm after arming without takeoff;
- PX4 reports flight termination, which the kill switch causes, also while the drone is still armed;
- a mode command of the script is waiting for its heartbeat and the heartbeat shows a third mode or a disarm; the call raises `PilotOverride`.

A disarm at the end of a landing the script ordered is the normal end of the flight. Such landings are `land()`, `rtl()`, the PX4 switch to `AUTO.PRECLAND` at a `Land(precision=True)` item, and a mission at a `Land` or `ReturnToLaunch` item, or after the last item when the mission ends with one of them. The facade's own switch to `AUTO.PRECLAND` does not set `pilot_override`. The disarm still sets `pilot_override` when:

- PX4 sends `Disarmed by <reason>` with a reason other than `landing`;
- otherwise, the drone moved down faster than 0.4 m/s from 0.5 s before the last armed heartbeat until 0.5 s after the disarmed heartbeat, or no vertical speed arrived in that time. The vertical speed comes from `LOCAL_POSITION_NED` and `GLOBAL_POSITION_INT`.

`pilot_override` stays `False` when:

- the mode changes while the drone is disarmed;
- PX4 switches from `AUTO` to `LOITER` after the last mission item;
- PX4 shows `EXTERNAL` again after a landing disarm.

While `pilot_override` is `True` motion commands and `arm()` raise `PilotOverride`, and the PX4 setpoint stream is stopped. `set_mode`, `land`, `rtl` and `start_mission` clear it when the heartbeat shows their mode.

Limitations:

- ArduCopter motor emergency stop is reported only when the autopilot disarms, `DISARM_DELAY`/2 seconds later, and never with `DISARM_DELAY` = 0. During a landing the script ordered it is not reported, because the drone is on the ground and still when it disarms.
- A kill or disarm just above the ground during a landing the script ordered can read as the end of the landing.
- On PX4 a pilot mode change in the last heartbeat period, up to 1 s, before the facade's switch to `AUTO.PRECLAND` at a mission `Land(precision=True)` item can be replaced by that switch. The facade does not send the switch again once a heartbeat shows another mode.
- A pilot who selects the mode the drone is already in is not detected. With ArduCopter an RC mode switch acts only when its position changes.
- After a mission ends, a switch from `AUTO` to `LOITER` is not reported on either autopilot.
- Detection takes up to 1 s, the heartbeat period. A disarm at the end of a landing the script ordered is decided 0.5 s after the disarmed heartbeat, at once when PX4 sent `Disarmed by` text. `arm()` and mode commands wait for that decision.
- After a link loss shorter than 3 s PX4 may have run a failsafe and returned to `EXTERNAL`; `pilot_override` stays `False`. After a longer loss the setpoint stream has stopped and PX4 stays in its failsafe mode; when the link returns the heartbeat shows that mode and `pilot_override` becomes `True`.
- A link loss during the descent of a landing the script ordered makes the normal end of that landing count as an override, because the last speed received before the loss is the descent speed.
- An unordered disarm on the ground counts as an override, also the autopilot's automatic disarm after arming without takeoff: ArduCopter after 10 s in GUIDED, PX4 after `COM_DISARM_PRFLT`.

## Precision landing

| Member | Input | Returns | Raises |
|---|---|---|---|
| `d.landing_target_pixel(u, v, height=None)` | target centre in buffer image pixels, x right, y down | distance source | `CalibrationError` for a missing or unfitting calibration, `CameraError`, `FcError` |
| `d.fc.landing_target(x, y, height=None)` | angles in radians from the optical axis: `x > 0` right, `y < 0` ahead | distance source | `FcError` |

Sends one `LANDING_TARGET` per call. Outside an active precision landing the call raises `FcError(WRONG_MODE)`. `height` is the height of the camera above the target in metres.

| Distance source | When | ArduPilot sends | PX4 sends |
|---|---|---|---|
| `"given"` | `height` passed | angles and the distance from `height` and the attitude | the target position in `MAV_FRAME_LOCAL_NED` from `height`, attitude and `pose` |
| `"rangefinder"` | downward `DISTANCE_SENSOR` < 0.5 s old and within its range for 0.5 s | angles, distance 0; ArduPilot uses its rangefinder | the target position in `MAV_FRAME_LOCAL_NED` from the `DISTANCE_SENSOR` distance, attitude and `pose`, as for `"given"` |
| `"altitude"` | ArduPilot only: no `height`, no rangefinder | angles and the distance from altitude above home and attitude; `FcError` if either is older than 1 s or the target is not below the drone | `FcError(NO_RANGEFINDER)` |

- `"altitude"` assumes the target at home elevation; on a roof or slope pass `height`.
- The top of the buffer image must point to the nose; set the rotation on the Camera page.
- ArduPilot applies `PLND_YAW_ALIGN`, `PLND_CAM_POS_*` and `PLND_LAG`; do not correct for them in the script.
- PX4: the facade takes the camera at the centre of the drone. PX4 uses the position without a landing target estimator; `LTEST_*` parameters have no effect.
- PX4 uses the `LANDING_TARGET` time, taken from the Pi monotonic clock, only after MAVLink `TIMESYNC` has converged on the facade's link; before that it uses the time of reception. Another component on the same link that answers `TIMESYNC` with a different clock shifts the target times.

### Required parameters

The facade reads these parameters, once per connection, and never sets them. `FcError(NOT_CONFIGURED)` names the parameter in `detail`; no reply to the read gives `FcError(TIMEOUT)`.

| Call | ArduPilot | PX4 |
|---|---|---|
| `land(precision=True)`, `rtl(precision=True)`, `upload_mission` with `Land(precision=True)` | `PLND_ENABLED = 1`, `PLND_TYPE = 1` | `VTE_EN = 0` when the parameter exists |
| `rtl()`, `rtl(precision=True)` | none | `RTL_PLD_MD = 0`; other values make PX4 land with precision at the end of every RTL |

`VTE_EN` exists on PX4 builds that include `vision_target_estimator`, for example the PX4 SITL build. With `VTE_EN = 1` that module publishes its own target position, also from the mission land position, and in SITL the drone landed 1.2 to 10.6 m from the target. Default PX4 builds for flight controller boards do not include it; PX4 then answers the read with `PARAM_ERROR` and the facade goes on.

Recommended on PX4: `PLD_MAX_SRCH = 0`. The drone then lands without climbing to search after losing the target, as ArduPilot does with `PLND_STRICT = 0`. For a target that is never seen, see [Target lost during precision landing](#target-lost-during-precision-landing).

### Target lost during precision landing

The autopilot, not the facade, decides what happens when the target is no longer reported. The facade sends nothing for a lost target. Default values are those of ArduCopter 4.6.3 and PX4 1.18.0. The results below are from their SITL, with the target lost at 4 m.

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

PX4:

| Parameter | Default | Controls |
|---|---|---|
| `PLD_BTOUT` | 5 s | time without a measurement after which the target counts as lost |
| `PLD_HACC_RAD` | 0.2 m | horizontal distance to the target below which the descent starts |
| `PLD_FAPPR_ALT` | 0.1 m | height above the target of the final approach; there the target counts as lost after 0.5 s |
| `PLD_SRCH_ALT` | 10 m | height above home of the search for a lost target |
| `PLD_SRCH_TOUT` | 10 s | duration of one search; 0 lands without searching |
| `PLD_MAX_SRCH` | 3 | number of searches; 0 lands without searching |

- Default values: the vehicle kept descending towards the last target position for `PLD_BTOUT`, climbed to `PLD_SRCH_ALT`, searched for `PLD_SRCH_TOUT` and landed where it was.
- `PLD_MAX_SRCH = 0`: the vehicle kept descending and landed without climbing.

Closest behaviour on both, the vehicle lands without climbing after losing the target: ArduPilot `PLND_STRICT = 0`, PX4 `PLD_MAX_SRCH = 0`.

Target never seen: ArduPilot `LAND` lands vertically where the precision landing started. PX4 `AUTO.PRECLAND` waits over the start point, climbs to `PLD_SRCH_ALT`, searches for `PLD_SRCH_TOUT` and lands at the start point. `PLD_MAX_SRCH = 0` does not prevent this first search; `PLD_SRCH_TOUT = 0` does. In SITL the PX4 drone landed 2.4 to 3.4 m from the target with the default values.

## Missions

`d.fc.upload_mission([...])`. Positions: degrees, altitude above home. ArduPilot gets a home placeholder at sequence 0; `mission_progress` counts from the first item on both autopilots. The last upload wins, also one from Mission Planner or QGroundControl.

| Item | Notes |
|---|---|
| `Takeoff(alt)` | climbs at the current position |
| `Waypoint(lat, lon, alt, hold=0)` | `hold` in seconds |
| `LoiterTime(seconds, lat=0, lon=0, alt=0)` | lat and lon 0: position of the previous item; alt 0: altitude of the previous item |
| `Land(lat=0, lon=0, precision=False)` | lat and lon 0: position of the previous item; `precision=True`: the facade accepts `landing_target` while the item is current in `AUTO` |
| `ReturnToLaunch()` | |

After the last item of a mission that does not land, ArduPilot stays in `AUTO` and PX4 switches to `AUTO.LOITER`: `state.mode` is `LOITER`.

ArduPilot takes lat, lon and alt 0 as the current position and altitude. PX4 takes them as 0 N 0 E and home altitude, so the facade fills them in at upload: `Takeoff` with the current position from `GLOBAL_POSITION_INT`, `Land` and `LoiterTime` with the values of the previous item. On PX4 `upload_mission` raises `FcError(MISSION_REJECTED)` for a `Takeoff` without a current GPS position and for a `Land` or `LoiterTime` with lat and lon 0 as the first item or after `ReturnToLaunch`.

`Land(precision=True)`:

- ArduPilot: the item has `PRECISION_LAND_MODE` opportunistic. The autopilot flies to the land position and lands on the target.
- PX4: the item is a plain landing. When the drone is in `AUTO`, the autopilot reports the mission active with this item current and the drone is less than 2 m horizontally from the land position, the facade switches to `AUTO.PRECLAND`, the same mode as `land(precision=True)`. `state.mode` is then `LAND`. The target must be in view from there. A mode command of the script and a pilot override before the switch cancel it.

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

| Name | ArduCopter | PX4 | `set_mode` |
|---|---|---|---|
| `EXTERNAL` | GUIDED, GUIDED_NOGPS | OFFBOARD | yes, GUIDED or OFFBOARD |
| `AUTO` | AUTO | AUTO.MISSION | yes |
| `LOITER` | LOITER, BRAKE | AUTO.LOITER | yes |
| `RTL` | RTL, SMART_RTL, AUTO_RTL | AUTO.RTL | yes |
| `LAND` | LAND | AUTO.LAND, AUTO.PRECLAND | yes, PX4 AUTO.LAND |
| `POSITION` | POSHOLD | POSCTL | no |
| `ALTITUDE` | ALT_HOLD | ALTCTL | no |
| `STABILIZED` | STABILIZE | STABILIZED, MANUAL | no |
| `ACRO` | ACRO | ACRO | no |
| `OTHER` | other modes, for example `CIRCLE` | other modes, for example `TAKEOFF` | no |

## Errors

`FcError.reason` is an `FcReason`; `FcError.detail` is the autopilot's own text or `None`. For `REJECTED` and `MISSION_REJECTED` it is the `STATUSTEXT` received after the command was sent, for example `PreArm: GPS not healthy`; the facade waits up to 0.5 s after the refusal for it, because ArduPilot sends the text after the refusal. Without one it is the last `STATUSTEXT` from the last 2 s.

| `reason` | When |
|---|---|
| `NOT_CONNECTED` | no autopilot heartbeat, or the link was lost during `rtl(precision=True)` |
| `IN_USE` | another process holds the `d.fc` lock |
| `UNSUPPORTED_VEHICLE` | autopilot other than ArduPilot or PX4, or not a multicopter |
| `WRONG_MODE` | motion command outside `EXTERNAL`; `landing_target` outside an active precision landing |
| `REJECTED` | `COMMAND_ACK` other than accepted; mode that cannot be set; `takeoff`, `rtl` or `start_mission` while not armed; `takeoff` in the air; `goto_local` or `move` while not armed or with `state.landed` `True` |
| `TIMEOUT` | no `COMMAND_ACK`, no mission reply, no parameter reply, or `rtl(precision=True)` did not reach home in time |
| `MODE_NOT_CONFIRMED` | mode accepted, heartbeat does not show it within 3 s |
| `ARM_NOT_CONFIRMED` | arm or disarm accepted, heartbeat does not show it within 3 s |
| `MISSION_REJECTED` | mission upload refused; PX4: `Takeoff` without a current GPS position, `Land` or `LoiterTime` without lat and lon and without a previous item |
| `NO_TELEMETRY` | data needed for the call is missing or older than 1 s: pose, attitude, global position; no `HOME_POSITION` within 2 s of the request |
| `TARGET_NOT_BELOW` | the line of sight does not point below the drone; `landing_target` with `height` 0 or less |
| `NO_RANGEFINDER` | PX4: `landing_target` without `height` and without a downward rangefinder |
| `NOT_CONFIGURED` | a parameter from [Required parameters](#required-parameters) has the wrong value |
| `PILOT_OVERRIDE` | `PilotOverride` |

NaN or infinity in a position, offset, yaw, altitude, angle, pixel, height or mission item value raises `ValueError` before anything is sent.

## Differences between ArduPilot and PX4

| Situation | ArduPilot | PX4 |
|---|---|---|
| Script dies in `EXTERNAL` | hovers at the last target | failsafe after `COM_OF_LOSS_T` |
| Link loss of 3 s or more in `EXTERNAL` | stays in GUIDED at the last target; `pilot_override` stays `False` | failsafe after `COM_OF_LOSS_T`, the setpoint stream stops; `pilot_override` is `True` when the link returns |
| Target lost during precision landing | `PLND_*` | `PLD_*` |
| `landing_target` without `height` and without a rangefinder | distance from altitude | `FcError(NO_RANGEFINDER)` |
| `landing_target` message | angles and distance | target position in `MAV_FRAME_LOCAL_NED` |
| Camera offset | `PLND_CAM_POS_*` | camera at the centre of the drone |
| `FcError.detail` | ArduPilot texts | PX4 texts |
| `OTHER` names | ArduPilot mode names | PX4 mode names |
| Telemetry rates | `SRn_*` or `MAVn_*` | `MAV_n_*` |
| `EXTERNAL` | GUIDED, one message per command | OFFBOARD, setpoint stream at 10 Hz |
| Mission home placeholder | inserted at sequence 0 | none |
| Mission lat, lon, alt 0 | the autopilot uses the current position | the facade fills in the current position for `Takeoff` and the previous item for `Land` and `LoiterTime` |
| Mission `Land(precision=True)` | `PRECISION_LAND_MODE` in the item | the facade switches to `AUTO.PRECLAND` 2 m from the land position |
| Kill switch or motor emergency stop | `pilot_override` at the autopilot's disarm, `DISARM_DELAY`/2 later; not during a landing the script ordered | `pilot_override` at the next heartbeat |
| Disarm reason | not sent | `Disarmed by <reason>` while a GCS is connected on the link |
| Precision landing, target never seen | lands vertically | searches at `PLD_SRCH_ALT`, then lands at the start point; `PLD_SRCH_TOUT = 0` lands without the search |
| Mission ends without a landing | stays in `AUTO` | switches to `LOITER` |
| `state.mode` after the disarm at the end of a landing | stays `LAND` or `RTL`; `AUTO` after a mission | switches back to the mode before `land()` or `rtl()`, `EXTERNAL` when the script flew in `EXTERNAL`; `AUTO` after a mission |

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
| Errors | `FcError(message, reason, detail)`, `PilotOverride` subclass of `FcError`, `CameraError`, `CalibrationError` subclass of `CameraError` |

## Internals

- `d.fc` connects to the reserved router output `facade`, `udpout:127.0.0.1:14542`, as 1/192 with a 1 Hz heartbeat; the Flight Controller page shows "Drone-facade: Connected (1/192)".
- Lock: `flock` on `/run/lock/rpanion-drone-fc.lock`.
- Autopilot: heartbeat from component 1 with `autopilot` ArduPilot or PX4; multicopters only.
- `pose_at`: linear interpolation of position, spherical of attitude; autopilot time converted to the Pi clock, history cleared on autopilot restart.
- Dependencies: `python3-numpy`, `python3-yaml` for calibration, `python3-opencv` for `gray()`, `bgr()` and `landing_target_pixel` only, pymavlink from the `.deb`.
- Import path: the .deb installs `/usr/lib/python3/dist-packages/rpanion.pth`, which adds `/usr/share/rpanion-server/app/python/lib` to the system `python3`. From a repository checkout: `export PYTHONPATH=python/lib`.
- Tests: `npm run testpython`, with a fake autopilot over UDP.
