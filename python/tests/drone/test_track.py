"""Drone.track: landing targets from a detector until the land()/rtl() disarm."""

import time
import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import Drone, FcError, FcReason, FlightMode

from .fake_autopilot import FcCase

ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
EXTERNAL_MODE = {ARDU: 4, PX4: 6 << 16}
LOITER_MODE = {ARDU: 5, PX4: 4 << 16 | 3 << 24}
IN_AIR = mavlink.MAV_LANDED_STATE_IN_AIR


class TrackCase(FcCase):
    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def in_air(self, autopilot=ARDU):
        """Armed in the air in EXTERNAL at (0, 0, -5), level, with a global position; a Drone on self.fc."""
        self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
        self.ap.position = (0.0, 0.0, -5.0)
        self.ap.global_position = (47.0, 8.0, 5.0)
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False
                                         and self.fc.pose is not None and self.fc.gps is not None))
        self.d = Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path)
        self.d._fc = self.fc
        self.angles = []
        self.d._pixel_angles = lambda u, v: self.angles.append((u, v)) or (0.0, 0.0)

    def error(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception

    def targets(self):
        return self.ap.messages("LANDING_TARGET")


class TrackTest(TrackCase):
    def test_returns_at_the_disarm(self):
        for autopilot in self.each():
            self.in_air(autopilot)
            self.fc.land()
            self.ap.after(0.4, setattr, self.ap, "armed", False)
            started = time.monotonic()
            self.assertIsNone(self.d.track(lambda: (320.0, 240.0), timeout=3.0))
            self.assertGreaterEqual(time.monotonic() - started, 0.4)
            self.assertIs(self.fc.state.armed, False)
            self.assertGreater(len(self.targets()), 0)
            self.assertIsNone(self.fc._op)

    def test_sends_only_for_pixels(self):
        self.in_air()
        self.fc.rtl()
        results = iter([None, (1.0, 2.0), None, None, (3.0, 4.0)])
        calls = []

        def detect():
            calls.append(None)
            return next(results, None)
        self.ap.after(0.6, setattr, self.ap, "armed", False)
        self.d.track(detect, timeout=3.0)
        self.assertGreaterEqual(len(calls), 5)
        self.assertEqual(self.angles, [(1.0, 2.0), (3.0, 4.0)])
        self.assertEqual(len(self.targets()), 2)

    def test_at_most_20_per_second_with_the_operation_kept(self):
        self.in_air()
        self.fc.land()
        ops = []

        def detect():
            ops.append(self.fc._op)
            return (320.0, 240.0)
        self.ap.after(1.0, setattr, self.ap, "armed", False)
        self.d.track(detect, timeout=3.0)
        self.assertTrue(10 <= len(ops) <= 22, len(ops))
        self.assertEqual({op[0] for op in ops}, {"landing"})
        self.assertIsNone(self.fc._op)

    def test_without_a_landing_operation(self):
        self.in_air()
        calls = []
        self.assertEqual(self.error(lambda: self.d.track(lambda: calls.append(None))).reason, FcReason.WRONG_STATE)
        self.fc._goto_local(0.0, 0.0, -6.0, 0.0)
        started = time.monotonic()
        self.assertEqual(self.error(lambda: self.d.track(lambda: calls.append(None))).reason, FcReason.WRONG_STATE)
        self.assertLess(time.monotonic() - started, 0.05)
        self.assertEqual(calls, [])
        self.assertEqual(self.targets(), [])

    def test_operator_mode_change(self):
        for autopilot in self.each():
            self.in_air(autopilot)
            self.fc.land()
            self.ap.after(0.3, self.ap.set_mode_now, LOITER_MODE[autopilot])
            self.assertEqual(self.error(lambda: self.d.track(lambda: None, timeout=3.0)).reason,
                             FcReason.WRONG_STATE)
            self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
            self.assertIsNone(self.fc._op)

    def test_timeout(self):
        self.in_air()
        self.fc.land()
        started = time.monotonic()
        self.assertEqual(self.error(lambda: self.d.track(lambda: None, timeout=0.3)).reason, FcReason.TIMEOUT)
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        self.assertLess(time.monotonic() - started, 0.6)
        self.assertIsNone(self.fc._op)

    def test_px4_precland_refusal_propagates(self):
        self.in_air(PX4)
        self.fc.land()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [mavlink.MAV_RESULT_DENIED]
        self.assertEqual(self.error(lambda: self.d.track(lambda: (320.0, 240.0), timeout=3.0)).reason,
                         FcReason.REJECTED)
        self.assertEqual(len(self.targets()), 1)
        self.assertIsNone(self.fc._op)

    def test_detect_must_be_callable(self):
        self.in_air()
        self.fc.land()
        with self.assertRaises(ValueError):
            self.d.track((320.0, 240.0))
        self.assertEqual(self.fc._op[0], "landing")


if __name__ == "__main__":
    unittest.main()
