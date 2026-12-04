import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightController, FlightMode, PilotOverride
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
        self.start(wait=False)
        self.assertEqual(self.reason(self.fc.arm), FcReason.NOT_CONNECTED)
        self.assertEqual(self.reason(lambda: FlightController(self.ap.url, self.lock_path)), FcReason.IN_USE)

    def test_unsupported_vehicles(self):
        self.start(mav_type=mavlink.MAV_TYPE_FIXED_WING, wait=False)
        self.ap.heartbeats = True
        self.assertEqual(self.reason(self.fc.arm), FcReason.UNSUPPORTED_VEHICLE)

    def test_unsupported_autopilot(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_GENERIC, wait=False)
        self.ap.heartbeats = True
        self.assertEqual(self.reason(self.fc.arm), FcReason.UNSUPPORTED_VEHICLE)

    def test_command_and_mode_reasons(self):
        self.start(mode=LOITER)
        self.assertEqual(self.reason(lambda: self.fc.goto_local(1, 1, -1, 0.0)), FcReason.WRONG_MODE)
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_DENIED]
        self.assertEqual(self.reason(self.fc.arm), FcReason.REJECTED)
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [DROP] * 4
        self.assertEqual(self.reason(self.fc.arm), FcReason.TIMEOUT)

    def test_mode_not_confirmed(self):
        self.start()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            self.assertEqual(self.reason(lambda: self.fc.set_mode(FlightMode.LOITER)), FcReason.MODE_NOT_CONFIRMED)

    def test_mission_rejected(self):
        self.start()
        self.ap.mission_result = mavlink.MAV_MISSION_NO_SPACE
        self.assertEqual(self.reason(lambda: self.fc.upload_mission([])), FcReason.MISSION_REJECTED)

    def test_no_attitude(self):
        self.start()
        self.assertEqual(self.reason(lambda: self.fc.goto_local(1, 1, -1)), FcReason.NO_TELEMETRY)

    def test_pilot_override(self):
        self.start(mode=LOITER)
        self.ap.armed = True
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.mode = LOITER
        self.assertTrue(self.ap.wait_for(lambda: self.fc.pilot_override))
        with self.assertRaises(PilotOverride) as cm:
            self.fc.move(1, 0, 0)
        self.assertEqual(cm.exception.reason, FcReason.PILOT_OVERRIDE)
        self.assertIsInstance(cm.exception, FcError)

    def test_rejected_carries_the_last_statustext(self):
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.send_statustext("PreArm: GPS not healthy")
        self.assertTrue(self.ap.wait_for(lambda: self.fc._link.last_statustext() is not None))
        with self.assertRaises(FcError) as cm:
            self.fc.arm()
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        self.assertEqual(cm.exception.detail, "PreArm: GPS not healthy")

    def test_rejected_carries_a_statustext_sent_after_the_ack(self):
        # ArduPilot queues STATUSTEXT and sends it after the COMMAND_ACK
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.reject_text = ("Arm: AUTO mode not armable", 0.05)
        with self.assertRaises(FcError) as cm:
            self.fc.arm()
        self.assertEqual(cm.exception.detail, "Arm: AUTO mode not armable")

    def test_old_statustext_is_not_used(self):
        self.start()
        self.ap.results[mavlink.MAV_CMD_COMPONENT_ARM_DISARM] = [mavlink.MAV_RESULT_FAILED]
        self.ap.send_statustext("PreArm: GPS not healthy")
        self.assertTrue(self.ap.wait_for(lambda: self.fc._link.last_statustext() is not None))
        time.sleep(3.0)
        with self.assertRaises(FcError) as cm:
            self.fc.arm()
        self.assertIsNone(cm.exception.detail)


if __name__ == "__main__":
    unittest.main()
