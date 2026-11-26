"""VISION and STREAM status lines on stdout (docs/video.md, Node and producer contract)."""
import collections
import json
import sys
import threading
import time
from typing import Optional


class RateMeter:
    """Events per second over the last `window` seconds. Thread-safe."""

    def __init__(self, window: float = 2.0, clock=time.monotonic):
        self.window = window
        self._clock = clock
        self._times = collections.deque()
        self._lock = threading.Lock()
        self.last: Optional[float] = None

    def tick(self):
        now = self._clock()
        with self._lock:
            self._times.append(now)
            self.last = now
            self._trim(now)

    def _trim(self, now):
        while self._times and now - self._times[0] > self.window:
            self._times.popleft()

    def rate(self) -> float:
        now = self._clock()
        with self._lock:
            self._trim(now)
            n = len(self._times)
        return round(n / self.window, 1)

    def recent(self, seconds: float) -> bool:
        last = self.last
        return last is not None and self._clock() - last <= seconds


def vision_status(*, active: bool, readers: int, fps: float, width: int, height: int, fmt: str,
                  decoder: Optional[str], error: Optional[str],
                  note: Optional[str] = None) -> dict:
    """note: informational (e.g. the frame rate fitted to the camera), not an error."""
    return {"active": active, "readers": readers, "fps": fps, "width": width, "height": height,
            "format": fmt, "decoder": decoder, "error": error,
            "note": note}


def stream_status(*, clients: int, encoder: str, fallback: bool, recording: bool, streaming: bool) -> dict:
    """streaming: the stream is sent (transport not off and no stream off command)."""
    return {"clients": clients, "encoder": encoder, "fallback": fallback, "recording": recording,
            "streaming": streaming}


def emit(kind: str, status: dict, out=None):
    out = out or sys.stdout
    out.write("{0} {1}\n".format(kind, json.dumps(status, separators=(", ", ": "))))
    out.flush()
