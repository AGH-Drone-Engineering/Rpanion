"""Modes, pilot_override, motion setpoints and LANDING_TARGET."""

import math
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone.backends import ArduPilotBackend
from rpanion_drone import PilotOverride, FcError, FlightMode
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

    def test_precision_loiter(self):
        self.start(mode=LOITER)
        self.fc.precision_loiter(True)
        self.fc.precision_loiter(False)
        cmds = self.ap.messages("COMMAND_LONG")
        self.assertEqual([(c.command, c.param1, c.param2) for c in cmds],
                         [(mavlink.MAV_CMD_DO_AUX_FUNCTION, 39, 2), (mavlink.MAV_CMD_DO_AUX_FUNCTION, 39, 0)])


class PilotOverrideTest(FcCase):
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
        self.fc.landing_target(0.1, 0.2, distance=3.0)
        self.assertTrue(self.ap.wait_for(lambda: self.ap.messages("LANDING_TARGET")))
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


class LandingTargetTest(FcCase):
    def sent(self, n=1):
        self.assertTrue(self.ap.wait_for(lambda: len(self.ap.messages("LANDING_TARGET")) >= n))
        return self.ap.messages("LANDING_TARGET")

    def telemetry(self, alt=10.0, roll=0.0, pitch=0.0, yaw=0.0):
        self.ap.send_altitude(alt)
        self.ap.send_attitude(roll, pitch, yaw)
        self.ap.wait_for(lambda: self.fc.gps is not None and self.fc._euler is not None)
        time.sleep(0.05)

    def rangefinder(self, duration, cm=300, orientation=mavlink.MAV_SENSOR_ROTATION_PITCH_270):
        end = time.monotonic() + duration
        while time.monotonic() < end:
            self.ap.send_distance(cm, orientation)
            time.sleep(0.1)
        self.ap.send_distance(cm, orientation)
        time.sleep(0.05)

    def test_given_distance(self):
        self.start(mode=LAND)
        self.assertEqual(self.fc.landing_target(0.1, -0.2, distance=4.5), "given")
        msg = self.sent()[0]
        self.assertEqual(msg.frame, mavlink.MAV_FRAME_BODY_FRD)
        self.assertAlmostEqual(msg.angle_x, 0.1, places=6)
        self.assertAlmostEqual(msg.angle_y, -0.2, places=6)
        self.assertAlmostEqual(msg.distance, 4.5, places=6)
        self.assertEqual(msg.position_valid, 0)

    def test_rangefinder_sends_zero(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.6)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "rangefinder")
        self.assertEqual(self.sent()[0].distance, 0.0)

    def test_rangefinder_streak_too_short(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.2)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 10.0, places=4)

    def test_rangefinder_out_of_range_breaks_the_streak(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.6)
        self.ap.send_distance(1500)
        self.ap.send_distance(300)
        time.sleep(0.1)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_wrong_orientation(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.7, orientation=mavlink.MAV_SENSOR_ROTATION_NONE)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_stale(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.6)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_gap_resets_the_streak(self):
        self.start(mode=LAND)
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.7)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        time.sleep(0.3)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")

    def test_altitude_level(self):
        self.start(mode=LAND)
        self.telemetry(alt=7.0, yaw=1.0)
        self.assertEqual(self.fc.landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 7.0, places=4)

    def check_altitude(self, expected, roll=0.0, pitch=0.0, ax=0.0, ay=0.0):
        self.start(mode=LAND)
        self.telemetry(alt=10.0, roll=roll, pitch=pitch, yaw=0.7)
        self.fc.landing_target(ax, ay)
        self.assertAlmostEqual(self.sent()[0].distance, expected, places=3)

    # Down component of the unit target vector in NED: d = -sin(p)*vx + sin(r)*cos(p)*vy + cos(r)*cos(p)*vz,
    # v = (-tan(ay), tan(ax), 1). Distance = 10 / d.

    def test_altitude_nose_up(self):
        # v = (0, 0, 1): d = cos(0.3)
        self.check_altitude(10.0 / math.cos(0.3), pitch=0.3)

    def test_altitude_pitch_down_target_ahead(self):
        # the boresight tilts back by 0.3 and the target is 0.2 ahead: about 0.1 rad off vertical
        self.check_altitude(10.0502, pitch=-0.3, ay=-0.2)

    def test_altitude_pitch_up_target_ahead(self):
        # boresight tilts forward by 0.3, target 0.2 further ahead: about 0.5 rad off vertical
        self.check_altitude(11.3949, pitch=0.3, ay=-0.2)

    def test_altitude_roll_right_target_right(self):
        # right wing down tilts the boresight left by 0.3, target 0.2 right: about 0.1 rad off vertical
        self.check_altitude(10.0502, roll=0.3, ax=0.2)

    def test_altitude_roll_left_target_right(self):
        self.check_altitude(11.3949, roll=-0.3, ax=0.2)

    def test_altitude_floor(self):
        self.start(mode=LAND)
        self.telemetry(alt=0.0)
        self.fc.landing_target(0.0, 0.0)
        self.assertAlmostEqual(self.sent()[0].distance, 0.1, places=4)

    def test_missing_altitude(self):
        self.start(mode=LAND)
        self.ap.send_attitude(0, 0, 0)
        self.ap.wait_for(lambda: self.fc._euler is not None)
        with self.assertRaisesRegex(FcError, "GLOBAL_POSITION_INT"):
            self.fc.landing_target(0.0, 0.0)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_missing_attitude(self):
        self.start(mode=LAND)
        self.ap.send_altitude(5.0)
        self.ap.wait_for(lambda: self.fc.gps is not None)
        with self.assertRaisesRegex(FcError, "ATTITUDE"):
            self.fc.landing_target(0.0, 0.0)

    def test_stale_telemetry(self):
        self.start(mode=LAND)
        self.telemetry()
        time.sleep(1.1)
        with self.assertRaises(FcError):
            self.fc.landing_target(0.0, 0.0)

    def test_target_above_horizon(self):
        self.start(mode=LAND)
        self.telemetry(pitch=-1.5)
        with self.assertRaisesRegex(FcError, "not below"):
            self.fc.landing_target(0.0, 0.0)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_not_a_command(self):
        self.start(mode=LOITER)
        self.fc.landing_target(0.1, 0.1, distance=3.0)
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])


if __name__ == "__main__":
    unittest.main()
