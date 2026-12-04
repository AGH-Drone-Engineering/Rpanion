"""Modes, pilot_override and motion setpoints."""

import math
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone.backends import ArduPilotBackend
from rpanion_drone import PilotOverride, FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module
from rpanion_drone.fc import TYPE_MASK_POSITION_YAW

from .fake_autopilot import DROP, FcCase

GUIDED, AUTO, LOITER, RTL, LAND = 4, 3, 5, 6, 9


class ModeTest(FcCase):
    def test_set_mode_command_and_confirmation(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        cmd = self.ap.messages("COMMAND_LONG")[-1]
        self.assertEqual((cmd.command, cmd.param1, cmd.param2),
                         (mavlink.MAV_CMD_DO_SET_MODE, mavlink.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, GUIDED))
        # returns after the heartbeat shows the mode
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_set_mode_needs_a_flight_mode(self):
        self.start()
        with self.assertRaises(TypeError):
            self.fc.set_mode(4)

    def test_land_rtl_start_mission(self):
        self.start()
        self.fc.arm()
        self.fc.land()
        self.assertEqual(self.fc.state.mode, FlightMode.LAND)
        self.fc.rtl()
        self.assertEqual(self.fc.state.mode, FlightMode.RTL)
        self.fc.start_mission()
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        cmd = self.ap.messages("COMMAND_LONG")[-1]
        self.assertEqual((cmd.command, cmd.param1, cmd.param2), (mavlink.MAV_CMD_MISSION_START, 0, 0))
        self.assertFalse(self.fc.pilot_override)

    def test_mode_accepted_but_never_reported(self):
        self.start()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            with self.assertRaisesRegex(FcError, "not reported"):
                self.fc.set_mode(FlightMode.LOITER)

    def test_unreported_mode_change_does_not_suspend_loss_detection(self):
        self.start(mode=LOITER)
        self.ap.armed = True
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            with self.assertRaisesRegex(FcError, "not reported"):
                self.fc.set_mode(FlightMode.LOITER)
        self.assertIsNone(self.fc._pending)
        self.ap.mode = LAND
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pilot_override))

    def test_arm_disarm(self):
        self.start()
        self.fc.arm()
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc.disarm()
        self.assertTrue(self.ap.wait_for(lambda: not self.fc.state.armed))
        self.assertEqual([m.param1 for m in self.ap.messages("COMMAND_LONG")], [1, 0])


class PilotOverrideTest(FcCase):
    def start(self, **kw):
        # mode changes by someone else count only while armed
        fc = super().start(**kw)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: fc.state.armed))
        return fc

    def other_change(self, mode):
        self.ap.mode = mode
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == ArduPilotBackend().decode_mode(mode)))

    def test_own_mode_change_is_not_a_loss(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.set_mode(FlightMode.LOITER)
        self.assertFalse(self.ap.wait_for(lambda: self.fc.pilot_override, 0.3))

    def test_late_heartbeat_with_the_old_mode_is_not_a_loss(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.ap.stale_heartbeats = 3
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertFalse(self.ap.wait_for(lambda: self.fc.pilot_override, 0.3))
        self.fc.move(1, 0, 0)

    def test_change_by_someone_else_stops_motion_only(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.move(1, 0, 0)
        self.other_change(LOITER)
        self.assertTrue(self.fc.pilot_override)
        self.other_change(GUIDED)
        sent = len(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"))
        for call in (lambda: self.fc.move(1, 0, 0), lambda: self.fc.goto_local(1, 1, -1, 0.0),
                     lambda: self.fc.takeoff(3)):
            with self.assertRaises(PilotOverride):
                call()
        self.assertEqual(len(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")), sent)
        with self.assertRaises(PilotOverride):
            self.fc.arm()
        self.fc.land()
        self.assertFalse(self.fc.pilot_override)

    def test_own_mode_change_clears_the_loss(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.other_change(LOITER)
        self.assertTrue(self.fc.pilot_override)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertFalse(self.fc.pilot_override)
        self.fc.move(1, 0, 0)

    def test_rtl_clears_the_loss(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.other_change(LOITER)
        self.fc.rtl()
        self.assertFalse(self.fc.pilot_override)

    def test_refused_mode_change_keeps_the_previous_expectation(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [mavlink.MAV_RESULT_DENIED]
        with self.assertRaises(FcError):
            self.fc.set_mode(FlightMode.LOITER)
        self.assertFalse(self.fc.pilot_override)
        self.other_change(LOITER)
        self.assertTrue(self.fc.pilot_override)

    def test_unanswered_mode_change_raises(self):
        self.start(mode=LOITER)
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [DROP] * 4
        with self.assertRaises(FcError):
            self.fc.set_mode(FlightMode.EXTERNAL)

    def test_external_mode_set_elsewhere_is_adopted_on_the_first_motion_command(self):
        self.start(mode=GUIDED)
        self.fc.move(1, 0, 0)
        self.other_change(LOITER)
        self.assertTrue(self.fc.pilot_override)


class MotionTest(FcCase):
    def start(self, **kw):
        fc = super().start(**kw)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: fc.state.armed))
        return fc

    def setpoints(self):
        self.assertTrue(self.ap.wait_for(lambda: self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")))
        return self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")

    def test_motion_needs_external(self):
        self.start(mode=LOITER)
        for call in (lambda: self.fc.move(1, 0, 0), lambda: self.fc.goto_local(1, 1, -1, 0.0),
                     lambda: self.fc.takeoff(3)):
            with self.assertRaisesRegex(FcError, "EXTERNAL is required"):
                call()
        self.assertEqual(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"), [])
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_move_is_a_body_offset_with_z_down(self):
        self.start(sysid=3)
        self.fc.move(1.5, -2.0, 3.0)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.target_system, sp.target_component), (3, 1))
        self.assertEqual(sp.coordinate_frame, mavlink.MAV_FRAME_BODY_OFFSET_NED)
        self.assertEqual((sp.x, sp.y, sp.z), (1.5, -2.0, -3.0))
        self.assertEqual(sp.yaw, 0.0)
        self.assertEqual(sp.type_mask, TYPE_MASK_POSITION_YAW)

    def test_type_mask_uses_position_and_yaw_only(self):
        m = mavlink
        used = (m.POSITION_TARGET_TYPEMASK_X_IGNORE | m.POSITION_TARGET_TYPEMASK_Y_IGNORE
                | m.POSITION_TARGET_TYPEMASK_Z_IGNORE | m.POSITION_TARGET_TYPEMASK_YAW_IGNORE)
        ignored = (m.POSITION_TARGET_TYPEMASK_VX_IGNORE | m.POSITION_TARGET_TYPEMASK_VY_IGNORE
                   | m.POSITION_TARGET_TYPEMASK_VZ_IGNORE | m.POSITION_TARGET_TYPEMASK_AX_IGNORE
                   | m.POSITION_TARGET_TYPEMASK_AY_IGNORE | m.POSITION_TARGET_TYPEMASK_AZ_IGNORE
                   | m.POSITION_TARGET_TYPEMASK_YAW_RATE_IGNORE)
        self.assertEqual(TYPE_MASK_POSITION_YAW & used, 0)
        self.assertEqual(TYPE_MASK_POSITION_YAW, ignored)

    def test_move_yaw_is_relative(self):
        self.start()
        self.fc.move(yaw=0.5)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.x, sp.y, sp.z), (0.0, 0.0, 0.0))
        self.assertAlmostEqual(sp.yaw, 0.5, places=6)

    def test_move_axes_default_to_zero(self):
        self.start()
        self.fc.move(up=2)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.x, sp.y, sp.z), (0.0, 0.0, -2.0))
        self.assertEqual(sp.yaw, 0.0)

    def test_goto_local(self):
        self.start()
        self.fc.goto_local(10.0, -5.0, -20.0, yaw=math.pi / 2)
        sp = self.setpoints()[-1]
        self.assertEqual(sp.coordinate_frame, mavlink.MAV_FRAME_LOCAL_NED)
        self.assertEqual((sp.x, sp.y, sp.z), (10.0, -5.0, -20.0))
        self.assertAlmostEqual(sp.yaw, math.pi / 2, places=6)
        self.assertEqual(sp.type_mask, TYPE_MASK_POSITION_YAW)

    def test_goto_local_without_yaw_keeps_the_heading(self):
        self.start()
        self.ap.send_attitude(0.0, 0.0, 0.7)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._attitudes.last() is not None))
        self.fc.goto_local(1, 2, -3)
        self.assertAlmostEqual(self.setpoints()[-1].yaw, 0.7, places=6)

    def test_goto_local_without_yaw_and_attitude(self):
        self.start()
        with self.assertRaisesRegex(FcError, "pass yaw"):
            self.fc.goto_local(1, 2, -3)

    def test_takeoff(self):
        self.start()
        self.fc.arm()
        self.fc.takeoff(12.5)
        cmd = self.ap.messages("COMMAND_LONG")[-1]
        self.assertEqual((cmd.command, cmd.param7), (mavlink.MAV_CMD_NAV_TAKEOFF, 12.5))

    def test_takeoff_refused_by_the_autopilot(self):
        self.start()
        self.fc.arm()
        self.ap.results[mavlink.MAV_CMD_NAV_TAKEOFF] = [mavlink.MAV_RESULT_FAILED]
        with self.assertRaisesRegex(FcError, "FAILED"):
            self.fc.takeoff(5)


ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
START_MODE = {ARDU: LOITER, PX4: 3 << 16}  # LOITER, POSCTL
ON_GROUND, IN_AIR = mavlink.MAV_LANDED_STATE_ON_GROUND, mavlink.MAV_LANDED_STATE_IN_AIR


class GroundMotionTest(FcCase):
    """goto_local and move need an armed vehicle in the air on both autopilots."""

    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def external(self, autopilot, armed, landed_state=None):
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.position = (1.0, 2.0, -3.0)
        self.ap.landed_state = landed_state
        self.ap.armed = armed
        landed = {None: None, ON_GROUND: True, IN_AIR: False}[landed_state]
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is armed and self.fc.state.landed is landed
                                         and self.fc.pose is not None))
        self.fc.set_mode(FlightMode.EXTERNAL)

    def setpoints(self):
        return [(sp.x, sp.y, sp.z) for sp in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")]

    def assert_rejected(self, detail):
        for call in (lambda: self.fc.goto_local(5.0, 5.0, -10.0, 0.0), lambda: self.fc.goto_local(5.0, 5.0, -10.0),
                     lambda: self.fc.move(forward=2.0), lambda: self.fc.move(up=3.0)):
            with self.assertRaises(FcError) as cm:
                call()
            self.assertEqual((cm.exception.reason, cm.exception.detail), (FcReason.REJECTED, detail))

    def assert_ground_target(self, autopilot, since=0):
        """ArduPilot: no setpoint; PX4: the setpoints from `since` are below the vehicle."""
        if autopilot == ARDU:
            self.assertEqual(self.setpoints(), [])
            return
        ground = (1.0, 2.0, -3.0 + fc_module.GROUND_SETPOINT_BELOW_M)
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))
        self.assertEqual(set(self.setpoints()[since:]), {ground})

    def test_motion_rejected_while_disarmed(self):
        for autopilot in self.each():
            self.external(autopilot, armed=False)
            self.assert_rejected("not armed, call arm() and takeoff() first")
            self.assert_ground_target(autopilot)
            # PX4 climbs towards a target above the vehicle as soon as it is armed
            self.fc.arm()
            self.assert_ground_target(autopilot)

    def test_motion_rejected_on_the_ground(self):
        for autopilot in self.each():
            self.external(autopilot, armed=True, landed_state=ON_GROUND)
            self.assert_rejected("on the ground, call takeoff() first")
            self.assert_ground_target(autopilot)
            self.ap.landed_state = IN_AIR
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False))
            self.fc.goto_local(5.0, 5.0, -10.0, 0.0)
            self.assertTrue(self.ap.wait_for(lambda: self.setpoints()[-1:] == [(5.0, 5.0, -10.0)]))

    def test_motion_with_the_landed_state_unknown(self):
        # ArduCopter without EXTENDED_SYS_STATE
        for autopilot in self.each():
            self.external(autopilot, armed=True)
            self.fc.move(forward=2.0)
            self.assertTrue(self.ap.wait_for(lambda: self.setpoints()[-1:] == [
                (2.0, 0.0, 0.0) if autopilot == ARDU else (3.0, 2.0, -3.0)]))

    def test_px4_disarm_in_external_replaces_the_target(self):
        self.external(PX4, armed=True, landed_state=IN_AIR)
        self.fc.goto_local(5.0, 5.0, -10.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.setpoints()[-1:] == [(5.0, 5.0, -10.0)]))
        self.fc.disarm()
        sent = len(self.setpoints())
        self.assertFalse(self.fc.pilot_override)
        self.assert_ground_target(PX4, since=sent)
        self.fc.arm()
        self.assert_ground_target(PX4, since=sent)


if __name__ == "__main__":
    unittest.main()
