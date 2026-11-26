"""Photo requests: one frame per request taken in the streaming thread, JPEG written by a worker thread."""
import collections
import os
import queue
import sys
import threading
import time
from typing import Callable, List, Optional

from . import geotag as exif

# Frames between the photo probe and the appsink; the probe holds further requests back
INFLIGHT = 2
MAX_REQUESTS = 16


class PhotoRequest:
    def __init__(self, directory: str, position: Optional[dict], reply, created: Optional[float] = None):
        self.directory = directory
        self.position = position
        self.reply = reply
        self.created = time.monotonic() if created is None else created
        self.pts: Optional[int] = None
        self.wall: Optional[float] = None
        self.taken: Optional[float] = None
        self.done = False


class PhotoQueue:
    """Pending and in-flight requests, shared by the GLib loop and the streaming threads."""

    def __init__(self, inflight: int = INFLIGHT, max_requests: int = MAX_REQUESTS):
        self._lock = threading.Lock()
        self._pending = collections.deque()
        self._inflight = collections.deque()
        self.inflight_limit = inflight
        self.max_requests = max_requests

    def add(self, req: PhotoRequest) -> bool:
        with self._lock:
            if len(self._pending) + len(self._inflight) >= self.max_requests:
                return False
            self._pending.append(req)
            return True

    def waiting(self) -> bool:
        return bool(self._pending)

    def empty(self) -> bool:
        with self._lock:
            return not self._pending and not self._inflight

    def take(self, pts: int) -> Optional[PhotoRequest]:
        """Streaming thread: the request this buffer answers, None to drop it."""
        with self._lock:
            if not self._pending or len(self._inflight) >= self.inflight_limit:
                return None
            req = self._pending.popleft()
            req.pts = pts
            req.wall = time.time()
            req.taken = time.monotonic()
            self._inflight.append(req)
            return req

    def complete(self, pts: Optional[int]) -> Optional[PhotoRequest]:
        """Appsink thread: the in-flight request of the encoded frame with this PTS."""
        with self._lock:
            for req in self._inflight:
                if pts is not None and req.pts == pts:
                    self._inflight.remove(req)
                    return req
            if self._inflight and (pts is None or self._inflight[0].pts is None):
                return self._inflight.popleft()
            return None

    def expire(self, now: float, timeout: float) -> List[PhotoRequest]:
        with self._lock:
            old = [r for r in list(self._pending) + list(self._inflight) if now - r.created > timeout]
            for r in old:
                if r in self._pending:
                    self._pending.remove(r)
                else:
                    self._inflight.remove(r)
            return old

    def clear(self) -> List[PhotoRequest]:
        with self._lock:
            reqs = list(self._inflight) + list(self._pending)
            self._pending.clear()
            self._inflight.clear()
            return reqs


def photo_path(directory: str, wall: float) -> str:
    """RPN%Y%m%d_%H%M%S_<ms>.jpg; a suffix when that name is taken."""
    stamp = time.strftime("RPN%Y%m%d_%H%M%S", time.localtime(wall)) + "_{0:03d}".format(int(wall * 1000) % 1000)
    return os.path.join(directory, stamp + ".jpg")


def write_new(path: str, data: bytes, finish: Optional[Callable[[str], None]] = None) -> str:
    """Writes data to a hidden .part file next to path, runs finish(part) (geotag) and
    renames it to path or, if that exists, to path with _1, _2 ... before the extension.
    A process killed while writing leaves only the .part file."""
    directory, name = os.path.split(path)
    n = 0
    while True:
        part = os.path.join(directory, ".{0}{1}.part".format(name, "" if n == 0 else "_{0}".format(n)))
        try:
            fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            break
        except FileExistsError:
            n += 1
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        if finish is not None:
            finish(part)
        base, ext = os.path.splitext(path)
        n = 0
        while True:
            candidate = path if n == 0 else "{0}_{1}{2}".format(base, n, ext)
            if not os.path.exists(candidate):
                os.rename(part, candidate)
                return candidate
            n += 1
    except BaseException:
        try:
            os.unlink(part)
        except OSError:
            pass
        raise


class PhotoWriter:
    """Writes and geotags JPEGs off the streaming thread, so a slow card never stalls the photo branch.

    on_done(req, path, error) runs in the writer thread.
    """

    def __init__(self, on_done: Callable[[PhotoRequest, Optional[str], Optional[str]], None]):
        self.on_done = on_done
        self._q = queue.Queue()
        self._thread = threading.Thread(target=self._run, name="photo-writer", daemon=True)
        self._thread.start()

    def submit(self, req: PhotoRequest, data: bytes):
        self._q.put((req, data))

    def _run(self):
        while True:
            item = self._q.get()
            if item is None:
                return
            req, data = item
            finish = None
            if req.position is not None:
                finish = lambda part, pos=req.position: geotag(part, pos)  # noqa: E731
            try:
                path = write_new(photo_path(req.directory, req.wall), data, finish)
            except Exception as exc:
                self.on_done(req, None, str(exc))
                continue
            self.on_done(req, path, None)

    def close(self, timeout: float = 0.5):
        self._q.put(None)
        self._thread.join(timeout)


def _log(msg: str):
    print(msg, file=sys.stderr, flush=True)


def geotag(path: str, position: dict):
    exif.geotag_image(path, position=position, log=_log)
