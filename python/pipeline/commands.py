"""Commands from stdin and the control socket (docs/video.md, Commands on stdin)."""
import math
import os
import threading
import time
from typing import Callable, NamedTuple, Optional

import gi

gi.require_version("GLib", "2.0")
from gi.repository import GLib  # noqa: E402

MAX_LINE = 4096
PHOTO_USAGE = "photo needs <lat> <lon> <alt> <directory>"


class Command(NamedTuple):
    """op: "photo", "record start", "record stop", "stream on" or "stream off".
    directory: None when not given. position: geotag of a photo, None without a fix."""
    op: str
    directory: Optional[str]
    reply: "Reply"
    position: Optional[dict] = None


def _coordinate(token: str, limit: float) -> float:
    value = float(token)
    if math.isinf(value) or abs(value) > limit:
        raise ValueError(token)
    return value


def parse_photo(args: str):
    """(directory, position) from "<lat> <lon> <alt> <directory>"; each number may be nan."""
    parts = args.split(" ", 3)
    if len(parts) != 4 or not parts[3].strip():
        raise ValueError(PHOTO_USAGE)
    try:
        lat = _coordinate(parts[0], 90)
        lon = _coordinate(parts[1], 180)
        alt = _coordinate(parts[2], 1e6)
    except ValueError:
        raise ValueError(PHOTO_USAGE) from None
    position = None
    if not math.isnan(lat) and not math.isnan(lon):
        position = {"lat": lat, "lon": lon, "alt": None if math.isnan(alt) else alt}
    return parts[3], position


def parse(line: str):
    """(op, directory, position) for a stdin line without its newline; ValueError for
    an unknown or incomplete command. The directory is the rest of the line after one
    space and may contain spaces."""
    if line.startswith("photo "):
        directory, position = parse_photo(line[len("photo "):])
        return "photo", directory, position
    if line.startswith("record start "):
        directory = line[len("record start "):]
        if directory.strip():
            return "record start", directory, None
    word = line.rstrip()
    if word in ("record start", "record stop", "stream on", "stream off"):
        return word, None, None
    if word == "photo":
        raise ValueError(PHOTO_USAGE)
    raise ValueError("unknown command {0!r}".format(line[:200]))


class Reply:
    """Answer to the sender of one command. send() runs on the GLib loop.

    final=False: an intermediate answer (record stop accepted, trailer pending).
    """

    def claim(self) -> bool:
        """GLib loop, before the command runs: False when it must not run."""
        return True

    def send(self, line: str, ok: bool = True, final: bool = True, **fields):
        raise NotImplementedError


class LineReply(Reply):
    """stdin command: the final answer is one stdout line."""

    def __init__(self, out):
        self.out = out

    def send(self, line, ok=True, final=True, **fields):
        if final and line:
            print(line, file=self.out, flush=True)


class SocketReply(Reply):
    """Control-socket command: the first answer becomes the JSON reply.

    echo(line): final lines of a success and of outcomes after the first answer
    (record stop: trailer written or not) also go to stdout for Node.
    """

    def __init__(self, echo: Optional[Callable[[str], None]] = None):
        self.result: Optional[dict] = None
        self.echo = echo
        self._done = threading.Event()
        self._lock = threading.Lock()
        self._state = "queued"

    def claim(self) -> bool:
        with self._lock:
            if self._state == "cancelled":
                return False
            self._state = "running"
            return True

    def send(self, line, ok=True, final=True, **fields):
        answered = self._done.is_set()
        if self.echo is not None and final and line and (ok or answered):
            self.echo(line)
        if answered:
            return
        self.result = dict(fields, ok=ok)
        self._done.set()

    def wait(self, timeout: float, stopping: threading.Event) -> dict:
        """The reply, or an error after timeout. A command that has not started by
        then is cancelled; one that has started answers within its loop turn."""
        deadline = time.monotonic() + timeout
        while not self._done.wait(0.05):
            if not stopping.is_set() and time.monotonic() < deadline:
                continue
            error = "shutting down" if stopping.is_set() else "main loop did not answer in {0} s".format(timeout)
            with self._lock:
                if self._state == "queued":
                    self._state = "cancelled"
                    return {"ok": False, "error": error}
            if self._done.wait(timeout):
                break
            return {"ok": False, "error": error}
        return self.result


class LineReader:
    """Reads lines from fd on the GLib loop. EOF or a read error removes the watch only."""

    def __init__(self, fd: int, on_line: Callable[[str], None], log: Callable[[str], None],
                 on_overlong: Optional[Callable[[], None]] = None):
        self.fd = fd
        self.on_line = on_line
        self.on_overlong = on_overlong
        self.log = log
        self._buf = b""
        self._skip = False
        self.source_id = GLib.io_add_watch(fd, GLib.PRIORITY_DEFAULT,
                                           GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
                                           self._on_ready)

    def _on_ready(self, fd, cond):
        try:
            data = os.read(self.fd, 65536)
        except BlockingIOError:
            return GLib.SOURCE_CONTINUE
        except OSError as exc:
            self.log("Commands: stdin read failed ({0}); stdin commands disabled".format(exc))
            self.source_id = None
            return GLib.SOURCE_REMOVE
        if not data:
            self.log("Commands: stdin closed; stdin commands disabled")
            self.source_id = None
            return GLib.SOURCE_REMOVE
        self._buf += data
        while b"\n" in self._buf:
            raw, self._buf = self._buf.split(b"\n", 1)
            if self._skip:
                self._skip = False
                continue
            self._line(raw)
        if len(self._buf) > MAX_LINE:
            self._buf = b""
            if not self._skip and self.on_overlong:
                self.on_overlong()
            self._skip = True
        return GLib.SOURCE_CONTINUE

    def _line(self, raw: bytes):
        line = raw.decode("utf-8", "replace")
        if line.strip():
            self.on_line(line)

    def close(self):
        if self.source_id is not None:
            GLib.source_remove(self.source_id)
            self.source_id = None
