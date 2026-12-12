"""land(), rtl() and LANDING_TARGET on ArduPilot and PX4."""

import math
import threading
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module

from .fake_autopilot import ACCEPTED, FcCase

ARDU = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA
PX4 = mavlink.MAV_AUTOPILOT_PX4
AUTOPILOTS = (ARDU, PX4)
LOITER_MODE = {ARDU: 5, PX4: 4 << 16 | 3 << 24}
EXTERNAL_MODE = {ARDU: 4, PX4: 6 << 16}
# param2, param3 of MAV_CMD_DO_SET_MODE
RTL_PARAMS = {ARDU: (6, 0), PX4: (4, 5)}
LAND_PARAMS = {ARDU: (9, 0), PX4: (4, 6)}
PRECLAND_PARAMS = (4, 9)


class LandingCase(FcCase):
    def each(self):
        for autopilot in AUTOPILOTS:
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def begin(self, autopilot=ARDU, armed=False, mode=None, **kw):
        self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot] if mode is None else mode, **kw)
        if armed:
            self.ap.armed = True
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))

    def mode_commands(self):
        return [(int(c.param2), int(c.param3)) for c in self.ap.messages("COMMAND_LONG")
                if c.command == mavlink.MAV_CMD_DO_SET_MODE]

    def error(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception

    def sent(self, n=1):
        self.assertTrue(self.ap.wait_for(lambda: len(self.ap.messages("LANDING_TARGET")) >= n))
        return self.ap.messages("LANDING_TARGET")

    def stream_pose(self, north, east, down, roll=0.0, pitch=0.0, yaw=0.0):
        self.ap.attitude = (roll, pitch, yaw)
        self.ap.position = (north, east, down)

        def arrived():
            p = self.fc.pose
            return p is not None and (p.north, p.east, p.down) == (north, east, down) and abs(p.yaw - yaw) < 1e-5
        self.assertTrue(self.ap.wait_for(arrived), "no pose")

    def rangefinder(self, duration, cm=300, orientation=mavlink.MAV_SENSOR_ROTATION_PITCH_270):
        end = time.monotonic() + duration
        while time.monotonic() < end:
            self.ap.send_distance(cm, orientation)
            time.sleep(0.1)
        self.ap.send_distance(cm, orientation)
        time.sleep(0.05)


class LandTest(LandingCase):
    def test_land_modes(self):
        for autopilot in self.each():
            self.begin(autopilot, armed=True)
            self.fc.land()
            self.assertEqual(self.mode_commands(), [LAND_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.LAND)


class RtlTest(LandingCase):
    def test_rtl_modes(self):
        for autopilot in self.each():
            self.begin(autopilot, armed=True)
            self.fc.rtl()
            self.assertEqual(self.mode_commands(), [RTL_PARAMS[autopilot]])
            self.assertEqual(self.fc.state.mode, FlightMode.RTL)


class LandingTargetTest(LandingCase):
    def test_landing_target_any_time(self):
        for autopilot in self.each():
            self.begin(autopilot, armed=True, mode=EXTERNAL_MODE[autopilot])
            self.stream_pose(0.0, 0.0, -5.0)
            self.assertEqual(self.fc._landing_target(0.0, 0.0, height=5.0), "given")
            self.assertEqual(len(self.sent()), 1)
            self.assertEqual(self.mode_commands(), [])

    def test_second_rangefinder_ignored(self):
        for rangefinder_id, expected_down in ((None, -10.0 + 4.0), (1, -10.0 + 1.5)):
            with self.subTest(rangefinder_id=rangefinder_id):
                self.begin(PX4, fc_kwargs={"rangefinder_id": rangefinder_id})
                self.stream_pose(0.0, 0.0, -10.0)
                end = time.monotonic() + 0.6
                while time.monotonic() < end:
                    self.ap.send_distance(400, sensor_id=0)
                    self.ap.send_distance(150, sensor_id=1)
                    time.sleep(0.1)
                self.ap.send_distance(400, sensor_id=0)
                self.ap.send_distance(150, sensor_id=1)
                time.sleep(0.05)
                self.assertEqual(self.fc._landing_target(0.0, 0.0), "rangefinder")
                self.assertAlmostEqual(self.sent()[0].z, expected_down, places=4)
                self.fc.close()
                self.ap.close()

    def test_px4_altitude_source(self):
        self.begin(PX4)
        self.stream_pose(1.0, 2.0, -8.0)
        self.ap.send_altitude(8.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None))
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")
        msg = self.sent()[0]
        self.assertEqual((msg.frame, msg.position_valid), (mavlink.MAV_FRAME_LOCAL_NED, 1))
        for got, want in zip((msg.x, msg.y, msg.z), (1.0, 2.0, 0.0)):
            self.assertAlmostEqual(got, want, places=4)


class ArduPilotLandingTargetTest(LandingCase):
    def setUp(self):
        super().setUp()
        self.begin(ARDU)

    def telemetry(self, alt=10.0, roll=0.0, pitch=0.0, yaw=0.0):
        self.ap.send_altitude(alt)
        self.ap.send_attitude(roll, pitch, yaw)
        self.ap.wait_for(lambda: self.fc.gps is not None and self.fc._euler is not None)
        time.sleep(0.05)

    def test_given_height(self):
        self.telemetry()
        self.assertEqual(self.fc._landing_target(0.1, -0.2, height=4.5), "given")
        msg = self.sent()[0]
        self.assertEqual(msg.frame, mavlink.MAV_FRAME_BODY_FRD)
        self.assertAlmostEqual(msg.angle_x, 0.1, places=6)
        self.assertAlmostEqual(msg.angle_y, -0.2, places=6)
        # level: line of sight = height x |(-tan y, tan x, 1)|
        self.assertAlmostEqual(msg.distance, 4.5 * math.sqrt(math.tan(0.2) ** 2 + math.tan(0.1) ** 2 + 1), places=4)
        self.assertEqual(msg.position_valid, 0)

    def test_given_height_tilted(self):
        self.telemetry(pitch=0.3)
        self.fc._landing_target(0.0, 0.0, height=10.0)
        self.assertAlmostEqual(self.sent()[0].distance, 10.0 / math.cos(0.3), places=3)

    def test_given_height_needs_attitude(self):
        with self.assertRaisesRegex(FcError, "ATTITUDE"):
            self.fc._landing_target(0.0, 0.0, height=4.0)

    def test_rangefinder_sends_zero(self):
        self.telemetry()
        self.rangefinder(0.6)
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "rangefinder")
        self.assertEqual(self.sent()[0].distance, 0.0)

    def test_rangefinder_streak_too_short(self):
        self.telemetry()
        self.rangefinder(0.2)
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 10.0, places=4)

    def test_rangefinder_out_of_range_breaks_the_streak(self):
        self.telemetry()
        self.rangefinder(0.6)
        self.ap.send_distance(1500)
        self.ap.send_distance(300)
        time.sleep(0.1)
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_wrong_orientation(self):
        self.telemetry()
        self.rangefinder(0.7, orientation=mavlink.MAV_SENSOR_ROTATION_NONE)
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_stale(self):
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.6)
        self.telemetry()
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")

    def test_rangefinder_gap_resets_the_streak(self):
        self.telemetry()
        self.rangefinder(0.6)
        time.sleep(0.7)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")
        time.sleep(0.3)
        self.ap.send_distance(300)
        self.telemetry()
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")

    def test_altitude_level(self):
        self.telemetry(alt=7.0, yaw=1.0)
        self.assertEqual(self.fc._landing_target(0.0, 0.0), "altitude")
        self.assertAlmostEqual(self.sent()[0].distance, 7.0, places=4)

    def check_altitude(self, expected, roll=0.0, pitch=0.0, ax=0.0, ay=0.0):
        self.telemetry(alt=10.0, roll=roll, pitch=pitch, yaw=0.7)
        self.fc._landing_target(ax, ay)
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
        self.telemetry(alt=0.0)
        self.fc._landing_target(0.0, 0.0)
        self.assertAlmostEqual(self.sent()[0].distance, 0.1, places=4)

    def test_missing_altitude(self):
        self.ap.send_attitude(0, 0, 0)
        self.ap.wait_for(lambda: self.fc._euler is not None)
        with self.assertRaisesRegex(FcError, "GLOBAL_POSITION_INT"):
            self.fc._landing_target(0.0, 0.0)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_missing_attitude(self):
        self.ap.send_altitude(5.0)
        self.ap.wait_for(lambda: self.fc.gps is not None)
        with self.assertRaisesRegex(FcError, "ATTITUDE"):
            self.fc._landing_target(0.0, 0.0)

    def test_stale_telemetry(self):
        self.telemetry()
        time.sleep(1.1)
        with self.assertRaises(FcError):
            self.fc._landing_target(0.0, 0.0)

    def test_target_above_horizon(self):
        self.telemetry(pitch=-1.5)
        with self.assertRaisesRegex(FcError, "not below") as cm:
            self.fc._landing_target(0.0, 0.0)
        self.assertEqual(cm.exception.reason, FcReason.TARGET_NOT_BELOW)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_not_a_command(self):
        self.telemetry()
        commands = len(self.ap.messages("COMMAND_LONG"))
        self.fc._landing_target(0.1, 0.1, height=3.0)
        self.sent()
        self.assertEqual(len(self.ap.messages("COMMAND_LONG")), commands)


class Px4LandingTargetTest(LandingCase):
    def setUp(self):
        super().setUp()
        self.begin(PX4)

    def test_px4_landing_target_rangefinder(self):
        self.stream_pose(1.0, 2.0, -10.0)
        self.rangefinder(0.6, cm=300)
        self.assertEqual(self.fc._landing_target(math.atan(0.5), 0.0), "rangefinder")
        self.check_position((1.0, 2.0 + 1.5, -7.0))

    def test_px4_landing_target_rangefinder_tilted(self):
        # the rangefinder measures along the body z axis; the height is its vertical part
        self.stream_pose(1.0, 2.0, -10.0, roll=0.3)
        self.rangefinder(0.6, cm=400)
        # right side down: a target straight below is 0.3 rad right of the camera axis
        self.fc._landing_target(0.3, 0.0)
        self.check_position((1.0, 2.0, -10.0 + 4.0 * math.cos(0.3)))

    def test_px4_rangefinder_needs_position(self):
        self.ap.send_attitude(0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._euler is not None))
        self.rangefinder(0.6)
        self.assertEqual(self.error(lambda: self.fc._landing_target(0.0, 0.0)).reason, FcReason.NO_TELEMETRY)
        self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def check_position(self, expected):
        msg = self.sent()[0]
        self.assertEqual((msg.frame, msg.position_valid), (mavlink.MAV_FRAME_LOCAL_NED, 1))
        for got, want in zip((msg.x, msg.y, msg.z), expected):
            self.assertAlmostEqual(got, want, places=4)

    def test_px4_landing_target_height(self):
        self.stream_pose(1.0, 2.0, -10.0)
        self.assertEqual(self.fc._landing_target(0.0, 0.0, height=10.0), "given")
        self.check_position((1.0, 2.0, 0.0))

    def test_px4_landing_target_height_rotated(self):
        # facing east, a target to the right lies south
        self.stream_pose(1.0, 2.0, -10.0, yaw=math.pi / 2)
        self.fc._landing_target(math.atan(0.2), 0.0, height=10.0)
        self.check_position((1.0 - 2.0, 2.0, 0.0))

    def test_px4_height_needs_position(self):
        self.ap.send_attitude(0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._euler is not None))
        self.assertEqual(self.error(lambda: self.fc._landing_target(0.0, 0.0, height=10.0)).reason,
                         FcReason.NO_TELEMETRY)


class Px4PreclandSwitchTest(LandingCase):
    def airborne(self, autopilot=PX4, mode=None):
        self.begin(autopilot, armed=True, mode=mode)
        self.stream_pose(0.0, 0.0, -10.0)

    def target(self):
        return self.fc._landing_target(0.0, 0.0, height=10.0)

    def order(self):
        """Message types in receive order: LANDING_TARGET and DO_SET_MODE with param2, param3."""
        with self.ap.lock:
            msgs = list(self.ap.received)
        out = []
        for m in msgs:
            if m.get_type() == "LANDING_TARGET":
                out.append("target")
            elif m.get_type() == "COMMAND_LONG" and m.command == mavlink.MAV_CMD_DO_SET_MODE:
                out.append((int(m.param2), int(m.param3)))
        return out

    def test_land_then_first_target_switches_to_precland(self):
        self.airborne()
        self.fc.land()
        self.assertEqual(self.target(), "given")
        self.assertEqual(self.order(), [LAND_PARAMS[PX4], "target", PRECLAND_PARAMS])
        self.target()
        self.sent(2)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4], PRECLAND_PARAMS])
        self.assertEqual(self.fc.state.mode, FlightMode.LAND)

    def test_precland_off_lands_without_switch(self):
        self.airborne()
        self.fc._precland_off = "RTL_PLD_MD=2, needs RTL_PLD_MD == 0"
        self.fc.land()
        self.target()
        self.sent()
        self.assertEqual(self.order(), [LAND_PARAMS[PX4], "target"])

    def test_rtl_then_first_target_switches_to_precland(self):
        self.airborne()
        self.fc.rtl()
        self.target()
        self.assertEqual(self.order(), [RTL_PARAMS[PX4], "target", PRECLAND_PARAMS])

    def test_operator_mode_change_no_switch(self):
        self.airborne()
        self.fc.land()
        self.ap.set_mode_now(LOITER_MODE[PX4])
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        self.target()
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4]])

    def test_operator_switch_to_other_landing_mode_no_switch(self):
        self.airborne()
        self.fc.land()
        self.ap.set_mode_now(4 << 16 | 5 << 24)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.RTL))
        self.target()
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4]])

    def test_mode_change_during_pending_switch_no_switch(self):
        # another thread holds the mode lock while the heartbeat moves to LOITER
        self.airborne()
        self.fc.land()
        held = threading.Event()

        def other_mode_command():
            with self.fc._mode_lock:
                held.set()
                time.sleep(0.3)
                self.ap.set_mode_now(LOITER_MODE[PX4])
                self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER)
        thread = threading.Thread(target=other_mode_command)
        thread.start()
        self.addCleanup(thread.join)
        self.assertTrue(held.wait(2.0))
        self.target()
        thread.join()
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4]])

    def test_no_land_operation_no_switch(self):
        self.airborne(mode=4 << 16 | 5 << 24)
        self.target()
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.mode_commands(), [])

    def test_after_wait_done_no_switch(self):
        self.airborne()
        self.fc.land()
        self.ap.armed = False
        self.fc.wait_done(timeout=3.0)
        self.target()
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4]])

    def test_precland_refused_once(self):
        self.airborne()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [ACCEPTED, mavlink.MAV_RESULT_DENIED]
        self.fc.land()
        self.assertEqual(self.error(self.target).reason, FcReason.REJECTED)
        self.assertEqual(self.order(), [LAND_PARAMS[PX4], "target", PRECLAND_PARAMS])
        self.target()
        self.sent(2)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4], PRECLAND_PARAMS])

    def test_precland_confirmed_by_custom_mode(self):
        # AUTO.LAND and AUTO.PRECLAND both read as LAND
        self.airborne()
        self.fc.land()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            self.assertEqual(self.error(self.target).reason, FcReason.TIMEOUT)

    def test_new_land_switches_again(self):
        self.airborne()
        self.fc.land()
        self.target()
        self.fc.land()
        self.target()
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[PX4], PRECLAND_PARAMS] * 2)

    def test_wait_done_through_precland(self):
        self.airborne()
        self.fc.land()
        self.target()
        self.ap.after(0.3, setattr, self.ap, "armed", False)
        self.fc.wait_done(timeout=3.0)
        self.assertIs(self.fc.state.armed, False)

    def test_ardupilot_land_target_no_mode_command(self):
        self.airborne(ARDU)
        self.fc.land()
        self.target()
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.mode_commands(), [LAND_PARAMS[ARDU]])


if __name__ == "__main__":
    unittest.main()
