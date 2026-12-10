"""PX4 OFFBOARD: setpoint stream behind EXTERNAL."""

import math
import threading
import time
import unittest
from unittest import mock

from pymavlink.dialects.v20 import ardupilotmega as mavlink

from rpanion_drone import FcError, FcReason, FlightMode
from rpanion_drone import fc as fc_module
from rpanion_drone.fc import TYPE_MASK_POSITION_YAW
from rpanion_drone.setpoints import Setpoint, SetpointLoop

from .fake_autopilot import FcCase

PX4 = mavlink.MAV_AUTOPILOT_PX4
POSCTL = 3 << 16
IN_AIR, ON_GROUND = mavlink.MAV_LANDED_STATE_IN_AIR, mavlink.MAV_LANDED_STATE_ON_GROUND
ARM = mavlink.MAV_CMD_COMPONENT_ARM_DISARM
OFFBOARD = 6 << 16
LOITER = 4 << 16 | 3 << 24
THREAD = "rpanion-fc-setpoints"


def wait(predicate, timeout=2.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


def loop_threads():
    return [t for t in threading.enumerate() if t.name == THREAD]


class OffboardCase(FcCase):
    def px4(self, mode=POSCTL):
        self.start(autopilot=PX4, mode=mode)

    def pose(self, north=0.0, east=0.0, down=0.0, yaw=0.0):
        self.ap.send_position(north, east, down)
        self.ap.send_attitude(0.0, 0.0, yaw)

        def arrived():
            p = self.fc.pose
            return p is not None and (p.north, p.east, p.down) == (north, east, down) and abs(p.yaw - yaw) < 1e-5
        self.assertTrue(self.ap.wait_for(arrived), "no pose")

    def external(self, north=1.0, east=2.0, down=-3.0, yaw=0.0):
        """EXTERNAL set disarmed on the ground at (north, east, 0), then armed in the air at the given pose."""
        self.px4()
        self.pose(north, east, 0.0, yaw)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.landed_state = IN_AIR
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed and self.fc.state.landed is False))
        self.pose(north, east, down, yaw)

    def setpoints(self):
        return self.ap.messages("SET_POSITION_TARGET_LOCAL_NED")

    def target(self, north, east, down, yaw):
        """Waits for a setpoint with these values and checks its frame and mask."""
        def match(sp):
            return all(abs(a - b) < 1e-4 for a, b in zip((sp.x, sp.y, sp.z, sp.yaw), (north, east, down, yaw)))
        self.assertTrue(self.ap.wait_for(lambda: self.setpoints() and match(self.setpoints()[-1]), 1.0),
                        "last setpoint {0}".format(self.setpoints()[-1:]))
        sp = self.setpoints()[-1]
        self.assertEqual((sp.coordinate_frame, sp.type_mask), (mavlink.MAV_FRAME_LOCAL_NED, TYPE_MASK_POSITION_YAW))
        self.assertEqual((sp.target_system, sp.target_component), (1, 1))

    def assert_silent(self):
        time.sleep(0.2)
        sent = len(self.setpoints())
        time.sleep(0.5)
        self.assertEqual(len(self.setpoints()), sent)
        self.assertEqual(loop_threads(), [])



class OffboardTest(OffboardCase):
    def test_stream_starts_before_the_mode_command(self):
        self.external()
        with self.ap.lock:
            received = [m for m in self.ap.received
                        if m.get_type() in ("SET_POSITION_TARGET_LOCAL_NED", "COMMAND_LONG")]
        first_command = next(i for i, m in enumerate(received) if m.get_type() == "COMMAND_LONG")
        self.assertEqual(received[first_command].command, mavlink.MAV_CMD_DO_SET_MODE)
        self.assertGreater(first_command, 0)
        sp = received[0]
        self.assertEqual((sp.x, sp.y, sp.z, sp.yaw), (1.0, 2.0, 0.0, 0.0))
        self.assertEqual(self.ap.mode, OFFBOARD)
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_old_mode_heartbeats_during_the_switch_keep_the_stream(self):
        self.px4()
        self.pose(1.0, 2.0, -3.0)
        self.ap.stale_heartbeats = 3
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(len(loop_threads()), 1)
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))

    def test_fake_px4_refuses_offboard_without_setpoints(self):
        self.px4()
        with self.assertRaises(FcError) as cm:
            self.fc._link.command_long(mavlink.MAV_CMD_DO_SET_MODE, 1, 6, 0)
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)

    def test_stream_rate(self):
        self.external()
        start = time.monotonic()
        time.sleep(1.2)
        with self.ap.lock:
            times = list(self.ap.setpoint_times)
        count = sum(1 for t in times if start + 0.1 <= t < start + 1.1)
        self.assertTrue(8 <= count <= 12, count)

    def test_goto_and_move_replace_the_target(self):
        self.external(1.0, 2.0, -3.0, math.pi / 2)
        self.fc._goto_local(10.0, -5.0, -20.0, yaw=0.3)
        self.target(10.0, -5.0, -20.0, 0.3)
        self.fc._goto_local(7.0, 8.0, -9.0)
        self.target(7.0, 8.0, -9.0, math.pi / 2)
        # relative to the pose, not to the previous target
        self.fc.move(forward=2.0, right=1.0, up=1.0, yaw=0.5)
        self.target(0.0, 4.0, -4.0, math.pi / 2 + 0.5)
        self.fc.move(forward=1.0)
        self.target(1.0, 3.0, -3.0, math.pi / 2)
        self.assertEqual(len(loop_threads()), 1)

    def test_set_mode_external_on_the_ground_disarmed(self):
        self.px4()
        self.pose(1.0, 2.0, 0.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        with self.ap.lock:
            received = [m for m in self.ap.received
                        if m.get_type() in ("SET_POSITION_TARGET_LOCAL_NED", "COMMAND_LONG")]
        first_command = next(i for i, m in enumerate(received) if m.get_type() == "COMMAND_LONG")
        self.assertEqual((received[first_command].command, received[first_command].param2),
                         (mavlink.MAV_CMD_DO_SET_MODE, 6))
        self.assertGreater(first_command, 0)
        self.assertEqual({(m.x, m.y, m.z) for m in received[:first_command]}, {(1.0, 2.0, 0.0)})
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)

    def test_set_mode_external_in_the_air_replaces_the_target(self):
        self.external()
        self.fc._goto_local(5.0, 5.0, -5.0, 0.0)
        self.target(5.0, 5.0, -5.0, 0.0)
        self.pose(9.0, 9.0, -9.0, 0.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.target(9.0, 9.0, -9.0, 0.0)
        self.assertEqual(len(loop_threads()), 1)

    def test_px4_takeoff_target_then_arm(self):
        self.px4()
        self.ap.position = (1.0, 2.0, 0.0)
        self.pose(1.0, 2.0, 0.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc.takeoff(5)
        self.assertIs(self.fc.state.armed, True)
        with self.ap.lock:
            received = [m for m in self.ap.received
                        if m.get_type() == "SET_POSITION_TARGET_LOCAL_NED"
                        or (m.get_type() == "COMMAND_LONG" and m.command == ARM)]
        arm = next(i for i, m in enumerate(received) if m.get_type() == "COMMAND_LONG")
        self.assertAlmostEqual(received[arm - 1].z, -5.0)
        self.assertNotIn(mavlink.MAV_CMD_NAV_TAKEOFF, [c for c, _ in self.commands()])
        self.assertTrue(self.ap.wait_for(lambda: abs(self.fc.pose.down + 5.0) < 1e-6))
        self.assertEqual(self.ap.mode, OFFBOARD)
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assertEqual(self.fc._op, ("point", Setpoint(1.0, 2.0, -5.0, 0.0)))

    def test_px4_refused_arm_resets_the_target(self):
        self.px4()
        self.ap.position = (1.0, 2.0, 0.0)
        self.pose(1.0, 2.0, 0.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.ap.results[ARM] = [mavlink.MAV_RESULT_DENIED]
        with self.assertRaises(FcError) as cm:
            self.fc.takeoff(5)
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))
        self.assertEqual({sp.z for sp in self.setpoints()[sent + 1:]}, {0.0})
        self.assertEqual(self.ap.position, (1.0, 2.0, 0.0))

    def test_px4_failed_takeoff_send_resets_the_target(self):
        self.px4()
        self.ap.position = (1.0, 2.0, 0.0)
        self.pose(1.0, 2.0, 0.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        # the stream thread keeps the original send
        with mock.patch.object(self.fc, "_send_setpoint", side_effect=OSError("link down")):
            with self.assertRaises(OSError):
                self.fc.takeoff(5)
        self.assertEqual(self.fc._setpoints.target, Setpoint(1.0, 2.0, 0.0, 0.0))
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))
        self.assertEqual({sp.z for sp in self.setpoints()[sent + 1:]}, {0.0})
        self.assertNotIn(ARM, [c for c, _ in self.commands()])

    def test_px4_second_takeoff_after_landing(self):
        self.external()
        # PX4 shows OFFBOARD again in the disarmed heartbeat after a landing
        self.ap.landed_state = ON_GROUND
        self.ap.position = (1.0, 2.0, 0.0)
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False and self.fc.state.landed is True))
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assert_silent()
        self.pose(1.0, 2.0, 0.0)
        with self.ap.lock:
            before = len(self.ap.received)
        self.fc.takeoff(5)
        self.assertIs(self.fc.state.armed, True)
        with self.ap.lock:
            received = [m for m in self.ap.received[before:]
                        if m.get_type() in ("SET_POSITION_TARGET_LOCAL_NED", "COMMAND_LONG")]
        commands = [(i, m) for i, m in enumerate(received) if m.get_type() == "COMMAND_LONG"]
        (mode_i, mode), (arm_i, arm) = commands[:2]
        self.assertEqual((mode.command, mode.param2, arm.command, arm.param1),
                         (mavlink.MAV_CMD_DO_SET_MODE, 6, ARM, 1))
        # stream at the current position before OFFBOARD, the climb target before the arm
        self.assertGreater(mode_i, 0)
        self.assertEqual({(m.x, m.y, m.z) for m in received[:mode_i]}, {(1.0, 2.0, 0.0)})
        self.assertAlmostEqual(received[arm_i - 1].z, -5.0)
        self.assertEqual(len(loop_threads()), 1)
        self.assertTrue(self.ap.wait_for(lambda: abs(self.fc.pose.down + 5.0) < 1e-6))

    def test_stream_stops_at_a_disarm(self):
        self.external()
        self.ap.armed = False
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed is False))
        self.assertEqual(self.fc.state.mode, FlightMode.EXTERNAL)
        self.assert_silent()

    def test_stop_on_mode_change_by_someone_else(self):
        self.external()
        self.ap.armed = True
        self.ap.set_mode_now(LOITER)
        changed = time.monotonic()
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        time.sleep(0.5)
        with self.ap.lock:
            last = self.ap.setpoint_times[-1]
        self.assertLessEqual(last - changed, 0.3)
        self.assertEqual(loop_threads(), [])

    def test_stop_after_own_mode_change(self):
        self.external()
        self.fc.land()
        self.assertEqual(loop_threads(), [])
        self.assert_silent()

    def test_stop_on_close(self):
        self.external()
        self.fc.close()
        self.assertEqual(loop_threads(), [])
        self.assert_silent()

    def test_failed_switch_stops_the_stream(self):
        self.px4()
        self.pose()
        self.ap.results[mavlink.MAV_CMD_DO_SET_MODE] = [mavlink.MAV_RESULT_DENIED]
        with self.assertRaises(FcError) as cm:
            self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(cm.exception.reason, FcReason.REJECTED)
        self.assertTrue(self.setpoints())
        self.assert_silent()

    def test_unconfirmed_switch_stops_the_stream(self):
        self.px4()
        self.pose()
        self.ap.apply_modes = False
        with mock.patch.object(fc_module, "MODE_CONFIRM_TIMEOUT_S", 0.3):
            with self.assertRaises(FcError) as cm:
                self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(cm.exception.reason, FcReason.TIMEOUT)
        self.assert_silent()

    def test_second_set_mode_external_keeps_one_thread(self):
        self.external()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(len(loop_threads()), 1)

    def test_target_kept_when_telemetry_stops(self):
        self.px4()
        stop = threading.Event()

        def positions():
            while not stop.wait(0.05):
                self.ap.send_position(1.0, 2.0, -3.0)
        feeder = threading.Thread(target=positions, daemon=True)
        feeder.start()
        self.addCleanup(feeder.join)
        self.addCleanup(stop.set)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.pose(1.0, 2.0, -3.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc._goto_local(4.0, 5.0, -6.0, 0.0)
        stop.set()
        time.sleep(fc_module.TELEMETRY_MAX_AGE_S + 0.5)
        sent = len(self.setpoints())
        time.sleep(0.5)
        later = self.setpoints()[sent:]
        self.assertGreaterEqual(len(later), 3)
        self.assertEqual({(sp.x, sp.y, sp.z, sp.yaw) for sp in later}, {(4.0, 5.0, -6.0, 0.0)})

    def test_motion_in_offboard_set_elsewhere_starts_the_stream(self):
        self.px4(mode=OFFBOARD)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.fc._goto_local(1.0, 1.0, -1.0, 0.0)
        self.target(1.0, 1.0, -1.0, 0.0)
        self.ap.set_mode_now(LOITER)
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.mode == FlightMode.LOITER))
        self.assert_silent()

    def test_ardupilot_has_no_stream(self):
        self.start(mode=5)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.give_pose()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.fc._goto_local(1.0, 2.0, -3.0, 0.0)
        time.sleep(0.5)
        self.assertEqual(len(self.setpoints()), 1)
        self.assertEqual(loop_threads(), [])
        self.fc.move(forward=1.0)
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) == 2))
        self.assertEqual(self.setpoints()[-1].coordinate_frame, mavlink.MAV_FRAME_LOCAL_NED)


class LinkLossTest(OffboardCase):
    def gap(self, seconds, mode=OFFBOARD):
        self.ap.heartbeats = False
        time.sleep(seconds)
        self.ap.mode = mode
        self.ap.heartbeats = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.connected))

    def test_stream_stops_three_seconds_after_the_last_heartbeat(self):
        self.external()
        self.ap.heartbeats = False
        lost = time.monotonic()
        time.sleep(fc_module.CONNECTION_TIMEOUT_S - 0.4)
        self.assertEqual(len(loop_threads()), 1)
        self.assertTrue(self.ap.wait_for(lambda: loop_threads() == [], 1.0))
        with self.ap.lock:
            last = self.ap.setpoint_times[-1]
        self.assertLess(last - lost, fc_module.CONNECTION_TIMEOUT_S + 0.2)
        self.assert_silent()

    def test_one_missed_1hz_heartbeat_keeps_the_stream(self):
        # PX4 sends its heartbeat at 1 Hz: one lost packet and 0.5 s of link jitter make a 2.5 s gap
        self.start(autopilot=PX4, mode=POSCTL, heartbeat_period=1.0)
        self.ap.armed = True
        self.assertTrue(self.ap.wait_for(lambda: self.fc.state.armed))
        self.pose(1.0, 2.0, -3.0)
        self.fc.set_mode(FlightMode.EXTERNAL)
        time.sleep(0.5)
        self.ap.late_s = 0.5
        self.ap.skip_heartbeats = 1
        time.sleep(3.5)
        self.assertEqual(len(loop_threads()), 1)
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))

    def test_reconnect_in_offboard_needs_a_new_command(self):
        self.external()
        self.gap(fc_module.CONNECTION_TIMEOUT_S + 0.5)
        self.assert_silent()
        self.fc.set_mode(FlightMode.EXTERNAL)
        self.assertEqual(len(loop_threads()), 1)

    def test_short_gap_keeps_the_stream(self):
        self.external()
        self.gap(2.3)
        self.assertEqual(len(loop_threads()), 1)
        sent = len(self.setpoints())
        self.assertTrue(self.ap.wait_for(lambda: len(self.setpoints()) >= sent + 3, 1.0))


class SetpointLoopTest(unittest.TestCase):
    def test_stops_when_not_alive(self):
        sent = []
        alive = [True]
        loop = SetpointLoop(sent.append, period_s=0.02, alive=lambda: alive[0])
        self.addCleanup(loop.stop)
        loop.start(Setpoint(1.0, 2.0, 3.0, 0.0))
        self.assertTrue(wait(lambda: len(sent) >= 3))
        with self.assertLogs("rpanion_drone.setpoints", "WARNING"):
            alive[0] = False
            self.assertTrue(wait(lambda: not loop.running))
        count = len(sent)
        time.sleep(0.1)
        self.assertEqual(len(sent), count)
        self.assertEqual(loop_threads(), [])
        self.assertIsNone(loop.target)
        loop.start(Setpoint(4.0, 0.0, 0.0, 0.0))
        self.assertTrue(loop.running)

    def test_send_error_does_not_end_the_loop(self):
        sent = []

        def send(target):
            sent.append(target)
            if len(sent) in (2, 3):
                raise OSError("link down")
        loop = SetpointLoop(send, period_s=0.02)
        self.addCleanup(loop.stop)
        with self.assertLogs("rpanion_drone.setpoints", "ERROR") as logs:
            loop.start(Setpoint(1.0, 2.0, 3.0, 0.0))
            deadline = time.monotonic() + 2.0
            while len(sent) < 5 and time.monotonic() < deadline:
                time.sleep(0.01)
        self.assertGreaterEqual(len(sent), 5)
        self.assertEqual(len(logs.records), 1)
        [thread] = loop_threads()
        self.assertTrue(thread.daemon)
        loop.stop()
        self.assertFalse(loop.running)
        self.assertEqual(loop_threads(), [])

    def test_first_send_error_reaches_the_caller(self):
        def send(target):
            raise OSError("link down")
        loop = SetpointLoop(send)
        with self.assertRaises(OSError):
            loop.start(Setpoint(1.0, 2.0, 3.0, 0.0))
        self.assertFalse(loop.running)
        self.assertIsNone(loop.target)
        self.assertEqual(loop_threads(), [])

    def test_start_on_a_running_loop_replaces_the_target(self):
        sent = []
        loop = SetpointLoop(sent.append, period_s=0.02)
        self.addCleanup(loop.stop)
        loop.start(Setpoint(1.0, 0.0, 0.0, 0.0))
        loop.start(Setpoint(2.0, 0.0, 0.0, 0.0))
        loop.set(Setpoint(3.0, 0.0, 0.0, 0.0))
        self.assertEqual(loop.target, Setpoint(3.0, 0.0, 0.0, 0.0))
        self.assertEqual(len(loop_threads()), 1)
        loop.stop()
        self.assertIsNone(loop.target)
