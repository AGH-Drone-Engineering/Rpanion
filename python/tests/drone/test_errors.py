import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightController, FlightMode
from rpanion_drone import fc as fc_module
from .fake_autopilot import DROP, FcCase

LOITER = 5


class ErrorReasonTest(FcCase):
    def reason(self, call):
        with self.assertRaises(FcError) as cm:
            call()
        return cm.exception.reason

    def test_reason_is_a_string(self):
        self.assertEqual(FcReason.TIMEOUT, "TIMEOUT")
        self.assertEqual(FcReason.NOT_CONNECTED, "NOT_CONNECTED")

    def test_every_fc_error_has_a_reason(self):
        self.assertEqual({r.value for r in FcReason},
                         {"NOT_CONNECTED", "IN_USE", "UNSUPPORTED_VEHICLE", "NOT_CONFIGURED", "WRONG_STATE", "REJECTED",
                          "TIMEOUT", "NO_TELEMETRY", "TARGET_NOT_BELOW"})
        self.start(wait=False)
        self.assertEqual(self.reason(self.fc.disarm), FcReason.NOT_CONNECTED)
        self.assertEqual(self.reason(lambda: FlightController(self.ap.url, self.lock_path)), FcReason.IN_USE)

    def test_unsupported_vehicles(self):
        self.start(mav_type=mavlink.MAV_TYPE_FIXED_WING, wait=False)
        self.ap.heartbeats = True
        self.assertEqual(self.reason(self.fc.disarm), FcReason.UNSUPPORTED_VEHICLE)

    def test_unsupported_autopilot(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_GENERIC, wait=False)
        self.ap.heartbeats = True
        self.assertEqual(self.reason(self.fc.disarm), FcReason.UNSUPPORTED_VEHICLE)

    def test_command_and_mode_reasons(self):
        self.start(mode=LOITER)
        self.assertEqual(self.reason(lambda: self.fc.goto_from_home(1, 1, 1, 0.0)), FcReason.WRONG_STATE)
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_DENIED]
        self.assertEqual(self.reason(self.fc.disarm), FcReason.REJECTED)
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [DROP] * 4
        self.assertEqual(self.reason(self.fc.disarm), FcReason.TIMEOUT)

    def test_mode_not_shown(self):
        self.start()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            self.assertEqual(self.reason(lambda: self.fc.set_mode(FlightMode.LOITER)), FcReason.TIMEOUT)

    def test_mission_rejected(self):
        self.start()
        self.ap.mission_result = mavlink.MAV_MISSION_NO_SPACE
        self.assertEqual(self.reason(lambda: self.fc.upload_mission([])), FcReason.REJECTED)

    def test_no_attitude(self):
        self.start()
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.assertEqual(self.reason(lambda: self.fc._goto_local(1, 1, -1)), FcReason.NO_TELEMETRY)

    def test_unordered_disarm_is_only_state(self):
        self.start(mode=LOITER)
        self.ap.landed_state = mavlink.MAV_LANDED_STATE_IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
        self.assertEqual(self.reason(lambda: self.fc.goto_from_home(1, 1, 1, 0.0)), FcReason.WRONG_STATE)

    def test_rejected_carries_the_last_statustext(self):
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.send_statustext("PreArm: GPS not healthy")
        self.assertTrue(self.ap.wait_for(lambda: self.fc._link.last_statustext() is not None))
        with self.assertRaises(FcError) as cm:
            self.fc.disarm()
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        self.assertEqual(cm.exception.detail, "PreArm: GPS not healthy")

    def test_px4_refusal_without_statustext_names_the_gcs(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_PX4)
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_TEMPORARILY_REJECTED]
        with self.assertRaises(FcError) as cm:
            self.fc.disarm()
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        self.assertIsNone(cm.exception.detail)
        self.assertIn("commander check", str(cm.exception))

    def test_rejected_carries_a_statustext_sent_after_the_ack(self):
        # ArduPilot queues STATUSTEXT and sends it after the COMMAND_ACK
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.reject_text = ("Arm: AUTO mode not armable", 0.05)
        with self.assertRaises(FcError) as cm:
            self.fc.disarm()
        self.assertEqual(cm.exception.detail, "Arm: AUTO mode not armable")

    def test_old_statustext_is_not_used(self):
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.send_statustext("PreArm: GPS not healthy")
        self.assertTrue(self.ap.wait_for(lambda: self.fc._link.last_statustext() is not None))
        time.sleep(3.0)
        with self.assertRaises(FcError) as cm:
            self.fc.disarm()
        self.assertIsNone(cm.exception.detail)


if __name__ == "__main__":
    unittest.main()


NAN, INF = float("nan"), float("inf")
ARDU, PX4 = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA, mavlink.MAV_AUTOPILOT_PX4
START_MODE = {ARDU: LOITER, PX4: 3 << 16}  # LOITER, POSCTL


class InputTest(FcCase):
    """NaN and inf are refused before anything is sent; landing_target needs a height above 0."""

    def each(self):
        for autopilot in (ARDU, PX4):
            with self.subTest(autopilot=autopilot):
                yield autopilot
                self.fc.close()
                self.ap.close()

    def begin(self, autopilot):
        self.start(autopilot=autopilot, mode=START_MODE[autopilot])
        self.ap.home = (0.0, 0.0, 0.0)
        self.ap.position = (1.0, 2.0, -10.0)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.pose is not None))

    def sent(self):
        """LANDING_TARGET and NAV_TAKEOFF messages and the setpoints with other values than the PX4 idle stream."""
        targets = {(m.x, m.y, m.z, m.yaw) for m in self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")}
        takeoffs = [m for m in self.ap.messages("COMMAND_LONG") if m.command == mavlink.MAV_CMD_NAV_TAKEOFF]
        return len(targets), len(self.ap.messages("LANDING_TARGET")), len(takeoffs)

    def assert_value_errors(self, calls):
        before = self.sent()
        for bad in (NAN, INF, -INF):
            for call in calls:
                with self.assertRaises(ValueError):
                    call(bad)
        time.sleep(0.3)
        self.assertEqual(self.sent(), before)

    def test_motion_arguments(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.fc.set_mode(FlightMode.EXTERNAL)
            self.assert_value_errors([
                lambda v: self.fc.goto_from_home(v, 0.0, 5.0, 0.0), lambda v: self.fc.goto_from_home(0.0, v, 5.0, 0.0),
                lambda v: self.fc.goto_from_home(0.0, 0.0, v, 0.0), lambda v: self.fc.goto_from_home(0.0, 0.0, 5.0, v),
                lambda v: self.fc.move(forward=v), lambda v: self.fc.move(right=v), lambda v: self.fc.move(up=v),
                lambda v: self.fc.move(yaw=v), lambda v: self.fc.takeoff(v)])

    def test_landing_target_arguments(self):
        for autopilot in self.each():
            self.begin(autopilot)
            self.assert_value_errors([
                lambda v: self.fc._landing_target(v, 0.0, height=5.0), lambda v: self.fc._landing_target(0.0, v, 5.0),
                lambda v: self.fc._landing_target(0.0, 0.0, height=v)])

    def test_landing_target_height_not_above_zero(self):
        # a negative height puts the PX4 target on the other side of the vehicle
        for autopilot in self.each():
            self.begin(autopilot)
            self.ap.send_altitude(10.0)
            for height in (0.0, -0.5):
                with self.assertRaises(FcError) as cm:
                    self.fc._landing_target(0.1, 0.0, height=height)
                self.assertEqual(cm.exception.reason, FcReason.TARGET_NOT_BELOW)
            self.assertEqual(self.ap.messages("LANDING_TARGET"), [])

    def test_mission_items(self):
        from rpanion_drone import Land, Takeoff, Waypoint
        for bad in (NAN, INF, -INF):
            for make in (lambda v: Takeoff(v), lambda v: Waypoint(v, 19.0, 10.0), lambda v: Waypoint(47.0, v, 10.0),
                         lambda v: Waypoint(47.0, 19.0, v), lambda v: Waypoint(47.0, 19.0, 10.0, hold=v),
                         lambda v: Land(v, 19.0), lambda v: Land(47.0, v)):
                with self.assertRaises(ValueError):
                    make(bad)
