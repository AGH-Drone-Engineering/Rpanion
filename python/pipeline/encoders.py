"""Stream encoder selection, shared by video-server.py and gstcaps.py."""
from typing import Callable, Dict, Optional

ENCODED_FORMATS = ("video/x-h264", "video/x-h265")
LEGACY_PI_CAMERAS = ("0rpicam", "1rpicam")

HARDWARE_ENCODERS = ("nvv4l2h264enc", "nvv4l2h265enc", "v4l2h264enc")
SOFTWARE_ENCODERS = {"H264": "x264enc", "H265": "x265enc"}
JETSON_ENCODERS = {"H264": "nvv4l2h264enc", "H265": "nvv4l2h265enc"}


def _default_find():
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
    if not Gst.is_initialized():
        Gst.init(None)
    return Gst.ElementFactory.find


def is_encoded_source(device: str, fmt: str) -> bool:
    """Sources that deliver H.264/H.265 and are streamed without re-encoding."""
    return device.startswith("rtsp://") or fmt in ENCODED_FORMATS or device in LEGACY_PI_CAMERAS


def select_encoder(device: str, fmt: str, compression: str, software: bool = False,
                   find: Optional[Callable] = None) -> Optional[str]:
    """Factory name of the encoder getEncoder() uses, None for encoded sources.

    software: skip hardware encoders (--encoder software).
    """
    if is_encoded_source(device, fmt):
        return None
    if find is None:
        find = _default_find()
    if not software:
        if find(JETSON_ENCODERS.get(compression, "")):
            return JETSON_ENCODERS[compression]
        # v4l2h264enc does not handle USB and test sources (video-server.py)
        if compression == "H264" and find("v4l2h264enc") and not (device == "testsrc" or device.startswith("/dev/video")):
            return "v4l2h264enc"
    return SOFTWARE_ENCODERS.get(compression)


def encoder_kind(name: Optional[str]) -> Optional[str]:
    if name in HARDWARE_ENCODERS:
        return "hardware"
    if name in SOFTWARE_ENCODERS.values():
        return "software"
    return None


def device_encoders(device: str, fmt: str = "video/x-raw", find: Optional[Callable] = None) -> Dict[str, Optional[str]]:
    """Per codec: 'hardware', 'software' or None (no usable encoder) for this device."""
    if find is None:
        find = _default_find()
    if device in LEGACY_PI_CAMERAS:
        # rpicamsrc encodes H.264 in the camera
        return {"H264": "hardware", "H265": None}
    result = {}
    for codec in ("H264", "H265"):
        name = select_encoder(device, fmt, codec, find=find)
        result[codec] = encoder_kind(name) if name and find(name) else None
    return result
