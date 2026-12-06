"""Command preconditions and confirmations, same on ArduPilot and PX4."""

import time
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module

from .fake_autopilot import FcCase

AUTOPILOTS = (mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4)
EXTERNAL_MODE = {mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA: 4, mavlink.MAV_AUTOPILOT_PX4: 6 << 16}
LOITER_MODE = {mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA: 5, mavlink.MAV_AUTOPILOT_PX4: 4 << 16 | 3 << 24}


class CommandRulesTest(FcCase):
    def each(self):
        for autopilot in AUTOPILOTS:
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def reason(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception

    def arm_fake(self):
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))

    def test_arm_waits_for_the_heartbeat(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot)
            self.ap.arm_delay_s = 0.3
            started = time.monotonic()
            self.fc.arm()
            self.assertIs(self.fc.state.armed, True)
            self.assertLess(time.monotonic() - started, 0.3 + 0.25)
            self.ap.arm_delay_s = 0.3
            self.fc.disarm()
            self.assertIs(self.fc.state.armed, False)

    def test_arm_not_confirmed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot)
            self.ap.apply_arm = False
            with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
                err = self.reason(self.fc.arm)
            self.assertEqual(err.reason, FcReason.TIMEOUT)

    def test_takeoff_needs_armed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
            err = self.reason(lambda: self.fc.takeoff(3))
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "not armed"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_takeoff_in_the_air_refused(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
            self.arm_fake()
            self.ap.send_extended_sys_state(2)
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False))
            err = self.reason(lambda: self.fc.takeoff(3))
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "already in the air"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_takeoff_with_unknown_landed_state(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
            self.arm_fake()
            self.assertIsNone(self.fc.state.landed)
            if autopilot == mavlink.MAV_AUTOPILOT_PX4:
                self.ap.home = (0.0, 0.0, 0.0)
                self.give_pose()
                self.fc.takeoff(3)
                self.assertTrue(self.ap.wait_for(
                    lambda: [m.z for m in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")][-1:] == [-3.0]))
            else:
                self.fc.takeoff(3)
                self.assertEqual([c for c, _ in self.commands()], [mavlink.MAV_CMD_NAV_TAKEOFF])

    def test_start_mission_needs_armed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot)
            err = self.reason(self.fc.start_mission)
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "not armed"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_rtl_needs_armed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            err = self.reason(self.fc.rtl)
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "not armed"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
            self.assertEqual(self.ap.messages("PARAM_REQUEST_READ"), [])

    def test_land_needs_armed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            err = self.reason(self.fc.land)
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "not armed"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_takeoff_after_an_idle_wait_on_px4(self):
        # F1: PX4 armed in OFFBOARD on the ground with the setpoint at its position detected a takeoff
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4, mode=LOITER_MODE[mavlink.MAV_AUTOPILOT_PX4])
        self.ap.home = (0.0, 0.0, 0.0)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.arm()
        self.ap.send_extended_sys_state(1)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is True))
        sp = self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")[-1]
        self.assertEqual(sp.z, fc_module.GROUND_SETPOINT_BELOW_M)
        self.fc.takeoff(3)
        self.assertTrue(self.ap.wait_for(
            lambda: [m.z for m in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")][-1:] == [-3.0]))

    def test_external_needs_pose(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            err = self.reason(lambda: self.fc.set_mode(FlightMode.EXTERNAL))
            self.assertEqual(err.reason, FcReason.NO_TELEMETRY)
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
