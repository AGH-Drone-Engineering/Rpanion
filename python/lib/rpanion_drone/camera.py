"""d.camera: frames from the shared-memory buffer and recording control, through rpanion_vision.

The producer may start after the script; read() returns None until it is up.
"""

from __future__ import annotations

from typing import Any, Dict, Optional

from rpanion_vision import DEFAULT_CTL_PATH, DEFAULT_PATH, Frame, VisionReader, send_record

from .calibration import fit_calibration, load_calibration
from .types import CalibrationError, CameraError, CameraInfo, Source, Stamp, StreamInfo, VideoMode


class CameraFrame(Frame):
    """A rpanion_vision.Frame with the capture time as a Stamp."""

    __slots__ = ("stamp",)

    def __init__(self, frame: Frame):
        super().__init__(frame.image, frame.format, frame.width, frame.height, frame.seq, frame.capture_ns)
        self.stamp = Stamp(frame.capture_ns)


def _section(raw: Dict[str, Any], key: str) -> Optional[dict]:
    value = raw.get(key)
    return value if isinstance(value, dict) else None


def _mode(d: Optional[dict]) -> Optional[VideoMode]:
    if d is None:
        return None
    return VideoMode(width=d.get("width"), height=d.get("height"), fps=d.get("fps"), format=d.get("format"))


def parse_info(raw: Dict[str, Any], calibration_file=None) -> CameraInfo:
    """Map the producer's info dict to CameraInfo; keys the producer omits become None."""
    src = _section(raw, "source")
    stream = _section(raw, "stream")
    buffer = _mode(_section(raw, "buffer"))
    rotation = raw.get("rotation")
    rotation = rotation if isinstance(rotation, int) and not isinstance(rotation, bool) else 0

    calibration, error = None, None
    if calibration_file is not None:
        try:
            if buffer is None or not buffer.width or not buffer.height:
                raise CalibrationError("the producer did not report the buffer size")
            calibration = fit_calibration(calibration_file, buffer.width, buffer.height, rotation)
        except CalibrationError as exc:
            error = exc

    return CameraInfo(
        source=Source(kind=src.get("kind"), device=src.get("device"), name=src.get("name")) if src else None,
        capture=_mode(_section(raw, "capture")),
        buffer=buffer,
        stream=StreamInfo(
            width=stream.get("width"), height=stream.get("height"), fps=stream.get("fps"),
            codec=stream.get("codec"), bitrate_kbps=stream.get("bitrate_kbps"),
            transport=stream.get("transport"), urls=tuple(stream.get("urls") or ()),
        ) if stream else None,
        rotation=rotation,
        raw=raw,
        _calibration=calibration,
        _calibration_error=error,
    )


class Camera:
    """Frames and recording control. Not thread-safe (see VisionReader)."""

    def __init__(self, path: Optional[str] = None, ctl_path: Optional[str] = None,
                 calibration: Optional[str] = None, **reader_options):
        self._ctl_path = ctl_path if ctl_path is not None else DEFAULT_CTL_PATH
        self._calibration = load_calibration(calibration) if calibration is not None else None
        self._info_raw: Optional[dict] = None
        self._info: Optional[CameraInfo] = None
        self._reader = VisionReader(path if path is not None else DEFAULT_PATH, self._ctl_path, **reader_options)

    def read(self, timeout: Optional[float]) -> Optional[CameraFrame]:
        """Newest frame not returned before, waiting up to `timeout` seconds; None on timeout.

        timeout=0 does not wait, None waits without limit. The frame owns its pixels.
        """
        frame = self._reader.read(timeout)
        return CameraFrame(frame) if frame is not None else None

    @property
    def connected(self) -> bool:
        return self._reader.connected

    @property
    def info(self) -> Optional[CameraInfo]:
        """None until the first connection to the producer (made by read())."""
        raw = self._reader.info
        if raw is None:
            return None
        if raw is not self._info_raw:
            self._info = parse_info(raw, self._calibration)
            self._info_raw = raw
        return self._info

    def start_recording(self) -> Dict[str, Any]:
        return self._record("start")

    def stop_recording(self) -> Dict[str, Any]:
        return self._record("stop")

    def _record(self, action: str) -> Dict[str, Any]:
        try:
            reply = send_record(action, self._ctl_path)
        except (OSError, ValueError) as exc:
            raise CameraError("recording {0}: producer not reachable: {1}".format(action, exc)) from exc
        if not reply.get("ok"):
            raise CameraError("recording {0} refused: {1}".format(action, reply.get("error")))
        return reply

    def close(self) -> None:
        self._reader.close()
