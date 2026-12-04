"""Value types shared by d.fc and d.camera."""

from __future__ import annotations

import enum
import math
import time
from dataclasses import dataclass, field
from typing import Any, ClassVar, Dict, FrozenSet, Optional, Tuple

import numpy as np

_NS = 1_000_000_000


def finite(name: str, value) -> float:
    """float(value); ValueError for NaN and infinity."""
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("{0} must be a finite number, got {1}".format(name, number))
    return number


@dataclass(frozen=True)
class Stamp:
    """Point in time as CLOCK_MONOTONIC nanoseconds."""

    mono_ns: int

    @classmethod
    def now(cls) -> "Stamp":
        return cls(time.monotonic_ns())

    @property
    def mono(self) -> float:
        return self.mono_ns / _NS

    def __sub__(self, other: "Stamp") -> float:
        return (self.mono_ns - other.mono_ns) / _NS


@dataclass(frozen=True)
class Pose:
    """Local NED position (metres) and attitude (radians); yaw is clockwise from north."""

    stamp: Stamp
    north: float
    east: float
    down: float
    roll: float
    pitch: float
    yaw: float


@dataclass(frozen=True)
class GeoPoint:
    lat: float
    lon: float
    alt_msl: float
    alt_rel: float  # above home


@dataclass(frozen=True)
class FlightMode:
    """Flight mode with names common to ArduCopter and PX4.

    Modes without a common name are OTHER with the autopilot's own mode name in `fc_name`.
    """

    name: str
    fc_name: Optional[str] = None

    EXTERNAL: ClassVar["FlightMode"]
    AUTO: ClassVar["FlightMode"]
    LOITER: ClassVar["FlightMode"]
    RTL: ClassVar["FlightMode"]
    LAND: ClassVar["FlightMode"]
    POSITION: ClassVar["FlightMode"]
    ALTITUDE: ClassVar["FlightMode"]
    STABILIZED: ClassVar["FlightMode"]
    ACRO: ClassVar["FlightMode"]
    SETTABLE: ClassVar[FrozenSet["FlightMode"]]

    @classmethod
    def other(cls, fc_name: str) -> "FlightMode":
        return cls("OTHER", fc_name)

    def __str__(self) -> str:
        return self.name if self.name != "OTHER" else "OTHER({0})".format(self.fc_name)


for _name in ("EXTERNAL", "AUTO", "LOITER", "RTL", "LAND", "POSITION", "ALTITUDE", "STABILIZED", "ACRO"):
    setattr(FlightMode, _name, FlightMode(_name))
FlightMode.SETTABLE = frozenset((FlightMode.EXTERNAL, FlightMode.AUTO, FlightMode.LOITER, FlightMode.RTL,
                                 FlightMode.LAND))


@dataclass(frozen=True)
class Battery:
    voltage: Optional[float]
    percentage: Optional[float]  # 0..1


@dataclass(frozen=True)
class FcState:
    """armed, mode, battery and landed are None while not connected; landed is None without a recent
    EXTENDED_SYS_STATE or while the autopilot reports it as undefined."""

    connected: bool
    armed: Optional[bool]
    mode: Optional[FlightMode]
    battery: Optional[Battery]
    landed: Optional[bool] = None


class FcReason(str, enum.Enum):
    NOT_CONNECTED = "NOT_CONNECTED"
    IN_USE = "IN_USE"
    UNSUPPORTED_VEHICLE = "UNSUPPORTED_VEHICLE"
    WRONG_MODE = "WRONG_MODE"
    REJECTED = "REJECTED"
    TIMEOUT = "TIMEOUT"
    MODE_NOT_CONFIRMED = "MODE_NOT_CONFIRMED"
    ARM_NOT_CONFIRMED = "ARM_NOT_CONFIRMED"
    MISSION_REJECTED = "MISSION_REJECTED"
    NO_TELEMETRY = "NO_TELEMETRY"
    TARGET_NOT_BELOW = "TARGET_NOT_BELOW"
    NO_RANGEFINDER = "NO_RANGEFINDER"
    NOT_CONFIGURED = "NOT_CONFIGURED"
    PILOT_OVERRIDE = "PILOT_OVERRIDE"


class FcError(RuntimeError):
    """A flight controller command failed or was refused.

    `reason` is the autopilot-independent cause; `detail` is the FC's own text (last STATUSTEXT) or None.
    """

    def __init__(self, message: str, reason: FcReason, detail: Optional[str] = None):
        super().__init__(message)
        self.reason = reason
        self.detail = detail


class PilotOverride(FcError):
    """Someone else changed the flight mode. set_mode() takes control again."""

    def __init__(self, message: str):
        super().__init__(message, FcReason.PILOT_OVERRIDE)


@dataclass(frozen=True)
class Source:
    kind: Optional[str] = None  # "usb", "csi", "ip", ...
    device: Optional[str] = None
    name: Optional[str] = None


@dataclass(frozen=True)
class VideoMode:
    width: Optional[int] = None
    height: Optional[int] = None
    fps: Optional[float] = None
    format: Optional[str] = None


@dataclass(frozen=True)
class StreamInfo:
    width: Optional[int] = None
    height: Optional[int] = None
    fps: Optional[float] = None
    codec: Optional[str] = None
    bitrate_kbps: Optional[int] = None
    transport: Optional[str] = None
    urls: Tuple[str, ...] = ()


@dataclass(frozen=True, eq=False)
class Calibration:
    """Pinhole intrinsics for the buffer image.

    K (3x3) and D are already scaled and rotated to `size`, the buffer resolution
    (width, height). `source_size` is the resolution the calibration file was made for.
    """

    K: np.ndarray
    D: np.ndarray
    size: Tuple[int, int]
    source_size: Tuple[int, int]
    model: str = "plumb_bob"


@dataclass(frozen=True, eq=False)
class CameraInfo:
    """Producer description of the camera, from the control-socket register reply.

    Fields the producer does not report are None. `calibration` is None without a calibration
    file and raises CalibrationError when the file does not fit the buffer.
    """

    source: Optional[Source] = None
    capture: Optional[VideoMode] = None
    buffer: Optional[VideoMode] = None
    stream: Optional[StreamInfo] = None
    rotation: int = 0  # degrees clockwise already applied to the buffer image
    raw: Dict[str, Any] = field(default_factory=dict, repr=False)
    _calibration: Optional[Calibration] = field(default=None, repr=False)
    _calibration_error: Optional[Exception] = field(default=None, repr=False)

    @property
    def calibration(self) -> Optional[Calibration]:
        if self._calibration_error is not None:
            raise self._calibration_error
        return self._calibration


class CameraError(RuntimeError):
    """A camera control request failed or the producer is not reachable."""


class CalibrationError(CameraError):
    """The calibration file is unreadable or does not fit the buffer image."""
