"""VisionReader: registered reader of the ring with reconnection."""
import time
from typing import Optional

from .control import CtlClient
from .layout import DEFAULT_CTL_PATH, DEFAULT_PATH
from .ring import Frame, ProtocolError, RingInvalidated, RingReader

__all__ = ["VisionReader", "Frame"]


class VisionReader:
    """Registers on the control socket and returns frames from the ring.

    The producer may be absent at construction; the reader connects on the
    next read() and reconnects with backoff after control-socket EOF, a
    superseded ring, a generation change or seq going backwards. `info` is
    refreshed on every registration, including a generation change.
    PermissionError (control socket or ring not accessible) is raised from
    the constructor and read(). Not thread-safe.
    """

    def __init__(self, path: str = DEFAULT_PATH, ctl_path: str = DEFAULT_CTL_PATH, *,
                 backoff_min: float = 0.05, backoff_max: float = 1.0, register_timeout: float = 2.0):
        self.path = path
        self.ctl_path = ctl_path
        self._backoff_min = backoff_min
        self._backoff_max = backoff_max
        self._register_timeout = register_timeout
        self._delay = backoff_min
        self._retry_at = 0.0
        self._ctl: Optional[CtlClient] = None
        self._ring: Optional[RingReader] = None
        self._info: Optional[dict] = None
        self._generation: Optional[int] = None
        self._last_seq = 0
        self._torn_closed = 0
        self._closed = False
        self._ensure()

    @property
    def info(self) -> Optional[dict]:
        """Producer info from the last register reply; None before the first connection."""
        return self._info

    @property
    def connected(self) -> bool:
        return self._ctl is not None and self._ring is not None

    @property
    def generation(self) -> Optional[int]:
        return self._generation

    @property
    def torn_reads(self) -> int:
        """Seqlock retries so far (reads that met the writer in the slot)."""
        return self._torn_closed + (self._ring.torn if self._ring else 0)

    def read(self, timeout: Optional[float] = None) -> Optional[Frame]:
        """Newest frame not returned before, waiting up to `timeout` seconds for one.

        timeout=0 never waits; None waits without limit. Returns None on timeout.
        """
        if self._closed:
            raise ValueError("reader is closed")
        deadline = None if timeout is None else time.monotonic() + max(0.0, timeout)
        while True:
            self._ensure()
            if self._ctl is not None:
                try:
                    if self._ctl.drain() and self._ring is None:
                        # the producer wrote a frame, so a new ring file exists
                        self._retry_at = 0.0
                        self._ensure()
                except OSError:
                    self._disconnect()
            if self._ring is not None:
                try:
                    frame = self._ring.read(self._last_seq)
                except RingInvalidated as exc:
                    self._drop_ring(full=exc.reason == "seq")
                    continue
                if frame is not None:
                    self._last_seq = frame.seq
                    return frame
            now = time.monotonic()
            remaining = None if deadline is None else deadline - now
            if remaining is not None and remaining <= 0:
                return None
            if self._ctl is None or self._ring is None:
                retry = max(0.0, self._retry_at - now)
                wait = retry if remaining is None else min(remaining, retry)
            else:
                wait = remaining
            if self._ctl is not None:
                self._ctl.wait(wait)
            else:
                time.sleep(wait)

    def _ensure(self):
        if self._ctl is not None and self._ring is not None:
            return
        if time.monotonic() < self._retry_at:
            return
        try:
            fresh = self._ctl is None
            if fresh:
                self._register()
            if self._ring is None:
                ring = RingReader(self.path)
                try:
                    if ring.superseded:
                        # old file still in place while the producer replaces it
                        raise FileNotFoundError(self.path)
                    if ring.generation != self._generation:
                        if not fresh and self._generation is not None:
                            # new producer behind the same control socket: info may differ
                            self._register()
                        self._generation = ring.generation
                        self._last_seq = 0
                except BaseException:
                    ring.close()
                    raise
                self._ring = ring
        except ProtocolError:
            self._disconnect()
            raise
        except PermissionError as exc:
            raise PermissionError(exc.errno, "{0}: {1}; the user must be in group video".format(
                exc.filename or self.path, exc.strerror)) from exc
        except (OSError, RuntimeError):
            self._schedule_retry()
            return
        self._delay = self._backoff_min

    def _register(self):
        # the new connection is registered before the old one is closed so the producer's reader count never reaches 0
        ctl = CtlClient(self.ctl_path)
        reply = ctl.register(self._register_timeout)
        if self._ctl is not None:
            self._ctl.close()
        self._ctl = ctl
        self._info = reply.get("info")

    def _schedule_retry(self):
        self._retry_at = time.monotonic() + self._delay
        self._delay = min(self._delay * 2, self._backoff_max)

    def _drop_ring(self, full: bool = False):
        if full:
            self._disconnect()
            self._generation = None
            self._last_seq = 0
            return
        if self._ring is not None:
            self._torn_closed += self._ring.torn
            self._ring.close()
            self._ring = None

    def _disconnect(self):
        if self._ctl is not None:
            self._ctl.close()
            self._ctl = None
        self._drop_ring()

    def close(self):
        if self._closed:
            return
        self._closed = True
        if self._ctl is not None:
            self._ctl.close()
            self._ctl = None
        if self._ring is not None:
            self._ring.close()
            self._ring = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
