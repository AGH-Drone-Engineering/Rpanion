"""Mission items for FlightController.upload_mission().

Positions are in MAV_FRAME_GLOBAL_RELATIVE_ALT_INT: degrees and metres above home.
Latitude and longitude 0 mean the current position; on PX4 the facade fills them in at upload.
"""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass
from typing import Tuple

from .types import finite

MAV_FRAME_GLOBAL_RELATIVE_ALT_INT = 6
MAV_CMD_NAV_WAYPOINT = 16
MAV_CMD_NAV_LOITER_TIME = 19
MAV_CMD_NAV_RETURN_TO_LAUNCH = 20
MAV_CMD_NAV_LAND = 21
MAV_CMD_NAV_TAKEOFF = 22


# (command, param1..param4, lat, lon, alt)
Fields = Tuple[int, float, float, float, float, float, float, float]


def encode(mav, target_system: int, target_component: int, seq: int, fields: Fields):
    """MISSION_ITEM_INT built with `mav`, a pymavlink MAVLink instance."""
    command, p1, p2, p3, p4, lat, lon, alt = fields
    return mav.mission_item_int_encode(
        target_system, target_component, seq, MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, command, 0, 1,
        p1, p2, p3, p4, int(round(lat * 1e7)), int(round(lon * 1e7)), float(alt), 0)


class MissionItem:
    def __post_init__(self) -> None:
        for f in dataclasses.fields(self):
            value = getattr(self, f.name)
            if not isinstance(value, bool):
                finite(f.name, value)

    def _fields(self) -> Fields:
        raise NotImplementedError

    def to_mission_item_int(self, mav, target_system: int, target_component: int, seq: int):
        return encode(mav, target_system, target_component, seq, self._fields())


@dataclass(frozen=True)
class Takeoff(MissionItem):
    alt: float

    def _fields(self):
        return MAV_CMD_NAV_TAKEOFF, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, self.alt


@dataclass(frozen=True)
class Waypoint(MissionItem):
    lat: float
    lon: float
    alt: float
    hold: float = 0.0  # seconds

    def _fields(self):
        return MAV_CMD_NAV_WAYPOINT, self.hold, 0.0, 0.0, 0.0, self.lat, self.lon, self.alt


@dataclass(frozen=True)
class LoiterTime(MissionItem):
    seconds: float
    lat: float = 0.0
    lon: float = 0.0
    alt: float = 0.0  # 0 keeps the current altitude

    def _fields(self):
        return MAV_CMD_NAV_LOITER_TIME, self.seconds, 0.0, 0.0, 0.0, self.lat, self.lon, self.alt


@dataclass(frozen=True)
class Land(MissionItem):
    """`precision`: the facade accepts landing_target() while this item is current in AUTO; on PX4 it
    switches to AUTO.PRECLAND near the land coordinates."""

    lat: float = 0.0
    lon: float = 0.0
    precision: bool = False

    def _fields(self):
        # param2: PRECISION_LAND_MODE, 1 opportunistic
        return MAV_CMD_NAV_LAND, 0.0, 1.0 if self.precision else 0.0, 0.0, 0.0, self.lat, self.lon, 0.0


@dataclass(frozen=True)
class ReturnToLaunch(MissionItem):
    def _fields(self):
        return MAV_CMD_NAV_RETURN_TO_LAUNCH, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
