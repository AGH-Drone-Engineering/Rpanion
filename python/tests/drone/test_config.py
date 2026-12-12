"""Autopilot parameter check before the first command that needs a configured autopilot."""

import unittest

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode

from .fake_autopilot import FcCase

ARDU = mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA
PX4 = mavlink.MAV_AUTOPILOT_PX4
LOITER_MODE = {ARDU: 5, PX4: 4 << 16 | 3 << 24}
INT32 = mavlink.MAV_PARAM_TYPE_INT32
INT8 = mavlink.MAV_PARAM_TYPE_INT8
REAL32 = mavlink.MAV_PARAM_TYPE_REAL32
ARDU_PARAMS = ["PLND_ENABLED", "PLND_TYPE", "RTL_ALT_FINAL"]


class ConfigTest(FcCase):
    def begin(self, autopilot=ARDU, **kw):
        self.start(autopilot=autopilot, mode=LOITER_MODE[autopilot], **kw)
        self.give_pose()

    def trigger(self):
        self.fc.set_mode(FlightMode.EXTERNAL)

    def reads(self):
        return [m.param_id for m in self.ap.messages("PARAM_REQUEST_READ")]

    def test_checked_once_before_the_first_command(self):
        self.begin()
        self.trigger()
        self.trigger()
        self.assertEqual(sorted(self.reads()), sorted(ARDU_PARAMS))
        with self.ap.lock:
            types = [m.get_type() for m in self.ap.received]
        self.assertLess(max(i for i, t in enumerate(types) if t == "PARAM_REQUEST_READ"),
                        types.index("COMMAND_LONG"))

    def test_wrong_values_listed_together(self):
        self.begin(PX4)
        self.ap.params["COM_OBL_RC_ACT"] = (0, INT32)
        self.ap.params["COM_DISARM_LAND"] = (0, INT32)
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.NOT_CONFIGURED)
        self.assertIn("COM_OBL_RC_ACT=0, needs COM_OBL_RC_ACT in 3, 4, 5", str(cm.exception))
        self.assertIn("COM_DISARM_LAND=0, needs COM_DISARM_LAND > 0", str(cm.exception))
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_fixed_param_is_read_again(self):
        self.begin()
        self.ap.params["RTL_ALT_FINAL"] = (200, INT8)
        with self.assertRaises(FcError):
            self.trigger()
        self.ap.params["RTL_ALT_FINAL"] = (0, INT8)
        self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_offboard_loss_return_land_hold(self):
        for value in (3, 4, 5):
            with self.subTest(value=value):
                self.begin(PX4)
                self.ap.params["COM_OBL_RC_ACT"] = (value, INT32)
                self.trigger()
                self.fc.close()
                self.ap.close()

    def test_ge_accepts_larger(self):
        self.begin(PX4)
        self.ap.params["RTL_LAND_DELAY"] = (5, INT32)
        self.trigger()

    def test_px4_acceptance_radius(self):
        # PX4 accepts a waypoint within NAV_ACC_RAD, 10 m by default; ArduCopter WPNAV_RADIUS is 2 m
        self.begin(PX4)
        self.ap.params["NAV_ACC_RAD"] = (10.0, REAL32)
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.NOT_CONFIGURED)
        self.assertIn("NAV_ACC_RAD=10, needs NAV_ACC_RAD <= 2", str(cm.exception))
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
        self.ap.params["NAV_ACC_RAD"] = (2.0, REAL32)
        self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_missing_vte_passes(self):
        self.begin(PX4)
        self.assertNotIn("VTE_EN", self.ap.params)
        self.trigger()
        self.assertIn("VTE_EN", self.reads())
        self.assertIsNone(self.fc._precland_off)

    def test_wrong_precland_values_turn_precland_off(self):
        self.begin(PX4)
        self.ap.params["RTL_PLD_MD"] = (2, INT32)
        self.ap.params["VTE_EN"] = (1, INT32)
        with self.assertLogs("rpanion_drone.fc", "WARNING") as logs:
            self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertIn("RTL_PLD_MD=2, needs RTL_PLD_MD == 0", self.fc._precland_off)
        self.assertIn("VTE_EN=1, needs VTE_EN == 0", self.fc._precland_off)
        self.assertIn("precision landing off", logs.output[0])

    def test_unread_precland_param_turns_precland_off(self):
        self.begin()
        del self.ap.params["PLND_TYPE"]
        with self.assertLogs("rpanion_drone.fc", "WARNING"):
            self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertEqual(self.fc._precland_off, "PLND_TYPE not read")

    def test_px4_before_1_18_skips_vte(self):
        self.begin(PX4)
        self.ap.version = (1, 17, 0)
        self.ap.param_errors = False
        self.trigger()
        self.assertIsNone(self.fc._precland_off)
        self.assertNotIn("VTE_EN", self.reads())

    def test_ardupilot_4_7_reads_rtl_alt_final_m(self):
        self.begin()
        self.ap.version = (4, 7, 3)
        del self.ap.params["RTL_ALT_FINAL"]
        self.ap.params["RTL_ALT_FINAL_M"] = (1.5, REAL32)
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.NOT_CONFIGURED)
        self.assertIn("RTL_ALT_FINAL_M=1.5, needs RTL_ALT_FINAL_M == 0", str(cm.exception))
        self.ap.params["RTL_ALT_FINAL_M"] = (0.0, REAL32)
        self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertNotIn("RTL_ALT_FINAL", self.reads())

    def test_version_requested_once_and_logged(self):
        self.begin(PX4)
        with self.assertLogs("rpanion_drone.fc", "INFO") as logs:
            self.trigger()
        self.trigger()
        self.assertIn("PX4 1.18.0", logs.output[0])
        self.assertEqual(len(self.ap.version_requests), 1)

    def test_no_version_is_not_configured(self):
        self.begin()
        self.ap.version = None
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.NOT_CONFIGURED)
        self.assertIn("no AUTOPILOT_VERSION", str(cm.exception))
        self.assertEqual(self.reads(), [])
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])
        self.ap.version = (4, 6, 3)
        self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_untested_version_warns(self):
        for version in ((1, 15, 0), (1, 19, 0)):
            with self.subTest(version=version):
                self.begin(PX4)
                self.ap.version = version
                with self.assertLogs("rpanion_drone.fc", "WARNING") as logs:
                    self.trigger()
                self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
                self.assertIn("PX4 {0}.{1} not tested with the facade".format(*version), logs.output[0])
                self.fc.close()
                self.ap.close()

    def test_unanswered_vte_on_1_18_turns_precland_off(self):
        self.begin(PX4)
        self.ap.version = (1, 18, 0)
        self.ap.param_errors = False
        with self.assertLogs("rpanion_drone.fc", "WARNING"):
            self.trigger()
        self.assertEqual(self.fc._precland_off, "VTE_EN not read")

    def test_safety_commands_skip_the_check(self):
        self.begin()
        self.ap.params["PLND_ENABLED"] = (0, INT8)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc.land()
        self.fc.rtl()
        self.fc.set_mode(FlightMode.LOITER)
        self.fc._landing_target(0.0, 0.0, height=5.0)
        self.fc.disarm()
        self.assertEqual(self.reads(), [])

    def test_read_timeout_is_retried(self):
        self.begin()
        del self.ap.params["RTL_ALT_FINAL"]
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)
        self.ap.params["RTL_ALT_FINAL"] = (0, INT8)
        self.trigger()

    def test_read_error_after_a_wrong_value_reads_it_again(self):
        self.begin(PX4)
        self.ap.params["COM_DISARM_LAND"] = (0, INT32)
        del self.ap.params["NAV_ACC_RAD"]
        with self.assertRaises(FcError) as cm:
            self.trigger()
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)
        self.ap.params["COM_DISARM_LAND"] = (2, INT32)
        self.ap.params["NAV_ACC_RAD"] = (2.0, REAL32)
        self.trigger()
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)


if __name__ == "__main__":
    unittest.main()
