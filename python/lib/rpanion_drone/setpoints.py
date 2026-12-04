"""Periodic position target for PX4 OFFBOARD.

PX4 leaves OFFBOARD (failsafe) when setpoints stop for COM_OF_LOSS_T, and refuses to enter it
without a recent setpoint, so the target is resent from a thread. The thread stops itself when
the autopilot is no longer heard, so PX4 stays in its failsafe after the link returns.
"""

from __future__ import annotations

import logging
import threading
from typing import Callable, NamedTuple, Optional

log = logging.getLogger("rpanion_drone.setpoints")

THREAD_NAME = "rpanion-fc-setpoints"
STOP_JOIN_S = 1.0


class Setpoint(NamedTuple):
    """Local NED position (metres) and yaw (radians from north)."""

    north: float
    east: float
    down: float
    yaw: float


class SetpointLoop:
    """Calls send(target) every period_s from one thread between start() and stop(), while alive() is True."""

    def __init__(self, send: Callable[[Setpoint], None], period_s: float = 0.1,
                 alive: Callable[[], bool] = lambda: True):
        self._send = send
        self._period_s = period_s
        self._alive = alive
        self._lock = threading.Lock()
        self._target: Optional[Setpoint] = None
        self._thread: Optional[threading.Thread] = None
        self._stop: Optional[threading.Event] = None

    @property
    def running(self) -> bool:
        with self._lock:
            return self._thread is not None

    @property
    def target(self) -> Optional[Setpoint]:
        with self._lock:
            return self._target

    def start(self, target: Setpoint) -> None:
        """Starts sending `target`; on a running loop only replaces the target.

        A new loop sends the first setpoint before returning; a send error then reaches the caller
        and the loop stays stopped.
        """
        with self._lock:
            if self._thread is not None:
                self._target = target
                return
            self._send(target)
            self._target = target
            stop = threading.Event()
            thread = threading.Thread(target=self._run, args=(stop,), name=THREAD_NAME, daemon=True)
            self._thread, self._stop = thread, stop
            thread.start()

    def set(self, target: Setpoint) -> None:
        """Replaces the target of a running loop; ignored when stopped."""
        with self._lock:
            if self._thread is not None:
                self._target = target

    def stop(self) -> None:
        """No send starts after this returns, unless a send in progress blocks longer than STOP_JOIN_S."""
        with self._lock:
            thread, stop = self._thread, self._stop
            self._thread = self._stop = None
            self._target = None
            if stop is not None:
                stop.set()
        if thread is not None and thread is not threading.current_thread():
            thread.join(STOP_JOIN_S)

    def _run(self, stop: threading.Event) -> None:
        last_error = None
        while not stop.wait(self._period_s):
            alive = self._alive()
            with self._lock:
                if stop.is_set():
                    return
                if not alive:
                    log.warning("no autopilot heartbeat, setpoint stream stopped")
                    self._thread = self._stop = None
                    self._target = None
                    stop.set()
                    return
                target = self._target
            try:
                self._send(target)
                last_error = None
            except Exception as exc:
                error = repr(exc)
                if error != last_error:
                    log.exception("sending the setpoint failed")
                last_error = error
