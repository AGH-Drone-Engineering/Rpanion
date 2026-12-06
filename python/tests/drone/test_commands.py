"""Command preconditions and confirmations, same on ArduPilot and PX4."""

import time

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode, Takeoff, Waypoint
from rpanion_drone import fc as fc_module

from .fake_autopilot import DROP, FcCase

AUTOPILOTS = (mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4)
EXTERNAL_MODE = {mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA: 4, mavlink.MAV_AUTOPILOT_PX4: 6 << 16}
LOITER_MODE = {mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA: 5, mavlink.MAV_AUTOPILOT_PX4: 4 << 16 | 3 << 24}
ARM = mavlink.MAV_CMD_COMPONENT_ARM_DISARM
TAKEOFF = mavlink.MAV_CMD_NAV_TAKEOFF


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

    def ground_external(self, autopilot):
        """EXTERNAL set disarmed on the ground, at (0, 0, -2) with yaw 0.3."""
        self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
        self.ap.attitude = (0.0, 0.0, 0.3)
        self.ap.position = (0.0, 0.0, -2.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None))
        self.fc.set_mode(FlightMode.EXTERNAL)

    def sent_commands(self, *commands):
        return [m for m in self.ap.messages("COMMAND_LONG") if m.command in commands]

    def test_takeoff_needs_external(self):
        self.start(mode=LOITER_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA])
        self.give_pose()
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "call set_mode(EXTERNAL) first"))
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_takeoff_in_external_set_elsewhere_refused(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=EXTERNAL_MODE[autopilot])
            self.give_pose()
            err = self.reason(lambda: self.fc.takeoff(5))
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "call set_mode(EXTERNAL) first"))
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_takeoff_altitude_above_zero(self):
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        for alt in (0.0, -1.0, float("nan")):
            with self.assertRaises(ValueError):
                self.fc.takeoff(alt)
        self.assertEqual(self.sent_commands(ARM, TAKEOFF), [])

    def test_takeoff_ardupilot_order(self):
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        before = len(self.ap.messages("COMMAND_LONG"))
        self.fc.takeoff(5)
        sent = self.ap.messages("COMMAND_LONG")[before:]
        self.assertEqual([m.command for m in sent],
                         [ARM, TAKEOFF, mavlink.MAV_CMD_REQUEST_MESSAGE])
        self.assertEqual((sent[0].param1, sent[1].param7, sent[2].param1), (1, 5, 242))
        kind, target = self.fc._op
        self.assertEqual((kind, target.down), ("point", -7.0))
        self.assertAlmostEqual(target.yaw, 0.3, places=5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose.down == -7.0))

    def test_takeoff_refused_disarms(self):
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        self.ap.results[TAKEOFF] = [mavlink.MAV_RESULT_DENIED]
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual(err.reason, FcReason.REJECTED)
        self.assertEqual([(m.command, m.param1) for m in self.sent_commands(ARM, TAKEOFF)],
                         [(ARM, 1), (TAKEOFF, 0), (ARM, 0)])
        self.assertIs(self.fc.state.armed, False)

    def test_takeoff_mode_changed_with_arm_sends_no_takeoff(self):
        loiter = LOITER_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA]
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        self.ap.apply_arm = False
        original = self.ap._accept

        def accept(m):
            original(m)
            if m.command == ARM and m.param1 == 1:
                self.ap.heartbeats = False
                self.ap.armed = True
                self.ap.mode = loiter
                self.ap.heartbeat()
                self.ap.heartbeats = True
        self.ap._accept = accept
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual(err.reason, FcReason.WRONG_STATE)
        self.assertEqual(self.sent_commands(TAKEOFF), [])
        self.assertEqual([m.param1 for m in self.sent_commands(ARM)][:2], [1, 0])
        self.assertEqual(self.ap.mode, loiter)

    def test_takeoff_not_resent_after_mode_change(self):
        loiter = LOITER_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA]
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        self.ap.results[TAKEOFF] = [DROP]
        original = self.ap._on_command_long

        def on_command(m):
            original(m)
            if m.command == TAKEOFF:
                self.ap.set_mode_now(loiter)
        self.ap._on_command_long = on_command
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual(err.reason, FcReason.WRONG_STATE)
        self.assertEqual(len(self.sent_commands(TAKEOFF)), 1)

    def test_takeoff_without_pose_sends_nothing(self):
        self.start(mode=LOITER_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA])
        self.fc.set_mode(FlightMode.EXTERNAL)
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual(err.reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.sent_commands(ARM, TAKEOFF), [])

    def test_takeoff_when_armed_refused(self):
        for autopilot in self.each():
            self.ground_external(autopilot)
            self.arm_fake()
            err = self.reason(lambda: self.fc.takeoff(5))
            self.assertEqual(err.reason, FcReason.WRONG_STATE)
            self.assertEqual(self.sent_commands(ARM, TAKEOFF), [])

    def test_takeoff_in_the_air_refused(self):
        for autopilot in self.each():
            self.ground_external(autopilot)
            self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False))
            err = self.reason(lambda: self.fc.takeoff(5))
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "already in the air"))
            self.assertEqual(self.sent_commands(ARM, TAKEOFF), [])

    def test_takeoff_with_unknown_landed_state(self):
        for autopilot in self.each():
            self.ground_external(autopilot)
            self.assertIsNone(self.fc.state.landed)
            self.fc.takeoff(3)
            self.assertIs(self.fc.state.armed, True)
            self.assertTrue(self.ap.wait_for(lambda: self.fc.pose.down == -5.0))

    def test_takeoff_needs_set_mode_after_disarm_ardupilot(self):
        self.ground_external(mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA)
        self.fc.takeoff(5)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose.down == -7.0))
        self.ap.position = (0.0, 0.0, -2.0)
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        arms = len(self.sent_commands(ARM))
        err = self.reason(lambda: self.fc.takeoff(5))
        self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "call set_mode(EXTERNAL) first"))
        self.assertEqual(len(self.sent_commands(ARM)), arms)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.takeoff(5)
        self.assertIs(self.fc.state.armed, True)

    def test_start_mission_needs_armed(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot)
            err = self.reason(self.fc.start_mission)
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE, "call takeoff() first"))
            self.assertEqual(self.sent_commands(mavlink.MAV_CMD_MISSION_START), [])

    def test_start_mission_in_the_air_with_takeoff_item(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            self.ap.global_position = (47.0, 19.0)
            self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
            self.arm_fake()
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False and self.fc.gps is not None))
            self.fc.upload_mission([Takeoff(5), Waypoint(1, 1, 5)])
            err = self.reason(self.fc.start_mission)
            self.assertEqual((err.reason, err.detail), (FcReason.WRONG_STATE,
                             "mission starts with Takeoff, start it with a Waypoint after takeoff()"))
            self.assertEqual(self.sent_commands(mavlink.MAV_CMD_MISSION_START), [])
            self.fc.upload_mission([Waypoint(1, 1, 5)])
            self.fc.start_mission()
            self.assertEqual(self.fc.state.mode, FlightMode.AUTO)

    def test_start_mission_on_the_ground_with_takeoff_item(self):
        self.start(mode=LOITER_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA])
        self.ap.global_position = (47.0, 19.0)
        self.ap.landed_state = mavlink.MAV_LANDED_STATE_ON_GROUND
        self.arm_fake()
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is True and self.fc.gps is not None))
        self.fc.upload_mission([Takeoff(5), Waypoint(1, 1, 5)])
        self.fc.start_mission()
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)

    def test_set_mode_external_needs_pose_on_px4(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4, mode=LOITER_MODE[mavlink.MAV_AUTOPILOT_PX4])
        err = self.reason(lambda: self.fc.set_mode(FlightMode.EXTERNAL))
        self.assertEqual(err.reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_set_mode_external_in_the_air_needs_pose(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            self.arm_fake()
            err = self.reason(lambda: self.fc.set_mode(FlightMode.EXTERNAL))
            self.assertEqual(err.reason, FcReason.NO_TELEMETRY)
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_set_mode_external_in_the_air_ends_the_operation(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot])
            self.ap.attitude = (0.0, 0.0, 0.3)
            self.ap.position = (1.0, 2.0, -3.0)
            self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
            self.arm_fake()
            self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None and self.fc.state.landed is False))
            self.fc.set_mode(FlightMode.EXTERNAL)
            self.assertIsNone(self.fc._op)
            if autopilot == mavlink.MAV_AUTOPILOT_PX4:
                self.assertEqual(self.ap.last_setpoint, (1.0, 2.0, -3.0))

    def test_land_fails_when_disarmed_before_the_mode(self):
        self.start(mode=EXTERNAL_MODE[mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA])
        self.arm_fake()
        self.ap.apply_modes = False
        self.ap.after(0.2, setattr, self.ap, "armed", False)
        started = time.monotonic()
        err = self.reason(self.fc.land)
        self.assertEqual(err.reason, FcReason.WRONG_STATE)
        self.assertIn("disarmed", str(err))
        self.assertLess(time.monotonic() - started, fc_module.MODE_CONFIRM_TIMEOUT_S)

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
