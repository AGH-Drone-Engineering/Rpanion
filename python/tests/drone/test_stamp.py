import time
import unittest

from rpanion_drone import FlightMode, Stamp


class StampTest(unittest.TestCase):
    def test_now_is_monotonic(self):
        before = time.monotonic_ns()
        stamp = Stamp.now()
        self.assertLessEqual(before, stamp.mono_ns)
        self.assertLessEqual(stamp.mono_ns, time.monotonic_ns())

    def test_difference_in_seconds(self):
        self.assertAlmostEqual(Stamp(52_000_000_000) - Stamp(50_000_000_000), 2.0)

    def test_mono_seconds(self):
        self.assertAlmostEqual(Stamp(1_500_000_000).mono, 1.5)


class FlightModeTest(unittest.TestCase):
    def test_other_mode(self):
        other = FlightMode.other("CIRCLE")
        self.assertEqual((other.name, other.fc_name), ("OTHER", "CIRCLE"))
        self.assertEqual(other, FlightMode.other("CIRCLE"))
        self.assertNotEqual(other, FlightMode.other("DRIFT"))
        self.assertEqual(str(other), "OTHER(CIRCLE)")
        self.assertEqual(str(FlightMode.EXTERNAL), "EXTERNAL")

    def test_settable(self):
        self.assertEqual(FlightMode.SETTABLE, {FlightMode.EXTERNAL, FlightMode.AUTO, FlightMode.LOITER,
                                               FlightMode.RTL, FlightMode.LAND})


if __name__ == "__main__":
    unittest.main()
