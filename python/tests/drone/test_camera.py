import os
import shutil
import tempfile
import threading
import time
import unittest

import numpy as np

from rpanion_vision import CtlServer, PixelFormat, RingWriter, frame_bytes

from rpanion_drone import CalibrationError, CameraError, Drone, Stamp
from rpanion_drone.camera import Camera, CameraFrame

try:
    import cv2
except ImportError:
    cv2 = None

try:
    import yaml  # noqa: F401
except ImportError:
    yaml = None

W, H = 64, 48
NS = 1_000_000_000

INFO = {
    "source": {"kind": "usb", "device": "/dev/video0", "name": "Test Cam"},
    "capture": {"width": 1280, "height": 960, "fps": 30, "format": "MJPEG"},
    "buffer": {"width": W, "height": H, "fps": 15, "format": "NV12"},
    "stream": {"width": 1280, "height": 960, "fps": 30, "codec": "H264", "bitrate_kbps": 2000,
               "transport": "RTSP", "urls": ["rtsp://127.0.0.1:8554/dev"]},
    "rotation": 0,
}

CAL_YAML = """\
image_width: 640
image_height: 480
camera_name: test
camera_matrix:
  rows: 3
  cols: 3
  data: [500.0, 0.0, 320.0, 0.0, 510.0, 240.0, 0.0, 0.0, 1.0]
distortion_model: plumb_bob
distortion_coefficients:
  rows: 1
  cols: 5
  data: [0.1, -0.05, 0.001, 0.002, 0.01]
"""


def nv12(y, uv=128):
    return bytes([y]) * (W * H) + bytes([uv]) * (W * H // 2)


class CameraCase(unittest.TestCase):
    def setUp(self):
        base = "/dev/shm" if os.path.isdir("/dev/shm") else None
        self.dir = tempfile.mkdtemp(prefix="rpd-test-", dir=base)
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "ring")
        self.ctl = os.path.join(self.dir, "ctl")
        self.writer = None
        self.server = None
        self.records = []

    def write_file(self, name, text):
        p = os.path.join(self.dir, name)
        with open(p, "w") as f:
            f.write(text)
        return p

    def producer(self, info=None, on_record=None, fmt_bytes=W * H * 3):
        self.stop_producer()
        self.writer = RingWriter(self.path, max_frame_bytes=fmt_bytes, group=None)
        self.server = CtlServer(self.ctl, info=INFO if info is None else info, group=None,
                                on_record=on_record or self.record)
        self.server.start()

    def record(self, action):
        self.records.append(action)
        return {"file": "/tmp/x.mp4"} if action == "start" else None

    def stop_producer(self):
        if self.server is not None:
            self.server.stop()
            self.server = None
        if self.writer is not None:
            self.writer.close()
            self.writer = None

    def put(self, y=0, fmt=PixelFormat.NV12, capture_ns=None, data=None):
        if data is None:
            data = nv12(y) if fmt == PixelFormat.NV12 else bytes([y]) * frame_bytes(fmt, W, H)
        seq = self.writer.write(fmt, W, H, data, time.monotonic_ns() if capture_ns is None else capture_ns)
        self.server.notify()
        return seq

    def camera(self, **kw):
        kw.setdefault("backoff_max", 0.1)
        c = Camera(self.path, self.ctl, **kw)
        self.addCleanup(c.close)
        return c

    def tearDown(self):
        self.stop_producer()


class ReadTest(CameraCase):
    def test_returns_newest_unseen_frame_and_skips_older(self):
        self.producer()
        c = self.camera()
        for y in (10, 20, 30):
            self.put(y)
        f = c.read(0)
        self.assertEqual(f.seq, 3)
        self.assertEqual(int(f.gray()[0, 0]), 30)
        self.assertIsNone(c.read(0))

    def test_timeout_returns_none(self):
        self.producer()
        c = self.camera()
        t0 = time.monotonic()
        self.assertIsNone(c.read(0.15))
        self.assertGreaterEqual(time.monotonic() - t0, 0.14)

    def test_timeout_zero_does_not_wait(self):
        self.producer()
        c = self.camera()
        t0 = time.monotonic()
        self.assertIsNone(c.read(0))
        self.assertLess(time.monotonic() - t0, 0.1)

    def test_waits_for_the_next_frame(self):
        self.producer()
        c = self.camera()
        self.put(1)
        c.read(0)
        threading.Timer(0.1, self.put, args=(2,)).start()
        t0 = time.monotonic()
        f = c.read(2.0)
        self.assertEqual(f.seq, 2)
        self.assertLess(time.monotonic() - t0, 1.0)

    def test_frame_is_a_copy_of_the_ring(self):
        self.producer()
        c = self.camera()
        self.put(7)
        f = c.read(0)
        before = f.image.copy()
        for _ in range(5):
            self.put(200)
        np.testing.assert_array_equal(f.image, before)

    def test_frame_fields_and_stamp(self):
        self.producer()
        c = self.camera()
        cap = time.monotonic_ns() - NS
        self.put(5, capture_ns=cap)
        f = c.read(0)
        self.assertIsInstance(f, CameraFrame)
        self.assertEqual((f.width, f.height, f.format), (W, H, PixelFormat.NV12))
        self.assertEqual(f.capture_ns, cap)
        self.assertEqual(f.stamp, Stamp(cap))

    def test_nv12_gray_is_the_y_plane(self):
        self.producer()
        c = self.camera()
        self.put(77)
        f = c.read(0)
        self.assertEqual(f.image.shape, (H * 3 // 2, W))
        self.assertEqual(f.gray().shape, (H, W))
        self.assertTrue((f.gray() == 77).all())

    @unittest.skipIf(cv2 is None, "OpenCV not available")
    def test_nv12_bgr(self):
        self.producer()
        c = self.camera()
        self.put(100)
        f = c.read(0)
        self.assertEqual(f.bgr().shape, (H, W, 3))
        self.assertTrue(f.bgr() is f.bgr())

    def test_gray8_frame(self):
        self.producer()
        c = self.camera()
        self.put(9, fmt=PixelFormat.GRAY8)
        f = c.read(0)
        self.assertEqual(f.gray().shape, (H, W))
        self.assertEqual(f.bgr().shape, (H, W, 3))
        self.assertTrue((f.bgr() == 9).all())

    def test_bgr_frame(self):
        self.producer()
        c = self.camera()
        data = np.zeros((H, W, 3), np.uint8)
        data[:, :, 0], data[:, :, 1], data[:, :, 2] = 10, 20, 30
        self.put(fmt=PixelFormat.BGR, data=data.tobytes())
        f = c.read(0)
        self.assertEqual(f.image.shape, (H, W, 3))
        self.assertTrue(f.bgr() is f.image)
        if cv2 is not None:
            self.assertEqual(f.gray().shape, (H, W))


class ConnectionTest(CameraCase):
    def test_producer_absent_then_appearing(self):
        c = self.camera()
        self.assertIsNone(c.info)
        self.assertFalse(c.connected)
        self.assertIsNone(c.read(0))
        self.assertIsNone(c.read(0.05))
        self.producer()
        self.put(1)
        f = c.read(2.0)
        self.assertEqual(f.seq, 1)
        self.assertTrue(c.connected)
        self.assertEqual(c.info.source.name, "Test Cam")

    def test_producer_restart_reconnects(self):
        self.producer()
        c = self.camera()
        self.put(1)
        self.put(2)
        self.assertEqual(c.read(1.0).seq, 2)
        self.stop_producer()
        self.assertIsNone(c.read(0.1))
        self.producer(info=dict(INFO, source={"kind": "csi", "name": "Second"}))
        self.put(3)
        f = c.read(3.0)
        self.assertIsNotNone(f)
        self.assertEqual(f.seq, 1)
        self.assertEqual(int(f.gray()[0, 0]), 3)
        self.assertEqual(c.info.source.name, "Second")

    def test_drone_without_producer(self):
        with Drone(vision_path=self.path, vision_ctl_path=self.ctl) as d:
            self.assertIsNone(d.camera.read(0))
            self.assertIsNone(d.camera.info)
            self.producer()
            self.put(4)
            self.assertEqual(d.camera.read(3.0).seq, 1)

    def test_drone_construction_does_not_connect(self):
        self.producer()
        d = Drone(vision_path=self.path, vision_ctl_path=self.ctl)
        self.assertEqual(self.server.count, 0)
        d.camera
        self.assertTrue(self._wait_count(1))
        d.close()
        self.assertTrue(self._wait_count(0))

    def _wait_count(self, n, timeout=2.0):
        t_end = time.monotonic() + timeout
        while time.monotonic() < t_end:
            if self.server.count == n:
                return True
            time.sleep(0.01)
        return self.server.count == n

    def test_leaving_the_block_sends_no_recording_command(self):
        self.producer()
        with Drone(vision_path=self.path, vision_ctl_path=self.ctl) as d:
            self.put(1)
            d.camera.read(1.0)
        self.assertEqual(self.records, [])

    def test_drone_camera_is_one_object(self):
        with Drone(vision_path=self.path, vision_ctl_path=self.ctl) as d:
            self.assertIs(d.camera, d.camera)


class InfoTest(CameraCase):
    def test_mapping(self):
        self.producer()
        c = self.camera()
        c.read(0)
        info = c.info
        self.assertEqual((info.source.kind, info.source.device, info.source.name),
                         ("usb", "/dev/video0", "Test Cam"))
        self.assertEqual((info.capture.width, info.capture.height, info.capture.fps, info.capture.format),
                         (1280, 960, 30, "MJPEG"))
        self.assertEqual((info.buffer.width, info.buffer.height, info.buffer.fps, info.buffer.format),
                         (W, H, 15, "NV12"))
        self.assertEqual((info.stream.codec, info.stream.bitrate_kbps, info.stream.transport),
                         ("H264", 2000, "RTSP"))
        self.assertEqual(info.stream.urls, ("rtsp://127.0.0.1:8554/dev",))
        self.assertEqual(info.rotation, 0)
        self.assertIsNone(info.calibration)

    def test_missing_fields_are_none(self):
        self.producer(info={"buffer": {"width": W, "height": H}})
        c = self.camera()
        c.read(0)
        info = c.info
        self.assertIsNone(info.source)
        self.assertIsNone(info.capture)
        self.assertIsNone(info.stream)
        self.assertIsNone(info.buffer.fps)
        self.assertIsNone(info.buffer.format)

    def test_empty_info(self):
        self.producer(info={})
        c = self.camera()
        c.read(0)
        info = c.info
        self.assertEqual((info.source, info.capture, info.buffer, info.stream), (None, None, None, None))

    def test_info_is_parsed_once_per_register(self):
        self.producer()
        c = self.camera()
        c.read(0)
        self.assertIs(c.info, c.info)


@unittest.skipIf(yaml is None, "PyYAML not available")
class CalibrationTest(CameraCase):
    def info_with(self, cal_text, **info):
        self.producer(info=dict(INFO, **info))
        c = self.camera(calibration=self.write_file("cal.yaml", cal_text))
        c.read(0)
        return c.info

    def test_scaled_to_the_buffer(self):
        cal = self.info_with(CAL_YAML).calibration
        sx = W / 640
        self.assertEqual(cal.size, (W, H))
        self.assertEqual(cal.source_size, (640, 480))
        self.assertAlmostEqual(cal.K[0, 0], 500 * sx)
        self.assertAlmostEqual(cal.K[1, 1], 510 * sx)
        self.assertAlmostEqual(cal.K[0, 2], (320 + 0.5) * sx - 0.5)
        self.assertAlmostEqual(cal.K[1, 2], (240 + 0.5) * sx - 0.5)
        np.testing.assert_allclose(cal.D, [0.1, -0.05, 0.001, 0.002, 0.01])
        np.testing.assert_array_equal(cal.K[2], [0, 0, 1])

    def test_opencv_filestorage_format(self):
        text = """%YAML:1.0
---
image_width: 640
image_height: 480
camera_matrix: !!opencv-matrix
   rows: 3
   cols: 3
   dt: d
   data: [ 5.0000000000000000e+02, 0., 3.2000000000000000e+02, 0., 5.1000000000000000e+02,
       2.4000000000000000e+02, 0., 0., 1. ]
distortion_coefficients: !!opencv-matrix
   rows: 1
   cols: 5
   dt: d
   data: [ 1.0000000000000001e-01, -5.0000000000000003e-02, 1.0000000000000000e-03,
       2.0000000000000000e-03, 1.0000000000000000e-02 ]
"""
        cal = self.info_with(text).calibration
        self.assertAlmostEqual(cal.K[0, 0], 50.0)
        self.assertEqual(cal.D.shape, (5,))

    def test_same_resolution_keeps_the_matrix(self):
        text = CAL_YAML.replace("640", str(W)).replace("480", str(H))
        cal = self.info_with(text).calibration
        self.assertAlmostEqual(cal.K[0, 0], 500.0)
        self.assertAlmostEqual(cal.K[0, 2], 320.0)

    def test_aspect_mismatch_is_an_error_and_info_stays_usable(self):
        info = self.info_with(CAL_YAML, buffer={"width": 64, "height": 36, "fps": 15, "format": "NV12"})
        self.assertEqual(info.source.name, "Test Cam")
        with self.assertRaises(CalibrationError) as cm:
            info.calibration
        self.assertIn("640x480", str(cm.exception))
        self.assertIn("64x36", str(cm.exception))

    def test_rotation_90_swaps_axes(self):
        info = self.info_with(CAL_YAML, buffer={"width": 48, "height": 64, "fps": 15, "format": "NV12"},
                              rotation=90)
        cal = info.calibration
        s = 64 / 640
        fx, fy = 500 * s, 510 * s
        cx, cy = (320 + 0.5) * s - 0.5, (240 + 0.5) * s - 0.5
        self.assertEqual(cal.size, (48, 64))
        self.assertAlmostEqual(cal.K[0, 0], fy)
        self.assertAlmostEqual(cal.K[1, 1], fx)
        self.assertAlmostEqual(cal.K[0, 2], 48 - 1 - cy)
        self.assertAlmostEqual(cal.K[1, 2], cx)

    def test_rotation_with_wrong_aspect_is_an_error(self):
        info = self.info_with(CAL_YAML, rotation=90)
        with self.assertRaises(CalibrationError):
            info.calibration

    def test_missing_file_fails_at_camera_creation(self):
        with self.assertRaises(CalibrationError):
            Camera(self.path, self.ctl, calibration=os.path.join(self.dir, "none.yaml"))

    def test_invalid_file_fails_at_camera_creation(self):
        with self.assertRaises(CalibrationError):
            Camera(self.path, self.ctl, calibration=self.write_file("bad.yaml", "a: 1\n"))

    def test_drone_calibration_argument(self):
        self.producer()
        with Drone(calibration=self.write_file("cal.yaml", CAL_YAML), vision_path=self.path,
                   vision_ctl_path=self.ctl) as d:
            d.camera.read(0)
            self.assertAlmostEqual(d.camera.info.calibration.K[0, 0], 50.0)

    def test_calibration_follows_a_new_producer_mode(self):
        self.producer()
        c = self.camera(calibration=self.write_file("cal.yaml", CAL_YAML))
        self.put(1)
        c.read(1.0)
        self.assertAlmostEqual(c.info.calibration.K[0, 0], 50.0)
        self.stop_producer()
        self.producer(info=dict(INFO, buffer={"width": 320, "height": 240, "fps": 15, "format": "NV12"}))
        t_end = time.monotonic() + 3.0
        while c.info.buffer.width != 320 and time.monotonic() < t_end:
            self.put(2)
            c.read(0.1)
        self.assertAlmostEqual(c.info.calibration.K[0, 0], 250.0)


class RecordingTest(CameraCase):
    def test_start_and_stop(self):
        self.producer()
        c = self.camera()
        reply = c.start_recording()
        self.assertEqual(reply["file"], "/tmp/x.mp4")
        c.stop_recording()
        self.assertEqual(self.records, ["start", "stop"])

    def test_error_reply_raises(self):
        def refuse(action):
            raise RuntimeError("disk full")

        self.producer(on_record=refuse)
        c = self.camera()
        with self.assertRaises(CameraError) as cm:
            c.start_recording()
        self.assertIn("disk full", str(cm.exception))

    def test_recording_not_supported_raises(self):
        self.producer()
        self.server._on_record = None
        c = self.camera()
        with self.assertRaises(CameraError):
            c.stop_recording()

    def test_producer_absent_raises(self):
        c = self.camera()
        with self.assertRaises(CameraError):
            c.start_recording()

    def test_recording_does_not_add_a_reader(self):
        self.producer()
        c = self.camera()
        c.read(0)
        n = self.server.count
        c.start_recording()
        self.assertEqual(self.server.count, n)


if __name__ == "__main__":
    unittest.main()
