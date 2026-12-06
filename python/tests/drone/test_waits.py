"""wait_done, wait_mode and the hover target above a point seen by the camera."""

import time
import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module

from .fake_autopilot import FcCase

ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
GUIDED, AUTO, LOITER = 4, 3, 5
START_MODE = {ARDU: LOITER, PX4: 3 << 16}  # LOITER, POSCTL
OFFBOARD = 6 << 16
IN_AIR = mavlink.MAV_LANDED_STATE_IN_AIR


class WaitCase(FcCase):
    def reason(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception.reason

    def at(self, position):
        self.ap.position = position
        self.assertTrue(self.ap.wait_for(
            lambda: self.fc.pose is not None and (self.fc.pose.north, self.fc.pose.east, self.fc.pose.down) == position))

    def in_air(self, autopilot=ARDU, position=(0.0, 0.0, -5.0)):
        """EXTERNAL set disarmed on the ground, then armed in the air at `position`, level, yaw 0."""
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.at((position[0], position[1], 0.0))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.at(position)


class HoverAboveTest(WaitCase):
    def test_hover_above_uses_rangefinder(self):
        self.in_air(PX4, (3.0, 4.0, -4.0))
        end = time.monotonic() + 0.6
        while time.monotonic() < end:
            self.ap.send_distance(400)
            time.sleep(0.05)
        self.ap.send_distance(400)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._rangefinder_usable_locked(time.monotonic_ns())))
        self.fc._hover_above(0.0, 0.0, 1.0, None)

        def reached():
            sp = self.ap.last_setpoint
            return sp is not None and all(abs(a - b) < 1e-3 for a, b in zip(sp, (3.0, 4.0, -1.0)))
        self.assertTrue(self.ap.wait_for(reached, 1.0), self.ap.last_setpoint)

    def test_hover_above_without_height_source(self):
        self.in_air(PX4, (3.0, 4.0, -4.0))
        self.ap.global_position = (47.0, 8.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None))
        before = self.ap.last_setpoint
        self.assertEqual(self.reason(lambda: self.fc._hover_above(0.0, 0.0, 1.0, None)), FcReason.NO_TELEMETRY)
        sent = len(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"))
        self.assertTrue(self.ap.wait_for(lambda: len(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")) >= sent + 3))
        self.assertEqual({(sp.x, sp.y, sp.z) for sp in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")[sent:]},
                         {before})

    def test_hover_above_needs_a_valid_above(self):
        self.in_air(PX4, (3.0, 4.0, -4.0))
        for above in (-1.0, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.fc._hover_above(0.0, 0.0, above, 2.0)


class WaitDoneTest(WaitCase):
    def test_wait_done_point(self):
        self.in_air()
        self.fc.goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.after(0.3, setattr, self.ap, "position", (4.8, 0.0, -5.0))
        started = time.monotonic()
        self.fc.wait_done()
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        self.fc.goto_local(5.0, 0.0, -5.0, 0.0)
        started = time.monotonic()
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=0.3, radius=0.1)), FcReason.TIMEOUT)
        self.assertGreaterEqual(time.monotonic() - started, 0.3)

    def test_wait_done_after_takeoff(self):
        self.start(mode=LOITER)
        self.at((0.0, 0.0, 0.0))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.takeoff(5)
        self.fc.wait_done(timeout=3.0)
        self.assertAlmostEqual(self.fc.pose.down, -5.0, places=5)

    def test_wait_done_landing(self):
        self.in_air(PX4)
        self.fc.land()

        def touchdown():
            # PX4 shows OFFBOARD again in the disarm heartbeat
            self.ap.armed = False
            self.ap.mode = OFFBOARD
            self.ap.heartbeat()
        self.ap.after(0.3, touchdown)
        self.fc.wait_done(timeout=3.0)
        self.assertIs(self.fc.state.armed, False)

    def test_wait_done_nothing_pending(self):
        self.in_air()
        for prepare in (lambda: None,
                        lambda: (self.fc.goto_local(5.0, 0.0, -5.0, 0.0), self.fc.set_mode(FlightMode.LOITER)),
                        lambda: (self.fc.set_mode(FlightMode.EXTERNAL), self.fc.goto_local(0.0, 0.0, -5.0, 0.0),
                                 self.fc.wait_done(timeout=1.0))):
            prepare()
            started = time.monotonic()
            self.fc.wait_done()
            self.assertLess(time.monotonic() - started, 0.05)

    def test_wait_done_on_a_fresh_controller(self):
        self.start()
        started = time.monotonic()
        self.fc.wait_done()
        self.assertLess(time.monotonic() - started, 0.05)

    def test_wait_done_pilot_changed_mode_before(self):
        self.in_air()
        self.fc.goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.set_mode_now(LOITER)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        started = time.monotonic()
        self.assertEqual(self.reason(self.fc.wait_done), FcReason.WRONG_STATE)
        self.assertLess(time.monotonic() - started, 0.05)

    def test_wait_done_pilot_changes_mode_during(self):
        self.in_air()
        self.fc.goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.after(0.2, self.ap.set_mode_now, LOITER)
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)

    def test_new_target_replaces_the_old_one(self):
        self.in_air()
        self.fc.goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.after(0.1, self.fc.goto_local, 0.0, 9.0, -5.0, 0.0)
        self.ap.after(0.3, setattr, self.ap, "position", (5.0, 0.0, -5.0))
        self.ap.after(0.5, setattr, self.ap, "position", (0.0, 9.0, -5.0))
        started = time.monotonic()
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.5)


class WaitModeTest(WaitCase):
    def test_wait_mode(self):
        self.start(mode=GUIDED)
        self.ap.after(0.2, self.ap.set_mode_now, AUTO)
        self.fc.wait_mode(FlightMode.AUTO)
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        started = time.monotonic()
        self.assertEqual(self.reason(lambda: self.fc.wait_mode(FlightMode.LAND, timeout=0.3)), FcReason.TIMEOUT)
        self.assertGreaterEqual(time.monotonic() - started, 0.3)

    def test_wait_link_lost(self):
        self.in_air()
        for wait in (lambda: self.fc.wait_mode(FlightMode.LAND),
                     lambda: (self.fc.goto_local(5.0, 0.0, -5.0, 0.0), self.fc.wait_done())):
            self.ap.heartbeats = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.connected))
            self.ap.after(0.1, setattr, self.ap, "heartbeats", False)
            started = time.monotonic()
            self.assertEqual(self.reason(wait), FcReason.NOT_CONNECTED)
            self.assertLess(time.monotonic() - started, fc_module.CONNECTION_TIMEOUT_S + 1)


if __name__ == "__main__":
    unittest.main()
