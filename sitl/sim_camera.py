"""Simulated downward camera for d.track in SITL: replaces the camera on the drone and computes the pixel
of a ground point from the drone pose, as a detector would on a real frame."""
import math
from types import SimpleNamespace

import numpy as np

from rpanion_drone.types import Calibration

# Pinhole 800x800, f 400 px: 45 degree half field of view, no distortion
F_PX, C_PX, SIZE = 400.0, 399.5, 800
HALF_FOV = math.radians(45)


class SimCamera:
    """Stands in for d.camera; the pixel calls read only info.calibration."""

    info = SimpleNamespace(calibration=Calibration(
        K=np.array([[F_PX, 0, C_PX], [0, F_PX, C_PX], [0, 0, 1.0]]), D=np.zeros(5),
        size=(SIZE, SIZE), source_size=(SIZE, SIZE)))

    def close(self):
        pass


def _ned_to_body(roll, pitch, yaw, v):
    cr, sr, cp, sp = math.cos(roll), math.sin(roll), math.cos(pitch), math.sin(pitch)
    cy, sy = math.cos(yaw), math.sin(yaw)
    r = [[cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy],
         [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy],
         [-sp, sr * cp, cr * cp]]
    return tuple(sum(r[i][j] * v[i] for i in range(3)) for j in range(3))


def target_pixel(pose, north, east, down=0.0):
    """Pixel (u, v) of a ground point in local NED; None when it is out of view."""
    if pose is None:
        return None
    fwd, right, depth = _ned_to_body(pose.roll, pose.pitch, pose.yaw,
                                     (north - pose.north, east - pose.east, down - pose.down))
    if depth <= 0:
        return None
    x, y = right / depth, fwd / depth
    if math.hypot(x, y) > math.tan(HALF_FOV):
        return None
    return C_PX + F_PX * x, C_PX - F_PX * y
