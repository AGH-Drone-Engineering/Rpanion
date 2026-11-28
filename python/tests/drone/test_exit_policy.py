"""Leaving `with Drone()` closes the connection only; it never commands the vehicle."""

import os
import signal
import unittest

from rpanion_drone import Drone

from .fake_autopilot import FakeAutopilot, FcCase


class ExitPolicyTest(FcCase):
    def setUp(self):
        super().setUp()
        self.ap = FakeAutopilot()
        self.addCleanup(self.ap.close)

    def drone(self):
        return Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path)

    def fly(self, d):
        self.assertTrue(self.ap.wait_for(lambda: d.fc.state.connected))
        self.ap.armed = True
        self.ap.send_position(0.0, 0.0, -5.0)

    def facade_messages(self):
        with self.ap.lock:
            return {m.get_type() for m in self.ap.received}

    def assert_only_heartbeats(self):
        self.assertEqual(self.facade_messages(), {"HEARTBEAT"})
        self.assertTrue(self.ap.armed)
        self.assertEqual(self.ap.mode, 4)

    def test_exception_in_the_air_sends_nothing(self):
        with self.assertRaises(ValueError):
            with self.drone() as d:
                self.fly(d)
                raise ValueError("script bug")
        self.assert_only_heartbeats()

    def test_normal_exit_sends_nothing_and_releases_the_lock(self):
        with self.drone() as d:
            self.fly(d)
        self.assert_only_heartbeats()
        with self.drone() as d:
            d.fc

    def test_keyboard_interrupt_sends_nothing(self):
        with self.assertRaises(KeyboardInterrupt):
            with self.drone() as d:
                self.fly(d)
                raise KeyboardInterrupt
        self.assert_only_heartbeats()

    def test_sigterm_is_not_intercepted(self):
        before = signal.getsignal(signal.SIGTERM)
        received = []
        signal.signal(signal.SIGTERM, lambda *_: received.append(True))
        try:
            with self.drone() as d:
                self.fly(d)
                os.kill(os.getpid(), signal.SIGTERM)
                self.assertEqual(signal.getsignal(signal.SIGTERM).__name__, "<lambda>")
        finally:
            signal.signal(signal.SIGTERM, before)
        self.assertEqual(received, [True])
        self.assert_only_heartbeats()

    def test_signal_handlers_are_not_installed(self):
        before = (signal.getsignal(signal.SIGINT), signal.getsignal(signal.SIGTERM))
        with self.drone() as d:
            d.fc
            self.assertEqual((signal.getsignal(signal.SIGINT), signal.getsignal(signal.SIGTERM)), before)

    def test_without_d_fc_nothing_is_opened(self):
        with self.assertRaises(ValueError):
            with self.drone():
                raise ValueError
        self.assertFalse(self.ap.wait_for(lambda: self.ap.peer is not None, 0.2))
        self.assertFalse(os.path.exists(self.lock_path))

    def test_the_facade_has_no_failsafe(self):
        with self.drone() as d:
            self.assertFalse(hasattr(d.fc, "failsafe"))
            self.assertFalse(hasattr(d.fc, "in_air"))


if __name__ == "__main__":
    unittest.main()
