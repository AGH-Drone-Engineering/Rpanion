"""Drone facade: d.fc (autopilot through MAVLink) and d.camera (shared-memory frame buffer).

pymavlink is imported on the first use of d.fc, rpanion_vision on the first use of d.camera.
"""

from __future__ import annotations

import threading
from typing import TYPE_CHECKING, Callable, Optional, Tuple

from .fc import FlightController
from .mavlink_link import DEFAULT_LOCK_PATH, DEFAULT_URL
from .mission import Land, MissionItem, ReturnToLaunch, Takeoff, Waypoint
from .types import (Battery, Calibration, CalibrationError, CameraError, CameraInfo, FcError, FcReason, FcState, FlightMode,
                    GeoPoint, Pose, Source, Stamp, StreamInfo, VideoMode)
from .types import finite

if TYPE_CHECKING:
    from .camera import Camera

__all__ = [
    "Drone",
    "FlightController",
    "Battery",
    "Calibration",
    "CalibrationError",
    "CameraError",
    "CameraInfo",
    "FcError",
    "FcReason",
    "FcState",
    "FlightMode",
    "GeoPoint",
    "Land",
    "MissionItem",
    "Pose",
    "ReturnToLaunch",
    "Source",
    "Stamp",
    "StreamInfo",
    "Takeoff",
    "VideoMode",
    "Waypoint",
]


class Drone:
    """Handle to the drone. Use as a context manager.

    The facade never commands the vehicle on its own: leaving the block, by return,
    exception, SIGINT or SIGTERM, only closes the connection and releases the d.fc lock.
    Signal handlers are not installed.
    """

    def __init__(self, calibration: Optional[str] = None, *, fc_url: str = DEFAULT_URL,
                 fc_lock_path: str = DEFAULT_LOCK_PATH, vision_path: Optional[str] = None,
                 vision_ctl_path: Optional[str] = None, rangefinder_id: Optional[int] = None):
        self._calibration = calibration
        self._vision_path = vision_path
        self._vision_ctl_path = vision_ctl_path
        self._camera = None
        self._camera_lock = threading.Lock()
        self._rangefinder_id = rangefinder_id
        self._fc_url = fc_url
        self._fc_lock_path = fc_lock_path
        self._fc: Optional[FlightController] = None
        self._fc_lock = threading.Lock()

    @property
    def fc(self) -> FlightController:
        """Opens the connection on first access; FcError when another process holds d.fc."""
        with self._fc_lock:
            if self._fc is None:
                self._fc = FlightController(self._fc_url, self._fc_lock_path, self._rangefinder_id)
            return self._fc

    @property
    def camera(self) -> "Camera":
        """Registers as a reader on first access; the producer may be absent until read() succeeds."""
        with self._camera_lock:
            if self._camera is None:
                from .camera import Camera

                self._camera = Camera(self._vision_path, self._vision_ctl_path, self._calibration)
            return self._camera

    def landing_target_pixel(self, u: float, v: float, height: Optional[float] = None) -> str:
        """Landing target at buffer pixel (u, v); returns the height source: "given", "rangefinder" or "altitude".

        CalibrationError without a fitting calibration, CameraError before the camera info is available.
        """
        height = None if height is None else finite("height", height)
        return self.fc._landing_target(*self._pixel_angles(u, v), height=height)

    def track(self, detect: Callable[[], Optional[Tuple[float, float]]], timeout: Optional[float] = None) -> None:
        """Landing target for each buffer pixel (u, v) detect() returns, at most 20 calls a second, until the
        land() or rtl() operation ends with the disarm.

        WRONG_STATE at once without land() or rtl() before; during the loop NOT_CONNECTED, WRONG_STATE and
        TIMEOUT as in wait_done. Errors of detect() and landing_target_pixel end the call.
        """
        if not callable(detect):
            raise ValueError("detect must be callable")

        def step() -> None:
            pixel = detect()
            if pixel is not None:
                self.landing_target_pixel(*pixel)
        self.fc._track_landing(step, timeout)

    def hover_above_pixel(self, u: float, v: float, above: float, height: Optional[float] = None) -> None:
        """EXTERNAL target `above` metres over the point seen at buffer pixel (u, v).

        `height`: camera height above the point; None uses the downward rangefinder, FcError(NO_TELEMETRY)
        without it. Errors as landing_target_pixel.
        """
        height = None if height is None else finite("height", height)
        self.fc._hover_above(*self._pixel_angles(u, v), above, height)

    def _pixel_angles(self, u: float, v: float):
        from .calibration import pixel_angles

        u, v = finite("u", u), finite("v", v)
        info = self.camera.info
        if info is None:
            raise CameraError("camera info not available yet, the producer has not been read")
        cal = info.calibration
        if cal is None:
            raise CalibrationError("no calibration file, pass Drone(calibration=...)")
        return pixel_angles(cal, u, v)

    def close(self) -> None:
        with self._camera_lock:
            camera, self._camera = self._camera, None
        if camera is not None:
            camera.close()
        with self._fc_lock:
            fc, self._fc = self._fc, None
        if fc is not None:
            fc.close()

    def __enter__(self) -> "Drone":
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        self.close()
        return False
