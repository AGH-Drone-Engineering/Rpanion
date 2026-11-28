"""Pose histories, autopilot boot time to CLOCK_MONOTONIC, and pose_at."""

import math
import time
import unittest

from rpanion_drone import Stamp
from rpanion_drone.fc import ClockSync, History, _lerp, _slerp, euler_to_quat, quat_to_euler

from .fake_autopilot import FcCase

NS = 1_000_000_000
MS = 1_000_000


def yaw_of(q):
    return quat_to_euler(q)[2]


class HistoryTest(unittest.TestCase):
    def test_exact_sample(self):
        h = History(_lerp)
        h.add(10 * NS, (1.0, 2.0, 3.0))
        self.assertEqual(h.at(10 * NS), (1.0, 2.0, 3.0))

    def test_linear_position(self):
        h = History(_lerp)
        h.add(10 * NS, (0.0, 0.0, 0.0))
        h.add(12 * NS, (2.0, 4.0, 6.0))
        self.assertEqual(h.at(11 * NS), (1.0, 2.0, 3.0))
        self.assertAlmostEqual(h.at(10 * NS + NS // 4)[0], 0.25)

    def test_slerp_half_way_is_half_the_angle(self):
        h = History(_slerp)
        h.add(0, euler_to_quat(0, 0, 0.0))
        h.add(NS, euler_to_quat(0, 0, math.pi / 2))
        q = h.at(NS // 2)
        self.assertAlmostEqual(yaw_of(q), math.pi / 4)
        self.assertAlmostEqual(math.sqrt(sum(c * c for c in q)), 1.0)

    def test_slerp_takes_the_short_way(self):
        h = History(_slerp)
        h.add(0, euler_to_quat(0, 0, math.radians(170)))
        h.add(NS, euler_to_quat(0, 0, math.radians(-170)))
        self.assertAlmostEqual(abs(yaw_of(h.at(NS // 2))), math.pi, places=6)

    def test_slerp_nearly_equal_orientations(self):
        h = History(_slerp)
        h.add(0, euler_to_quat(0, 0, 0.0))
        h.add(NS, euler_to_quat(0, 0, 1e-6))
        self.assertAlmostEqual(math.sqrt(sum(c * c for c in h.at(NS // 2))), 1.0)

    def test_euler_roundtrip(self):
        for angles in ((0.1, -0.2, 2.5), (-0.3, 0.4, -3.0), (0.0, 0.0, 0.0)):
            for a, b in zip(quat_to_euler(euler_to_quat(*angles)), angles):
                self.assertAlmostEqual(a, b)

    def test_none_outside_the_range(self):
        h = History(_lerp)
        self.assertIsNone(h.at(5 * NS))
        h.add(10 * NS, (0.0,))
        h.add(11 * NS, (1.0,))
        self.assertIsNone(h.at(10 * NS - 1))
        self.assertIsNone(h.at(11 * NS + 1))
        self.assertIsNotNone(h.at(11 * NS))

    def test_keeps_five_seconds(self):
        h = History(_lerp, 5 * NS)
        for i in range(101):
            h.add(i * NS // 10, (float(i),))
        self.assertIsNone(h.at(4 * NS))
        self.assertIsNotNone(h.at(5 * NS))
        self.assertEqual(len(h), 51)

    def test_rejects_samples_that_are_not_newer(self):
        h = History(_lerp)
        self.assertTrue(h.add(10 * NS, (0.0,)))
        self.assertFalse(h.add(10 * NS, (1.0,)))
        self.assertFalse(h.add(9 * NS, (1.0,)))
        self.assertEqual(len(h), 1)


class ClockSyncTest(unittest.TestCase):
    def test_offset_is_the_lower_envelope(self):
        c = ClockSync()
        base = 100 * NS
        for i, delay in enumerate((30, 5, 12, 2, 40, 8)):
            c.update(i * 20 * MS, base + i * 20 * MS + delay * MS)
        self.assertEqual(c.offset, base + 2 * MS)

    def test_old_minimum_leaves_the_window(self):
        c = ClockSync(window_ns=1 * NS)
        base = 100 * NS
        c.update(0, base + 1 * MS)
        for i in range(1, 30):
            c.update(i * 100 * MS, base + i * 100 * MS + 4 * MS)
        self.assertEqual(c.offset, base + 4 * MS)

    def test_follows_a_drifting_clock(self):
        c = ClockSync(window_ns=1 * NS)
        base = 100 * NS
        for i in range(100):
            # the autopilot clock runs 100 ppm slow
            c.update(i * 100 * MS, base + i * 100 * MS + i * 10_000)
        self.assertEqual(c.offset, base + 99 * 10_000 - 9 * 10_000)

    def test_boot_time_going_back_resets(self):
        c = ClockSync()
        self.assertFalse(c.update(50 * NS, 100 * NS))
        self.assertFalse(c.update(51 * NS, 101 * NS))
        self.assertTrue(c.update(1 * NS, 102 * NS))
        self.assertEqual(c.offset, 101 * NS)

    def test_small_step_back_is_not_a_reboot(self):
        c = ClockSync()
        c.update(50 * NS, 100 * NS)
        self.assertFalse(c.update(50 * NS - 500 * MS, 100 * NS + 1 * MS))
        self.assertEqual(c.offset, 50 * NS)
        self.assertTrue(c.update(48 * NS, 100 * NS + 2 * MS))

    def test_no_offset_before_the_first_sample(self):
        self.assertIsNone(ClockSync().offset)


class PoseAtTest(FcCase):
    def setUp(self):
        super().setUp()
        self.start()
        # autopilot booted 10 s ago
        self.ap.boot_ns = time.monotonic_ns() - 10 * NS

    def feed(self, count=10, period=0.02):
        """Position north = autopilot seconds since boot, yaw = 0.1 rad per second."""
        for _ in range(count):
            ms = self.ap.boot_ms()
            self.ap.send_position(ms / 1000.0, 1.0, -2.0, boot_ms=ms)
            self.ap.send_attitude(0.01, -0.02, (ms / 1000.0) * 0.1, boot_ms=ms)
            time.sleep(period)
        self.assertTrue(self.ap.wait_for(lambda: len(self.fc._positions) >= count))

    def test_capture_time_maps_to_autopilot_time(self):
        t0 = time.monotonic_ns()
        self.feed()
        t = Stamp(t0 + 100 * MS)
        pose = self.fc.pose_at(t)
        self.assertEqual(pose.stamp, t)
        expected = (t.mono_ns - self.ap.boot_ns) / NS
        # link delay on localhost is well below 5 ms
        self.assertAlmostEqual(pose.north, expected, delta=0.005)
        self.assertAlmostEqual(pose.yaw, expected * 0.1, delta=0.0005)
        self.assertAlmostEqual(pose.east, 1.0)
        self.assertAlmostEqual(pose.down, -2.0)
        self.assertAlmostEqual(pose.roll, 0.01)
        self.assertAlmostEqual(pose.pitch, -0.02)

    def test_accepts_integer_monotonic_time(self):
        t0 = time.monotonic_ns()
        self.feed()
        self.assertIsNotNone(self.fc.pose_at(t0 + 100 * MS))
        with self.assertRaises(TypeError):
            self.fc.pose_at(1.5)

    def test_none_outside_the_history(self):
        self.assertIsNone(self.fc.pose_at(Stamp.now()))
        t0 = time.monotonic_ns()
        self.feed()
        self.assertIsNone(self.fc.pose_at(Stamp(t0 - NS)))
        self.assertIsNone(self.fc.pose_at(Stamp(time.monotonic_ns() + NS)))

    def test_position_and_attitude_are_separate_histories(self):
        boot = []
        for _ in range(5):
            boot.append(self.ap.boot_ms())
            self.ap.send_position(1.0, 0.0, 0.0, boot_ms=boot[-1])
            time.sleep(0.02)
        self.assertTrue(self.ap.wait_for(lambda: len(self.fc._positions) == 5))
        t = Stamp(self.ap.boot_ns + boot[2] * MS)
        self.assertIsNone(self.fc.pose_at(t))
        self.assertIsNone(self.fc.pose)
        # attitude older than the newest position is not an autopilot reboot
        for ms in boot:
            self.ap.send_attitude(0.0, 0.0, 0.5, boot_ms=ms)
        self.assertTrue(self.ap.wait_for(lambda: len(self.fc._attitudes) == 5))
        self.assertEqual(len(self.fc._positions), 5)
        self.assertAlmostEqual(self.fc.pose_at(t).yaw, 0.5)
        self.assertAlmostEqual(self.fc.pose.yaw, 0.5)

    def test_latest_pose(self):
        self.feed(count=3)
        pose = self.fc.pose
        self.assertAlmostEqual(pose.north, (pose.stamp.mono_ns - self.ap.boot_ns) / NS, delta=0.005)

    def test_autopilot_reboot_clears_the_history(self):
        t0 = time.monotonic_ns()
        self.feed()
        self.assertIsNotNone(self.fc.pose_at(Stamp(t0 + 100 * MS)))
        self.ap.boot_ns = time.monotonic_ns() - 2 * NS
        self.feed(count=5)
        self.assertIsNone(self.fc.pose_at(Stamp(t0 + 100 * MS)))
        self.assertEqual(len(self.fc._positions), 5)
        t = Stamp(time.monotonic_ns() - 40 * MS)
        self.assertAlmostEqual(self.fc.pose_at(t).north, (t.mono_ns - self.ap.boot_ns) / NS, delta=0.005)


if __name__ == "__main__":
    unittest.main()
