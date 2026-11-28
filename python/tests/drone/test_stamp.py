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
    def test_arducopter_numbers(self):
        self.assertEqual([m.number for m in (FlightMode.EXTERNAL, FlightMode.AUTO, FlightMode.LOITER,
                                             FlightMode.RTL, FlightMode.LAND)], [4, 3, 5, 6, 9])

    def test_from_number(self):
        self.assertIs(FlightMode.from_number(4), FlightMode.EXTERNAL)
        other = FlightMode.from_number(16)
        self.assertEqual((other.name, other.number), ("OTHER", 16))
        self.assertEqual(other, FlightMode.from_number(16))
        self.assertNotEqual(other, FlightMode.from_number(17))
        self.assertEqual(str(other), "OTHER(16)")
        self.assertEqual(str(FlightMode.EXTERNAL), "EXTERNAL")


if __name__ == "__main__":
    unittest.main()
