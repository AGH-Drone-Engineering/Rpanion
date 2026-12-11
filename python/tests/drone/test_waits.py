"""wait_done and wait_until_mode."""

import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode, Land, ReturnToLaunch, Waypoint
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


class WaitDoneTest(WaitCase):
    def test_wait_done_point(self):
        self.in_air()
        self.fc._goto_local(5.0, 0.0, -5.0, 0.0)
        started = time.monotonic()
        self.ap.after(0.3, setattr, self.ap, "position", (4.8, 0.0, -5.0))
        self.fc.wait_done()
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        self.fc._goto_local(5.0, 0.0, -5.0, 0.0)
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
                        lambda: (self.fc._goto_local(5.0, 0.0, -5.0, 0.0), self.fc.set_mode(FlightMode.LOITER)),
                        lambda: (self.fc.set_mode(FlightMode.EXTERNAL), self.fc._goto_local(0.0, 0.0, -5.0, 0.0),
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
        self.fc._goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.set_mode_now(LOITER)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        started = time.monotonic()
        self.assertEqual(self.reason(self.fc.wait_done), FcReason.WRONG_STATE)
        self.assertLess(time.monotonic() - started, 0.05)

    def test_wait_done_pilot_changes_mode_during(self):
        self.in_air()
        self.fc._goto_local(5.0, 0.0, -5.0, 0.0)
        self.ap.after(0.2, self.ap.set_mode_now, LOITER)
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)

    def test_new_target_replaces_the_old_one(self):
        self.in_air()
        self.fc._goto_local(5.0, 0.0, -5.0, 0.0)
        started = time.monotonic()
        self.ap.after(0.1, self.fc._goto_local, 0.0, 9.0, -5.0, 0.0)
        self.ap.after(0.3, setattr, self.ap, "position", (5.0, 0.0, -5.0))
        self.ap.after(0.5, setattr, self.ap, "position", (0.0, 9.0, -5.0))
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.5)


class MissionWaitTest(WaitCase):
    LOITER_MODE = {ARDU: LOITER, PX4: 4 << 16 | 3 << 24}
    PX4_RTL = 4 << 16 | 5 << 24

    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def current(self, state, seq=2):
        self.ap.send_mission_current(seq, state)

    def started(self, autopilot):
        """Armed in the air, mission started; the autopilot reports the mission of the last flight complete."""
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.current(fc_module.MISSION_STATE_COMPLETE, seq=5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_state == fc_module.MISSION_STATE_COMPLETE))
        self.fc.start_mission()
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)

    def uploaded(self, autopilot, items, seq=0):
        """As started(), with `items` uploaded before the start and item `seq` active."""
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.fc.upload_mission(items)
        self.current(fc_module.MISSION_STATE_COMPLETE, seq=5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_state == fc_module.MISSION_STATE_COMPLETE))
        self.fc.start_mission()
        self.current(fc_module.MISSION_STATE_ACTIVE, seq=self.autopilot_seq(autopilot, seq))
        self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_restarted))

    @staticmethod
    def autopilot_seq(autopilot, index):
        return index + 1 if autopilot == ARDU else index

    def in_air_uploaded(self, autopilot, upload=True):
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        if upload:
            self.fc.upload_mission([Waypoint(47.1, 19.1, 10)])

    def mission_starts(self):
        return [c for c, _ in self.commands() if c == mavlink.MAV_CMD_MISSION_START]

    def test_px4_start_repeated_while_the_upload_is_checked(self):
        self.in_air_uploaded(PX4)
        self.ap.results[mavlink.MAV_CMD_MISSION_START] = [mavlink.MAV_RESULT_DENIED] * 2
        self.fc.start_mission()
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        self.assertEqual(len(self.mission_starts()), 3)

    def test_px4_denied_start_after_the_check_time(self):
        self.in_air_uploaded(PX4)
        self.ap.results[mavlink.MAV_CMD_MISSION_START] = [mavlink.MAV_RESULT_DENIED] * 100
        with mock.patch.object(fc_module, "MISSION_CHECK_S", 0.5):
            started = time.monotonic()
            self.assertEqual(self.reason(self.fc.start_mission), FcReason.REJECTED)
        self.assertGreaterEqual(time.monotonic() - started, 0.5)
        self.assertGreater(len(self.mission_starts()), 1)

    def test_denied_start_once_without_an_upload_check(self):
        # ArduCopter checks the mission before MISSION_ACK; PX4 without an upload by this instance
        for autopilot in self.each():
            self.in_air_uploaded(autopilot, upload=autopilot == ARDU)
            self.ap.results[mavlink.MAV_CMD_MISSION_START] = [mavlink.MAV_RESULT_DENIED]
            self.assertEqual(self.reason(self.fc.start_mission), FcReason.REJECTED)
            self.assertEqual(len(self.mission_starts()), 1)

    def test_start_mission_sets_the_operation(self):
        for autopilot in self.each():
            self.started(autopilot)
            self.assertEqual(self.fc._op[0], "mission")

    def test_complete_while_hovering_in_auto(self):
        # ArduCopter stays in AUTO after the last item of a mission without a landing
        self.started(ARDU)
        started = time.monotonic()
        self.ap.after(0.2, self.current, fc_module.MISSION_STATE_ACTIVE)
        self.ap.after(0.4, self.current, fc_module.MISSION_STATE_COMPLETE)
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.4)
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        self.assertIs(self.fc.state.armed, True)
        self.assertIsNone(self.fc._op)

    def test_mission_ending_with_disarm(self):
        for autopilot in self.each():
            self.started(autopilot)
            self.current(fc_module.MISSION_STATE_ACTIVE)
            started = time.monotonic()
            self.ap.after(0.3, setattr, self.ap, "armed", False)
            self.fc.wait_done(timeout=3.0)
            self.assertGreaterEqual(time.monotonic() - started, 0.3)
            self.assertIs(self.fc.state.armed, False)

    def test_operator_loiter_during_mission(self):
        for autopilot in self.each():
            self.started(autopilot)
            self.current(fc_module.MISSION_STATE_ACTIVE)
            self.ap.after(0.2, self.ap.set_mode_now, self.LOITER_MODE[autopilot])
            self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)
            self.assertIsNone(self.fc._op)

    def test_stale_complete_is_not_the_end(self):
        for autopilot in self.each():
            self.started(autopilot)
            # COMPLETE of the last mission still arriving after MISSION_START
            for delay in (0.0, 0.1, 0.2):
                self.ap.after(delay, self.current, fc_module.MISSION_STATE_COMPLETE, 5)
            self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=0.5)), FcReason.TIMEOUT)
            self.fc.start_mission()
            started = time.monotonic()
            self.ap.after(0.1, self.current, fc_module.MISSION_STATE_ACTIVE, 0)
            self.ap.after(0.3, self.current, fc_module.MISSION_STATE_COMPLETE, 3)
            self.fc.wait_done(timeout=3.0)
            self.assertGreaterEqual(time.monotonic() - started, 0.3)

    def test_px4_rtl_after_the_mission(self):
        # PX4 shows RTL for a ReturnToLaunch item
        self.started(PX4)
        self.current(fc_module.MISSION_STATE_ACTIVE)
        self.ap.set_mode_now(self.PX4_RTL)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.RTL))
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=0.4)), FcReason.TIMEOUT)
        self.fc.start_mission()
        self.current(fc_module.MISSION_STATE_ACTIVE)
        started = time.monotonic()
        self.ap.after(0.1, self.ap.set_mode_now, self.PX4_RTL)
        self.ap.after(0.4, setattr, self.ap, "armed", False)
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.4)

    def test_px4_complete_then_loiter_before_the_wait(self):
        # PX4 switches to AUTO.LOITER after the last item of a mission without a landing
        self.started(PX4)
        self.current(fc_module.MISSION_STATE_ACTIVE)
        self.current(fc_module.MISSION_STATE_COMPLETE)
        self.ap.set_mode_now(self.LOITER_MODE[PX4])
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        self.fc.wait_done(timeout=1.0)


    def test_px4_complete_at_the_rtl_item_waits_for_the_disarm(self):
        # PX4 reports COMPLETE at a ReturnToLaunch item, then flies home in RTL
        items = [Waypoint(47.1, 19.1, 10), Waypoint(47.2, 19.1, 10), ReturnToLaunch()]
        self.uploaded(PX4, items, seq=1)
        started = time.monotonic()
        self.ap.after(0.1, self.current, fc_module.MISSION_STATE_COMPLETE, 2)
        self.ap.after(0.2, self.ap.set_mode_now, self.PX4_RTL)
        self.ap.after(0.6, setattr, self.ap, "armed", False)
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.6)
        self.assertIs(self.fc.state.armed, False)

    def test_complete_at_the_land_item_waits_for_the_disarm(self):
        for autopilot in self.each():
            self.uploaded(autopilot, [Waypoint(47.1, 19.1, 10), Land()], seq=1)
            started = time.monotonic()
            self.ap.after(0.1, self.current, fc_module.MISSION_STATE_COMPLETE, self.autopilot_seq(autopilot, 1))
            self.ap.after(0.5, setattr, self.ap, "armed", False)
            self.fc.wait_done(timeout=3.0)
            self.assertGreaterEqual(time.monotonic() - started, 0.5)

    def test_complete_ends_an_uploaded_mission_without_a_landing(self):
        for autopilot in self.each():
            self.uploaded(autopilot, [Waypoint(47.1, 19.1, 10), Waypoint(47.2, 19.1, 10)], seq=1)
            self.ap.after(0.2, self.current, fc_module.MISSION_STATE_COMPLETE, self.autopilot_seq(autopilot, 1))
            self.fc.wait_done(timeout=3.0)
            self.assertIs(self.fc.state.armed, True)

    def test_failed_upload_forgets_the_landing_end(self):
        self.uploaded(PX4, [Waypoint(47.1, 19.1, 10), ReturnToLaunch()], seq=1)
        self.ap.mission_result = mavlink.MAV_MISSION_NO_SPACE
        with self.assertRaises(FcError):
            self.fc.upload_mission([Waypoint(47.1, 19.1, 10), ReturnToLaunch()])
        self.fc.start_mission()
        self.current(fc_module.MISSION_STATE_ACTIVE, 0)
        self.ap.after(0.2, self.current, fc_module.MISSION_STATE_COMPLETE, 1)
        self.fc.wait_done(timeout=3.0)
        self.assertIs(self.fc.state.armed, True)

    def test_px4_loiter_before_complete_on_the_last_item(self):
        self.uploaded(PX4, [Waypoint(47.1, 19.1, 10), Waypoint(47.2, 19.1, 10)], seq=1)
        started = time.monotonic()
        self.ap.after(0.2, self.ap.set_mode_now, self.LOITER_MODE[PX4])
        self.ap.after(0.4, self.current, fc_module.MISSION_STATE_COMPLETE, 1)
        self.fc.wait_done(timeout=3.0)
        self.assertGreaterEqual(time.monotonic() - started, 0.2)
        self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
        self.assertIsNone(self.fc._op)

    def test_px4_loiter_on_an_earlier_item(self):
        self.uploaded(PX4, [Waypoint(47.1, 19.1, 10), Waypoint(47.2, 19.1, 10)], seq=0)
        self.ap.after(0.2, self.ap.set_mode_now, self.LOITER_MODE[PX4])
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)

    def test_px4_loiter_on_the_last_item_of_a_mission_with_a_landing(self):
        for last in (ReturnToLaunch(), Land()):
            with self.subTest(last=last):
                self.uploaded(PX4, [Waypoint(47.1, 19.1, 10), last], seq=1)
                self.ap.after(0.2, self.ap.set_mode_now, self.LOITER_MODE[PX4])
                self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)
                self.fc.close()
                self.ap.close()

    def test_ardupilot_loiter_on_the_last_item(self):
        self.uploaded(ARDU, [Waypoint(47.1, 19.1, 10), Waypoint(47.2, 19.1, 10)], seq=1)
        self.ap.after(0.2, self.ap.set_mode_now, LOITER)
        self.assertEqual(self.reason(lambda: self.fc.wait_done(timeout=3.0)), FcReason.WRONG_STATE)


class WaitUntilModeTest(WaitCase):
    def test_wait_until_mode(self):
        self.start(mode=GUIDED)
        self.ap.after(0.2, self.ap.set_mode_now, AUTO)
        self.fc.wait_until_mode(FlightMode.AUTO)
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        started = time.monotonic()
        self.assertEqual(self.reason(lambda: self.fc.wait_until_mode(FlightMode.LAND, timeout=0.3)),
                         FcReason.TIMEOUT)
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        self.assertFalse(hasattr(self.fc, "wait_mode"))

    def test_wait_link_lost(self):
        self.in_air()
        for wait in (lambda: self.fc.wait_until_mode(FlightMode.LAND),
                     lambda: (self.fc._goto_local(5.0, 0.0, -5.0, 0.0), self.fc.wait_done())):
            self.ap.heartbeats = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.connected))
            started = time.monotonic()
            self.ap.after(0.1, setattr, self.ap, "heartbeats", False)
            self.assertEqual(self.reason(wait), FcReason.NOT_CONNECTED)
            self.assertLess(time.monotonic() - started, fc_module.CONNECTION_TIMEOUT_S + 1)


if __name__ == "__main__":
    unittest.main()
