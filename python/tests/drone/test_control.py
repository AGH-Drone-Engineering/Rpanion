"""Modes and motion setpoints."""

import math
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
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
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc.land()
        self.assertEqual(self.fc.state.mode, FlightMode.LAND)
        self.fc.rtl()
        self.assertEqual(self.fc.state.mode, FlightMode.RTL)
        self.fc.start_mission()
        self.assertEqual(self.fc.state.mode, FlightMode.AUTO)
        cmd = self.ap.messages("COMMAND_LONG")[-1]
        self.assertEqual((cmd.command, cmd.param1, cmd.param2), (mavlink.MAV_CMD_MISSION_START, 0, 0))

    def test_mode_not_shown_is_a_timeout(self):
        self.start()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(FlightMode.LOITER)
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)

    def test_resend_stops_after_a_pilot_mode_change(self):
        self.start()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [DROP]
        self.ap.after(0.1, self.ap.set_mode_now, 2)
        with self.assertRaises(FcError) as cm:
            self.fc.set_mode(FlightMode.LOITER)
        self.assertEqual(cm.exception.reason, FcReason.WRONG_STATE)
        self.assertEqual([c for c, _ in self.commands()], [mavlink.MAV_CMD_DO_SET_MODE])

    def test_third_mode_during_confirmation(self):
        self.start()
        self.ap.apply_modes = False
        self.ap.mode_after_ack = (0.05, 2)
        started = time.monotonic()
        with self.assertRaises(FcError) as cm:
            self.fc.set_mode(FlightMode.LOITER)
        self.assertEqual(cm.exception.reason, FcReason.WRONG_STATE)
        self.assertLess(time.monotonic() - started, fc_module.MODE_CONFIRM_TIMEOUT_S)

    def test_unanswered_mode_change_raises(self):
        self.start(mode=LOITER)
        self.give_pose()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [DROP] * 4
        with self.assertRaises(FcError) as cm:
            self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)

    def test_pilot_mode_change_is_not_an_error(self):
        self.start(mode=LOITER)
        self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.set_mode_now(LOITER)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        with self.assertRaises(FcError) as cm:
            self.fc.goto_from_home(0, 0, 5)
        self.assertEqual(cm.exception.reason, FcReason.WRONG_STATE)

    def test_disarm(self):
        self.start()
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc.disarm()
        self.assertIs(self.fc.state.armed, False)
        self.assertEqual([m.param1 for m in self.ap.messages("COMMAND_LONG")], [0])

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
        for call in (lambda: self.fc.move(1, 0, 0), lambda: self.fc.goto_from_home(1, 1, 1, 0.0)):
            with self.assertRaisesRegex(FcError, "EXTERNAL is required"):
                call()
        self.assertEqual(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"), [])
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_move_is_computed_from_the_pose_on_ardupilot(self):
        self.start(sysid=3)
        self.ap.attitude = (0.0, 0.0, math.pi / 2)
        self.ap.position = (1.0, 2.0, -3.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None))
        self.fc.move(forward=2)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.target_system, sp.target_component), (3, 1))
        self.assertEqual(sp.coordinate_frame, mavlink.MAV_FRAME_LOCAL_NED)
        self.assertAlmostEqual(sp.x, 1.0, places=5)
        self.assertAlmostEqual(sp.y, 4.0, places=5)
        self.assertAlmostEqual(sp.z, -3.0, places=5)
        self.assertAlmostEqual(sp.yaw, math.pi / 2, places=5)
        self.assertEqual(sp.type_mask, TYPE_MASK_POSITION_YAW)

    def test_goto_converts_to_local(self):
        self.start()
        self.ap.position = (10.0, 20.0, -5.0)
        self.ap.global_position = (47.0, 8.0)
        self.ap.home = (0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None and self.fc.gps is not None))
        self.fc.goto(47.0 + 1e-5, 8.0, 7)
        sp = self.setpoints()[-1]
        self.assertEqual(sp.coordinate_frame, mavlink.MAV_FRAME_LOCAL_NED)
        self.assertAlmostEqual(sp.x, 11.113, delta=0.01)
        self.assertAlmostEqual(sp.y, 20.0, delta=0.01)
        self.assertAlmostEqual(sp.z, -7.0, delta=0.01)

    def test_goto_with_stale_gps(self):
        self.start()
        self.ap.position = (10.0, 20.0, -5.0)
        self.ap.home = (0.0, 0.0, 0.0)
        self.ap.send_global(47.0, 8.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None and self.fc.gps is not None))
        time.sleep(1.5)
        with self.assertRaises(FcError) as cm:
            self.fc.goto(47.0, 8.0, 7)
        self.assertEqual(cm.exception.reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.ap.messages("SET_POSITION_TARGET_LOCAL_NED"), [])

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
        self.give_pose()
        self.fc.move(yaw=0.5)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.x, sp.y, sp.z), (0.0, 0.0, 0.0))
        self.assertAlmostEqual(sp.yaw, 0.5, places=6)

    def test_move_axes_default_to_zero(self):
        self.start()
        self.give_pose()
        self.fc.move(up=2)
        sp = self.setpoints()[-1]
        self.assertEqual((sp.x, sp.y, sp.z), (0.0, 0.0, -2.0))
        self.assertEqual(sp.yaw, 0.0)

    def test_local_target(self):
        self.start()
        self.fc._goto_local(10.0, -5.0, -20.0, yaw=math.pi / 2)
        sp = self.setpoints()[-1]
        self.assertEqual(sp.coordinate_frame, mavlink.MAV_FRAME_LOCAL_NED)
        self.assertEqual((sp.x, sp.y, sp.z), (10.0, -5.0, -20.0))
        self.assertAlmostEqual(sp.yaw, math.pi / 2, places=6)
        self.assertEqual(sp.type_mask, TYPE_MASK_POSITION_YAW)

    def test_local_target_without_yaw_keeps_the_heading(self):
        self.start()
        self.ap.send_attitude(0.0, 0.0, 0.7)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._attitudes.last() is not None))
        self.fc._goto_local(1, 2, -3)
        self.assertAlmostEqual(self.setpoints()[-1].yaw, 0.7, places=6)

    def test_local_target_without_yaw_and_attitude(self):
        self.start()
        with self.assertRaisesRegex(FcError, "pass yaw"):
            self.fc._goto_local(1, 2, -3)


ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
START_MODE = {ARDU: LOITER, PX4: 3 << 16}  # LOITER, POSCTL
ON_GROUND, IN_AIR = mavlink.MAV_LANDED_STATE_ON_GROUND, mavlink.MAV_LANDED_STATE_IN_AIR


class GroundMotionTest(FcCase):
    """goto_from_home and move need an armed vehicle in the air on both autopilots."""

    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def external(self, autopilot, armed, landed_state=None):
        """EXTERNAL set disarmed on the ground, then the given arm and landed state."""
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.position = (1.0, 2.0, -3.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pose is not None))
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.landed_state = landed_state
        self.ap.armed = armed
        landed = {None: None, ON_GROUND: True, IN_AIR: False}[landed_state]
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is armed and self.fc.state.landed is landed))

    def setpoints(self):
        return [(sp.x, sp.y, sp.z) for sp in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")]

    def assert_rejected(self, detail):
        for call in (lambda: self.fc.goto_from_home(5.0, 5.0, 10.0, 0.0),
                     lambda: self.fc.goto_from_home(5.0, 5.0, 10.0),
                     lambda: self.fc.move(forward=2.0), lambda: self.fc.move(up=3.0)):
            with self.assertRaises(FcError) as cm:
                call()
            self.assertEqual((cm.exception.reason, cm.exception.detail), (FcReason.WRONG_STATE, detail))

    def assert_target_unchanged(self, autopilot):
        """ArduPilot: no setpoint; PX4: the stream keeps the position from set_mode."""
        if autopilot == ARDU:
            self.assertEqual(self.setpoints(), [])
            return
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))
        self.assertEqual(set(self.setpoints()), {(1.0, 2.0, -3.0)})

    def test_motion_rejected_while_disarmed(self):
        for autopilot in self.each():
            self.external(autopilot, armed=False)
            self.assert_rejected("not armed, call takeoff() first")
            self.assert_target_unchanged(autopilot)

    def test_motion_rejected_on_the_ground(self):
        for autopilot in self.each():
            self.external(autopilot, armed=True, landed_state=ON_GROUND)
            self.assert_rejected("on the ground, call takeoff() first")
            self.assert_target_unchanged(autopilot)
            self.ap.landed_state = IN_AIR
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed is False))
            self.fc._goto_local(5.0, 5.0, -10.0, 0.0)
            self.assertTrue(self.ap.wait_for(lambda: self.setpoints()[-1:] == [(5.0, 5.0, -10.0)]))

    def test_set_mode_external_armed_on_the_ground_refused(self):
        for autopilot in self.each():
            self.start(autopilot=autopilot, mode=START_MODE[autopilot])
            self.ap.position = (1.0, 2.0, 0.0)
            self.ap.landed_state = ON_GROUND
            self.ap.armed = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is True
                                             and self.fc.pose is not None))
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(FlightMode.EXTERNAL)
            self.assertEqual((cm.exception.reason, cm.exception.detail), (FcReason.WRONG_STATE, "armed on the ground"))
            time.sleep(0.2)
            self.assertEqual(self.setpoints(), [])
            self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
            self.assertEqual(self.ap.messages("PARAM_REQUEST_READ"), [])

    def test_motion_with_the_landed_state_unknown(self):
        # ArduCopter without EXTENDED_SYS_STATE
        for autopilot in self.each():
            self.external(autopilot, armed=True)
            self.fc.move(forward=2.0)
            self.assertTrue(self.ap.wait_for(lambda: self.setpoints()[-1:] == [(3.0, 2.0, -3.0)]))


class GotoFromHomeTest(FcCase):
    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def in_air(self, autopilot, home):
        self.start(autopilot=autopilot, mode={ARDU: GUIDED, PX4: 6 << 16}[autopilot])
        self.ap.home = home
        self.ap.position = (1.0, 2.0, -3.0)
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False
                                         and self.fc.pose is not None))

    def last_target(self, target):
        def match():
            sp = self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")[-1:]
            return bool(sp) and all(abs(a - b) < 1e-4 for a, b in zip((sp[0].x, sp[0].y, sp[0].z, sp[0].yaw), target))
        self.assertTrue(self.ap.wait_for(match, 1.0), self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")[-1:])

    def test_offset_from_home(self):
        for autopilot in self.each():
            self.in_air(autopilot, (2.0, -3.0, 1.5))
            self.fc.goto_from_home(10.0, 5.0, 7.0, yaw=0.4)
            self.last_target((12.0, 2.0, -5.5, 0.4))
            self.assertEqual(self.fc._op[0], "point")

    def test_home_read_at_every_call(self):
        # HOME_POSITION moves after an EKF origin reset
        self.in_air(ARDU, (0.0, 0.0, 0.0))
        self.fc.goto_from_home(1.0, 1.0, 5.0, yaw=0.0)
        self.last_target((1.0, 1.0, -5.0, 0.0))
        self.ap.send_home(-4.0, 6.0, -2.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._home == (-4.0, 6.0, -2.0)))
        self.fc.goto_from_home(1.0, 1.0, 5.0, yaw=0.0)
        self.last_target((-3.0, 7.0, -7.0, 0.0))

    def test_without_home(self):
        for autopilot in self.each():
            self.in_air(autopilot, None)
            before = {(sp.x, sp.y, sp.z) for sp in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")}
            with mock.patch.object(fc_module, "HOME_WAIT_S", 0.3):
                with self.assertRaises(FcError) as cm:
                    self.fc.goto_from_home(1.0, 1.0, 5.0, yaw=0.0)
            self.assertEqual(cm.exception.reason, FcReason.NO_TELEMETRY)
            time.sleep(0.3)
            self.assertEqual({(sp.x, sp.y, sp.z) for sp in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")}, before)
            self.assertIsNone(self.fc._op)


if __name__ == "__main__":
    unittest.main()
