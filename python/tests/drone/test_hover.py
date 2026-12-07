"""Drone.hover: hold over a detected target, ArduCopter precision loiter, PX4 EXTERNAL target."""

import math
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import Drone, FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module

from .fake_autopilot import FcCase

ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
EXTERNAL_MODE = {ARDU: 4, PX4: 6 << 16}
GUIDED, LOITER, ALT_HOLD = 4, 5, 2
IN_AIR = mavlink.MAV_LANDED_STATE_IN_AIR
AUX = mavlink.MAV_CMD_DO_AUX_FUNCTION
PRECISION_LOITER = 39


class HoverCase(FcCase):
    def in_air(self, autopilot=ARDU, position=(0.0, 0.0, -5.0), angles=(0.0, 0.0)):
        """Armed in the air in EXTERNAL at `position`, level, yaw 0, 5 m above home at (0, 0, 0); a Drone on
        self.fc whose pixels map to `angles`."""
        self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
        self.ap.home = (0.0, 0.0, 0.0)
        self.ap.position = position
        self.ap.global_position = (47.0, 8.0, -position[2])
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False
                                         and self.fc.pose is not None and self.fc.gps is not None))
        self.d = Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path)
        self.d._fc = self.fc
        self.pixels = []
        self.d._pixel_angles = lambda u, v: self.pixels.append((u, v)) or angles

    def error(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception

    def sequence(self):
        """Mode commands, aux functions and landing targets in the order received."""
        out = []
        with self.ap.lock:
            received = list(self.ap.received)
        for m in received:
            if m.get_type() == "LANDING_TARGET":
                out.append(("target",))
            elif m.get_type() == "COMMAND_LONG" and m.command == mavlink.MAV_CMD_DO_SET_MODE:
                out.append(("mode", int(m.param2)))
            elif m.get_type() == "COMMAND_LONG" and m.command == AUX:
                out.append(("aux", int(m.param1), int(m.param2)))
        return out

    def assert_no_wait(self):
        started = time.monotonic()
        self.fc.wait_done()
        self.assertLess(time.monotonic() - started, 0.05)
        self.assertIsNone(self.fc._op)


class ArduPilotHoverTest(HoverCase):
    def test_loiter_aux_targets_aux_guided(self):
        self.in_air()
        results = iter([(1.0, 2.0), None, (3.0, 4.0)])
        started = time.monotonic()
        self.assertIsNone(self.d.hover(lambda: next(results, None), 0.5))
        self.assertGreaterEqual(time.monotonic() - started, 0.5)
        self.assertEqual(self.sequence(), [("mode", LOITER), ("aux", PRECISION_LOITER, 2), ("target",), ("target",),
                                           ("aux", PRECISION_LOITER, 0), ("mode", GUIDED)])
        self.assertEqual(self.pixels, [(1.0, 2.0), (3.0, 4.0)])
        self.assertEqual(self.ap.aux_functions, {PRECISION_LOITER: 0})
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assert_no_wait()

    def test_operator_mode_change(self):
        self.in_air()
        self.ap.after(0.3, self.ap.set_mode_now, ALT_HOLD)
        started = time.monotonic()
        self.assertEqual(self.error(lambda: self.d.hover(lambda: (1.0, 2.0), 5.0)).reason, FcReason.WRONG_STATE)
        self.assertLess(time.monotonic() - started, 1.0)
        seq = self.sequence()
        self.assertEqual(seq[:2], [("mode", LOITER), ("aux", PRECISION_LOITER, 2)])
        self.assertEqual(seq[-1], ("aux", PRECISION_LOITER, 0))
        self.assertEqual([s for s in seq if s[0] == "mode"], [("mode", LOITER)])
        self.assertEqual(self.fc.state.mode, FlightMode.ALTITUDE)
        self.assertIsNone(self.fc._op)

    def test_aux_refused(self):
        self.in_air()
        self.ap.results[AUX] = [mavlink.MAV_RESULT_DENIED]
        calls = []
        self.assertEqual(self.error(lambda: self.d.hover(lambda: calls.append(None), 1.0)).reason,
                         FcReason.REJECTED)
        self.assertEqual(self.sequence(), [("mode", LOITER), ("aux", PRECISION_LOITER, 2),
                                           ("aux", PRECISION_LOITER, 0), ("mode", GUIDED)])
        self.assertEqual(calls, [])
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertIsNone(self.fc._op)

    def test_late_loiter_confirmation_is_cleaned_up(self):
        # LOITER accepted, its heartbeat later than the confirmation timeout and before the cleanup check
        self.in_air()
        self.ap.apply_modes = False
        end_loiter = self.fc._end_loiter

        def late_loiter(*args, **kwargs):
            self.ap.apply_modes = True
            self.ap.set_mode_now(LOITER)
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
            return end_loiter(*args, **kwargs)
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.2), \
                mock.patch.object(self.fc, "_end_loiter", side_effect=late_loiter):
            self.assertEqual(self.error(lambda: self.d.hover(lambda: None, 5.0)).reason, FcReason.TIMEOUT)
        # aux high was never sent, so no switch low
        self.assertEqual(self.sequence(), [("mode", LOITER), ("mode", GUIDED)])
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertIsNone(self.fc._op)

    def test_operator_loiter_before_the_switch(self):
        self.in_air()
        check_config = self.fc._check_config

        def operator_loiter():
            check_config()
            self.ap.set_mode_now(LOITER)
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        with mock.patch.object(self.fc, "_check_config", side_effect=operator_loiter):
            self.assertEqual(self.error(lambda: self.d.hover(lambda: None, 1.0)).reason, FcReason.WRONG_STATE)
        time.sleep(0.3)
        self.assertEqual(self.sequence(), [])
        self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
        self.assertIsNone(self.fc._op)

    def test_needs_external(self):
        self.in_air()
        self.ap.set_mode_now(LOITER)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        self.assertEqual(self.error(lambda: self.d.hover(lambda: None, 1.0)).reason, FcReason.WRONG_STATE)
        self.assertEqual(self.sequence(), [])

    def test_arguments(self):
        self.in_air()
        for seconds in (0.0, -1.0, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.d.hover(lambda: None, seconds)
        for alt in (float("nan"), float("inf"), 0.0, -1.0):
            with self.assertRaises(ValueError):
                self.d.hover(lambda: None, 1.0, alt=alt)
        with self.assertRaises(ValueError):
            self.d.hover((1.0, 2.0), 1.0)
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
        self.assertEqual(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"), [])

    def test_altitude_first(self):
        self.in_air()
        downs = []

        def detect():
            downs.append(self.fc.pose.down)
            return None
        self.ap.after(0.4, setattr, self.ap, "position", (0.0, 0.0, -8.0))
        started = time.monotonic()
        self.d.hover(detect, 0.3, alt=8.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.7)
        with self.ap.lock:
            received = [m for m in self.ap.received if m.get_type() == "SET_POSITION_TARGET_LOCAL_NED"
                        or (m.get_type() == "COMMAND_LONG" and m.command == mavlink.MAV_CMD_DO_SET_MODE)]
        sp = received[0]
        self.assertEqual(sp.get_type(), "SET_POSITION_TARGET_LOCAL_NED")
        self.assertEqual((sp.x, sp.y, sp.z), (0.0, 0.0, -8.0))
        self.assertTrue(downs)
        self.assertEqual(set(downs), {-8.0})
        self.assertEqual(self.sequence()[0], ("mode", LOITER))
        self.assert_no_wait()


class PX4HoverTest(HoverCase):
    def setpoints(self):
        return self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")

    def assert_last_setpoint(self, target):
        def match():
            sp = self.setpoints()[-1:]
            return bool(sp) and all(abs(a - b) < 1e-4 for a, b in zip((sp[0].x, sp[0].y, sp[0].z, sp[0].yaw), target))
        self.assertTrue(self.ap.wait_for(match, 1.0), self.setpoints()[-1:])

    def test_target_at_the_held_altitude(self):
        # 4 m above the ground, target 0.5 * 4 m to the right
        self.in_air(PX4, (3.0, 4.0, -4.0), angles=(math.atan(0.5), 0.0))
        self.fc.set_mode(FlightMode.EXTERNAL)
        modes = len(self.sequence())
        self.d.hover(lambda: (100.0, 200.0), 0.4)
        self.assert_last_setpoint((3.0, 6.0, -4.0, 0.0))
        self.assertEqual(len(self.sequence()), modes)
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assert_no_wait()

    def test_no_target_holds_the_position(self):
        self.in_air(PX4, (3.0, 4.0, -4.0))
        self.fc._goto_local(10.0, 10.0, -6.0, 0.2)
        self.d.hover(lambda: None, 0.3)
        self.assert_last_setpoint((3.0, 4.0, -6.0, 0.2))
        self.assertEqual(self.pixels, [])

    def test_altitude_first(self):
        self.in_air(PX4, (3.0, 4.0, -4.0), angles=(math.atan(0.5), 0.0))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.after(0.4, setattr, self.ap, "position", (3.0, 4.0, -8.0))
        self.ap.after(0.4, setattr, self.ap, "global_position", (47.0, 8.0, 8.0))
        started = time.monotonic()
        self.d.hover(lambda: (100.0, 200.0), 0.3, alt=8.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.7)
        self.assert_last_setpoint((3.0, 8.0, -8.0, 0.0))

    def test_operator_mode_change(self):
        self.in_air(PX4, (3.0, 4.0, -4.0))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.after(0.3, self.ap.set_mode_now, 4 << 16 | 3 << 24)
        self.assertEqual(self.error(lambda: self.d.hover(lambda: None, 5.0)).reason, FcReason.WRONG_STATE)
        self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
        self.assertIsNone(self.fc._op)


if __name__ == "__main__":
    unittest.main()
