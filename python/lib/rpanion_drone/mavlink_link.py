"""MAVLink 2 connection of d.fc as system 1, component 192.

pymavlink is imported when a Link is created, not when this module is imported.
"""

from __future__ import annotations

import contextlib
import fcntl
import logging
import os
import queue
import struct
import threading
import time
from typing import Callable, Iterator, NamedTuple, Optional, Sequence, Tuple

from .backends import Backend, backend_for
from .mission import Fields, encode
from .types import FcError, FcReason

log = logging.getLogger("rpanion_drone.mavlink")

DEFAULT_URL = "udpout:127.0.0.1:14542"
DEFAULT_LOCK_PATH = "/run/lock/rpanion-drone-fc.lock"
SYSTEM_ID = 1
COMPONENT_ID = 192

HEARTBEAT_PERIOD = 1.0
ACK_TIMEOUT = 1.0
RETRIES = 3
MISSION_TIMEOUT = 1.0
FIRST_HEARTBEAT_WAIT = 2.0
# STATUSTEXT follows the ACK it explains
STATUSTEXT_WAIT = 0.5

# MAV_TYPE values accepted as a multicopter
MULTICOPTER_TYPES = frozenset((2, 3, 4, 13, 14, 15, 29, 35))
MAV_AUTOPILOT_INVALID = 8


class Autopilot(NamedTuple):
    sysid: int
    compid: int
    type: int
    autopilot: int


def lock_holder(fd: int) -> Optional[int]:
    """PID holding a flock on the file behind fd, from /proc/locks."""
    st = os.fstat(fd)
    key = "%02x:%02x:%d" % (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
    try:
        with open("/proc/locks") as f:
            for line in f:
                # "1: FLOCK  ADVISORY  WRITE 1234 00:1a:5678 0 EOF"; waiters have "->" in field 1
                parts = line.split()
                if len(parts) > 5 and parts[1] == "FLOCK" and parts[5] == key:
                    return int(parts[4])
    except (OSError, ValueError):
        pass
    return None


def open_lock(path: str) -> int:
    """Open and flock the d.fc lock file; FcError when another process holds it."""
    try:
        try:
            # without O_CREAT: protected_regular refuses O_CREAT on another user's file in a sticky directory
            fd = os.open(path, os.O_RDONLY)
        except FileNotFoundError:
            try:
                fd = os.open(path, os.O_RDONLY | os.O_CREAT | os.O_EXCL, 0o644)
            except FileExistsError:
                fd = os.open(path, os.O_RDONLY)
            else:
                try:
                    os.fchmod(fd, 0o644)  # umask
                except OSError:
                    os.close(fd)
                    raise
    except OSError as exc:
        raise FcError("cannot open the d.fc lock {0}: {1}".format(path, exc), FcReason.NOT_CONNECTED) from exc
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pid = lock_holder(fd)
        os.close(fd)
        raise FcError("d.fc is in use by another process (pid {0})".format(pid if pid is not None else "unknown"),
                      FcReason.IN_USE)
    except OSError as exc:
        os.close(fd)
        raise FcError("cannot lock {0}: {1}".format(path, exc), FcReason.NOT_CONNECTED) from exc
    return fd


class Link:
    """Connection, heartbeat, autopilot detection, commands with COMMAND_ACK and mission upload.

    on_message(msg, recv_mono_ns) runs in the receive thread for every message from the autopilot.
    """

    def __init__(self, url: str, lock_path: str, on_message: Callable[[object, int], None]):
        self._on_message = on_message
        self._send_lock = threading.Lock()
        self._lock = threading.Lock()
        self._waiters: list = []
        self._autopilot: Optional[Autopilot] = None
        self._backend: Optional[Tuple[int, Backend]] = None
        self._detected = threading.Event()
        self._statustext: Optional[Tuple[str, float]] = None
        self._text_cond = threading.Condition()
        self._stop = threading.Event()
        self._lock_fd = open_lock(lock_path)
        conn = None
        try:
            from pymavlink import mavutil
            from pymavlink.dialects.v20 import ardupilotmega

            try:
                conn = mavutil.mavlink_connection(url, source_system=SYSTEM_ID, source_component=COMPONENT_ID)
            except (OSError, ValueError) as exc:
                raise FcError("cannot open {0}: {1}".format(url, exc), FcReason.NOT_CONNECTED) from exc
            # MAVLink 2 for this connection only; the global pymavlink dialect stays as it is
            conn.mav = ardupilotmega.MAVLink(conn, SYSTEM_ID, COMPONENT_ID)
            conn.mav.robust_parsing = True
            conn.first_byte = False
            self.mavlink = ardupilotmega
            self._conn = conn
            self._heartbeat = conn.mav.heartbeat_encode(
                ardupilotmega.MAV_TYPE_ONBOARD_CONTROLLER, ardupilotmega.MAV_AUTOPILOT_INVALID, 0, 0,
                ardupilotmega.MAV_STATE_ACTIVE)
            # the router learns this address from the first packet
            self.send(self._heartbeat)
        except BaseException:
            if conn is not None:
                conn.close()
            os.close(self._lock_fd)
            raise
        self._threads = [
            threading.Thread(target=self._rx_loop, name="rpanion-fc-rx", daemon=True),
            threading.Thread(target=self._heartbeat_loop, name="rpanion-fc-heartbeat", daemon=True),
        ]
        for t in self._threads:
            t.start()

    @property
    def mav(self):
        return self._conn.mav

    @property
    def autopilot(self) -> Optional[Autopilot]:
        return self._autopilot

    @property
    def backend(self) -> Backend:
        """Backend of the detected autopilot; FcError when none was seen or its type is not supported."""
        ap = self._autopilot
        if ap is None:
            raise FcError("no autopilot heartbeat", FcReason.NOT_CONNECTED)
        cached = self._backend
        if cached is None or cached[0] != ap.autopilot:
            cached = self._backend = (ap.autopilot, backend_for(ap.autopilot))
        return cached[1]

    def close(self) -> None:
        if self._stop.is_set():
            return
        self._stop.set()
        for t in self._threads:
            if t is not threading.current_thread():
                t.join(timeout=2.0)
        self._conn.close()
        os.close(self._lock_fd)

    def send(self, msg) -> None:
        with self._send_lock:
            self._conn.mav.send(msg)

    # -- receive --

    def _heartbeat_loop(self) -> None:
        while not self._stop.wait(HEARTBEAT_PERIOD):
            self.send(self._heartbeat)

    def _rx_loop(self) -> None:
        conn = self._conn
        while not self._stop.is_set():
            try:
                msg = conn.recv_msg()
            except Exception:
                log.exception("MAVLink receive failed")
                self._stop.wait(0.1)
                continue
            if msg is None:
                conn.select(0.1)
                continue
            self._dispatch(msg, time.monotonic_ns())

    def _dispatch(self, msg, recv_ns: int) -> None:
        mtype = msg.get_type()
        if mtype == "BAD_DATA":
            return
        src = (msg.get_srcSystem(), msg.get_srcComponent())
        if mtype == "HEARTBEAT" and src[1] == 1 and msg.autopilot != MAV_AUTOPILOT_INVALID:
            if self._autopilot is None or self._autopilot.sysid == src[0]:
                self._autopilot = Autopilot(src[0], src[1], msg.type, msg.autopilot)
                self._detected.set()
        ap = self._autopilot
        if ap is None or src != (ap.sysid, ap.compid):
            return
        if mtype == "STATUSTEXT":
            with self._text_cond:
                self._statustext = (msg.text.rstrip("\x00"), time.monotonic())
                self._text_cond.notify_all()
        try:
            self._on_message(msg, recv_ns)
        except Exception:
            log.exception("handling %s failed", mtype)
        with self._lock:
            waiters = list(self._waiters)
        for types, q in waiters:
            if mtype in types:
                q.put(msg)

    @contextlib.contextmanager
    def _subscribe(self, types: Sequence[str]) -> Iterator[queue.Queue]:
        entry = (frozenset(types), queue.Queue())
        with self._lock:
            self._waiters.append(entry)
        try:
            yield entry[1]
        finally:
            with self._lock:
                self._waiters.remove(entry)

    def last_statustext(self, max_age_s: float = 2.0) -> Optional[str]:
        last = self._statustext
        if last is None or time.monotonic() - last[1] > max_age_s:
            return None
        return last[0]

    def _refusal_detail(self, since: float) -> Optional[str]:
        """Waits up to STATUSTEXT_WAIT for a STATUSTEXT received after `since`, then last_statustext()."""
        with self._text_cond:
            self._text_cond.wait_for(lambda: self._statustext is not None and self._statustext[1] >= since,
                                     timeout=STATUSTEXT_WAIT)
        return self.last_statustext()

    @staticmethod
    def _for_us(msg) -> bool:
        return msg.target_system in (0, SYSTEM_ID) and msg.target_component in (0, COMPONENT_ID)

    # -- autopilot --

    def target(self, wait: Optional[float] = None) -> Tuple[int, int]:
        """(sysid, compid) of the autopilot; FcError when none was seen or it is not an ArduPilot or PX4 multicopter."""
        if not self._detected.wait(FIRST_HEARTBEAT_WAIT if wait is None else wait):
            raise FcError("no autopilot heartbeat", FcReason.NOT_CONNECTED)
        ap = self._autopilot
        backend_for(ap.autopilot)
        if ap.type not in MULTICOPTER_TYPES:
            raise FcError("vehicle type {0} is not a multicopter".format(ap.type),
                          FcReason.UNSUPPORTED_VEHICLE)
        return ap.sysid, ap.compid

    def _enum_name(self, enum: str, value: int) -> str:
        entry = self.mavlink.enums.get(enum, {}).get(value)
        return entry.name if entry is not None else str(value)

    def command_long(self, command: int, *params: float, keep_sending: Optional[Callable[[], bool]] = None) -> None:
        """COMMAND_LONG until ACCEPTED; FcError on any other result or when no ACK comes.

        `keep_sending` is called before each send, also the first; False ends the call with FcError(WRONG_STATE).
        """
        ts, tc = self.target()
        p = [float(v) for v in params] + [0.0] * (7 - len(params))
        name = self._enum_name("MAV_CMD", command)
        m = self.mavlink
        in_progress = False
        sent_at = time.monotonic()
        with self._subscribe(("COMMAND_ACK",)) as q:
            for confirmation in range(RETRIES + 1):
                if keep_sending is not None and not keep_sending():
                    raise FcError("{0}: not sent, the facade's condition for it no longer holds".format(name),
                                  FcReason.WRONG_STATE)
                self.send(self.mav.command_long_encode(ts, tc, command, confirmation, *p))
                deadline = time.monotonic() + ACK_TIMEOUT
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        ack = q.get(timeout=remaining)
                    except queue.Empty:
                        break
                    if ack.command != command or not self._for_us(ack):
                        continue
                    if ack.result == m.MAV_RESULT_ACCEPTED:
                        return
                    if ack.result == m.MAV_RESULT_IN_PROGRESS:
                        in_progress = True
                        deadline = time.monotonic() + ACK_TIMEOUT
                        continue
                    raise FcError("{0}: {1}".format(name, self._enum_name("MAV_RESULT", ack.result)), FcReason.REJECTED,
                                  detail=self._refusal_detail(sent_at))
                if in_progress:
                    # a resend would start the command again
                    raise FcError("{0}: no COMMAND_ACK after IN_PROGRESS".format(name), FcReason.TIMEOUT)
        raise FcError("{0}: no COMMAND_ACK after {1} attempts".format(name, RETRIES + 1), FcReason.TIMEOUT)

    def read_param(self, name: str, missing_ok: bool = False, attempts: Optional[int] = None) -> Optional[float]:
        """PARAM_VALUE for `name`; FcError(TIMEOUT) when unanswered. With `missing_ok`, None when the
        autopilot answers PARAM_ERROR DOES_NOT_EXIST (PX4 from 1.18)."""
        ts, tc = self.target()
        # PX4 sends integer parameters as the float with the same bit pattern
        bytewise = self.backend.name == "PX4"
        attempts = RETRIES + 1 if attempts is None else attempts
        request = self.mav.param_request_read_encode(ts, tc, name.encode(), -1)
        with self._subscribe(("PARAM_VALUE", "PARAM_ERROR")) as q:
            for _ in range(attempts):
                self.send(request)
                deadline = time.monotonic() + ACK_TIMEOUT
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        reply = q.get(timeout=remaining)
                    except queue.Empty:
                        break
                    if reply.param_id.rstrip("\x00") != name:
                        continue
                    if reply.get_type() == "PARAM_ERROR":
                        if (missing_ok and self._for_us(reply)
                                and reply.error == self.mavlink.MAV_PARAM_ERROR_DOES_NOT_EXIST):
                            return None
                        continue
                    value = reply.param_value
                    m = self.mavlink
                    if bytewise and m.MAV_PARAM_TYPE_UINT8 <= reply.param_type <= m.MAV_PARAM_TYPE_INT32:
                        fmt = "<I" if reply.param_type in (m.MAV_PARAM_TYPE_UINT8, m.MAV_PARAM_TYPE_UINT16,
                                                           m.MAV_PARAM_TYPE_UINT32) else "<i"
                        return float(struct.unpack(fmt, struct.pack("<f", value))[0])
                    return value
        raise FcError("parameter {0}: no PARAM_VALUE after {1} attempts".format(name, attempts), FcReason.TIMEOUT)

    def request_message(self, msg_id: int) -> None:
        """MAV_CMD_REQUEST_MESSAGE; the message arrives through on_message."""
        self.command_long(self.mavlink.MAV_CMD_REQUEST_MESSAGE, msg_id)

    def _read_mission_count(self, q: queue.Queue) -> Optional[int]:
        """MISSION_COUNT answer to MISSION_REQUEST_LIST, None when unanswered."""
        m = self.mavlink
        ts, tc = self.target()
        for _ in range(RETRIES + 1):
            self.send(self.mav.mission_request_list_encode(ts, tc, m.MAV_MISSION_TYPE_MISSION))
            try:
                while True:
                    reply = q.get(timeout=MISSION_TIMEOUT)
                    if (reply.get_type() == "MISSION_COUNT" and self._for_us(reply)
                            and reply.mission_type == m.MAV_MISSION_TYPE_MISSION):
                        return reply.count
            except queue.Empty:
                pass
        return None

    def upload_mission(self, items: Sequence[Fields]) -> None:
        """Upload mission item fields, after a home placeholder at seq 0 when the autopilot needs one."""
        ts, tc = self.target()
        m = self.mavlink
        mav = self.mav
        msgs = []
        if self.backend.mission_home_placeholder:
            # ArduPilot overwrites seq 0 with home
            msgs.append(mav.mission_item_int_encode(ts, tc, 0, m.MAV_FRAME_GLOBAL, m.MAV_CMD_NAV_WAYPOINT, 0, 1,
                                                    0, 0, 0, 0, 0, 0, 0, m.MAV_MISSION_TYPE_MISSION))
        msgs += [encode(mav, ts, tc, len(msgs) + i, fields) for i, fields in enumerate(items)]
        count = mav.mission_count_encode(ts, tc, len(msgs), m.MAV_MISSION_TYPE_MISSION)
        with self._subscribe(("MISSION_REQUEST", "MISSION_REQUEST_INT", "MISSION_ACK", "MISSION_COUNT")) as q:
            sent_at = time.monotonic()
            self.send(count)
            last = None
            misses = 0
            while True:
                try:
                    reply = q.get(timeout=MISSION_TIMEOUT)
                except queue.Empty:
                    misses += 1
                    if last == len(msgs) - 1:
                        # no resend: ArduPilot answers a repeated last item with MAV_MISSION_ERROR
                        if misses > RETRIES:
                            stored = self._read_mission_count(q)
                            if stored == len(msgs):
                                return
                            raise FcError("mission upload: no MISSION_ACK after the last item, autopilot reports {0} of {1} items"
                                          .format("no count" if stored is None else stored, len(msgs)), FcReason.TIMEOUT)
                        continue
                    if misses > RETRIES:
                        raise FcError("mission upload: no reply from the autopilot", FcReason.TIMEOUT)
                    self.send(count if last is None else msgs[last])
                    continue
                if not self._for_us(reply) or reply.mission_type != m.MAV_MISSION_TYPE_MISSION:
                    continue
                if reply.get_type() == "MISSION_ACK":
                    if reply.type == m.MAV_MISSION_ACCEPTED:
                        return
                    raise FcError("mission upload: {0}".format(self._enum_name("MAV_MISSION_RESULT", reply.type)),
                                  FcReason.REJECTED, detail=self._refusal_detail(sent_at))
                if not 0 <= reply.seq < len(msgs):
                    raise FcError("mission upload: autopilot requested item {0} of {1}".format(reply.seq, len(msgs)),
                                  FcReason.REJECTED)
                # MISSION_REQUEST and MISSION_REQUEST_INT are both answered with MISSION_ITEM_INT
                self.send(msgs[reply.seq])
                last = reply.seq
                misses = 0
