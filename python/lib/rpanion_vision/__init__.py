"""Shared-memory frame ring and control socket between Rpanion's camera producer and its readers."""
from .control import CtlClient, CtlServer, query_status, request, send_record
from .layout import (DEFAULT_CTL_PATH, DEFAULT_GROUP, DEFAULT_PATH, DEFAULT_SLOTS, PROTO_MINOR, PROTO_VERSION,
                     PixelFormat, frame_bytes)
from .reader import VisionReader
from .ring import (Frame, ProtocolError, ProtocolVersionError, RingInvalidated, RingReader, RingWriter,
                   supersede)

__version__ = "1.0.0"

__all__ = [
    "CtlClient", "CtlServer", "query_status", "request", "send_record",
    "DEFAULT_CTL_PATH", "DEFAULT_GROUP", "DEFAULT_PATH", "DEFAULT_SLOTS", "PROTO_MINOR", "PROTO_VERSION",
    "PixelFormat", "frame_bytes",
    "VisionReader",
    "Frame", "ProtocolError", "ProtocolVersionError", "RingInvalidated", "RingReader", "RingWriter",
    "supersede",
]
