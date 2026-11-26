import unittest

import numpy as np

from rpanion_drone import CalibrationError
from rpanion_drone.calibration import CalibrationFile, fit_calibration, parse_calibration

try:
    import yaml  # noqa: F401
except ImportError:
    yaml = None

K0 = np.array([[500.0, 0.0, 320.0], [0.0, 510.0, 240.0], [0.0, 0.0, 1.0]])
D0 = np.array([0.1, -0.05, 0.001, 0.002, 0.01])


def project(K, D, X):
    """Pinhole projection with plumb_bob distortion (k1, k2, p1, p2, k3)."""
    x, y = X[0] / X[2], X[1] / X[2]
    r2 = x * x + y * y
    k1, k2, p1, p2, k3 = D
    radial = 1 + k1 * r2 + k2 * r2 ** 2 + k3 * r2 ** 3
    xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x)
    yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y
    p = K @ np.array([xd, yd, 1.0])
    return p[:2]


def file(K=K0, D=D0, size=(640, 480), model="plumb_bob"):
    return CalibrationFile(K=K.copy(), D=D.copy(), size=size, model=model)


class FitTest(unittest.TestCase):
    def test_scaling_projects_to_the_scaled_pixel(self):
        # pixel centres at integer coordinates: u' = (u + 0.5) * s - 0.5
        cal = fit_calibration(file(), 320, 240)
        X = np.array([0.3, -0.2, 2.0])
        u = project(K0, D0, X)
        np.testing.assert_allclose(project(cal.K, cal.D, X), (u + 0.5) * 0.5 - 0.5)

    def test_non_uniform_scale_within_tolerance(self):
        cal = fit_calibration(file(), 427, 320)
        self.assertEqual(cal.size, (427, 320))

    def test_aspect_mismatch(self):
        with self.assertRaises(CalibrationError):
            fit_calibration(file(), 640, 360)

    def test_rotations_match_the_rotated_image(self):
        # pixel map of a clockwise rotation of an unrotated w x h image
        w, h = 320, 240
        maps = {
            0: (lambda p: p, np.eye(2), (w, h)),
            90: (lambda p: np.array([h - 1 - p[1], p[0]]), np.array([[0, -1], [1, 0]]), (h, w)),
            180: (lambda p: np.array([w - 1 - p[0], h - 1 - p[1]]), -np.eye(2), (w, h)),
            270: (lambda p: np.array([p[1], w - 1 - p[0]]), np.array([[0, 1], [-1, 0]]), (h, w)),
        }
        base = fit_calibration(file(), w, h)
        rng = np.random.default_rng(1)
        for rot, (pix, R2, (bw, bh)) in maps.items():
            cal = fit_calibration(file(), bw, bh, rot)
            self.assertEqual(cal.size, (bw, bh))
            R3 = np.eye(3)
            R3[:2, :2] = R2
            for _ in range(20):
                X = np.array([rng.uniform(-1, 1), rng.uniform(-1, 1), 2.0])
                expected = pix(project(base.K, base.D, X))
                np.testing.assert_allclose(project(cal.K, cal.D, R3 @ X), expected, atol=1e-9, err_msg=str(rot))

    def test_rotation_by_90_swaps_focal_lengths(self):
        cal = fit_calibration(file(), 240, 320, 90)
        self.assertAlmostEqual(cal.K[0, 0], 510 * 0.5)
        self.assertAlmostEqual(cal.K[1, 1], 500 * 0.5)

    def test_rotation_aspect_is_checked_before_rotation(self):
        with self.assertRaises(CalibrationError):
            fit_calibration(file(), 320, 240, 90)

    def test_invalid_rotation(self):
        with self.assertRaises(CalibrationError):
            fit_calibration(file(), 320, 240, 45)

    def test_fisheye_distortion_is_not_rotated(self):
        d = np.array([0.1, 0.01, 0.002, 0.003])
        cal = fit_calibration(file(D=d, model="equidistant"), 240, 320, 90)
        np.testing.assert_array_equal(cal.D, d)

    def test_arrays_are_read_only_and_the_file_is_untouched(self):
        f = file()
        cal = fit_calibration(f, 320, 240, 180)
        with self.assertRaises(ValueError):
            cal.K[0, 0] = 1.0
        np.testing.assert_array_equal(f.K, K0)
        np.testing.assert_array_equal(f.D, D0)


@unittest.skipIf(yaml is None, "PyYAML not available")
class ParseTest(unittest.TestCase):
    def test_camera_info_yaml_format(self):
        f = parse_calibration(
            "image_width: 640\nimage_height: 480\ndistortion_model: rational_polynomial\n"
            "camera_matrix: {rows: 3, cols: 3, data: [500, 0, 320, 0, 510, 240, 0, 0, 1]}\n"
            "distortion_coefficients: {rows: 1, cols: 8, data: [0.1, 0, 0, 0, 0, 0, 0, 0]}\n")
        self.assertEqual(f.size, (640, 480))
        self.assertEqual(f.model, "rational_polynomial")
        self.assertEqual(f.D.shape, (8,))
        np.testing.assert_array_equal(f.K, K0)

    def test_camera_info_message_keys(self):
        f = parse_calibration("width: 640\nheight: 480\nk: [500, 0, 320, 0, 510, 240, 0, 0, 1]\nd: [0, 0, 0, 0, 0]\n")
        np.testing.assert_array_equal(f.K, K0)

    def test_wrong_matrix_size(self):
        with self.assertRaises(CalibrationError):
            parse_calibration("image_width: 640\nimage_height: 480\ncamera_matrix: {data: [1, 2, 3]}\n"
                              "distortion_coefficients: {data: [0]}\n")

    def test_missing_size(self):
        with self.assertRaises(CalibrationError):
            parse_calibration("camera_matrix: {data: [1, 0, 0, 0, 1, 0, 0, 0, 1]}\n"
                              "distortion_coefficients: {data: [0]}\n")

    def test_not_a_mapping(self):
        with self.assertRaises(CalibrationError):
            parse_calibration("- 1\n- 2\n")


if __name__ == "__main__":
    unittest.main()
