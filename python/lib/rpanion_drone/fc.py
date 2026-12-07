"""d.fc: ArduCopter and PX4 through MAVLink (mavlink_link).

Nothing here acts without a call from the script, except the PX4 OFFBOARD setpoint stream
(setpoints.py), which resends the script's target. Telemetry rates are set on the autopilot
(SRn_* up to ArduCopter 4.6, MAVn_* from 4.7); the facade requests only EXTENDED_SYS_STATE on
ArduPilot, once per connection and after an autopilot reboot.
"""

from __future__ import annotations

import bisect
import collections
import logging
import math
import operator
import threading
import time
from typing import Callable, Iterable, List, Optional, Tuple, Union

from .backends import fill_mission
from .mavlink_link import DEFAULT_LOCK_PATH, DEFAULT_URL, Link
from .mission import Land, MissionItem, ReturnToLaunch, Takeoff
from .setpoints import Setpoint, SetpointLoop
from .types import Battery, FcError, FcReason, FcState, FlightMode, GeoPoint, Pose, Stamp, finite

log = logging.getLogger("rpanion_drone.fc")

_NS = 1_000_000_000

# both autopilots send the heartbeat at 1 Hz: one lost heartbeat keeps the connection; the PX4
# OFFBOARD setpoint stream also stops after this time
CONNECTION_TIMEOUT_S = 3.0
HISTORY_NS = 5 * _NS
CLOCK_WINDOW_NS = 5 * _NS
# a smaller step back is reordering between messages, not a reboot
REBOOT_STEP_NS = 1 * _NS
MODE_CONFIRM_TIMEOUT_S = 3.0
HOME_WAIT_S = 2.0
LANDED_MAX_AGE_S = 2.0
MSG_ID_EXTENDED_SYS_STATE = 245
LANDED_INTERVAL_US = 200_000
MISSION_STATE_NO_MISSION = 1
MISSION_STATE_NOT_STARTED = 2
MISSION_STATE_ACTIVE = 3
MISSION_STATE_COMPLETE = 5

# SET_POSITION_TARGET_LOCAL_NED: position and yaw. Yaw is never ignored: ArduCopter then turns
# the nose towards the target.
TYPE_MASK_POSITION_YAW = 8 | 16 | 32 | 64 | 128 | 256 | 2048

# ArduPilot precland uses the rangefinder after >= 5 good readings; 0.5 s at 10 Hz
RANGEFINDER_STREAK_S = 0.5
RANGEFINDER_MAX_AGE_S = 0.5
TELEMETRY_MAX_AGE_S = 1.0
MIN_NED_DOWN = 0.1
MIN_ALTITUDE_M = 0.1
DONE_RADIUS_M = 0.5
# Drone.track and Drone.hover: at most 20 detector calls a second
FEED_PERIOD_S = 0.05
# ArduCopter RCx_OPTION 39 through MAV_CMD_DO_AUX_FUNCTION; param2 0 low, 2 high
AUX_PRECISION_LOITER = 39
AUX_SWITCH_LOW, AUX_SWITCH_HIGH = 0, 2
# WGS84 equatorial radius
EARTH_RADIUS_M = 6378137.0
_PARAM_OPS = {"==": operator.eq, ">=": operator.ge, ">": operator.gt, "<=": operator.le}


# ---- time and interpolation ----

class ClockSync:
    """Offset from autopilot boot time to CLOCK_MONOTONIC: lower envelope of recv - boot over a window."""

    def __init__(self, window_ns: int = CLOCK_WINDOW_NS):
        self._window_ns = window_ns
        # (recv_ns, recv_ns - boot_ns), offsets increasing
        self._samples: collections.deque = collections.deque()
        self._last_boot: Optional[int] = None

    @property
    def offset(self) -> Optional[int]:
        return self._samples[0][1] if self._samples else None

    def update(self, boot_ns: int, recv_ns: int) -> bool:
        """Returns True when boot time went back (autopilot reboot) and the window was cleared."""
        reset = self._last_boot is not None and boot_ns < self._last_boot - REBOOT_STEP_NS
        if reset:
            self._samples.clear()
        if self._last_boot is None or reset or boot_ns > self._last_boot:
            self._last_boot = boot_ns
        diff = recv_ns - boot_ns
        while self._samples and self._samples[-1][1] >= diff:
            self._samples.pop()
        self._samples.append((recv_ns, diff))
        while self._samples[0][0] < recv_ns - self._window_ns:
            self._samples.popleft()
        return reset


def _lerp(a, b, f):
    return tuple(x + f * (y - x) for x, y in zip(a, b))


def _slerp(q0, q1, f):
    dot = sum(a * b for a, b in zip(q0, q1))
    if dot < 0.0:
        q1 = tuple(-c for c in q1)
        dot = -dot
    if dot > 0.9995:
        q = _lerp(q0, q1, f)
    else:
        theta = math.acos(dot)
        s = math.sin(theta)
        w0 = math.sin((1.0 - f) * theta) / s
        w1 = math.sin(f * theta) / s
        q = tuple(w0 * a + w1 * b for a, b in zip(q0, q1))
    norm = math.sqrt(sum(c * c for c in q))
    return tuple(c / norm for c in q)


def euler_to_quat(roll: float, pitch: float, yaw: float) -> Tuple[float, float, float, float]:
    """(w, x, y, z), ZYX order."""
    cr, sr = math.cos(roll / 2), math.sin(roll / 2)
    cp, sp = math.cos(pitch / 2), math.sin(pitch / 2)
    cy, sy = math.cos(yaw / 2), math.sin(yaw / 2)
    return (cr * cp * cy + sr * sp * sy,
            sr * cp * cy - cr * sp * sy,
            cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy)


def quat_to_euler(q) -> Tuple[float, float, float]:
    w, x, y, z = q
    roll = math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y))
    pitch = math.asin(max(-1.0, min(1.0, 2 * (w * y - z * x))))
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    return roll, pitch, yaw


def _body_to_ned(euler, v) -> Tuple[float, float, float]:
    """Body FRD vector rotated to NED (ZYX roll, pitch, yaw)."""
    roll, pitch, yaw = euler
    cr, sr, cp, sp = math.cos(roll), math.sin(roll), math.cos(pitch), math.sin(pitch)
    cy, sy = math.cos(yaw), math.sin(yaw)
    x, y, z = v
    return (cp * cy * x + (sr * sp * cy - cr * sy) * y + (cr * sp * cy + sr * sy) * z,
            cp * sy * x + (sr * sp * sy + cr * cy) * y + (cr * sp * sy - sr * cy) * z,
            -sp * x + sr * cp * y + cr * cp * z)


class History:
    """Time-ordered samples covering window_ns before the newest one."""

    def __init__(self, interpolate: Callable, window_ns: int = HISTORY_NS):
        self._interpolate = interpolate
        self._window_ns = window_ns
        self._times: List[int] = []
        self._values: list = []

    def __len__(self) -> int:
        return len(self._times)

    def clear(self) -> None:
        self._times.clear()
        self._values.clear()

    def last(self):
        return (self._times[-1], self._values[-1]) if self._times else None

    def add(self, t: int, value) -> bool:
        """False when the sample is not newer than the last one."""
        if self._times and t <= self._times[-1]:
            return False
        self._times.append(t)
        self._values.append(value)
        cut = bisect.bisect_left(self._times, t - self._window_ns)
        if cut:
            del self._times[:cut]
            del self._values[:cut]
        return True

    def at(self, t: int):
        """Interpolated value at t, or None outside the stored range."""
        if not self._times or t < self._times[0] or t > self._times[-1]:
            return None
        i = bisect.bisect_left(self._times, t)
        if self._times[i] == t:
            return self._values[i]
        t0, t1 = self._times[i - 1], self._times[i]
        return self._interpolate(self._values[i - 1], self._values[i], (t - t0) / (t1 - t0))


# ---- facade ----

class FlightController:
    """Autopilot state, pose history and commands.

    takeoff() enters EXTERNAL and arms. goto, goto_from_home and move need EXTERNAL and the vehicle armed and
    in the air. A call that finds or sees another mode or arm state than it needs raises FcError(WRONG_STATE).
    wait_done() waits for the last motion, landing or start_mission() command.
    """

    def __init__(self, url: str = DEFAULT_URL, lock_path: str = DEFAULT_LOCK_PATH,
                 rangefinder_id: Optional[int] = None):
        self._cond = threading.Condition()
        self._heartbeat_ns: Optional[int] = None
        self._armed: Optional[bool] = None
        self._mode: Optional[FlightMode] = None
        self._battery: Optional[Battery] = None
        self._gps: Optional[GeoPoint] = None
        self._gps_ns: Optional[int] = None
        self._euler: Optional[Tuple[float, float, float]] = None
        self._euler_ns: Optional[int] = None
        self._position_ns: Optional[int] = None
        self._rangefinder_id = rangefinder_id
        self._rf_last_ns: Optional[int] = None
        self._rf_streak_ns: Optional[int] = None
        self._rf_distance_m = 0.0
        self._mission_seq: Optional[int] = None
        self._mission_state = 0
        # MISSION_CURRENT other than COMPLETE since start_mission(): COMPLETE of the previous mission can
        # arrive after MISSION_START
        self._mission_restarted = False
        # None, False: the mission on the autopilot was not uploaded by this instance
        self._mission_len: Optional[int] = None
        self._mission_ends_landing = False
        self._landed_state: Optional[int] = None
        self._landed_ns: Optional[int] = None
        self._home: Optional[Tuple[float, float, float]] = None
        # operation for wait_done: ("point", target), ("landing", mode set by land()/rtl(), None once
        # the PX4 precland switch was tried) or ("mission", (ends with Land or ReturnToLaunch, index of
        # the last item or None))
        self._op: Optional[Tuple[str, Union[Setpoint, FlightMode, Tuple[bool, Optional[int]], None]]] = None
        self._custom_mode: Optional[int] = None
        self._mission_starts_with_takeoff = False
        self._configured = False
        self._params = {}
        self._clock = ClockSync()
        self._positions = History(_lerp)
        self._attitudes = History(_slerp)

        # one mode command at a time
        self._mode_lock = threading.RLock()
        # PX4 set_mode(EXTERNAL) from the stream start to the end of the switch
        self._entering_external = False

        self._landed_interval_requested = False
        self._closed = False
        self._setpoints = SetpointLoop(self._send_setpoint, alive=self._heard)
        self._link = Link(url, lock_path, self._on_message)

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        self._setpoints.stop()
        self._link.close()

    # -- telemetry (receive thread) --

    def _on_message(self, msg, recv_ns: int) -> None:
        mtype = msg.get_type()
        with self._cond:
            if mtype == "HEARTBEAT":
                self._on_heartbeat(msg, recv_ns)
            elif mtype == "LOCAL_POSITION_NED":
                self._positions.add(self._boot_ns(msg.time_boot_ms, recv_ns), (msg.x, msg.y, msg.z))
                self._position_ns = recv_ns
                self._cond.notify_all()
            elif mtype == "ATTITUDE":
                self._attitudes.add(self._boot_ns(msg.time_boot_ms, recv_ns),
                                    euler_to_quat(msg.roll, msg.pitch, msg.yaw))
                self._euler, self._euler_ns = (msg.roll, msg.pitch, msg.yaw), recv_ns
            elif mtype == "GLOBAL_POSITION_INT":
                self._gps = GeoPoint(msg.lat / 1e7, msg.lon / 1e7, msg.alt / 1000.0, msg.relative_alt / 1000.0)
                self._gps_ns = recv_ns
            elif mtype == "DISTANCE_SENSOR":
                self._on_distance_sensor(msg, recv_ns)
            elif mtype == "SYS_STATUS":
                self._battery = Battery(
                    None if msg.voltage_battery == 0xFFFF else msg.voltage_battery / 1000.0,
                    None if msg.battery_remaining < 0 else msg.battery_remaining / 100.0)
            elif mtype == "MISSION_CURRENT":
                self._mission_seq = msg.seq
                self._mission_state = msg.mission_state
                if msg.mission_state != MISSION_STATE_COMPLETE:
                    self._mission_restarted = True
                self._cond.notify_all()
            elif mtype == "EXTENDED_SYS_STATE":
                self._landed_state, self._landed_ns = msg.landed_state, recv_ns
            elif mtype == "HOME_POSITION":
                self._home = (msg.x, msg.y, msg.z)
                self._cond.notify_all()

    def _boot_ns(self, time_boot_ms: int, recv_ns: int) -> int:
        boot_ns = time_boot_ms * 1_000_000
        if self._clock.update(boot_ns, recv_ns):
            log.warning("autopilot time went back (reboot), pose history cleared")
            self._positions.clear()
            self._attitudes.clear()
            self._request_landed_interval_locked()
        return boot_ns

    def _request_landed_interval_locked(self) -> bool:
        """False when the autopilot is not known yet."""
        link = getattr(self, "_link", None)  # the first message can arrive before __init__ sets it
        if link is None:
            return False
        try:
            if not link.backend.requests_landed_interval or self._closed:
                return True
        except FcError:
            return False
        # command_long waits for the COMMAND_ACK from the receive thread
        threading.Thread(target=self._request_landed_interval, name="rpanion-fc-interval", daemon=True).start()
        return True

    def _request_landed_interval(self) -> None:
        try:
            self._link.command_long(self._link.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, MSG_ID_EXTENDED_SYS_STATE,
                                    LANDED_INTERVAL_US)
        except (FcError, OSError) as exc:
            log.warning("EXTENDED_SYS_STATE interval request failed, state.landed stays None: %s", exc)

    def _on_distance_sensor(self, msg, recv_ns: int) -> None:
        if msg.orientation != 25:  # MAV_SENSOR_ROTATION_PITCH_270
            return
        if self._rangefinder_id is None:
            self._rangefinder_id = msg.id
        elif msg.id != self._rangefinder_id:
            return
        if self._rf_last_ns is not None and recv_ns - self._rf_last_ns > RANGEFINDER_MAX_AGE_S * _NS:
            self._rf_streak_ns = None
        self._rf_last_ns = recv_ns
        if msg.min_distance < msg.current_distance < msg.max_distance:
            if self._rf_streak_ns is None:
                self._rf_streak_ns = recv_ns
            self._rf_distance_m = msg.current_distance / 100.0
        else:
            self._rf_streak_ns = None

    def _on_heartbeat(self, msg, recv_ns: int) -> None:
        self._heartbeat_ns = recv_ns
        if not self._landed_interval_requested:
            self._landed_interval_requested = self._request_landed_interval_locked()
        armed = bool(msg.base_mode & 128)  # MAV_MODE_FLAG_SAFETY_ARMED
        if self._armed and not armed:
            # PX4 shows OFFBOARD again after a disarm
            self._setpoints.stop()
        self._armed = armed
        try:
            mode = self._link.backend.decode_mode(msg.custom_mode)
        except FcError:
            mode = None  # unsupported autopilot
        self._mode = mode
        self._custom_mode = msg.custom_mode
        # kept while switching into EXTERNAL: heartbeats still show the old mode
        if mode != FlightMode.EXTERNAL and not self._entering_external:
            self._setpoints.stop()
        self._cond.notify_all()

    # -- state --

    def _heard(self) -> bool:
        """Heartbeat within CONNECTION_TIMEOUT_S; without the lock, for the setpoint thread."""
        last = self._heartbeat_ns
        return last is not None and time.monotonic_ns() - last < CONNECTION_TIMEOUT_S * _NS

    def _connected_locked(self) -> bool:
        return self._heard()

    @property
    def state(self) -> FcState:
        with self._cond:
            # last heartbeat values are stale after the link is lost
            if not self._connected_locked():
                return FcState(connected=False, armed=None, mode=None, battery=None)
            return FcState(connected=True, armed=self._armed, mode=self._mode, battery=self._battery,
                           landed=self._landed_locked())

    def _landed_locked(self) -> Optional[bool]:
        if self._landed_ns is None or time.monotonic_ns() - self._landed_ns > LANDED_MAX_AGE_S * _NS:
            return None
        # MAV_LANDED_STATE: 1 on ground; 2 in air, 3 takeoff, 4 landing
        return {1: True, 2: False, 3: False, 4: False}.get(self._landed_state)

    @property
    def gps(self) -> Optional[GeoPoint]:
        with self._cond:
            return self._gps

    @property
    def pose(self) -> Optional[Pose]:
        """Newest position and attitude."""
        with self._cond:
            offset = self._clock.offset
            position, attitude = self._positions.last(), self._attitudes.last()
        if offset is None or position is None or attitude is None:
            return None
        return Pose(Stamp(position[0] + offset), *position[1], *quat_to_euler(attitude[1]))

    def pose_at(self, stamp) -> Optional[Pose]:
        """Pose at a capture time (Stamp or monotonic ns); None outside the last 5 s of telemetry."""
        if isinstance(stamp, Stamp):
            mono = stamp.mono_ns
        elif isinstance(stamp, int) and not isinstance(stamp, bool):
            mono = stamp
        else:
            raise TypeError("stamp must be a Stamp or monotonic nanoseconds")
        with self._cond:
            offset = self._clock.offset
            if offset is None:
                return None
            position = self._positions.at(mono - offset)
            attitude = self._attitudes.at(mono - offset)
        if position is None or attitude is None:
            return None
        return Pose(Stamp(mono), *position, *quat_to_euler(attitude))

    @property
    def mission_progress(self) -> Optional[int]:
        """Index in the uploaded item list of the current mission item in AUTO; None in other modes,
        while disarmed or on the ground, before MISSION_CURRENT, before the start and after the end."""
        with self._cond:
            seq, state, count = self._mission_seq, self._mission_state, self._mission_len
            armed, mode, landed = self._armed, self._mode, self._landed_locked()
        # ArduCopter resets the mission to its first item at touchdown, before the disarm
        if not armed or landed is True:
            return None
        if seq is None or mode != FlightMode.AUTO or state in (MISSION_STATE_NO_MISSION, MISSION_STATE_NOT_STARTED,
                                                               MISSION_STATE_COMPLETE):
            return None
        try:
            index = self._link.backend.mission_index(seq)
        except FcError:
            return None
        return index if index is not None and (count is None or index < count) else None

    # -- parameters and home --

    def _param(self, name: str) -> float:
        """Parameter value, read once per connection."""
        with self._cond:
            if name in self._params:
                return self._params[name]
        value = self._link.read_param(name)
        with self._cond:
            self._params[name] = value
        return value

    def _optional_param(self, name: str) -> Optional[float]:
        """Parameter value, None when the autopilot reports it does not exist; read once per connection."""
        with self._cond:
            if name in self._params:
                return self._params[name]
        value = self._link.read_param(name, missing_ok=True)
        with self._cond:
            self._params[name] = value
        return value

    def _home_ned(self) -> Tuple[float, float, float]:
        """Home in local NED from HOME_POSITION; requested once when it has not arrived."""
        with self._cond:
            if self._home is not None:
                return self._home
        self._link.request_message(242)  # HOME_POSITION
        with self._cond:
            if not self._cond.wait_for(lambda: self._home is not None, timeout=HOME_WAIT_S):
                raise FcError("no HOME_POSITION from the autopilot", FcReason.NO_TELEMETRY)
            return self._home

    def _check_config(self) -> None:
        """FcError(NOT_CONFIGURED) listing every required parameter with a wrong value; checked until it passes."""
        if self._configured:
            return
        self._require()
        required = self._link.backend.required_params
        try:
            wrong = []
            for name, op, wanted, optional in required:
                value = self._optional_param(name) if optional else self._param(name)
                if value is not None and not _PARAM_OPS[op](value, wanted):
                    wrong.append("{0}={1:g}, needs {0} {2} {3:g}".format(name, value, op, wanted))
            if wrong:
                raise FcError("autopilot parameters: " + "; ".join(wrong), FcReason.NOT_CONFIGURED)
        except BaseException:
            # read again at the next call, after the user fixed them
            with self._cond:
                for name, _, _, _ in required:
                    self._params.pop(name, None)
            raise
        self._configured = True

    # -- checks --

    def _require(self) -> Tuple[int, int]:
        target = self._link.target()
        with self._cond:
            if not self._connected_locked():
                raise FcError("flight controller not connected", FcReason.NOT_CONNECTED)
        return target

    def _check_external_locked(self) -> None:
        if self._mode != FlightMode.EXTERNAL:
            raise FcError("flight mode is {0}, EXTERNAL is required".format(self._mode), FcReason.WRONG_STATE)

    def _require_external(self) -> Tuple[int, int]:
        target = self._require()
        with self._cond:
            self._check_external_locked()
        return target

    def _wait_locked(self, done: Callable[[], bool], valid: Callable[[], Optional[str]],
                     timeout_s: Optional[float], what: str) -> None:
        """Waits with self._cond held until done(); valid() returning a text ends it with WRONG_STATE."""
        deadline = None if timeout_s is None else time.monotonic_ns() + int(timeout_s * _NS)
        while True:
            if self._closed or not self._connected_locked():
                raise FcError("flight controller not connected", FcReason.NOT_CONNECTED)
            if done():
                return
            problem = valid()
            if problem is not None:
                raise FcError(problem, FcReason.WRONG_STATE)
            now = time.monotonic_ns()
            if deadline is not None and now >= deadline:
                raise FcError("{0} not done within {1:.0f} s".format(what, timeout_s), FcReason.TIMEOUT)
            # wakes at the latest when the connection would time out
            wake = self._heartbeat_ns + int(CONNECTION_TIMEOUT_S * _NS)
            if deadline is not None:
                wake = min(wake, deadline)
            self._cond.wait(max(wake - now, 0) / _NS)

    def _require_pose(self) -> Pose:
        pose = self.pose
        if pose is None:
            raise FcError("no pose from the autopilot, EXTERNAL needs position and attitude", FcReason.NO_TELEMETRY)
        return pose

    # -- modes and arming --

    def set_mode(self, mode: FlightMode) -> None:
        """EXTERNAL or LOITER; returns when the autopilot heartbeat shows the mode.

        EXTERNAL needs the vehicle disarmed or in the air. On PX4 the setpoint stream starts at the current
        position before the mode command. In the air the target is the current position.
        """
        if not isinstance(mode, FlightMode):
            raise TypeError("mode must be a FlightMode")
        if mode not in FlightMode.SETTABLE:
            raise FcError("mode {0} cannot be set, use land(), rtl() or start_mission()".format(mode),
                          FcReason.REJECTED, "use land(), rtl() or start_mission()")
        self._require()
        if mode != FlightMode.EXTERNAL:
            self._set_mode(mode)
            with self._cond:
                self._op = None
            return
        with self._cond:
            self._check_external_entry_locked()
        self._check_config()
        self._enter_external()

    def _enter_external(self, check: Optional[Callable[[], None]] = None) -> None:
        """set_mode(EXTERNAL) after the config check; ends the operation.

        `check` raises FcError with self._cond held, before the stream starts and where the mode command
        reads the mode at the call."""
        px4 = self._link.backend.uses_setpoint_loop
        with self._mode_lock:
            with self._cond:
                if check is not None:
                    check()
                airborne = self._check_external_entry_locked()
                pose = self._require_pose() if px4 or airborne else None
                here = None if pose is None else Setpoint(pose.north, pose.east, pose.down, pose.yaw)
                if px4:
                    self._entering_external = True
                    try:
                        # PX4 refuses OFFBOARD without setpoints
                        self._start_stream_locked(here)
                    except BaseException:
                        self._entering_external = False
                        raise
            try:
                self._set_mode(FlightMode.EXTERNAL, check=check)
            finally:
                with self._cond:
                    self._entering_external = False
                    # heartbeats after the wait and before this point did not stop the stream
                    if self._mode != FlightMode.EXTERNAL:
                        self._setpoints.stop()
            with self._cond:
                self._op = None

    def _check_external_entry_locked(self) -> bool:
        """True when armed; WRONG_STATE when armed on the ground."""
        if self._armed and self._landed_locked() is True:
            raise FcError("vehicle is armed on the ground", FcReason.WRONG_STATE, "armed on the ground")
        return bool(self._armed)

    def _set_mode(self, mode: FlightMode, check: Optional[Callable[[], None]] = None) -> None:
        self._switch(mode, self._link.mavlink.MAV_CMD_DO_SET_MODE, *self._link.backend.set_mode_params(mode),
                     check=check)

    def _switch(self, mode: FlightMode, command: int, *params: float, custom_mode: Optional[int] = None,
                check: Optional[Callable[[], None]] = None) -> None:
        """Mode command, resent only while the heartbeat shows the mode at the call or `mode`; returns
        when the heartbeat shows `mode`, and `custom_mode` when given. A disarm of a vehicle armed at the
        call ends it. `check` raises FcError with self._cond held, where the mode at the call is read."""
        self._require()
        with self._mode_lock:
            with self._cond:
                if check is not None:
                    check()
                start, was_armed = self._mode, self._armed
            allowed = (start, mode)
            self._link.command_long(command, *params, keep_sending=lambda: self._mode in allowed)

            def valid() -> Optional[str]:
                if self._mode not in allowed:
                    return "flight mode changed to {0} while switching to {1}".format(self._mode, mode)
                if was_armed and not self._armed:
                    return "vehicle disarmed while switching to {0}".format(mode)
                return None

            def done() -> bool:
                return self._mode == mode and (custom_mode is None or self._custom_mode == custom_mode)
            with self._cond:
                self._wait_locked(done, valid, MODE_CONFIRM_TIMEOUT_S, "mode {0}".format(mode))

    def land(self) -> None:
        self._require_armed()
        self._set_mode(FlightMode.LAND)
        with self._cond:
            self._op = ("landing", FlightMode.LAND)

    def rtl(self) -> None:
        self._require_armed()
        self._set_mode(FlightMode.RTL)
        with self._cond:
            self._op = ("landing", FlightMode.RTL)

    def start_mission(self) -> None:
        """MAV_CMD_MISSION_START; needs the vehicle armed. ArduCopter switches to AUTO itself."""
        self._require()
        with self._cond:
            if not self._armed:
                raise FcError("vehicle is not armed", FcReason.WRONG_STATE, "call takeoff() first")
            # in the air ArduCopter takes off in place, PX4 flies to the Takeoff position from the upload
            if self._landed_locked() is not True and self._mission_starts_with_takeoff:
                raise FcError("the uploaded mission starts with Takeoff and the vehicle is in the air",
                              FcReason.WRONG_STATE, "mission starts with Takeoff, start it with a Waypoint after takeoff()")
        self._check_config()
        with self._cond:
            self._mission_restarted = False
            end = (self._mission_ends_landing, None if self._mission_len is None else self._mission_len - 1)
        self._switch(FlightMode.AUTO, self._link.mavlink.MAV_CMD_MISSION_START, 0, 0)
        with self._cond:
            self._op = ("mission", end)

    def _require_armed(self) -> None:
        self._require()
        with self._cond:
            if self._armed is not True:
                raise FcError("vehicle is not armed", FcReason.WRONG_STATE, "not armed")

    def _arm_disarm(self, arm: bool, valid: Callable[[], Optional[str]] = lambda: None) -> None:
        self._link.command_long(self._link.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 1 if arm else 0)
        with self._cond:
            self._wait_locked(lambda: self._armed is arm, valid, MODE_CONFIRM_TIMEOUT_S, "arm" if arm else "disarm")

    def disarm(self) -> None:
        self._require()
        self._arm_disarm(False)
        with self._cond:
            self._op = None

    def upload_mission(self, items: Iterable[MissionItem]) -> None:
        """Replaces the autopilot mission with `items` (rpanion_drone.mission).

        TypeError for an item that is not Takeoff, Waypoint, Land or ReturnToLaunch, ValueError for a Land
        without coordinates and without a previous item, NO_TELEMETRY for a Takeoff without a recent position."""
        self._require()
        with self._cond:
            position = None
            if (self._gps is not None and self._gps_ns is not None
                    and time.monotonic_ns() - self._gps_ns < TELEMETRY_MAX_AGE_S * _NS
                    and (self._gps.lat, self._gps.lon) != (0.0, 0.0)):
                position = (self._gps.lat, self._gps.lon)
        items = list(items)
        fields = fill_mission(items, position)
        with self._cond:
            # a failed upload can leave another mission on the autopilot
            self._mission_len = None
            self._mission_ends_landing = False
            self._mission_starts_with_takeoff = False
        self._link.upload_mission(fields)
        with self._cond:
            self._mission_len = len(items)
            self._mission_ends_landing = bool(items) and isinstance(items[-1], (Land, ReturnToLaunch))
            self._mission_starts_with_takeoff = bool(items) and isinstance(items[0], Takeoff)

    # -- motion (EXTERNAL only) --

    def takeoff(self, alt: float) -> None:
        """Enters EXTERNAL as set_mode(EXTERNAL), arms and takes off to `alt` metres above the current position;
        returns after the takeoff command.

        Needs the vehicle disarmed, not in the air. ArduPilot: arm, then NAV_TAKEOFF; a failed NAV_TAKEOFF
        disarms. PX4: the stream target goes `alt` m above the vehicle before the arm; a failed arm moves it
        back to the current position.
        """
        alt = finite("alt", alt)
        if alt <= 0.0:
            raise ValueError("alt must be above 0, got {0:g}".format(alt))
        self._require()
        self._check_config()
        px4 = self._link.backend.uses_setpoint_loop
        with self._cond:
            self._check_takeoff_locked()
            self._require_pose()
        # also when already in EXTERNAL: the PX4 stream stops at a disarm while the heartbeat shows OFFBOARD
        self._enter_external(self._check_takeoff_locked)
        with self._cond:
            self._check_external_locked()
            self._check_takeoff_locked()
            pose = self._require_pose()
            target = Setpoint(pose.north, pose.east, pose.down - alt, pose.yaw)
            if px4:
                self._start_stream_locked(target)

        def in_external() -> Optional[str]:
            if self._mode != FlightMode.EXTERNAL:
                return "flight mode changed to {0} during takeoff".format(self._mode)
            return None
        if px4:
            try:
                # a running stream sends the new target only at its next period
                self._send_setpoint(target)
                self._arm_disarm(True, in_external)
            except BaseException:
                now = self.pose or pose
                self._setpoints.set(Setpoint(now.north, now.east, now.down, now.yaw))
                raise
            with self._cond:
                self._home = None
        else:
            self._arm_disarm(True, in_external)
            with self._cond:
                self._home = None

            def external() -> bool:
                with self._cond:
                    return self._mode == FlightMode.EXTERNAL
            try:
                # the arm wait ends on armed before it checks the mode
                if not external():
                    raise FcError("flight mode changed to {0} during takeoff".format(self._mode),
                                  FcReason.WRONG_STATE)
                self._link.command_long(self._link.mavlink.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, alt,
                                        keep_sending=external)
            except BaseException:
                try:
                    self._arm_disarm(False)
                except Exception as exc:
                    log.warning("disarm after the failed takeoff command failed: %s", exc)
                raise
        with self._cond:
            self._op = ("point", target)
        # both autopilots set home at the arm; _home_ned requests it again while it is missing
        try:
            self._link.request_message(242)  # HOME_POSITION
        except FcError as exc:
            log.warning("HOME_POSITION request after the arm failed: %s", exc)

    def _check_takeoff_locked(self) -> None:
        if self._armed:
            raise FcError("vehicle is armed", FcReason.WRONG_STATE, "already armed")
        if self._landed_locked() is False:
            raise FcError("vehicle is already in the air", FcReason.WRONG_STATE, "already in the air")

    def _goto_local(self, north: float, east: float, down: float, yaw: Optional[float] = None) -> None:
        """Position target in local NED (metres); yaw in radians from north, None keeps the current heading."""
        north, east, down = finite("north", north), finite("east", east), finite("down", down)
        yaw = None if yaw is None else finite("yaw", yaw)
        self._require_airborne()
        self._check_config()
        if yaw is None:
            with self._cond:
                attitude = self._attitudes.last()
            if attitude is None:
                raise FcError("no ATTITUDE received yet, pass yaw", FcReason.NO_TELEMETRY)
            yaw = quat_to_euler(attitude[1])[2]
        target = Setpoint(north, east, down, yaw)
        if self._link.backend.uses_setpoint_loop:
            self._stream(target)
        else:
            self._send_setpoint(target)
        with self._cond:
            self._op = ("point", target)

    def goto_from_home(self, north: float, east: float, alt: float, yaw: Optional[float] = None) -> None:
        """Position target `north`, `east` metres from home and `alt` metres above home; yaw in radians from
        north, None keeps the current heading.

        NO_TELEMETRY without HOME_POSITION."""
        north, east, alt = finite("north", north), finite("east", east), finite("alt", alt)
        yaw = None if yaw is None else finite("yaw", yaw)
        self._require_airborne()
        home_north, home_east, home_down = self._home_ned()
        self._goto_local(home_north + north, home_east + east, home_down - alt, yaw)

    def goto(self, lat: float, lon: float, alt: float, yaw: Optional[float] = None) -> None:
        """Position target at lat, lon (degrees) and `alt` metres above home; yaw as in goto_from_home.

        NO_TELEMETRY without a recent GLOBAL_POSITION_INT, a pose or HOME_POSITION."""
        lat, lon, alt = finite("lat", lat), finite("lon", lon), finite("alt", alt)
        self._require_airborne()
        with self._cond:
            gps, gps_ns = self._gps, self._gps_ns
        if gps is None or gps_ns is None or time.monotonic_ns() - gps_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent GLOBAL_POSITION_INT", FcReason.NO_TELEMETRY)
        pose = self._require_pose()
        home_down = self._home_ned()[2]
        # offset from the current position, flat earth
        north = pose.north + math.radians(lat - gps.lat) * EARTH_RADIUS_M
        east = pose.east + math.radians(lon - gps.lon) * EARTH_RADIUS_M * math.cos(math.radians(gps.lat))
        self._goto_local(north, east, home_down - alt, yaw)

    def move(self, forward: float = 0.0, right: float = 0.0, up: float = 0.0,
             yaw: Optional[float] = None) -> None:
        """Offset from the current position in the body frame (metres); yaw turns relative to the current heading."""
        forward, right, up = finite("forward", forward), finite("right", right), finite("up", up)
        yaw = None if yaw is None else finite("yaw", yaw)
        self._require_airborne()
        pose = self._require_pose()
        c, s = math.cos(pose.yaw), math.sin(pose.yaw)
        self._goto_local(pose.north + forward * c - right * s, pose.east + forward * s + right * c,
                        pose.down - up, pose.yaw + (0.0 if yaw is None else yaw))

    def _hover(self, angles: Callable[[], Optional[Tuple[float, float]]], seconds: float,
               alt: Optional[float]) -> None:
        """Drone.hover: holds for `seconds` over the point at the camera angles angles() returns; no operation after.

        `alt`: first to `alt` m above home in EXTERNAL. ArduCopter: LOITER with precision loiter on
        LANDING_TARGET, then EXTERNAL again. PX4: EXTERNAL target over the point at the held altitude."""
        self._require_airborne()
        self._check_config()
        try:
            if alt is not None:
                self._climb(alt)
            if self._link.backend.uses_setpoint_loop:
                self._hover_offboard(angles, seconds)
            else:
                self._hover_loiter(angles, seconds)
        finally:
            with self._cond:
                self._op = None

    def _climb(self, alt: float) -> None:
        """EXTERNAL target `alt` m above home over the current position; returns within DONE_RADIUS_M of it."""
        pose = self._require_pose()
        target = Setpoint(pose.north, pose.east, self._home_ned()[2] - alt, pose.yaw)
        self._goto_local(*target)
        with self._cond:
            self._wait_locked(lambda: self._reached_locked(target, DONE_RADIUS_M), self._external_problem_locked,
                              None, "altitude")

    def _hover_loiter(self, angles: Callable[[], Optional[Tuple[float, float]]], seconds: float) -> None:
        def step() -> None:
            target = angles()
            if target is not None:
                self._landing_target(*target)

        # cleanup undoes only the commands sent here: the operator can switch to LOITER before the check
        sent = {"loiter": False, "aux": False}

        def check() -> None:
            self._check_hover_locked()
            sent["loiter"] = True

        def keep_aux() -> bool:
            ok = self._loiter_problem_locked() is None
            sent["aux"] = sent["aux"] or ok
            return ok

        try:
            # inside the try: LOITER accepted and confirmed after the timeout
            self._set_mode(FlightMode.LOITER, check=check)
            self._link.command_long(self._link.mavlink.MAV_CMD_DO_AUX_FUNCTION, AUX_PRECISION_LOITER,
                                    AUX_SWITCH_HIGH, keep_sending=keep_aux)
            self._repeat(step, lambda: False, self._loiter_problem_locked, seconds, "hover")
        except BaseException:
            if sent["loiter"]:
                self._end_loiter(quiet=True, aux=sent["aux"])
            raise
        self._end_loiter(quiet=False, aux=True)

    def _check_hover_locked(self) -> None:
        self._check_external_locked()
        self._check_airborne_locked()

    def _loiter_problem_locked(self) -> Optional[str]:
        if self._armed is not True:
            return "vehicle disarmed during hover"
        if self._mode != FlightMode.LOITER:
            return "flight mode changed to {0} during hover".format(self._mode)
        return None

    def _end_loiter(self, quiet: bool, aux: bool) -> None:
        """Precision loiter off when `aux`, then EXTERNAL only while armed in LOITER; WRONG_STATE otherwise,
        logged when quiet."""
        if aux:
            try:
                self._link.command_long(self._link.mavlink.MAV_CMD_DO_AUX_FUNCTION, AUX_PRECISION_LOITER,
                                        AUX_SWITCH_LOW)
            except FcError as exc:
                log.warning("precision loiter switch low failed: %s", exc)

        def still_loiter() -> None:
            problem = self._loiter_problem_locked()
            if problem is not None:
                raise FcError(problem, FcReason.WRONG_STATE)
        try:
            self._set_mode(FlightMode.EXTERNAL, check=still_loiter)
        except FcError as exc:
            if not quiet:
                raise
            log.warning("no switch back to EXTERNAL after the hover: %s", exc)

    def _hover_offboard(self, angles: Callable[[], Optional[Tuple[float, float]]], seconds: float) -> None:
        pose = self._require_pose()
        held = self._setpoints.target or Setpoint(pose.north, pose.east, pose.down, pose.yaw)
        # without a target in view: the current horizontal position
        self._stream(Setpoint(pose.north, pose.east, held.down, held.yaw))

        def step() -> None:
            target = angles()
            if target is None:
                return
            now = time.monotonic_ns()
            with self._cond:
                h, _ = self._height_locked(now, None, allow_altitude=True)
                north, east, _ = self._target_point_locked(now, target[0], target[1], h)
            self._stream(Setpoint(north, east, held.down, held.yaw))
        self._repeat(step, lambda: False, lambda: self._external_problem_locked("during hover"), seconds, "hover")

    def _require_airborne(self) -> None:
        self._require_external()
        with self._cond:
            self._check_airborne_locked()

    def _check_airborne_locked(self) -> None:
        # PX4 OFFBOARD takes off towards a target above the vehicle, ArduCopter GUIDED ignores it on the ground
        if self._armed is not True:
            raise FcError("vehicle is not armed", FcReason.WRONG_STATE, "not armed, call takeoff() first")
        if self._landed_locked() is True:
            raise FcError("vehicle is on the ground", FcReason.WRONG_STATE, "on the ground, call takeoff() first")

    def _start_stream_locked(self, target: Setpoint) -> None:
        if self._closed:
            raise FcError("flight controller is closed", FcReason.NOT_CONNECTED)
        self._setpoints.start(target)

    def _stream(self, target: Setpoint) -> None:
        """New PX4 OFFBOARD target; starts the stream when EXTERNAL was set elsewhere."""
        with self._cond:
            self._check_external_locked()
            self._check_airborne_locked()
            self._start_stream_locked(target)

    def _send_setpoint(self, target: Setpoint) -> None:
        self._setpoint(self._link.mavlink.MAV_FRAME_LOCAL_NED, *target)

    def _setpoint(self, frame: int, x: float, y: float, z: float, yaw: float) -> None:
        ts, tc = self._link.target()
        self._link.send(self._link.mav.set_position_target_local_ned_encode(
            0, ts, tc, frame, TYPE_MASK_POSITION_YAW, float(x), float(y), float(z),
            0, 0, 0, 0, 0, 0, float(yaw), 0))

    # -- waits --

    def wait_done(self, timeout: Optional[float] = None, radius: float = DONE_RADIUS_M) -> None:
        """Returns when the last motion command is within `radius` metres of its target, the vehicle
        disarmed after land() or rtl(), or the mission of start_mission() ended; at once when there is none.

        A mission uploaded by this instance with Land or ReturnToLaunch as the last item ends at the disarm;
        another mission ends when the autopilot reports it complete, at the disarm, or on PX4 at AUTO.LOITER
        on the last uploaded item.

        WRONG_STATE when the vehicle leaves EXTERNAL or disarms before a target, leaves LAND or RTL before
        the disarm, or leaves AUTO, RTL and LAND during a mission. A target set by another thread during the
        wait replaces the old one."""
        def done() -> bool:
            if self._op is None:
                return True
            kind, target = self._op
            if kind == "landing":
                return self._armed is False
            if kind == "mission":
                ends_landing, last = target
                if self._armed is False:
                    return True
                # PX4 reports COMPLETE at a ReturnToLaunch item, before the return flight
                if ends_landing:
                    return False
                return ((self._mission_restarted and self._mission_state == MISSION_STATE_COMPLETE)
                        or self._mission_end_loiter_locked(last))
            return self._reached_locked(target, radius)

        def valid() -> Optional[str]:
            kind = self._op[0]
            if kind == "landing":
                return self._landing_problem_locked()
            if kind == "mission":
                # PX4 shows RTL for a ReturnToLaunch item
                if self._mode not in (FlightMode.AUTO, FlightMode.RTL, FlightMode.LAND):
                    return "flight mode changed to {0} during the mission".format(self._mode)
                return None
            return self._external_problem_locked()

        with self._cond:
            if self._op is None:
                return
            try:
                self._wait_locked(done, valid, timeout, "operation")
            finally:
                self._op = None

    def _mission_end_loiter_locked(self, last: Optional[int]) -> bool:
        """PX4 AUTO.LOITER with the last uploaded item current; the heartbeat can precede COMPLETE."""
        if last is None or self._mode != FlightMode.LOITER or not self._mission_restarted or self._mission_seq is None:
            return False
        try:
            backend = self._link.backend
        except FcError:
            return False
        return backend.mission_end_loiter and backend.mission_index(self._mission_seq) == last

    def _reached_locked(self, target: Setpoint, radius: float) -> bool:
        last = self._positions.last()
        return last is not None and math.dist(last[1], target[:3]) < radius

    def _external_problem_locked(self, when: str = "before the target") -> Optional[str]:
        if self._armed is not True:
            return "vehicle disarmed {0}".format(when)
        if self._mode != FlightMode.EXTERNAL:
            return "flight mode changed to {0} {1}".format(self._mode, when)
        return None

    def _landing_problem_locked(self) -> Optional[str]:
        if self._mode not in (FlightMode.LAND, FlightMode.RTL):
            return "flight mode changed to {0} before the disarm".format(self._mode)
        return None

    def _repeat(self, step: Callable[[], None], done: Callable[[], bool], valid: Callable[[], Optional[str]],
                seconds: Optional[float], what: str) -> bool:
        """Calls step() without self._cond at most every FEED_PERIOD_S; True at done(), False after `seconds`.

        Between the calls it waits as _wait_locked; the operation is not changed."""
        end = None if seconds is None else time.monotonic_ns() + int(seconds * _NS)
        next_ns = time.monotonic_ns()
        while True:
            until = next_ns if end is None else min(next_ns, end)
            with self._cond:
                try:
                    self._wait_locked(done, valid, max(until - time.monotonic_ns(), 0) / _NS, what)
                    return True
                except FcError as exc:
                    if exc.reason != FcReason.TIMEOUT:
                        raise
            if end is not None and time.monotonic_ns() >= end:
                return False
            next_ns = time.monotonic_ns() + int(FEED_PERIOD_S * _NS)
            step()

    def _track_landing(self, step: Callable[[], None], timeout_s: Optional[float]) -> None:
        """Drone.track: step() until the land()/rtl() operation ends with the disarm; errors as wait_done.

        WRONG_STATE at once without that operation. Clears the operation at the end."""
        with self._cond:
            if self._op is None or self._op[0] != "landing":
                raise FcError("no landing in progress", FcReason.WRONG_STATE, "call land() or rtl() first")
        try:
            if not self._repeat(step, lambda: self._armed is False, self._landing_problem_locked, timeout_s,
                                "landing"):
                raise FcError("landing not done within {0:.0f} s".format(timeout_s), FcReason.TIMEOUT)
        finally:
            with self._cond:
                self._op = None

    def wait_until_mode(self, mode: FlightMode, timeout: Optional[float] = None) -> None:
        """Returns when the heartbeat shows `mode`."""
        if not isinstance(mode, FlightMode):
            raise TypeError("mode must be a FlightMode")
        with self._cond:
            self._wait_locked(lambda: self._mode == mode, lambda: None, timeout, "mode {0}".format(mode))

    # -- sensors --

    def _landing_target(self, x: float, y: float, height: Optional[float] = None) -> str:
        """LANDING_TARGET for a target at angles x, y (radians from the camera axis, x > 0 right, y < 0 ahead).

        `height`: camera height above the target in metres. Returns the height source: "given",
        "rangefinder" (downward DISTANCE_SENSOR) or "altitude" (above home, target at home elevation).
        PX4: the first target of a land()/rtl() still in the mode it set then switches once to AUTO.PRECLAND.
        """
        x, y = finite("x", x), finite("y", y)
        height = None if height is None else finite("height", height)
        self._require()
        if height is not None and height <= 0.0:
            raise FcError("height {0:g} m: the target is not below the camera".format(height),
                          FcReason.TARGET_NOT_BELOW)
        now = time.monotonic_ns()
        px4 = self._link.backend.landing_target_px4
        with self._cond:
            h, source = self._height_locked(now, height, True)
            if px4:
                target = self._target_point_locked(now, x, y, h)
            else:
                # ArduPilot takes the distance from its own rangefinder when it is 0
                distance = 0.0 if source == "rangefinder" else h / self._ray_ned_locked(now, x, y)[2]
        if px4:
            # camera at the vehicle centre; PX4 publishes the position as landing_target_pose
            self._send_landing_target(self._link.mavlink.MAV_FRAME_LOCAL_NED, math.tan(x), math.tan(y), 0.0, target)
        else:
            self._send_landing_target(self._link.mavlink.MAV_FRAME_BODY_FRD, x, y, distance)
        self._precland_switch()
        return source

    def _precland_switch(self) -> None:
        backend = self._link.backend
        if backend.precland_custom_mode is None:
            return
        with self._cond:
            if not self._precland_due_locked():
                return
        # checked again under the mode lock: a mode command of another thread may be in progress
        with self._mode_lock:
            with self._cond:
                if not self._precland_due_locked():
                    return
                # tried once per land()/rtl(), also when refused
                self._op = ("landing", None)
            self._switch(FlightMode.LAND, self._link.mavlink.MAV_CMD_DO_SET_MODE, *backend.precland_params,
                         custom_mode=backend.precland_custom_mode)

    def _precland_due_locked(self) -> bool:
        op = self._op
        return op is not None and op[0] == "landing" and op[1] is not None and self._mode == op[1]

    def _height_locked(self, now: int, height: Optional[float], allow_altitude: bool) -> Tuple[float, str]:
        """Camera height above the target and its source: `height`, rangefinder, altitude above home."""
        if height is not None:
            return height, "given"
        if self._rangefinder_usable_locked(now):
            roll, pitch, _ = self._euler_locked(now)
            # measured along the body z axis
            return self._rf_distance_m * math.cos(roll) * math.cos(pitch), "rangefinder"
        if not allow_altitude:
            raise FcError("no downward rangefinder, pass height", FcReason.NO_TELEMETRY)
        if self._gps is None or self._gps_ns is None or now - self._gps_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent GLOBAL_POSITION_INT, pass height", FcReason.NO_TELEMETRY)
        return max(self._gps.alt_rel, MIN_ALTITUDE_M), "altitude"

    def _target_point_locked(self, now: int, x: float, y: float, h: float) -> Tuple[float, float, float]:
        """Target in local NED: the position plus the line of sight scaled to height h."""
        ray = self._ray_ned_locked(now, x, y)
        last = self._positions.last()
        if last is None or self._position_ns is None or now - self._position_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent LOCAL_POSITION_NED", FcReason.NO_TELEMETRY)
        scale = h / ray[2]
        return tuple(p + scale * r for p, r in zip(last[1], ray))

    def _send_landing_target(self, frame: int, angle_x: float, angle_y: float, distance: float,
                             position: Optional[Tuple[float, float, float]] = None) -> None:
        x, y, z = position if position is not None else (0.0, 0.0, 0.0)
        self._link.send(self._link.mav.landing_target_encode(
            time.monotonic_ns() // 1000, 0, frame, angle_x, angle_y, distance, 0, 0,
            x, y, z, (1.0, 0.0, 0.0, 0.0), 0, 0 if position is None else 1))

    def _rangefinder_usable_locked(self, now: int) -> bool:
        last, start = self._rf_last_ns, self._rf_streak_ns
        return (last is not None and start is not None
                and now - last < RANGEFINDER_MAX_AGE_S * _NS
                and last - start >= RANGEFINDER_STREAK_S * _NS)

    def _euler_locked(self, now: int) -> Tuple[float, float, float]:
        if self._euler is None or self._euler_ns is None or now - self._euler_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent ATTITUDE", FcReason.NO_TELEMETRY)
        return self._euler

    def _ray_ned_locked(self, now: int, x: float, y: float) -> Tuple[float, float, float]:
        """Unit line of sight to the target in NED; FcError when the target is not below."""
        v = (-math.tan(y), math.tan(x), 1.0)
        norm = math.sqrt(sum(c * c for c in v))
        ray = _body_to_ned(self._euler_locked(now), tuple(c / norm for c in v))
        if ray[2] <= MIN_NED_DOWN:
            raise FcError("target is not below the drone", FcReason.TARGET_NOT_BELOW)
        return ray
