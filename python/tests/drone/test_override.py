"""pilot_override from disarms, kill, mission end and pending mode commands, same on ArduPilot and PX4."""

import threading
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode, Land, PilotOverride, Takeoff, Waypoint
from rpanion_drone import fc as fc_module

from .fake_autopilot import FcCase

ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
AUTOPILOTS = (ARDU, PX4)
EXTERNAL = {ARDU: 4, PX4: 6 << 16}
LOITER = {ARDU: 5, PX4: 4 << 16 | 3 << 24}
LAND = {ARDU: 9, PX4: 4 << 16 | 6 << 24}
OTHER = {ARDU: 2, PX4: 3 << 16}  # ALT_HOLD, POSCTL
MISSION_ACTIVE, MISSION_COMPLETE = 3, 5
TEXT_WAIT_S = 0.3


class OverrideCase(FcCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(fc_module, "DISARM_TEXT_WAIT_S", TEXT_WAIT_S)
        patcher.start()
        self.addCleanup(patcher.stop)

    def each(self, autopilots=AUTOPILOTS):
        for autopilot in autopilots:
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def flying(self, autopilot, vz=0.0):
        """Armed in EXTERNAL, set by the script."""
        self.start(autopilot=autopilot, mode=LOITER[autopilot])
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.arm()
        self.ap.vz = vz

    def disarm_fake(self, mode=None):
        if mode is not None:
            self.ap.mode = mode
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))

    def assert_override(self, expected):
        if expected:
            self.assertTrue(self.ap.wait_for(lambda: self.fc.pilot_override, TEXT_WAIT_S + 1.0))
        else:
            time.sleep(TEXT_WAIT_S + 0.3)
            self.assertFalse(self.fc.pilot_override)

    def setpoint_count(self):
        return len(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"))


class DisarmTest(OverrideCase):
    def test_unordered_disarm_outside_a_landing(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.disarm_fake()
            self.assert_override(True)
            with self.assertRaises(PilotOverride):
                self.fc.move(1, 0, 0)

    def test_unordered_disarm_stops_the_px4_setpoint_stream(self):
        self.flying(PX4)
        self.disarm_fake()
        self.assert_override(True)
        self.assertFalse(self.fc._setpoints.running)
        sent = self.setpoint_count()
        time.sleep(0.3)
        self.assertEqual(self.setpoint_count(), sent)

    def test_disarm_by_the_script(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.disarm()
            self.assert_override(False)

    def test_still_disarm_after_land(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.land()
            self.disarm_fake()
            self.assert_override(False)

    def test_descending_disarm_in_land(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.land()
            self.ap.vz = 1.0
            time.sleep(0.3)
            self.disarm_fake()
            self.assert_override(True)

    def test_descent_limit(self):
        # SITL: PX4 estimator drift on the ground up to 0.32 m/s; ArduCopter LAND_SPEED 0.5 m/s
        for vz, expected in ((0.35, False), (0.5, True)):
            with self.subTest(vz=vz):
                self.flying(ARDU)
                self.fc.land()
                self.ap.vz = vz
                time.sleep(0.3)
                self.disarm_fake()
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()

    def test_fall_after_the_disarmed_heartbeat(self):
        # an in-air disarm in RTL: the first fall sample can follow the disarmed heartbeat
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.rtl()
            time.sleep(0.3)
            self.disarm_fake()
            self.ap.vz = 5.0
            self.assert_override(True)

    def test_descent_before_the_disarm_counts_after_it(self):
        # samples after the disarm must not prune the window start
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.land()
            self.ap.vz = 1.0
            time.sleep(0.3)
            self.ap.vz = 0.0
            self.disarm_fake()
            self.assert_override(True)

    def test_mode_command_after_an_undecided_disarm(self):
        # the earlier disarm is decided before the command, not reported against it
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.land()
            self.ap.vz = 1.0
            time.sleep(0.3)
            self.disarm_fake()
            self.fc.set_mode(FlightMode.LOITER)
            self.assert_override(False)

    def test_no_speed_sample_in_the_window(self):
        for autopilot in self.each():
            self.flying(autopilot, vz=None)
            self.fc.land()
            time.sleep(0.7)
            self.disarm_fake()
            self.assert_override(True)

    def test_global_position_int_speed(self):
        for vz, expected in ((1.0, True), (0.0, False)):
            with self.subTest(vz=vz):
                self.flying(ARDU, vz=None)
                self.fc.land()
                time.sleep(0.7)
                for _ in range(5):
                    self.ap.send_altitude(2.0, vz=vz)
                    time.sleep(0.05)
                self.disarm_fake()
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()

    def test_rtl_disarm(self):
        for vz, expected in ((0.0, False), (2.0, True)):
            with self.subTest(vz=vz):
                self.flying(ARDU)
                self.fc.rtl()
                self.ap.vz = vz
                time.sleep(0.3)
                self.disarm_fake()
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()

    def test_px4_return_to_offboard_after_landing(self):
        self.flying(PX4)
        self.fc.land()
        self.disarm_fake(mode=EXTERNAL[PX4])
        self.assert_override(False)
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_disarm_across_a_link_gap(self):
        for land, expected in ((False, True), (True, False)):
            with self.subTest(land=land):
                self.flying(ARDU)
                if land:
                    self.fc.land()
                time.sleep(0.3)
                self.ap.heartbeats = False
                self.assertTrue(self.ap.wait_for(lambda: not self.fc.state.connected, 3.0))
                time.sleep(1.0)
                self.ap.armed = False
                self.ap.heartbeats = True
                self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()


class Px4DisarmTextTest(OverrideCase):
    def landing(self, vz):
        self.flying(PX4, vz=vz)
        self.fc.land()
        time.sleep(0.3)

    def test_disarmed_by_landing(self):
        self.landing(vz=1.0)
        self.ap.send_statustext("Disarmed by landing\t", 6)
        self.disarm_fake()
        self.assert_override(False)

    def test_disarmed_by_landing_after_the_disarmed_heartbeat(self):
        self.landing(vz=1.0)
        self.disarm_fake()
        self.ap.send_statustext("Disarmed by landing\t", 6)
        self.assert_override(False)

    def test_other_reason_in_a_landing(self):
        self.landing(vz=0.0)
        self.ap.send_statustext("Disarmed by RC switch\t", 6)
        self.disarm_fake()
        self.assert_override(True)

    def test_text_from_before_the_last_armed_heartbeat_is_ignored(self):
        self.landing(vz=1.0)
        self.ap.send_statustext("Disarmed by landing\t", 6)
        time.sleep(1.0)
        self.disarm_fake()
        self.assert_override(True)

    def test_no_text_falls_back_to_the_speed(self):
        for vz, expected in ((0.0, False), (1.0, True)):
            with self.subTest(vz=vz):
                self.landing(vz=vz)
                self.disarm_fake()
                self.assertFalse(self.fc.pilot_override)
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()

    def test_arm_waits_for_the_disarm_decision(self):
        with mock.patch.object(fc_module, "DISARM_TEXT_WAIT_S", 1.0):
            self.landing(vz=1.0)
            self.disarm_fake()
            with self.assertRaises(PilotOverride):
                self.fc.arm()


class MissionTest(OverrideCase):
    def mission(self, autopilot, items):
        self.flying(autopilot)
        self.ap.configure_precision()
        self.ap.global_position = (47.0, 19.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None))
        self.fc.upload_mission(items)
        self.fc.start_mission()

    def current(self, seq, state):
        self.ap.send_mission_current(seq, state)
        self.assertTrue(self.ap.wait_for(lambda: (self.fc._mission_seq, self.fc._mission_state) == (seq, state)))
        time.sleep(0.25)  # an armed heartbeat after it

    def test_mission_complete_then_loiter(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5)])
            self.ap.send_mission_current(1, MISSION_COMPLETE)
            self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_state == MISSION_COMPLETE))
            self.ap.mode = LOITER[autopilot]
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
            self.assert_override(False)
            self.ap.mode = OTHER[autopilot]
            self.assert_override(True)

    def test_loiter_without_mission_complete(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5)])
            self.ap.mode = LOITER[autopilot]
            self.assert_override(True)

    def test_disarm_at_a_land_item(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5), Land(1, 2)])
            land_seq = 3 if autopilot == ARDU else 2
            self.current(land_seq, MISSION_ACTIVE)
            # ArduCopter resets the mission at the disarm; MISSION_CURRENT can come before the disarmed heartbeat
            self.ap.heartbeats = False
            self.ap.send_mission_current(0, 1)
            self.assertTrue(self.ap.wait_for(lambda: self.fc._mission_seq == 0))
            self.ap.armed = False
            self.ap.heartbeats = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
            self.assert_override(False)

    def test_disarm_after_mission_complete(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5), Land(1, 2)])
            self.current(3 if autopilot == ARDU else 2, MISSION_COMPLETE)
            self.disarm_fake()
            self.assert_override(False)

    def test_disarm_after_a_mission_ending_with_a_waypoint(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5)])
            self.current(2 if autopilot == ARDU else 1, MISSION_COMPLETE)
            self.disarm_fake()
            self.assert_override(True)

    def test_px4_precision_switch_is_a_script_landing(self):
        # Land(precision=True): the facade switches PX4 to AUTO.PRECLAND; its landing disarm is no override
        for vz, expected in ((0.0, False), (1.0, True)):
            with self.subTest(vz=vz):
                self.mission(PX4, [Takeoff(5), Waypoint(47.001, 19.0, 5), Land(47.001, 19.0, precision=True)])
                self.current(2, MISSION_ACTIVE)
                self.ap.global_position = (47.001, 19.0)
                self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LAND))
                self.assert_override(False)
                self.ap.vz = vz
                time.sleep(0.3)
                self.disarm_fake()
                try:
                    self.assert_override(expected)
                finally:
                    self.fc.close()
                    self.ap.close()

    def test_disarm_at_a_waypoint(self):
        for autopilot in self.each():
            self.mission(autopilot, [Takeoff(5), Waypoint(1, 2, 5), Land(1, 2)])
            self.current(2 if autopilot == ARDU else 1, MISSION_ACTIVE)
            self.disarm_fake()
            self.assert_override(True)


class FlightTerminationTest(OverrideCase):
    def test_flight_termination_in_external(self):
        self.flying(PX4)
        self.ap.system_status = mavlink.MAV_STATE_FLIGHT_TERMINATION
        self.assert_override(True)
        self.assertFalse(self.fc._setpoints.running)
        self.assertTrue(self.ap.armed)

    def test_flight_termination_in_land(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.fc.land()
            self.ap.system_status = mavlink.MAV_STATE_FLIGHT_TERMINATION
            self.assert_override(True)


class DisarmedModeTest(OverrideCase):
    def test_mode_change_while_disarmed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER[autopilot])
            self.give_pose()
            self.fc.set_mode(FlightMode.EXTERNAL)
            self.ap.mode = OTHER[autopilot]
            self.assert_override(False)
            self.ap.armed = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
            self.assert_override(False)
            self.ap.mode = LOITER[autopilot]
            self.assert_override(True)


class PendingModeTest(OverrideCase):
    def pending(self, autopilot, mode):
        """set_mode(mode) in a thread; the fake acknowledges and does not switch."""
        self.ap.apply_modes = False
        result = {}

        def run():
            try:
                self.fc.set_mode(mode)
                result["ok"] = True
            except FcError as exc:
                result["error"] = exc
        t = threading.Thread(target=run)
        t.start()
        self.assertTrue(self.ap.wait_for(lambda: self.fc._pending == mode and self.fc._pending_acked))
        return t, result

    def test_pilot_mode_during_a_pending_command(self):
        for autopilot in self.each():
            self.flying(autopilot)
            t, result = self.pending(autopilot, FlightMode.LOITER)
            self.ap.mode = OTHER[autopilot]
            t.join(5)
            self.assertIsInstance(result.get("error"), PilotOverride)
            self.assertTrue(self.fc.pilot_override)
            self.assertIsNone(self.fc._pending)

    def test_unordered_disarm_during_a_pending_command(self):
        for autopilot in self.each():
            self.flying(autopilot)
            t, result = self.pending(autopilot, FlightMode.LOITER)
            self.ap.armed = False
            t.join(5)
            self.assertIsInstance(result.get("error"), PilotOverride)
            self.assertTrue(self.fc.pilot_override)

    def test_override_is_cleared_at_the_confirmation(self):
        self.flying(ARDU)
        self.ap.mode = LOITER[ARDU]
        self.assert_override(True)
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(cm.exception.reason, FcReason.MODE_NOT_CONFIRMED)
        self.assertTrue(self.fc.pilot_override)
        self.ap.apply_modes = True
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertFalse(self.fc.pilot_override)


class ArmTest(OverrideCase):
    def test_arm_refused_while_overridden(self):
        for autopilot in self.each():
            self.flying(autopilot)
            self.disarm_fake()
            self.assert_override(True)
            sent = len(self.ap.messages("COMMAND_LONG"))
            with self.assertRaises(PilotOverride):
                self.fc.arm()
            self.assertEqual(len(self.ap.messages("COMMAND_LONG")), sent)
            self.fc.set_mode(FlightMode.EXTERNAL)
            self.fc.arm()
            self.assertTrue(self.fc.state.armed)
            self.assertFalse(self.fc.pilot_override)


if __name__ == "__main__":
    unittest.main()
