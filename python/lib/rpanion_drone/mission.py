"""Mission items for FlightController.upload_mission().

Positions are in MAV_FRAME_GLOBAL_RELATIVE_ALT_INT: degrees and metres above home.
ReturnToLaunch is sent in MAV_FRAME_MISSION; PX4 rejects it in a global frame.
Takeoff and Land latitude and longitude are filled in at upload, on both autopilots.
"""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass
from typing import Tuple

from .types import finite

MAV_FRAME_MISSION = 2
MAV_FRAME_GLOBAL_RELATIVE_ALT_INT = 6
MAV_CMD_NAV_WAYPOINT = 16
MAV_CMD_NAV_RETURN_TO_LAUNCH = 20
MAV_CMD_NAV_LAND = 21
MAV_CMD_NAV_TAKEOFF = 22


# (command, param1..param4, lat, lon, alt)
Fields = Tuple[int, float, float, float, float, float, float, float]


def encode(mav, target_system: int, target_component: int, seq: int, fields: Fields):
    """MISSION_ITEM_INT built with `mav`, a pymavlink MAVLink instance."""
    command, p1, p2, p3, p4, lat, lon, alt = fields
    frame = MAV_FRAME_MISSION if command == MAV_CMD_NAV_RETURN_TO_LAUNCH else MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
    return mav.mission_item_int_encode(
        target_system, target_component, seq, frame, command, 0, 1,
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
    """Lat and lon: the position at upload."""

    alt: float

    def _fields(self):
        return MAV_CMD_NAV_TAKEOFF, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, self.alt


@dataclass(frozen=True)
class Waypoint(MissionItem):
    lat: float
    lon: float
    alt: float
    hold: float = 0.0  # seconds

    def __post_init__(self) -> None:
        super().__post_init__()
        if self.lat == 0 and self.lon == 0:
            raise ValueError("Waypoint needs lat and lon, 0 and 0 is not a position")

    def _fields(self):
        return MAV_CMD_NAV_WAYPOINT, self.hold, 0.0, 0.0, 0.0, self.lat, self.lon, self.alt


@dataclass(frozen=True)
class Land(MissionItem):
    """lat and lon 0: the position of the previous item."""

    lat: float = 0.0
    lon: float = 0.0

    def _fields(self):
        return MAV_CMD_NAV_LAND, 0.0, 0.0, 0.0, 0.0, self.lat, self.lon, 0.0


@dataclass(frozen=True)
class ReturnToLaunch(MissionItem):
    def _fields(self):
        return MAV_CMD_NAV_RETURN_TO_LAUNCH, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
