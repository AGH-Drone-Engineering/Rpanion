"""Calibration files (OpenCV FileStorage or camera_info YAML) and fitting to the buffer image.

OpenCV is imported only by pixel_angles; PyYAML is imported on the first file load.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Tuple

import numpy as np

from .types import Calibration, CalibrationError

# Relative difference of aspect ratios above which the calibration is refused
ASPECT_TOLERANCE = 0.01

_FISHEYE_MODELS = ("equidistant", "fisheye")
_ROTATIONS = (0, 90, 180, 270)


@dataclass(frozen=True)
class CalibrationFile:
    K: np.ndarray
    D: np.ndarray
    size: Tuple[int, int]  # (width, height) the file was made for
    model: str


def _yaml_loader():
    try:
        import yaml
    except ImportError as exc:
        raise CalibrationError("PyYAML is required to read a calibration file") from exc

    class Loader(yaml.SafeLoader):
        pass

    def opencv_matrix(loader, node):
        return loader.construct_mapping(node, deep=True)

    Loader.add_constructor("tag:yaml.org,2002:opencv-matrix", opencv_matrix)
    return yaml, Loader


def _matrix(value, rows: Optional[int], cols: Optional[int], name: str) -> np.ndarray:
    if isinstance(value, dict):
        data = value.get("data")
        r, c = value.get("rows"), value.get("cols")
    else:
        data, r, c = value, None, None
    try:
        arr = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise CalibrationError("{0}: data is not numeric".format(name)) from exc
    if arr.ndim == 0 or arr.size == 0:
        raise CalibrationError("{0}: no data".format(name))
    if r and c and r * c != arr.size:
        raise CalibrationError("{0}: {1}x{2} does not match {3} values".format(name, r, c, arr.size))
    if rows is not None and cols is not None:
        if arr.size != rows * cols:
            raise CalibrationError("{0}: expected {1} values, got {2}".format(name, rows * cols, arr.size))
        return arr.reshape(rows, cols)
    return arr.reshape(-1)


def parse_calibration(text: str) -> CalibrationFile:
    yaml, loader = _yaml_loader()
    # PyYAML rejects OpenCV's "%YAML:1.0" directive
    lines = [ln for ln in text.splitlines() if not ln.startswith("%YAML")]
    try:
        doc = yaml.load("\n".join(lines), Loader=loader)
    except yaml.YAMLError as exc:
        raise CalibrationError("invalid YAML: {0}".format(exc)) from exc
    if not isinstance(doc, dict):
        raise CalibrationError("calibration file is not a mapping")
    keys = {str(k).lower().replace("_", ""): v for k, v in doc.items()}

    def pick(*names):
        for n in names:
            if n in keys:
                return keys[n]
        raise CalibrationError("missing {0}".format(names[0]))

    width = pick("imagewidth", "width")
    height = pick("imageheight", "height")
    if not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in (width, height)):
        raise CalibrationError("image size must be positive integers")
    K = _matrix(pick("cameramatrix", "k"), 3, 3, "camera_matrix")
    D = _matrix(pick("distortioncoefficients", "distcoeffs", "d"), None, None, "distortion_coefficients")
    model = str(keys.get("distortionmodel") or "plumb_bob")
    return CalibrationFile(K=K, D=D, size=(width, height), model=model)


def load_calibration(path: str) -> CalibrationFile:
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError as exc:
        raise CalibrationError("cannot read calibration file {0}: {1}".format(path, exc)) from exc
    try:
        return parse_calibration(text)
    except CalibrationError as exc:
        raise CalibrationError("{0}: {1}".format(path, exc)) from exc


def fit_calibration(cal: CalibrationFile, width: int, height: int, rotation: int = 0) -> Calibration:
    """Scale to the buffer image (width x height) and rotate by `rotation` degrees clockwise.

    The file describes the unrotated source image. With a rotation of 90 or 270 degrees the
    buffer is the source with width and height swapped, so the scale is computed on the
    unrotated size. Raises CalibrationError when the aspect ratios differ.
    """
    if rotation not in _ROTATIONS:
        raise CalibrationError("rotation must be 0, 90, 180 or 270, got {0!r}".format(rotation))
    cw, ch = cal.size
    uw, uh = (width, height) if rotation in (0, 180) else (height, width)
    if abs(uw * ch - uh * cw) > ASPECT_TOLERANCE * uh * cw:
        raise CalibrationError(
            "calibration is for {0}x{1} ({2:.3f}), the buffer is {3}x{4} before rotation ({5:.3f})".format(
                cw, ch, cw / ch, uw, uh, uw / uh))
    sx, sy = uw / cw, uh / ch

    # half-pixel centre correction
    S = np.array([[sx, 0.0, 0.5 * sx - 0.5], [0.0, sy, 0.5 * sy - 0.5], [0.0, 0.0, 1.0]])
    K = S @ cal.K
    D = cal.D.copy()

    if rotation:
        # p' = R p + t on pixels; R alone on normalised coordinates
        R2, t = {
            90: (np.array([[0.0, -1.0], [1.0, 0.0]]), (uh - 1.0, 0.0)),
            180: (np.array([[-1.0, 0.0], [0.0, -1.0]]), (uw - 1.0, uh - 1.0)),
            270: (np.array([[0.0, 1.0], [-1.0, 0.0]]), (0.0, uw - 1.0)),
        }[rotation]
        H = np.eye(3)
        H[:2, :2] = R2
        H[:2, 2] = t
        R3 = np.eye(3)
        R3[:2, :2] = R2
        K = H @ K @ R3.T
        if cal.model not in _FISHEYE_MODELS:
            if D.size > 8:
                raise CalibrationError("cannot rotate {0} distortion coefficients".format(D.size))
            if D.size >= 4:
                # radial terms are unchanged; tangential p1, p2 rotate
                p1, p2 = D[2], D[3]
                D[2], D[3] = {90: (p2, -p1), 180: (-p1, -p2), 270: (-p2, p1)}[rotation]

    K[2] = (0.0, 0.0, 1.0)
    K.setflags(write=False)
    D.setflags(write=False)
    return Calibration(K=K, D=D, size=(width, height), source_size=cal.size, model=cal.model)


def pixel_angles(cal: Calibration, u: float, v: float) -> Tuple[float, float]:
    """Image angles (atan(X/Z), atan(Y/Z)) of buffer pixel (u, v), x right, y down."""
    import cv2

    pts = np.array([[[u, v]]], dtype=np.float64)
    undistort = cv2.fisheye.undistortPoints if cal.model in _FISHEYE_MODELS else cv2.undistortPoints
    x, y = undistort(pts, np.array(cal.K, dtype=np.float64), np.array(cal.D, dtype=np.float64))[0, 0]
    return float(np.arctan(x)), float(np.arctan(y))
