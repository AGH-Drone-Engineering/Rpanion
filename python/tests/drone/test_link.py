"""Connection, heartbeat, autopilot detection, COMMAND_ACK handling and the d.fc lock."""

import os
import subprocess
import sys
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import Drone, FcError, FcReason, FcState, mavlink_link
from rpanion_drone.fc import FlightController

from .fake_autopilot import DROP, FOREIGN, OTHER_COMMAND, FakeAutopilot, FcCase, in_progress

LIB = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "lib"))
ARM = mavlink.MAV_CMD_COMPONENT_ARM_DISARM


class HeartbeatTest(FcCase):
    def test_facade_heartbeat_is_mavlink2_from_1_192(self):
        self.start()
        hb = self.ap.messages("HEARTBEAT")[0]
        self.assertEqual((hb.get_srcSystem(), hb.get_srcComponent()), (1, 192))
        self.assertEqual(hb.type, mavlink.MAV_TYPE_ONBOARD_CONTROLLER)
        self.assertEqual(hb.autopilot, mavlink.MAV_AUTOPILOT_INVALID)

    def test_heartbeat_is_periodic(self):
        with mock.patch.object(mavlink_link, "HEARTBEAT_PERIOD", 0.1):
            self.start()
            self.assertTrue(self.ap.wait_for(lambda: len(self.ap.messages("HEARTBEAT")) >= 4, 2.0))

    def test_frames_are_v2_with_a_v1_global_dialect(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("MAVLINK20", None)
            from pymavlink import mavutil

            self.start()
            self.fc.disarm()
            self.assertEqual(mavutil.mavlink.WIRE_PROTOCOL_VERSION, "1.0")
            self.assertNotIn("MAVLINK20", os.environ)
        with self.ap.lock:
            raw = list(self.ap.raw)
        self.assertTrue(raw)
        self.assertTrue(all(d[0] == 0xFD for d in raw))


class DetectionTest(FcCase):
    def test_gcs_and_other_components_are_not_the_autopilot(self):
        self.start(wait=False, sysid=7)
        self.ap.wait_for(lambda: self.ap.peer is not None)
        self.ap.send(self.ap.mav.heartbeat_encode(mavlink.MAV_TYPE_GCS, mavlink.MAV_AUTOPILOT_INVALID, 0, 0, 4),
                     sysid=255, compid=190)
        self.ap.heartbeat(sysid=7, compid=2)
        self.assertFalse(self.ap.wait_for(lambda: self.fc.state.connected, 0.3))
        self.assertIsNone(self.fc.state.mode)
        self.assertIsNone(self.fc.state.armed)
        with self.assertRaisesRegex(FcError, "no autopilot heartbeat"):
            self.fc.disarm()
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_commands_target_the_autopilot_from_its_heartbeat(self):
        self.start(sysid=7)
        self.fc.disarm()
        cmd = self.ap.messages("COMMAND_LONG")[0]
        self.assertEqual((cmd.target_system, cmd.target_component), (7, 1))

    def test_any_vehicle_type_is_detected_but_only_multicopters_take_commands(self):
        self.start(mav_type=mavlink.MAV_TYPE_FIXED_WING)
        self.assertTrue(self.fc.state.connected)
        with self.assertRaisesRegex(FcError, "not a multicopter"):
            self.fc.disarm()
        with self.assertRaises(FcError):
            self.fc._landing_target(0.1, 0.1, height=3.0)
        self.assertEqual(self.ap.messages("COMMAND_LONG"), [])

    def test_non_ardupilot_autopilot_is_refused(self):
        self.start(autopilot=mavlink.MAV_AUTOPILOT_GENERIC)
        with self.assertRaisesRegex(FcError, "only ArduPilot and PX4"):
            self.fc.disarm()

    def test_state_from_the_heartbeat(self):
        from rpanion_drone import FlightMode

        self.start(mode=5)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.assertEqual(self.fc.state.mode, FlightMode.LOITER)
        self.ap.mode = 7
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.other("CIRCLE")))
        self.assertEqual(str(self.fc.state.mode), "OTHER(CIRCLE)")

    def test_not_connected_two_seconds_after_the_last_heartbeat(self):
        from rpanion_drone import fc as fc_module

        with mock.patch.object(fc_module, "CONNECTION_TIMEOUT_S", 0.3):
            self.start()
            self.ap.armed = True
            self.ap.send(self.ap.mav.sys_status_encode(0, 0, 0, 0, 15800, -1, 70, 0, 0, 0, 0, 0, 0))
            self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.battery is not None))
            self.ap.heartbeats = False
            self.assertTrue(self.ap.wait_for(lambda: not self.fc.state.connected))
            self.assertEqual(self.fc.state, FcState(connected=False, armed=None, mode=None, battery=None))
            with self.assertRaisesRegex(FcError, "not connected"):
                self.fc.disarm()

    def test_one_lost_1hz_heartbeat_keeps_the_connection(self):
        # ArduCopter and PX4 send the heartbeat at 1 Hz: one lost packet and 0.5 s of jitter make a 2.5 s gap
        self.start(heartbeat_period=1.0)
        time.sleep(0.2)
        self.ap.late_s = 0.5
        self.ap.skip_heartbeats = 1
        end = time.monotonic() + 3.5
        while time.monotonic() < end:
            self.assertTrue(self.fc.state.connected)
            time.sleep(0.05)

    def test_telemetry_values(self):
        self.start()
        self.ap.send(self.ap.mav.global_position_int_encode(1000, 471234567, 191234567, 250500, 30250, 0, 0, 0, 0))
        self.ap.send(self.ap.mav.sys_status_encode(0, 0, 0, 0, 15800, -1, 70, 0, 0, 0, 0, 0, 0))
        self.assertTrue(self.ap.wait_for(lambda: self.fc.gps is not None and self.fc.state.battery is not None))
        gps = self.fc.gps
        self.assertAlmostEqual(gps.lat, 47.1234567)
        self.assertAlmostEqual(gps.lon, 19.1234567)
        self.assertAlmostEqual(gps.alt_msl, 250.5)
        self.assertAlmostEqual(gps.alt_rel, 30.25)
        self.assertAlmostEqual(self.fc.state.battery.voltage, 15.8)
        self.assertAlmostEqual(self.fc.state.battery.percentage, 0.7)


class CommandAckTest(FcCase):
    def test_keep_sending_is_checked_before_each_send(self):
        self.start()
        with self.assertRaises(FcError) as cm:
            self.fc._link.command_long(ARM, 1, keep_sending=lambda: False)
        self.assertEqual(cm.exception.reason, FcReason.WRONG_STATE)
        self.assertEqual(self.commands(), [])
        self.ap.results[ARM] = ["drop"] * 4
        sends = []

        def first_only():
            sends.append(1)
            return len(sends) == 1
        with self.assertRaises(FcError):
            self.fc._link.command_long(ARM, 1, keep_sending=first_only)
        self.assertEqual(self.commands(), [(ARM, 0)])

    def test_accepted(self):
        self.start()
        self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0)])
        self.assertEqual(self.ap.messages("COMMAND_LONG")[0].param1, 0)

    def test_refusals_raise_with_the_result_and_are_not_retried(self):
        self.start()
        for result in (mavlink.MAV_RESULT_DENIED, mavlink.MAV_RESULT_TEMPORARILY_REJECTED,
                       mavlink.MAV_RESULT_FAILED, mavlink.MAV_RESULT_UNSUPPORTED, mavlink.MAV_RESULT_COMMAND_INT_ONLY):
            self.ap.results[ARM] = [result]
            name = mavlink.enums["MAV_RESULT"][result].name
            with self.assertRaisesRegex(FcError, name):
                self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0)] * 5)

    def test_retried_after_a_timeout_with_increasing_confirmation(self):
        self.start()
        self.ap.results[ARM] = [DROP, DROP]
        self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0), (ARM, 1), (ARM, 2)])

    def test_three_retries_then_error(self):
        self.start()
        self.ap.results[ARM] = [DROP] * 4
        with self.assertRaisesRegex(FcError, "no COMMAND_ACK after 4 attempts"):
            self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, c) for c in range(4)])

    def test_in_progress_extends_the_wait(self):
        self.start()
        self.ap.results[ARM] = [in_progress(0.6)]
        self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0)])

    def test_no_resend_after_in_progress(self):
        self.start()
        self.ap.results[ARM] = [in_progress(0, accept=False)]
        with self.assertRaisesRegex(FcError, "no COMMAND_ACK after IN_PROGRESS"):
            self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0)])

    def test_ack_for_another_system_is_ignored(self):
        self.start()
        self.ap.results[ARM] = [FOREIGN]
        self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0), (ARM, 1)])

    def test_ack_for_another_command_is_ignored(self):
        self.start()
        self.ap.results[ARM] = [OTHER_COMMAND]
        self.fc.disarm()
        self.assertEqual(self.commands(), [(ARM, 0), (ARM, 1)])


LOCK_HOLDER = """
import sys
sys.path.insert(0, sys.argv[1])
from rpanion_drone.mavlink_link import open_lock
open_lock(sys.argv[2])
print("locked", flush=True)
sys.stdin.read()
"""


class LockTest(FcCase):
    def setUp(self):
        super().setUp()
        self.ap = FakeAutopilot()
        self.addCleanup(self.ap.close)

    def drone_fc(self):
        d = Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path)
        self.addCleanup(d.close)
        return d.fc

    def test_second_process_gets_the_holder_pid(self):
        child = subprocess.Popen([sys.executable, "-c", LOCK_HOLDER, LIB, self.lock_path],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.stdin.close)
        self.assertEqual(child.stdout.readline().strip(), "locked")
        with self.assertRaisesRegex(FcError, r"in use by another process \(pid {0}\)".format(child.pid)):
            self.drone_fc()
        child.stdin.close()
        child.wait(5)
        self.assertIsNotNone(self.drone_fc())

    def test_second_handle_in_the_same_process(self):
        self.drone_fc()
        with self.assertRaisesRegex(FcError, "pid {0}".format(os.getpid())):
            FlightController(self.ap.url, self.lock_path)

    def test_released_on_close(self):
        with Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path) as d:
            d.fc.close()
        with Drone(fc_url=self.ap.url, fc_lock_path=self.lock_path) as d:
            d.fc

    def test_created_0644_and_left_empty(self):
        old = os.umask(0o077)
        try:
            self.drone_fc()
        finally:
            os.umask(old)
        st = os.stat(self.lock_path)
        self.assertEqual(st.st_mode & 0o777, 0o644)
        self.assertEqual(st.st_size, 0)

    def test_existing_read_only_file_is_used(self):
        with open(self.lock_path, "w"):
            pass
        os.chmod(self.lock_path, 0o444)
        self.assertIsNotNone(self.drone_fc())

    def test_open_errors_become_fc_error(self):
        self.lock_path = os.path.join(self.dir, "missing", "fc.lock")
        with self.assertRaisesRegex(FcError, "cannot open the d.fc lock"):
            self.drone_fc()

    @unittest.skipIf(os.geteuid() == 0, "root ignores file permissions")
    def test_unreadable_file_becomes_fc_error(self):
        with open(self.lock_path, "w"):
            pass
        os.chmod(self.lock_path, 0)
        with self.assertRaisesRegex(FcError, "Permission denied"):
            self.drone_fc()


LAZY = """
import os, sys
env = dict(os.environ)
import rpanion_drone
d = rpanion_drone.Drone(fc_url=sys.argv[1], fc_lock_path=sys.argv[2])
assert "pymavlink" not in sys.modules, "pymavlink imported with the package"
assert "rpanion_vision" not in sys.modules, "rpanion_vision imported with the package"
assert dict(os.environ) == env, "environment changed"
d.fc
assert "pymavlink" in sys.modules
d.close()
"""


class LazyImportTest(FcCase):
    def test_pymavlink_is_imported_on_the_first_use_of_d_fc(self):
        ap = FakeAutopilot()
        self.addCleanup(ap.close)
        env = dict(os.environ, PYTHONPATH=LIB)
        r = subprocess.run([sys.executable, "-c", LAZY, ap.url, self.lock_path], env=env,
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
