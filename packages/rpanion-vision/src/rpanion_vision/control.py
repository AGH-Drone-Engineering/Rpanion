"""Control socket: reader registration, frame notifications, status and commands.

AF_UNIX SOCK_SEQPACKET, one JSON object per message. A connection whose first
message is {"op": "register"} stays open and counts as a reader until EOF
(close() or process death, including kill -9); the producer then sends it one
short message per written frame. Any other op is answered and the connection
closed. A connection that sends no first message within `first_message_timeout`
seconds is closed. Callbacks run in the server thread and must return quickly:
the thread also accepts connections and serves status requests.
"""
import json
import logging
import os
import select
import selectors
import socket
import threading
import time
from typing import Callable, Dict, Optional, Union

from .layout import CTL_MODE, DEFAULT_CTL_PATH, DEFAULT_GROUP, PROTO_MINOR, PROTO_VERSION
from .ring import ProtocolError, ProtocolVersionError, set_group

MAX_MSG = 65536
NOTIFY_MSG = b"F"
RECORD_ACTIONS = ("start", "stop")
FIRST_MESSAGE_TIMEOUT = 5.0

log = logging.getLogger(__name__)


class CtlServer:
    """Producer side of the control socket.

    info: dict, or callable returning one, sent in every register reply.
    on_count(n): reader count changed.
    status_fn() -> dict: reply to "status"; "readers" is filled in if missing.
    on_record(action) -> dict | None: "start"/"stop"; an exception becomes {"ok": false, "error": ...}.
    """

    def __init__(self, path: str = DEFAULT_CTL_PATH, *,
                 info: Union[dict, Callable[[], dict], None] = None,
                 on_count: Optional[Callable[[int], None]] = None,
                 status_fn: Optional[Callable[[], dict]] = None,
                 on_record: Optional[Callable[[str], Optional[dict]]] = None,
                 group: Optional[str] = DEFAULT_GROUP, mode: int = CTL_MODE,
                 first_message_timeout: float = FIRST_MESSAGE_TIMEOUT):
        self.path = path
        self._first_message_timeout = first_message_timeout
        self._info = info if info is not None else {}
        self._on_count = on_count
        self._status_fn = status_fn
        self._on_record = on_record
        self._group = group
        self._mode = mode
        self._lock = threading.Lock()
        self._listeners: Dict[int, socket.socket] = {}
        self._thread: Optional[threading.Thread] = None
        self._sel = selectors.DefaultSelector()
        self._srv: Optional[socket.socket] = None
        self._ino = None
        self._wake_r = self._wake_w = -1

    @property
    def count(self) -> int:
        with self._lock:
            return len(self._listeners)

    def set_info(self, info: Union[dict, Callable[[], dict]]):
        self._info = info

    def start(self):
        directory = os.path.dirname(os.path.abspath(self.path))
        tmp = os.path.join(directory, ".{0}.{1}.tmp".format(os.path.basename(self.path), os.getpid()))
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        try:
            # bound under a temporary name so clients never see the socket before chmod/chown
            srv.bind(tmp)
            set_group(tmp, self._group)
            os.chmod(tmp, self._mode)
            srv.listen(16)
            srv.setblocking(False)
            st = os.stat(tmp)
            os.rename(tmp, self.path)
        except BaseException:
            srv.close()
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise
        self._srv = srv
        self._ino = (st.st_dev, st.st_ino)
        self._wake_r, self._wake_w = os.pipe()
        self._sel.register(self._srv, selectors.EVENT_READ, "accept")
        self._sel.register(self._wake_r, selectors.EVENT_READ, "wake")
        self._thread = threading.Thread(target=self._run, name="rpanion-vision-ctl", daemon=True)
        self._thread.start()

    def stop(self):
        if self._thread is None:
            return
        os.write(self._wake_w, b"x")
        self._thread.join(timeout=2)
        self._thread = None
        with self._lock:
            socks = list(self._listeners.values())
            self._listeners.clear()
        for s in socks:
            try:
                s.close()
            except OSError:
                pass
        self._sel.close()
        self._srv.close()
        try:
            st = os.stat(self.path)
            if (st.st_dev, st.st_ino) == self._ino:
                os.unlink(self.path)
        except FileNotFoundError:
            pass
        os.close(self._wake_r)
        os.close(self._wake_w)

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.stop()

    def notify(self, payload: bytes = NOTIFY_MSG):
        """Wake all readers after a frame write. Never blocks: a reader whose
        socket queue is full misses this notification."""
        # Same lock as close in _drop (fd reuse)
        with self._lock:
            for s in self._listeners.values():
                try:
                    s.send(payload, socket.MSG_DONTWAIT)
                except OSError:
                    pass

    def _call(self, fn, *args):
        try:
            fn(*args)
        except Exception:
            log.exception("control socket callback failed")

    def _run(self):
        pending: Dict[int, socket.socket] = {}
        accepted_at: Dict[int, float] = {}
        while True:
            events = self._sel.select(timeout=min(1.0, self._first_message_timeout))
            now = time.monotonic()
            for fd, t in list(accepted_at.items()):
                if fd not in pending:
                    del accepted_at[fd]
                elif now - t > self._first_message_timeout:
                    self._drop(pending[fd], fd, pending)
                    del accepted_at[fd]
            for key, _ in events:
                tag = key.data
                if tag == "wake":
                    for conn in list(pending.values()):
                        conn.close()
                    return
                if tag == "accept":
                    try:
                        conn, _ = self._srv.accept()
                    except (BlockingIOError, InterruptedError):
                        continue
                    except OSError:
                        log.exception("accept failed")
                        continue
                    conn.setblocking(False)
                    pending[conn.fileno()] = conn
                    accepted_at[conn.fileno()] = now
                    self._sel.register(conn, selectors.EVENT_READ, "client")
                    continue
                conn = key.fileobj
                fd = conn.fileno()
                if fd < 0:
                    continue
                try:
                    data = conn.recv(MAX_MSG)
                except (BlockingIOError, InterruptedError):
                    continue
                except OSError:
                    data = b""
                if not data:
                    self._drop(conn, fd, pending)
                elif fd in pending:
                    self._handle(conn, fd, data, pending)
                # registered readers send nothing further; stray data is ignored

    def _handle(self, conn, fd, data, pending):
        try:
            msg = json.loads(data.decode())
            if not isinstance(msg, dict):
                raise ValueError("not an object")
        except ValueError:
            self._reply_close(conn, fd, pending, {"ok": False, "error": "invalid JSON request"})
            return
        op = msg.get("op")
        if op == "register":
            try:
                info = self._info() if callable(self._info) else self._info
            except Exception as exc:
                log.exception("info callback failed")
                self._reply_close(conn, fd, pending, {"ok": False, "error": str(exc)})
                return
            # reply first: a frame notification must not overtake it
            self._send(conn, {"ok": True, "proto": [PROTO_VERSION, PROTO_MINOR], "info": info})
            del pending[fd]
            with self._lock:
                self._listeners[fd] = conn
                n = len(self._listeners)
            if self._on_count:
                self._call(self._on_count, n)
            return
        try:
            reply = self._oneshot(op, msg)
        except Exception as exc:
            reply = {"ok": False, "error": str(exc)}
        self._reply_close(conn, fd, pending, reply)

    def _oneshot(self, op, msg) -> dict:
        if op == "status":
            reply = dict(self._status_fn() or {}) if self._status_fn else {}
            reply.setdefault("readers", self.count)
            return reply
        if op == "record":
            action = msg.get("action")
            if action not in RECORD_ACTIONS:
                return {"ok": False, "error": "action must be one of {0}".format(", ".join(RECORD_ACTIONS))}
            if self._on_record is None:
                return {"ok": False, "error": "recording not supported"}
            reply = {"ok": True}
            reply.update(self._on_record(action) or {})
            return reply
        return {"ok": False, "error": "unknown op {0!r}".format(op)}

    @staticmethod
    def _send(conn, obj):
        try:
            conn.send(json.dumps(obj).encode())
        except OSError:
            pass

    def _reply_close(self, conn, fd, pending, obj):
        self._send(conn, obj)
        self._drop(conn, fd, pending)

    def _drop(self, conn, fd, pending):
        try:
            self._sel.unregister(conn)
        except (KeyError, ValueError):
            pass
        with self._lock:
            was_listener = self._listeners.pop(fd, None) is not None
            n = len(self._listeners)
            try:
                conn.close()
            except OSError:
                pass
        pending.pop(fd, None)
        if was_listener and self._on_count:
            self._call(self._on_count, n)


class CtlClient:
    """Reader side: registration and frame notifications."""

    def __init__(self, path: str = DEFAULT_CTL_PATH):
        self.path = path
        self.sock: Optional[socket.socket] = None

    def register(self, timeout: float = 2.0) -> dict:
        """Register as a reader; returns the reply ({"ok", "proto", "info"}).

        Raises OSError if the producer is not reachable, RuntimeError if it
        refused, ProtocolVersionError on a different major protocol version.
        """
        s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        try:
            s.settimeout(timeout)
            s.connect(self.path)
            s.send(json.dumps({"op": "register"}).encode())
            deadline = time.monotonic() + timeout
            while True:
                data = s.recv(MAX_MSG)
                if not data:
                    raise ConnectionError("control socket closed during register")
                if data == NOTIFY_MSG:
                    # frame notification queued ahead of the reply
                    s.settimeout(max(0.001, deadline - time.monotonic()))
                    continue
                break
            reply = json.loads(data.decode())
            if not reply.get("ok"):
                raise RuntimeError("register refused: {0}".format(reply.get("error")))
            proto = reply.get("proto") or [None, None]
            if proto[0] != PROTO_VERSION:
                raise ProtocolVersionError("producer protocol version {0}, this reader supports {1}.x".format(
                    ".".join(map(str, proto)), PROTO_VERSION))
        except ValueError as exc:
            s.close()
            raise ProtocolError("invalid register reply: {0}".format(exc)) from exc
        except BaseException:
            s.close()
            raise
        s.setblocking(False)
        self.sock = s
        return reply

    def fileno(self) -> int:
        return self.sock.fileno()

    def drain(self) -> int:
        """Discard queued notifications; returns how many. ConnectionError on EOF."""
        n = 0
        while True:
            try:
                data = self.sock.recv(64)
            except (BlockingIOError, InterruptedError):
                return n
            if not data:
                raise ConnectionError("producer closed the control socket")
            n += 1

    def wait(self, timeout: Optional[float]) -> bool:
        """Block until a notification or EOF is pending, up to timeout (None: no limit)."""
        p = select.poll()
        p.register(self.sock, select.POLLIN)
        ms = -1 if timeout is None else max(0, int(timeout * 1000 + 0.999))
        return bool(p.poll(ms))

    def close(self):
        if self.sock is not None:
            self.sock.close()
            self.sock = None


def request(msg: dict, path: str = DEFAULT_CTL_PATH, timeout: float = 2.0) -> dict:
    """One request on a short-lived connection (not counted as a reader)."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    try:
        s.settimeout(timeout)
        s.connect(path)
        s.send(json.dumps(msg).encode())
        data = s.recv(MAX_MSG)
        if not data:
            raise ConnectionError("control socket closed without a reply")
        return json.loads(data.decode())
    finally:
        s.close()


def query_status(path: str = DEFAULT_CTL_PATH, timeout: float = 2.0) -> dict:
    return request({"op": "status"}, path, timeout)


def send_record(action: str, path: str = DEFAULT_CTL_PATH, timeout: float = 5.0) -> dict:
    return request({"op": "record", "action": action}, path, timeout)
