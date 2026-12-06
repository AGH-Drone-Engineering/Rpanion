import unittest
from unittest import mock

import numpy as np

from rpanion_drone import CalibrationError, CameraError, Drone
from rpanion_drone.types import Calibration, CameraInfo


def info(calibration=None, error=None):
    return CameraInfo(source=None, capture=None, buffer=None, stream=None, rotation=0, raw={},
                      _calibration=calibration, _calibration_error=error)


class LandingTargetPixelTest(unittest.TestCase):
    def drone(self, camera_info):
        d = Drone()
        camera = mock.Mock(info=camera_info)
        fc = mock.Mock()
        fc._landing_target.return_value = "altitude"
        patches = [mock.patch.object(Drone, "camera", new_callable=mock.PropertyMock, return_value=camera),
                   mock.patch.object(Drone, "fc", new_callable=mock.PropertyMock, return_value=fc)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return d, fc

    def test_landing_target_pixel_height(self):
        try:
            import cv2  # noqa: F401
        except ImportError:
            self.skipTest("OpenCV is not installed")
        K = np.array([[500.0, 0.0, 300.0], [0.0, 510.0, 250.0], [0.0, 0.0, 1.0]])
        cal = Calibration(K=K, D=np.zeros(5), size=(640, 480), source_size=(640, 480))
        d, fc = self.drone(info(cal))
        self.assertEqual(d.landing_target_pixel(400.0, 100.0, height=5.0), "altitude")
        args, kwargs = fc._landing_target.call_args
        self.assertAlmostEqual(args[0], np.arctan(100.0 / 500.0), places=9)
        self.assertAlmostEqual(args[1], np.arctan(-150.0 / 510.0), places=9)
        self.assertEqual(kwargs, {"height": 5.0})

    def test_landing_target_pixel_passes_angles(self):
        try:
            import cv2  # noqa: F401
        except ImportError:
            self.skipTest("OpenCV is not installed")
        K = np.array([[500.0, 0.0, 300.0], [0.0, 510.0, 250.0], [0.0, 0.0, 1.0]])
        cal = Calibration(K=K, D=np.zeros(5), size=(640, 480), source_size=(640, 480))
        d, fc = self.drone(info(cal))
        fc._landing_target.return_value = "given"
        self.assertEqual(d.landing_target_pixel(300.0, 250.0, height=10), "given")
        args, kwargs = fc._landing_target.call_args
        self.assertAlmostEqual(args[0], 0.0, places=9)
        self.assertAlmostEqual(args[1], 0.0, places=9)
        self.assertEqual(kwargs, {"height": 10})

    def test_hover_above_pixel_passes_angles(self):
        try:
            import cv2  # noqa: F401
        except ImportError:
            self.skipTest("OpenCV is not installed")
        K = np.array([[500.0, 0.0, 300.0], [0.0, 510.0, 250.0], [0.0, 0.0, 1.0]])
        cal = Calibration(K=K, D=np.zeros(5), size=(640, 480), source_size=(640, 480))
        d, fc = self.drone(info(cal))
        self.assertIsNone(d.hover_above_pixel(300.0, 250.0, above=1))
        args, kwargs = fc._hover_above.call_args
        self.assertAlmostEqual(args[0], 0.0, places=9)
        self.assertAlmostEqual(args[1], 0.0, places=9)
        self.assertEqual(args[2:], (1, None))
        self.assertEqual(kwargs, {})

    def test_non_finite_pixel(self):
        d, fc = self.drone(info())
        for args in ((float("nan"), 1.0), (1.0, float("inf")), (1.0, 1.0, float("nan"))):
            with self.assertRaises(ValueError):
                d.landing_target_pixel(*args)
        fc._landing_target.assert_not_called()

    def test_no_calibration(self):
        d, fc = self.drone(info())
        with self.assertRaises(CalibrationError):
            d.landing_target_pixel(1, 1)
        fc._landing_target.assert_not_called()

    def test_calibration_does_not_fit(self):
        d, fc = self.drone(info(error=CalibrationError("aspect")))
        with self.assertRaises(CalibrationError):
            d.landing_target_pixel(1, 1)
        fc._landing_target.assert_not_called()

    def test_camera_info_not_available(self):
        d, fc = self.drone(None)
        with self.assertRaises(CameraError):
            d.landing_target_pixel(1, 1)
        fc._landing_target.assert_not_called()


if __name__ == "__main__":
    unittest.main()
