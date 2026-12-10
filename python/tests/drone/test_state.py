"""Parameter reads, HOME_POSITION and the landed state for both autopilots."""

import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason

from .fake_autopilot import FcCase

PX4 = mavlink.MAV_AUTOPILOT_PX4
REQUEST_MESSAGE = mavlink.MAV_CMD_REQUEST_MESSAGE


class ParamTest(FcCase):
    def test_read_param_ardupilot_float(self):
        self.start()
        self.ap.params["PLND_ENABLED"] = (1.0, mavlink.MAV_PARAM_TYPE_REAL32)
        self.assertEqual(self.fc._link.read_param("PLND_ENABLED"), 1.0)
        req = self.ap.messages("PARAM_REQUEST_READ")[0]
        self.assertEqual(req.param_index, -1)

    def test_read_param_px4_int32_bytewise(self):
        self.start(autopilot=PX4)
        self.ap.params["COM_RC_IN_MODE"] = (2, mavlink.MAV_PARAM_TYPE_INT32)
        self.ap.px4_bytewise = True
        self.assertEqual(self.fc._link.read_param("COM_RC_IN_MODE"), 2)

    def test_read_param_px4_real32_is_not_reinterpreted(self):
        self.start(autopilot=PX4)
        self.ap.params["MPC_XY_VEL_MAX"] = (12.5, mavlink.MAV_PARAM_TYPE_REAL32)
        self.assertEqual(self.fc._link.read_param("MPC_XY_VEL_MAX"), 12.5)

    def test_read_param_timeout(self):
        self.start()
        with self.assertRaises(FcError) as cm:
            self.fc._link.read_param("NOPE")
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)
        self.assertEqual(len(self.ap.messages("PARAM_REQUEST_READ")), 4)

    def test_missing_param_on_px4(self):
        self.start(autopilot=PX4)
        started = time.monotonic()
        self.assertIsNone(self.fc._link.read_param("VTE_EN", missing_ok=True))
        self.assertLess(time.monotonic() - started, 0.15)
        self.assertIsNone(self.fc._optional_param("VTE_EN"))
        self.assertIsNone(self.fc._optional_param("VTE_EN"))
        self.assertEqual(len(self.ap.messages("PARAM_REQUEST_READ")), 2)

    def test_param_is_cached(self):
        self.start()
        self.ap.params["A"] = (3.0, mavlink.MAV_PARAM_TYPE_REAL32)
        self.assertEqual(self.fc._param("A"), 3.0)
        self.assertEqual(self.fc._param("A"), 3.0)
        self.assertEqual(len(self.ap.messages("PARAM_REQUEST_READ")), 1)


class HomeTest(FcCase):
    def test_home_is_requested_once_when_missing(self):
        self.start()
        self.ap.home = (1.5, -2.5, 0.25)
        self.ap.home_delay = 0.2
        start = time.monotonic()
        self.assertEqual(self.fc._home_ned(), (1.5, -2.5, 0.25))
        self.assertLess(time.monotonic() - start, 1.0)
        self.assertEqual(self.fc._home_ned(), (1.5, -2.5, 0.25))
        requests = [m for m in self.ap.messages("COMMAND_LONG") if m.command == REQUEST_MESSAGE]
        self.assertEqual([m.param1 for m in requests], [242.0])

    def test_home_from_stream_needs_no_request(self):
        self.start()
        self.ap.send_home(4, 5, 6)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._home is not None))
        self.assertEqual(self.fc._home_ned(), (4, 5, 6))
        self.assertEqual([m for m in self.ap.messages("COMMAND_LONG") if m.command == REQUEST_MESSAGE], [])

    def test_home_missing_raises_no_telemetry(self):
        self.start()
        with mock.patch("rpanion_drone.fc.HOME_WAIT_S", 0.3):
            with self.assertRaises(FcError) as cm:
                self.fc._home_ned()
        self.assertEqual(cm.exception.reason, FcReason.NO_TELEMETRY)


class LandedTest(FcCase):
    def landed(self, value):
        self.ap.send_extended_sys_state(value)
        self.assertTrue(self.ap.wait_for(lambda: self.fc._landed_ns is not None))
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.landed == {1: True, 2: False, 3: False, 4: False,
                                                                          0: None}[value]))

    def test_landed_states(self):
        self.start()
        self.assertIsNone(self.fc.state.landed)
        for value in (1, 2, 3, 4, 0):
            self.landed(value)

    def test_stale_message_is_unknown(self):
        self.start()
        self.landed(1)
        real = time.monotonic_ns
        with mock.patch("rpanion_drone.fc.time.monotonic_ns", lambda: real() + 3_000_000_000):
            self.assertIsNone(self.fc.state.landed)

    def test_disconnected_is_unknown(self):
        self.start()
        self.landed(1)
        self.ap.heartbeats = False
        self.assertTrue(self.ap.wait_for(lambda: not self.fc.state.connected, timeout=4))
        self.assertIsNone(self.fc.state.landed)



class LandedIntervalTest(FcCase):
    """ArduCopter 4.6 sends EXTENDED_SYS_STATE in no stream group: the facade asks for 5 Hz."""

    def requests(self):
        with self.ap.lock:
            return [(m.param1, m.param2) for m in self.ap.interval_requests]

    def test_requested_once_on_ardupilot(self):
        self.start()
        self.assertTrue(self.ap.wait_for(lambda: self.requests() == [(245.0, 200000.0)], 1.0))
        time.sleep(1.0)
        self.assertEqual(self.requests(), [(245.0, 200000.0)])
        cmd = self.ap.interval_requests[0]
        self.assertEqual((cmd.command, cmd.target_system, cmd.target_component),
                         (mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 1, 1))

    def test_not_requested_on_px4(self):
        self.start(autopilot=PX4)
        time.sleep(1.0)
        self.assertEqual(self.requests(), [])

    def test_requested_again_after_a_reboot(self):
        self.start()
        self.ap.position = (0.0, 0.0, 0.0)
        self.assertTrue(self.ap.wait_for(lambda: len(self.requests()) == 1, 1.0))
        time.sleep(1.2)
        self.ap.boot_ns = time.monotonic_ns()
        self.assertTrue(self.ap.wait_for(lambda: len(self.requests()) == 2, 1.0))
        time.sleep(0.5)
        self.assertEqual(len(self.requests()), 2)

    def test_retried_without_ack(self):
        self.start(wait=False)
        self.ap.results[mavlink.MAV_CMD_SET_MESSAGE_INTERVAL] = ["drop"]
        self.ap.heartbeats = True
        self.assertTrue(self.ap.wait_for(lambda: len(self.requests()) == 2, 2.0))
        self.assertEqual([m.confirmation for m in self.ap.interval_requests], [0, 1])


if __name__ == "__main__":
    unittest.main()
