"""Per-autopilot differences: flight mode coding and mission numbering."""

from __future__ import annotations

from typing import Dict, Optional, Tuple

from .types import FcError, FcReason, FlightMode

MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_AUTOPILOT_PX4 = 12

_CUSTOM_MODE_ENABLED = 1  # MAV_MODE_FLAG_CUSTOM_MODE_ENABLED


class Backend:
    name = ""
    mission_home_placeholder = False  # item 0 of an uploaded mission is a home placeholder
    uses_setpoint_loop = False

    def decode_mode(self, custom_mode: int) -> FlightMode:
        raise NotImplementedError

    def set_mode_params(self, mode: FlightMode, precision: bool = False) -> Tuple[float, float, float]:
        """param1..3 of MAV_CMD_DO_SET_MODE."""
        raise NotImplementedError

    def mission_index(self, seq: int) -> Optional[int]:
        """Index in the user's item list for an autopilot mission sequence number; None for the placeholder."""
        raise NotImplementedError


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

    def decode_mode(self, custom_mode: int) -> FlightMode:
        mode = _ARDU_COMMON.get(custom_mode)
        return mode if mode is not None else FlightMode.other(_ARDU_NAMES.get(custom_mode, str(custom_mode)))

    def set_mode_params(self, mode: FlightMode, precision: bool = False) -> Tuple[float, float, float]:
        if precision and mode == FlightMode.LAND:
            return (_CUSTOM_MODE_ENABLED, 9, 0)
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

    def set_mode_params(self, mode: FlightMode, precision: bool = False) -> Tuple[float, float, float]:
        if precision and mode == FlightMode.LAND:
            return (_CUSTOM_MODE_ENABLED, 4, 9)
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
