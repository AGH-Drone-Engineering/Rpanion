"""d.fc: ArduCopter through MAVLink (mavlink_link).

Nothing here acts without a call from the script, except the PX4 OFFBOARD setpoint stream
(setpoints.py), which resends the script's target, and the PX4 switch to AUTO.PRECLAND at a
Land(precision=True) item of the script's mission. Telemetry rates are set on the autopilot
(SRn_* up to ArduCopter 4.6, MAVn_* from 4.7); the facade requests only EXTENDED_SYS_STATE on
ArduPilot, once per connection and after an autopilot reboot.
"""

from __future__ import annotations

import bisect
import collections
import logging
import math
import threading
import time
from typing import Callable, Dict, FrozenSet, Iterable, List, Optional, Tuple

from .mavlink_link import DEFAULT_LOCK_PATH, DEFAULT_URL, Link
from .mission import Land, ReturnToLaunch
from .setpoints import Setpoint, SetpointLoop
from .types import Battery, FcError, FcReason, FcState, FlightMode, GeoPoint, PilotOverride, Pose, Stamp, finite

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
MAV_STATE_FLIGHT_TERMINATION = 8

# Disarm at the end of a landing the script ordered: an override when the vehicle moved down faster
# than DESCENT_LIMIT_MS between (last armed heartbeat - DESCENT_MARGIN_S) and
# (disarmed heartbeat + DISARM_TEXT_WAIT_S)
DESCENT_LIMIT_MS = 0.4
DESCENT_MARGIN_S = 0.5
# the first fall sample and PX4 "Disarmed by <reason>" STATUSTEXT may follow the disarmed heartbeat
DISARM_TEXT_WAIT_S = 0.5
DISARM_TEXT_PREFIX = "Disarmed by "
DESCENT_SAMPLES_MAX = 1000

# PX4 OFFBOARD on the ground: a setpoint above the position estimate starts a takeoff, so the idle
# setpoint is below it by more than the estimate drifts
GROUND_SETPOINT_BELOW_M = 2.0

# SET_POSITION_TARGET_LOCAL_NED: position and yaw. Yaw is never ignored: ArduCopter then turns
# the nose towards the target.
TYPE_MASK_POSITION_YAW = 8 | 16 | 32 | 64 | 128 | 256 | 2048

# rtl(precision=True): LAND starts below this horizontal distance from home, within
# RTL_TIME_BASE_S + RTL_TIME_PER_M_S x the distance at the call
RTL_HOME_RADIUS_M = 2.0
RTL_TIME_BASE_S = 30.0
RTL_TIME_PER_M_S = 2.0

# PX4 mission Land(precision=True): AUTO.PRECLAND below this horizontal distance from the land coordinates
MISSION_PRECLAND_RADIUS_M = 2.0
EARTH_RADIUS_M = 6378137.0

# ArduPilot precland uses the rangefinder after >= 5 good readings; 0.5 s at 10 Hz
RANGEFINDER_STREAK_S = 0.5
RANGEFINDER_MAX_AGE_S = 0.5
TELEMETRY_MAX_AGE_S = 1.0
MIN_NED_DOWN = 0.1
MIN_ALTITUDE_M = 0.1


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

    Motion commands need EXTERNAL (GUIDED); goto_local and move also need the vehicle armed and in the
    air. After someone else changes the flight mode, disarms or kills the motors they and arm() raise
    PilotOverride until the script sets a mode itself.
    """

    def __init__(self, url: str = DEFAULT_URL, lock_path: str = DEFAULT_LOCK_PATH):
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
        self._rf_last_ns: Optional[int] = None
        self._rf_streak_ns: Optional[int] = None
        self._rf_distance_m = 0.0
        self._mission_seq: Optional[int] = None
        self._mission_state = 0
        self._mission_len: Optional[int] = None
        self._landed_state: Optional[int] = None
        self._landed_ns: Optional[int] = None
        self._home: Optional[Tuple[float, float, float]] = None
        # set by land/rtl(precision=True); missions: indices of Land(precision=True) in the last upload
        self._precision = False
        self._precision_items: FrozenSet[int] = frozenset()
        # indices of Land and ReturnToLaunch in the last upload
        self._landing_items: FrozenSet[int] = frozenset()
        # PX4: Land(precision=True) index -> uploaded (lat, lon); the index switched to AUTO.PRECLAND
        self._precland_at: Dict[int, Tuple[float, float]] = {}
        self._precland_started: Optional[int] = None
        # index reported by mission_progress after the switch to AUTO.PRECLAND
        self._precland_progress: Optional[int] = None
        # (recv_ns, m/s down) from LOCAL_POSITION_NED and GLOBAL_POSITION_INT
        self._descent: collections.deque = collections.deque(maxlen=DESCENT_SAMPLES_MAX)
        self._disarm_text: Optional[Tuple[int, str]] = None
        self._params = {}
        self._clock = ClockSync()
        self._positions = History(_lerp)
        self._attitudes = History(_slerp)

        # one mode command at a time: the script's and the facade's PX4 precision landing switch
        self._mode_lock = threading.RLock()
        # mode set by the facade; it becomes expected after the ACK and the first heartbeat showing it
        self._expected: Optional[FlightMode] = None
        self._pending: Optional[FlightMode] = None
        self._pending_acked = False
        # modes a pending command may still show: the expected one and the one shown at the call
        self._pending_from: FrozenSet = frozenset()
        self._pending_override = False
        self._overridden = False
        self._override_reason = ""
        self._last_armed_ns: Optional[int] = None
        self._landing = False  # at the last armed heartbeat
        self._disarming = False  # disarm() waits for its heartbeat
        # landing disarm waiting for later samples or STATUSTEXT: (window start ns, window end ns)
        self._disarm_undecided: Optional[Tuple[int, int]] = None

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
            self._decide_disarm_locked(recv_ns)
            if mtype == "HEARTBEAT":
                self._on_heartbeat(msg, recv_ns)
            elif mtype == "LOCAL_POSITION_NED":
                self._positions.add(self._boot_ns(msg.time_boot_ms, recv_ns), (msg.x, msg.y, msg.z))
                self._position_ns = recv_ns
                self._add_descent_locked(recv_ns, msg.vz)
                self._cond.notify_all()
            elif mtype == "ATTITUDE":
                self._attitudes.add(self._boot_ns(msg.time_boot_ms, recv_ns),
                                    euler_to_quat(msg.roll, msg.pitch, msg.yaw))
                self._euler, self._euler_ns = (msg.roll, msg.pitch, msg.yaw), recv_ns
            elif mtype == "GLOBAL_POSITION_INT":
                self._gps = GeoPoint(msg.lat / 1e7, msg.lon / 1e7, msg.alt / 1000.0, msg.relative_alt / 1000.0)
                self._gps_ns = recv_ns
                # ArduCopter sends it without GPS, LOCAL_POSITION_NED not; PX4 the other way round
                self._add_descent_locked(recv_ns, msg.vz / 100.0)
                if self._precland_at:
                    self._mission_precland_locked()
            elif mtype == "DISTANCE_SENSOR":
                self._on_distance_sensor(msg, recv_ns)
            elif mtype == "SYS_STATUS":
                self._battery = Battery(
                    None if msg.voltage_battery == 0xFFFF else msg.voltage_battery / 1000.0,
                    None if msg.battery_remaining < 0 else msg.battery_remaining / 100.0)
            elif mtype == "MISSION_CURRENT":
                self._mission_seq = msg.seq
                self._mission_state = msg.mission_state
            elif mtype == "EXTENDED_SYS_STATE":
                self._landed_state, self._landed_ns = msg.landed_state, recv_ns
                if msg.landed_state == 1:  # MAV_LANDED_STATE_ON_GROUND
                    self._precision = False
            elif mtype == "HOME_POSITION":
                self._home = (msg.x, msg.y, msg.z)
                self._cond.notify_all()
            elif mtype == "STATUSTEXT":
                # PX4 ends it with a tab
                text = msg.text.rstrip("\x00").strip()
                if text.startswith(DISARM_TEXT_PREFIX):
                    self._disarm_text = (recv_ns, text[len(DISARM_TEXT_PREFIX):])
                    self._decide_disarm_locked(recv_ns)

    def _add_descent_locked(self, recv_ns: int, down_ms: float) -> None:
        self._descent.append((recv_ns, down_ms))
        # kept from DESCENT_MARGIN_S before the last armed heartbeat, also across a link gap,
        # and from the window start of an undecided disarm
        if self._disarm_undecided is not None:
            cut = self._disarm_undecided[0]
        else:
            keep_from = (self._last_armed_ns if self._armed and self._last_armed_ns is not None else recv_ns)
            cut = keep_from - int(DESCENT_MARGIN_S * _NS)
        while self._descent[0][0] < cut:
            self._descent.popleft()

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
        was_armed = self._armed
        if armed != was_armed:
            if not armed:
                self._precision = False
                # PX4 climbs towards the stream target at the next arm
                self._ground_target_locked()
            self._armed = armed
            self._cond.notify_all()
        try:
            mode = self._link.backend.decode_mode(msg.custom_mode)
        except FcError:
            mode = None  # unsupported autopilot
        self._mode = mode
        if (self._pending is not None and self._pending_acked and mode == self._pending
                and not self._pending_override):
            self._expected, self._pending = mode, None
            self._overridden = False
            self._cond.notify_all()
        if armed:
            if self._expected is not None or self._pending is not None:
                self._on_armed_heartbeat(msg, mode, recv_ns)
            self._last_armed_ns = recv_ns
            self._landing = self._landing_locked()
        elif self._expected is not None or self._pending is not None:
            if was_armed:
                self._on_disarm_locked(recv_ns)
            if self._pending is None:
                self._expected = mode
        # kept while a switch into EXTERNAL is pending: heartbeats still show the old mode
        if mode != FlightMode.EXTERNAL and self._pending != FlightMode.EXTERNAL:
            self._setpoints.stop()

    def _on_armed_heartbeat(self, msg, mode: Optional[FlightMode], recv_ns: int) -> None:
        if self._disarm_undecided is not None:
            self._decide_disarm_locked(recv_ns, force=True)
        if msg.system_status == MAV_STATE_FLIGHT_TERMINATION:
            self._override_locked("flight termination (kill switch)")
        elif self._pending is not None:
            if mode != self._pending and mode not in self._pending_from:
                self._override_locked("flight mode changed to {0}".format(mode))
        elif mode != self._expected:
            if (self._expected == FlightMode.AUTO and mode == FlightMode.LOITER
                    and self._mission_state == MISSION_STATE_COMPLETE):
                # PX4 switches to LOITER at the end of a mission
                self._expected = mode
            else:
                self._override_locked("flight mode changed to {0}".format(mode))

    def _landing_locked(self) -> bool:
        """A landing the script ordered: LAND, RTL, or AUTO at a Land or ReturnToLaunch item
        or after a mission ending with one."""
        if self._expected in (FlightMode.LAND, FlightMode.RTL):
            return True
        if self._expected != FlightMode.AUTO:
            return False
        if self._mission_state == MISSION_STATE_COMPLETE:
            return self._mission_len is not None and self._mission_len - 1 in self._landing_items
        if self._mission_seq is None:
            return False
        try:
            index = self._link.backend.mission_index(self._mission_seq)
        except FcError:
            return False
        return index in self._landing_items

    def _on_disarm_locked(self, recv_ns: int) -> None:
        """Armed -> disarmed, also across a link gap: classified with the state at the last armed heartbeat."""
        if self._disarming:
            return
        if not self._landing:
            self._override_locked("disarmed by someone else")
            return
        since = self._last_armed_ns - int(DESCENT_MARGIN_S * _NS)
        self._disarm_undecided = (since, recv_ns + int(DISARM_TEXT_WAIT_S * _NS))
        self._decide_disarm_locked(recv_ns)

    def _decide_disarm_locked(self, now_ns: int, force: bool = False) -> None:
        undecided = self._disarm_undecided
        if undecided is None:
            return
        since, until = undecided
        text = self._disarm_text
        if text is not None and text[0] >= since and self._link.backend.disarm_statustext:
            reason = None if text[1] == "landing" else "disarmed by " + text[1]
        elif force or now_ns >= until:
            speeds = [v for t, v in self._descent if since <= t <= until]
            if not speeds:
                reason = "disarmed, no vertical speed received"
            elif max(speeds) > DESCENT_LIMIT_MS:
                reason = "disarmed while descending at {0:.1f} m/s".format(max(speeds))
            else:
                reason = None
        else:
            return
        self._disarm_undecided = None
        self._cond.notify_all()
        if reason is not None:
            self._override_locked(reason)

    def _override_locked(self, reason: str) -> None:
        if not self._overridden:
            log.warning("pilot override: %s", reason)
            self._override_reason = reason
        self._overridden = True
        self._precision = False
        if self._pending is not None:
            self._pending_override = True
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
        """Index in the uploaded item list of the current mission item in AUTO, and of the
        Land(precision=True) item after the facade's PX4 switch to AUTO.PRECLAND; None in other modes,
        while disarmed or on the ground, before MISSION_CURRENT, before the start and after the end."""
        with self._cond:
            seq, state, count = self._mission_seq, self._mission_state, self._mission_len
            armed, mode, landed = self._armed, self._mode, self._landed_locked()
            precland = self._precland_progress if self._precision else None
        # ArduCopter resets the mission to its first item at touchdown, before the disarm
        if not armed or landed is True:
            return None
        if mode == FlightMode.LAND and precland is not None:
            return precland
        if seq is None or mode != FlightMode.AUTO or state in (MISSION_STATE_NO_MISSION, MISSION_STATE_NOT_STARTED,
                                                               MISSION_STATE_COMPLETE):
            return None
        try:
            index = self._link.backend.mission_index(seq)
        except FcError:
            return None
        return index if index is not None and (count is None or index < count) else None

    @property
    def pilot_override(self) -> bool:
        with self._cond:
            self._decide_disarm_locked(time.monotonic_ns())
            return self._overridden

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

    # -- checks --

    def _require(self) -> Tuple[int, int]:
        target = self._link.target()
        with self._cond:
            if not self._connected_locked():
                raise FcError("flight controller not connected", FcReason.NOT_CONNECTED)
        return target

    def _raise_if_overridden_locked(self) -> None:
        self._decide_disarm_locked(time.monotonic_ns())
        if self._overridden:
            raise PilotOverride("{0}; call set_mode() to take control again".format(self._override_reason))

    def _check_external_locked(self) -> None:
        self._raise_if_overridden_locked()
        if self._mode != FlightMode.EXTERNAL:
            raise FcError("flight mode is {0}, EXTERNAL is required".format(self._mode), FcReason.WRONG_MODE)

    def _require_external(self) -> Tuple[int, int]:
        target = self._require()
        with self._cond:
            self._check_external_locked()
            if self._expected is None and self._pending is None:
                self._expected = FlightMode.EXTERNAL
        return target

    def _require_pose(self) -> Pose:
        pose = self.pose
        if pose is None:
            raise FcError("no pose from the autopilot, EXTERNAL needs position and attitude", FcReason.NO_TELEMETRY)
        return pose

    # -- modes and arming --

    def _change_mode(self, mode: FlightMode, command: int, *params: float, stream: Optional[Setpoint] = None,
                     keep_target: bool = False, only_if: Optional[Callable[[], bool]] = None,
                     keep_sending: Optional[Callable[[], bool]] = None) -> bool:
        """`stream`: PX4 OFFBOARD target, sent before the command (PX4 refuses OFFBOARD without setpoints).
        `keep_target`: the stream of a confirmed EXTERNAL keeps its target instead of `stream`, as
        ArduCopter keeps its target on a switch into the current mode.
        `only_if`: checked under the lock before the command; False skips the command and returns False.
        `keep_sending`: checked before each send of the command, see Link.command_long."""
        self._require()
        with self._mode_lock:
            with self._cond:
                # an earlier disarm is reported before this command, not as an override during it
                self._settle_disarm_locked()
                if only_if is not None and not only_if():
                    return False
                self._precision = False
                self._precland_progress = None
                # a failed switch into EXTERNAL while EXTERNAL is confirmed keeps the stream and its target
                previous = None
                if (stream is not None and self._pending is None and self._expected == FlightMode.EXTERNAL
                        and self._mode == FlightMode.EXTERNAL and not self._overridden):
                    previous = self._setpoints.target
                if stream is not None:
                    self._start_stream_locked(previous if keep_target and previous is not None else stream)
                self._pending, self._pending_acked = mode, False
                self._pending_from = frozenset((self._expected, self._mode))
                self._pending_override = False
            try:
                self._link.command_long(command, *params, keep_sending=keep_sending)
                with self._cond:
                    self._pending_acked = True
                    if not self._cond.wait_for(lambda: self._pending is None or self._pending_override,
                                               timeout=MODE_CONFIRM_TIMEOUT_S):
                        raise FcError("mode {0} accepted but not reported in the heartbeat".format(mode),
                                      FcReason.MODE_NOT_CONFIRMED)
                    if self._pending_override:
                        raise PilotOverride("{0} while switching to {1}".format(self._override_reason, mode))
            except BaseException:
                with self._cond:
                    self._pending = None
                    if stream is not None:
                        if previous is not None and self._mode == FlightMode.EXTERNAL and not self._overridden:
                            self._setpoints.set(previous)
                        else:
                            self._setpoints.stop()
                raise
        return True

    def set_mode(self, mode: FlightMode) -> None:
        """Returns when the autopilot heartbeat shows the mode. Also takes control again after PilotOverride.

        LAND and RTL go through land() and rtl().
        """
        if not isinstance(mode, FlightMode):
            raise TypeError("mode must be a FlightMode")
        if mode not in FlightMode.SETTABLE:
            raise FcError("mode {0} cannot be set".format(mode), FcReason.REJECTED)
        if mode == FlightMode.LAND:
            self.land()
            return
        if mode == FlightMode.RTL:
            self.rtl()
            return
        self._end_precision()
        self._require()
        stream = None
        ground = False
        if mode == FlightMode.EXTERNAL:
            pose = self._require_pose()
            if self._link.backend.uses_setpoint_loop:
                with self._cond:
                    ground = self._armed is False or self._landed_locked() is True
                down = pose.down + GROUND_SETPOINT_BELOW_M if ground else pose.down
                stream = Setpoint(pose.north, pose.east, down, pose.yaw)
        self._set_mode(mode, stream=stream, keep_target=not ground)

    def _set_mode(self, mode: FlightMode, precision: bool = False, stream: Optional[Setpoint] = None,
                  keep_target: bool = False, only_if: Optional[Callable[[], bool]] = None,
                  keep_sending: Optional[Callable[[], bool]] = None) -> bool:
        params = self._link.backend.set_mode_params(mode, precision)
        return self._change_mode(mode, self._link.mavlink.MAV_CMD_DO_SET_MODE, *params, stream=stream,
                                 keep_target=keep_target, only_if=only_if, keep_sending=keep_sending)

    def land(self, precision: bool = False) -> None:
        """LAND. With `precision` landing_target() is accepted until landed, disarmed or another mode."""
        self._end_precision()
        self._require()
        if precision:
            self._link.backend.check_precision(self._param, self._optional_param)
        self._set_mode(FlightMode.LAND, precision)
        if precision:
            self._begin_precision()

    def rtl(self, precision: bool = False) -> None:
        """RTL. With `precision` returns once over home (RTL_HOME_RADIUS_M) and switched to a precision LAND.

        Waiting raises PilotOverride when someone else changes the mode, FcError(NOT_CONNECTED) when the
        link is lost and FcError(TIMEOUT) after RTL_TIME_BASE_S + RTL_TIME_PER_M_S x the distance to home.
        """
        self._end_precision()
        self._require_armed()
        backend = self._link.backend
        backend.check_rtl(self._param)
        if not precision:
            self._set_mode(FlightMode.RTL)
            return
        backend.check_precision(self._param, self._optional_param)
        pose = self._require_pose()
        home = self._home_ned()
        distance = math.hypot(pose.north - home[0], pose.east - home[1])
        limit_s = RTL_TIME_BASE_S + RTL_TIME_PER_M_S * distance
        self._set_mode(FlightMode.RTL)
        self._wait_over_home(home, time.monotonic_ns() + int(limit_s * _NS), limit_s)
        self._set_mode(FlightMode.LAND, precision=True)
        self._begin_precision()

    def _wait_over_home(self, home: Tuple[float, float, float], deadline_ns: int, limit_s: float) -> None:
        with self._cond:
            while True:
                if self._closed or not self._connected_locked():
                    raise FcError("flight controller connection lost during RTL", FcReason.NOT_CONNECTED)
                if self._overridden:
                    raise PilotOverride("{0} during RTL".format(self._override_reason))
                last = self._positions.last()
                if last is not None and math.hypot(last[1][0] - home[0], last[1][1] - home[1]) < RTL_HOME_RADIUS_M:
                    return
                now = time.monotonic_ns()
                if now >= deadline_ns:
                    raise FcError("RTL did not reach home within {0:.0f} s".format(limit_s), FcReason.TIMEOUT)
                # nothing notifies when heartbeats stop: wake when the connection would time out
                wake = min(deadline_ns, self._heartbeat_ns + int(CONNECTION_TIMEOUT_S * _NS))
                self._cond.wait(max(wake - now, 0) / _NS + 0.01)

    def _end_precision(self) -> None:
        with self._cond:
            self._precision = False
            self._precland_progress = None

    def _begin_precision(self) -> None:
        with self._cond:
            self._precision = not self._overridden

    def _precision_active(self) -> bool:
        progress = self.mission_progress
        with self._cond:
            if self._precision:
                return True
            return self._mode == FlightMode.AUTO and progress is not None and progress in self._precision_items

    def _precland_item_locked(self) -> Optional[int]:
        """Index of the current Land(precision=True) item while the script's mission runs on PX4."""
        # ACTIVE: PX4 reports the old seq with MISSION_STATE_NO_MISSION after an upload
        if (self._closed or not self._armed or self._overridden or self._pending is not None
                or self._mode != FlightMode.AUTO or self._expected != FlightMode.AUTO or self._mission_seq is None
                or self._mission_state != MISSION_STATE_ACTIVE):
            return None
        try:
            index = self._link.backend.mission_index(self._mission_seq)
        except FcError:
            return None
        return index if index in self._precland_at else None

    def _mission_precland_locked(self) -> None:
        index = self._precland_item_locked()
        if index is None or index == self._precland_started or self._gps is None:
            return
        lat, lon = self._precland_at[index]
        north = math.radians(self._gps.lat - lat) * EARTH_RADIUS_M
        east = math.radians(self._gps.lon - lon) * EARTH_RADIUS_M * math.cos(math.radians(lat))
        if math.hypot(north, east) >= MISSION_PRECLAND_RADIUS_M:
            return
        self._precland_started = index
        # mode commands block on the receive thread's COMMAND_ACK
        threading.Thread(target=self._switch_to_precland, args=(index,), name="rpanion-fc-precland",
                         daemon=True).start()

    def _switch_to_precland(self, index: int) -> None:
        try:
            with self._mode_lock:
                if self._set_mode(FlightMode.LAND, precision=True,
                                  only_if=lambda: self._precland_item_locked() == index,
                                  keep_sending=self._precland_switch_valid):
                    log.info("mission item %d: switched to the precision landing", index)
                    with self._cond:
                        self._precision = not self._overridden
                        self._precland_progress = index
        except (FcError, OSError) as exc:
            log.warning("mission item %d: switch to the precision landing failed: %s", index, exc)

    def _precland_switch_valid(self) -> bool:
        """Before each send of the switch: no override and the last heartbeat shows AUTO or the landing."""
        with self._cond:
            return (not self._overridden and not self._pending_override
                    and self._mode in (FlightMode.AUTO, FlightMode.LAND))

    def start_mission(self) -> None:
        """MAV_CMD_MISSION_START; ArduCopter switches to AUTO itself."""
        self._end_precision()
        self._require_armed()
        with self._cond:
            self._precland_started = None
        self._change_mode(FlightMode.AUTO, self._link.mavlink.MAV_CMD_MISSION_START, 0, 0)

    def _require_armed(self) -> None:
        self._require()
        with self._cond:
            if self._armed is not True:
                raise FcError("vehicle is not armed", FcReason.REJECTED, "not armed")

    def _arm_disarm(self, arm: bool) -> None:
        self._link.command_long(self._link.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 1 if arm else 0)
        with self._cond:
            if not self._cond.wait_for(lambda: self._armed is arm, timeout=MODE_CONFIRM_TIMEOUT_S):
                raise FcError("{0} accepted but not reported in the heartbeat".format("arm" if arm else "disarm"),
                              FcReason.ARM_NOT_CONFIRMED)

    def _settle_disarm_locked(self) -> None:
        """Waits until a landing disarm is decided, at most until its window ends."""
        undecided = self._disarm_undecided
        if undecided is not None:
            self._cond.wait_for(lambda: self._disarm_undecided is None,
                                timeout=max(undecided[1] - time.monotonic_ns(), 0) / _NS)
            self._decide_disarm_locked(time.monotonic_ns(), force=True)

    def arm(self) -> None:
        """PilotOverride while pilot_override is set: set_mode() first."""
        self._require()
        with self._cond:
            self._settle_disarm_locked()
            self._raise_if_overridden_locked()
        self._arm_disarm(True)

    def disarm(self) -> None:
        self._require()
        with self._cond:
            self._disarming = True
        try:
            self._arm_disarm(False)
        finally:
            with self._cond:
                self._disarming = False

    def upload_mission(self, items: Iterable) -> None:
        """Replaces the autopilot mission with `items` (rpanion_drone.mission)."""
        self._require()
        items = list(items)
        backend = self._link.backend
        precision = frozenset(i for i, item in enumerate(items) if isinstance(item, Land) and item.precision)
        if precision:
            backend.check_precision(self._param, self._optional_param)
        landing = frozenset(i for i, item in enumerate(items) if isinstance(item, (Land, ReturnToLaunch)))
        with self._cond:
            position = None
            if (self._gps is not None and self._gps_ns is not None
                    and time.monotonic_ns() - self._gps_ns < TELEMETRY_MAX_AGE_S * _NS
                    and (self._gps.lat, self._gps.lon) != (0.0, 0.0)):
                position = (self._gps.lat, self._gps.lon)
        fields = backend.mission_fields(items, position)
        with self._cond:
            self._precision_items = self._landing_items = frozenset()
            self._precland_at = {}
        self._link.upload_mission(fields)
        with self._cond:
            self._mission_len = len(items)
            self._precision_items = precision
            self._landing_items = landing
            self._precland_started = None
            self._precland_progress = None
            if backend.mission_precland_switch:
                self._precland_at = {i: (fields[i][5], fields[i][6]) for i in precision}

    # -- motion (EXTERNAL only) --

    def takeoff(self, alt: float) -> None:
        """Climb to `alt` metres above home."""
        alt = finite("alt", alt)
        self._require_external()
        self._require_armed()
        if self.state.landed is False:
            raise FcError("vehicle is already in the air", FcReason.REJECTED, "already in the air")
        if not self._link.backend.uses_setpoint_loop:
            self._link.command_long(self._link.mavlink.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, alt)
            return
        pose = self._require_pose()
        home_down = self._home_ned()[2]
        self._stream(Setpoint(pose.north, pose.east, home_down - alt, pose.yaw), takeoff=True)

    def goto_local(self, north: float, east: float, down: float, yaw: Optional[float] = None) -> None:
        """Position target in local NED (metres); yaw in radians from north, None keeps the current heading."""
        north, east, down = finite("north", north), finite("east", east), finite("down", down)
        yaw = None if yaw is None else finite("yaw", yaw)
        self._require_airborne()
        if yaw is None:
            with self._cond:
                attitude = self._attitudes.last()
            if attitude is None:
                raise FcError("no ATTITUDE received yet, pass yaw", FcReason.NO_TELEMETRY)
            yaw = quat_to_euler(attitude[1])[2]
        if self._link.backend.uses_setpoint_loop:
            self._stream(Setpoint(north, east, down, yaw))
            return
        self._setpoint(self._link.mavlink.MAV_FRAME_LOCAL_NED, north, east, down, yaw)

    def move(self, forward: float = 0.0, right: float = 0.0, up: float = 0.0,
             yaw: Optional[float] = None) -> None:
        """Offset from the current position in the body frame (metres); yaw turns relative to the current heading."""
        forward, right, up = finite("forward", forward), finite("right", right), finite("up", up)
        yaw = None if yaw is None else finite("yaw", yaw)
        self._require_airborne()
        if self._link.backend.uses_setpoint_loop:
            turn = 0.0 if yaw is None else yaw
            pose = self._require_pose()
            c, s = math.cos(pose.yaw), math.sin(pose.yaw)
            self._stream(Setpoint(pose.north + forward * c - right * s, pose.east + forward * s + right * c,
                                  pose.down - up, pose.yaw + turn))
            return
        self._setpoint(self._link.mavlink.MAV_FRAME_BODY_OFFSET_NED, forward, right, -up,
                       0.0 if yaw is None else yaw)

    def _require_airborne(self) -> None:
        self._require_external()
        with self._cond:
            self._check_airborne_locked()

    def _check_airborne_locked(self) -> None:
        # PX4 OFFBOARD takes off towards a target above the vehicle, ArduCopter GUIDED ignores it on the ground
        if self._armed is not True:
            raise FcError("vehicle is not armed", FcReason.REJECTED, "not armed, call arm() and takeoff() first")
        if self._landed_locked() is True:
            raise FcError("vehicle is on the ground", FcReason.REJECTED, "on the ground, call takeoff() first")

    def _start_stream_locked(self, target: Setpoint) -> None:
        if self._closed:
            raise FcError("flight controller is closed", FcReason.NOT_CONNECTED)
        self._setpoints.start(target)

    def _stream(self, target: Setpoint, takeoff: bool = False) -> None:
        """New PX4 OFFBOARD target; starts the stream when EXTERNAL was set elsewhere."""
        with self._cond:
            self._check_external_locked()
            if not takeoff:
                self._check_airborne_locked()
            elif self._armed is not True:
                raise FcError("vehicle is not armed", FcReason.REJECTED, "not armed")
            self._start_stream_locked(target)

    def _ground_target_locked(self) -> None:
        """Replaces the target of a running stream with GROUND_SETPOINT_BELOW_M below the vehicle."""
        if not self._setpoints.running:
            return
        position, attitude = self._positions.last(), self._attitudes.last()
        if position is None or attitude is None:
            self._setpoints.stop()
            return
        north, east, down = position[1]
        self._setpoints.set(Setpoint(north, east, down + GROUND_SETPOINT_BELOW_M, quat_to_euler(attitude[1])[2]))

    def _send_setpoint(self, target: Setpoint) -> None:
        self._setpoint(self._link.mavlink.MAV_FRAME_LOCAL_NED, *target)

    def _setpoint(self, frame: int, x: float, y: float, z: float, yaw: float) -> None:
        ts, tc = self._link.target()
        self._link.send(self._link.mav.set_position_target_local_ned_encode(
            0, ts, tc, frame, TYPE_MASK_POSITION_YAW, float(x), float(y), float(z),
            0, 0, 0, 0, 0, 0, float(yaw), 0))

    # -- sensors --

    def landing_target(self, x: float, y: float, height: Optional[float] = None) -> str:
        """LANDING_TARGET for a target at angles x, y (radians from the camera axis, x > 0 right, y < 0 ahead).

        Only during a precision landing: land/rtl(precision=True), or AUTO on a Land(precision=True) item;
        FcError(WRONG_MODE) otherwise. `height`: camera height above the target in metres.
        Returns the distance source: "rangefinder" (downward DISTANCE_SENSOR), "altitude" (ArduPilot: altitude
        above home, target at home elevation) or "given" (`height`).
        """
        x, y = finite("x", x), finite("y", y)
        height = None if height is None else finite("height", height)
        self._require()
        if not self._precision_active():
            raise FcError("landing_target needs a precision landing", FcReason.WRONG_MODE)
        if height is not None and height <= 0.0:
            raise FcError("height {0:g} m: the target is not below the camera".format(height),
                          FcReason.TARGET_NOT_BELOW)
        if self._link.backend.landing_target_px4:
            return self._landing_target_px4(x, y, height)
        now = time.monotonic_ns()
        with self._cond:
            if height is not None:
                distance, source = height / self._ray_ned_locked(now, x, y)[2], "given"
            elif self._rangefinder_usable_locked(now):
                distance, source = 0.0, "rangefinder"
            else:
                distance, source = self._altitude_distance_locked(now, x, y), "altitude"
        self._send_landing_target(self._link.mavlink.MAV_FRAME_BODY_FRD, x, y, distance)
        return source

    def _landing_target_px4(self, x: float, y: float, height: Optional[float]) -> str:
        """Target position in MAV_FRAME_LOCAL_NED, camera at the vehicle centre; PX4 publishes it as
        landing_target_pose without a landing target estimator."""
        now = time.monotonic_ns()
        with self._cond:
            if height is None:
                if not self._rangefinder_usable_locked(now):
                    raise FcError("no downward rangefinder, pass height", FcReason.NO_RANGEFINDER)
                source = "rangefinder"
            else:
                source = "given"
            ray = self._ray_ned_locked(now, x, y)
            last = self._positions.last()
            if last is None or self._position_ns is None or now - self._position_ns >= TELEMETRY_MAX_AGE_S * _NS:
                raise FcError("no recent LOCAL_POSITION_NED", FcReason.NO_TELEMETRY)
            if height is None:
                roll, pitch, _ = self._euler
                # measured along the body z axis
                height = self._rf_distance_m * math.cos(roll) * math.cos(pitch)
            position = last[1]
        scale = height / ray[2]
        target = tuple(p + scale * r for p, r in zip(position, ray))
        self._send_landing_target(self._link.mavlink.MAV_FRAME_LOCAL_NED, math.tan(x), math.tan(y), 0.0, target)
        return source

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

    def _altitude_distance_locked(self, now: int, x: float, y: float) -> float:
        if self._gps is None or self._gps_ns is None or now - self._gps_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent GLOBAL_POSITION_INT, pass height", FcReason.NO_TELEMETRY)
        return max(self._gps.alt_rel, MIN_ALTITUDE_M) / self._ray_ned_locked(now, x, y)[2]

    def _ray_ned_locked(self, now: int, x: float, y: float) -> Tuple[float, float, float]:
        """Unit line of sight to the target in NED; FcError when the target is not below."""
        if self._euler is None or self._euler_ns is None or now - self._euler_ns >= TELEMETRY_MAX_AGE_S * _NS:
            raise FcError("no recent ATTITUDE", FcReason.NO_TELEMETRY)
        v = (-math.tan(y), math.tan(x), 1.0)
        norm = math.sqrt(sum(c * c for c in v))
        ray = _body_to_ned(self._euler, tuple(c / norm for c in v))
        if ray[2] <= MIN_NED_DOWN:
            raise FcError("target is not below the drone", FcReason.TARGET_NOT_BELOW)
        return ray
