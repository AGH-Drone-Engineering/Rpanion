"""Per-autopilot differences: flight mode coding, missions and required parameters."""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence, Tuple

from .mission import Fields, Land, MissionItem, ReturnToLaunch, Takeoff, Waypoint
from .types import FcError, FcReason, FlightMode

MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_AUTOPILOT_PX4 = 12

_CUSTOM_MODE_ENABLED = 1  # MAV_MODE_FLAG_CUSTOM_MODE_ENABLED

# (major, minor) from AUTOPILOT_VERSION
Version = Tuple[int, int]
# (first, before): firmware versions with the parameter, None for no limit
Versions = Tuple[Optional[Version], Optional[Version]]
ALL_VERSIONS: Versions = (None, None)
# (name, op, value, versions); op is "==", ">=", ">", "<=" or "in" (value is then a tuple).
# A precision landing parameter with a first version is left out of builds without its module; a missing
# one passes the check.
Param = Tuple[str, str, object, Versions]


def in_versions(versions: Versions, version: Version) -> bool:
    first, before = versions
    return (first is None or version >= first) and (before is None or version < before)


class Backend:
    name = ""
    mission_home_placeholder = False  # item 0 of an uploaded mission is a home placeholder
    uses_setpoint_loop = False
    # LANDING_TARGET as a MAV_FRAME_LOCAL_NED position instead of angles and a distance
    landing_target_px4 = False
    # EXTENDED_SYS_STATE is in no stream group: the facade requests it with SET_MESSAGE_INTERVAL
    requests_landed_interval = False
    # a wrong value or a failed read refuses the first command that needs a configured autopilot
    required_params: Tuple[Param, ...] = ()
    # a wrong value or a failed read only turns precision landing off: land() and rtl() land without the target
    precland_config: Tuple[Param, ...] = ()
    # (first, last) firmware versions tested with the facade; others log a warning
    tested_versions: Tuple[Version, Version] = ((0, 0), (0, 0))
    # custom_mode and DO_SET_MODE param1..3 of the mode the first landing target of land()/rtl() switches to
    precland_custom_mode: Optional[int] = None
    precland_params: Tuple[float, float, float] = (0, 0, 0)
    # AUTO.LOITER after the last item of a mission without a landing
    mission_end_loiter = False
    # the uploaded mission is checked after MISSION_ACK; MISSION_START before the check ends is DENIED
    mission_checked_after_upload = False

    def decode_mode(self, custom_mode: int) -> FlightMode:
        raise NotImplementedError

    def set_mode_params(self, mode: FlightMode) -> Tuple[float, float, float]:
        """param1..3 of MAV_CMD_DO_SET_MODE."""
        raise NotImplementedError

    def mission_index(self, seq: int) -> Optional[int]:
        """Index in the user's item list for an autopilot mission sequence number; None for the placeholder."""
        raise NotImplementedError


def fill_mission(items: Sequence[MissionItem], position: Optional[Tuple[float, float]]) -> List[Fields]:
    """Fields to upload with Takeoff at `position` (current lat, lon) and Land at the previous item's position.

    Both autopilots fly to 0 N 0 E for lat and lon 0."""
    out: List[Fields] = []
    previous: Optional[Tuple[float, float]] = None
    for i, item in enumerate(items):
        if not isinstance(item, (Takeoff, Waypoint, Land, ReturnToLaunch)):
            raise TypeError("mission item {0} is {1}, not Takeoff, Waypoint, Land or ReturnToLaunch".format(
                i, type(item).__name__))
        command, p1, p2, p3, p4, lat, lon, alt = item._fields()
        if isinstance(item, Takeoff):
            if position is None:
                raise FcError("mission item {0} Takeoff: no recent GLOBAL_POSITION_INT with a fix".format(i),
                              FcReason.NO_TELEMETRY)
            lat, lon = position
        elif isinstance(item, Land) and lat == lon == 0:
            if previous is None:
                raise ValueError("mission item {0} Land: no lat and lon and no previous item to take them from".format(i))
            lat, lon = previous
        if not isinstance(item, ReturnToLaunch):
            previous = (lat, lon)
        out.append((command, p1, p2, p3, p4, lat, lon, alt))
    return out


_ARDU_NAMES = {
    0: "STABILIZE", 1: "ACRO", 2: "ALT_HOLD", 3: "AUTO", 4: "GUIDED", 5: "LOITER", 6: "RTL", 7: "CIRCLE",
    9: "LAND", 11: "DRIFT", 13: "SPORT", 14: "FLIP", 15: "AUTOTUNE", 16: "POSHOLD", 17: "BRAKE", 18: "THROW",
    19: "AVOID_ADSB", 20: "GUIDED_NOGPS", 21: "SMART_RTL", 22: "FLOWHOLD", 23: "FOLLOW", 24: "ZIGZAG",
    25: "SYSTEMID", 26: "AUTOROTATE", 27: "AUTO_RTL", 28: "TURTLE",
}
_ARDU_COMMON: Dict[int, FlightMode] = {
    0: FlightMode.STABILIZED, 1: FlightMode.ACRO, 2: FlightMode.ALTITUDE, 3: FlightMode.AUTO,
    4: FlightMode.EXTERNAL, 5: FlightMode.LOITER, 6: FlightMode.RTL, 9: FlightMode.LAND,
    16: FlightMode.POSITION, 17: FlightMode.LOITER, 20: FlightMode.EXTERNAL, 21: FlightMode.RTL,
    27: FlightMode.RTL,
}
_ARDU_SET = {FlightMode.EXTERNAL: 4, FlightMode.AUTO: 3, FlightMode.LOITER: 5, FlightMode.RTL: 6,
             FlightMode.LAND: 9}


class ArduPilotBackend(Backend):
    name = "ArduPilot"
    mission_home_placeholder = True
    requests_landed_interval = True
    # RTL_ALT_FINAL in cm became RTL_ALT_FINAL_M in m in ArduCopter 4.7
    required_params = (("RTL_ALT_FINAL", "==", 0, (None, (4, 7))), ("RTL_ALT_FINAL_M", "==", 0, ((4, 7), None)))
    # PLND_TYPE 1: MAVLink LANDING_TARGET
    precland_config = (("PLND_ENABLED", "==", 1, ALL_VERSIONS), ("PLND_TYPE", "==", 1, ALL_VERSIONS))
    tested_versions = ((4, 6), (4, 7))

    def decode_mode(self, custom_mode: int) -> FlightMode:
        mode = _ARDU_COMMON.get(custom_mode)
        return mode if mode is not None else FlightMode.other(_ARDU_NAMES.get(custom_mode, str(custom_mode)))

    def set_mode_params(self, mode: FlightMode) -> Tuple[float, float, float]:
        return (_CUSTOM_MODE_ENABLED, _ARDU_SET[mode], 0)

    def mission_index(self, seq: int) -> Optional[int]:
        return seq - 1 if seq >= 1 else None


# PX4 custom_mode: main_mode << 16 | sub_mode << 24
_PX4_MAIN = {1: FlightMode.STABILIZED, 2: FlightMode.ALTITUDE, 3: FlightMode.POSITION, 5: FlightMode.ACRO,
             6: FlightMode.EXTERNAL, 7: FlightMode.STABILIZED}
_PX4_AUTO = {3: FlightMode.LOITER, 4: FlightMode.AUTO, 5: FlightMode.RTL, 6: FlightMode.LAND,
             9: FlightMode.LAND}
_PX4_AUTO_OTHER = {1: "READY", 2: "TAKEOFF", 8: "FOLLOW_TARGET", 10: "VTOL_TAKEOFF"}
_PX4_SET = {FlightMode.EXTERNAL: (6, 0), FlightMode.AUTO: (4, 4), FlightMode.LOITER: (4, 3),
            FlightMode.RTL: (4, 5), FlightMode.LAND: (4, 6)}


class PX4Backend(Backend):
    name = "PX4"
    uses_setpoint_loop = True
    landing_target_px4 = True
    mission_end_loiter = True
    mission_checked_after_upload = True
    # COM_OBL_RC_ACT: 3 Return, 4 Land, 5 Hold; the others need RC sticks or stop the motors.
    # NAV_ACC_RAD: waypoint acceptance radius, 10 m by default, 2 m on multicopters before 1.18;
    # ArduCopter WPNAV_RADIUS is 2 m
    required_params = (("COM_OBL_RC_ACT", "in", (3, 4, 5), ALL_VERSIONS), ("RTL_LAND_DELAY", ">=", 0, ALL_VERSIONS),
                       ("COM_DISARM_LAND", ">", 0, ALL_VERSIONS), ("NAV_ACC_RAD", "<=", 2, ALL_VERSIONS))
    # VTE_EN=1: the vision target estimator publishes its own landing_target_pose; in PX4 from 1.18
    precland_config = (("RTL_PLD_MD", "==", 0, ALL_VERSIONS), ("PLD_SRCH_TOUT", "==", 0, ALL_VERSIONS),
                       ("VTE_EN", "==", 0, ((1, 18), None)))
    tested_versions = ((1, 16), (1, 18))
    # AUTO.PRECLAND decodes as LAND; precland takes a target only if one arrives as the mode starts
    precland_custom_mode = 4 << 16 | 9 << 24
    precland_params = (_CUSTOM_MODE_ENABLED, 4, 9)

    def decode_mode(self, custom_mode: int) -> FlightMode:
        main = (custom_mode >> 16) & 0xFF
        sub = (custom_mode >> 24) & 0xFF
        if main == 4:
            mode = _PX4_AUTO.get(sub)
            if mode is not None:
                return mode
            if sub in _PX4_AUTO_OTHER:
                return FlightMode.other(_PX4_AUTO_OTHER[sub])
        else:
            mode = _PX4_MAIN.get(main)
            if mode is not None:
                return mode
        return FlightMode.other("{0}.{1}".format(main, sub))

    def set_mode_params(self, mode: FlightMode) -> Tuple[float, float, float]:
        main, sub = _PX4_SET[mode]
        return (_CUSTOM_MODE_ENABLED, main, sub)

    def mission_index(self, seq: int) -> Optional[int]:
        return seq


def backend_for(autopilot: int) -> Backend:
    if autopilot == MAV_AUTOPILOT_ARDUPILOTMEGA:
        return ArduPilotBackend()
    if autopilot == MAV_AUTOPILOT_PX4:
        return PX4Backend()
    raise FcError("autopilot type {0} is not supported, only ArduPilot and PX4".format(autopilot),
                  FcReason.UNSUPPORTED_VEHICLE)
