import mmap
import os
import socket
import struct
import threading
import time
import unittest

import numpy as np

from rpanion_vision import (PROTO_VERSION, CtlServer, Frame, PixelFormat, ProtocolError, ProtocolVersionError,
                            RingWriter, VisionReader)
from rpanion_vision.control import MAX_MSG

from .helpers import TempDirCase, kill, spawn, wait_for

try:
    import cv2
except ImportError:
    cv2 = None

W, H = 64, 48


def gray_frame(value):
    return bytes([value]) * (W * H)


class ReaderCase(TempDirCase):
    def setUp(self):
        super().setUp()
        self.counts = []

    def server(self, info=None):
        s = CtlServer(self.ctl, info=info or {"name": "test"}, on_count=self.counts.append)
        s.start()
        self.addCleanup(s.stop)
        return s

    def writer(self, max_frame_bytes=W * H * 3):
        w = RingWriter(self.path, max_frame_bytes=max_frame_bytes)
        self.addCleanup(w.close)
        return w

    def reader(self, **kw):
        kw.setdefault("backoff_max", 0.1)
        r = VisionReader(self.path, self.ctl, **kw)
        self.addCleanup(r.close)
        return r

    @staticmethod
    def put(w, srv, value, fmt=PixelFormat.GRAY8):
        seq = w.write(fmt, W, H, gray_frame(value), time.monotonic_ns())
        srv.notify()
        return seq


class ReadTest(ReaderCase):
    def test_info_and_listener_count(self):
        srv = self.server(info={"buffer": [W, H]})
        self.writer()
        r = self.reader()
        self.assertTrue(r.connected)
        self.assertEqual(r.info, {"buffer": [W, H]})
        self.assertEqual(srv.count, 1)
        r.close()
        self.assertTrue(wait_for(lambda: srv.count == 0))
        with VisionReader(self.path, self.ctl):
            self.assertTrue(wait_for(lambda: srv.count == 1))
        self.assertTrue(wait_for(lambda: self.counts == [1, 0, 1, 0]))
        with self.assertRaises(ValueError):
            r.read(0)

    def test_timeout_zero_does_not_block(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        t = time.monotonic()
        self.assertIsNone(r.read(timeout=0))
        self.assertLess(time.monotonic() - t, 0.05)
        self.put(w, srv, 5)
        f = r.read(timeout=0)
        self.assertEqual((f.seq, f.image[0, 0]), (1, 5))
        t = time.monotonic()
        self.assertIsNone(r.read(timeout=0))
        self.assertLess(time.monotonic() - t, 0.05)

    def test_timeout_zero_without_producer(self):
        r = self.reader()
        self.assertFalse(r.connected)
        self.assertIsNone(r.info)
        t = time.monotonic()
        self.assertIsNone(r.read(0))
        self.assertLess(time.monotonic() - t, 0.05)

    def test_read_wakes_on_write(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        timer = threading.Timer(0.2, self.put, (w, srv, 9))
        timer.start()
        self.addCleanup(timer.cancel)
        t = time.monotonic()
        f = r.read(timeout=3.0)
        elapsed = time.monotonic() - t
        self.assertEqual(f.image[0, 0], 9)
        self.assertGreaterEqual(elapsed, 0.15)
        self.assertLess(elapsed, 1.0)

    def test_read_without_timeout_waits_for_frame(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        timer = threading.Timer(0.1, self.put, (w, srv, 3))
        timer.start()
        self.addCleanup(timer.cancel)
        self.assertEqual(r.read().image[0, 0], 3)

    def test_newest_frame_skips_older_and_stale_notifications(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        for v in range(1, 11):
            self.put(w, srv, v)
        f = r.read(1.0)
        self.assertEqual((f.seq, f.image[0, 0]), (10, 10))
        t = time.monotonic()
        self.assertIsNone(r.read(0.1))
        self.assertGreaterEqual(time.monotonic() - t, 0.09)

    def test_invalidated_ring_gives_no_old_frame(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        self.put(w, srv, 1)
        self.assertEqual(r.read(1.0).image[0, 0], 1)
        r.close()
        w.invalidate()
        r2 = self.reader()
        self.assertIsNone(r2.read(0.2))
        self.put(w, srv, 2)
        f = r2.read(1.0)
        self.assertEqual((f.seq, f.image[0, 0]), (2, 2))

    def test_frame_is_a_copy(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        self.put(w, srv, 1)
        f = r.read(1.0)
        self.assertTrue(f.image.flags.writeable)  # views of the read-only mapping are not
        for v in (2, 3, 4):
            self.put(w, srv, v)
        self.assertTrue((f.image == 1).all())
        f.image[:] = 0  # writable, does not touch shared memory
        self.assertEqual(r.read(1.0).image[0, 0], 4)

    def test_ring_created_after_register(self):
        srv = self.server()
        r = self.reader()
        self.assertIsNone(r.read(0.05))
        self.assertEqual(srv.count, 1)
        w = self.writer()
        self.put(w, srv, 7)
        self.assertEqual(r.read(1.0).image[0, 0], 7)

    def test_producer_started_after_reader(self):
        r = self.reader()
        self.assertIsNone(r.read(0.05))
        srv = self.server()
        w = self.writer()
        threading.Timer(0.05, self.put, (w, srv, 8)).start()
        f = r.read(2.0)
        self.assertIsNotNone(f)
        self.assertEqual(r.info, {"name": "test"})


class ReconnectTest(ReaderCase):
    def test_new_generation_refreshes_info(self):
        srv = self.server(info={"name": "first"})
        w1 = self.writer()
        r = self.reader()
        self.put(w1, srv, 1)
        self.assertEqual(r.read(1.0).seq, 1)
        self.assertEqual(r.info, {"name": "first"})
        srv.set_info({"name": "second"})
        w2 = self.writer()
        self.put(w2, srv, 2)
        self.assertEqual(r.read(1.0).seq, 1)
        self.assertEqual(r.info, {"name": "second"})
        self.assertTrue(wait_for(lambda: srv.count == 1))

    def test_superseded_ring_is_reopened(self):
        srv = self.server()
        w1 = self.writer()
        r = self.reader()
        for v in (1, 2, 3):
            self.put(w1, srv, v)
        self.assertEqual(r.read(1.0).seq, 3)
        gen1 = r.generation
        w2 = self.writer()
        self.put(w2, srv, 42)
        f = r.read(1.0)
        self.assertEqual((f.seq, f.image[0, 0]), (1, 42))
        self.assertNotEqual(r.generation, gen1)
        self.assertEqual(r.generation, w2.generation)
        self.assertTrue(wait_for(lambda: srv.count == 1))

    def test_writer_closed_then_recreated(self):
        srv = self.server()
        w1 = self.writer()
        r = self.reader()
        self.put(w1, srv, 1)
        self.assertEqual(r.read(1.0).seq, 1)
        w1.close()
        self.assertIsNone(r.read(0.05))
        w2 = self.writer()
        self.put(w2, srv, 2)
        f = r.read(1.0)
        self.assertEqual((f.seq, f.image[0, 0]), (1, 2))

    def test_producer_process_killed_and_restarted(self):
        p1, line = spawn("writer", self.path, self.ctl, 0, 100, W, H)
        self.addCleanup(kill, p1)
        gen1 = int(line.split()[1])
        r = self.reader()
        f = r.read(2.0)
        self.assertIsNotNone(f)
        while f.seq < 5:
            f = r.read(2.0)
        self.assertEqual((r.generation, r.info["pid"]), (gen1, p1.pid))
        kill(p1)  # SIGKILL: no superseded flag, control socket EOF
        self.assertIsNone(r.read(0.1))
        self.assertFalse(r.connected)
        p2, line = spawn("writer", self.path, self.ctl, 0, 100, W, H)
        self.addCleanup(kill, p2)
        gen2 = int(line.split()[1])
        f = r.read(2.0)
        self.assertIsNotNone(f)
        self.assertEqual((r.generation, r.info["pid"]), (gen2, p2.pid))
        self.assertEqual(f.image[0, 0], f.seq % 251 + 1)
        self.assertEqual(f.capture_ns, f.seq * 1000)

    def test_seq_going_backwards_reconnects(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        self.put(w, srv, 1)
        self.assertEqual(r.read(1.0).seq, 1)
        r._last_seq = 100  # as if the same file had been rewritten from seq 1
        self.put(w, srv, 2)
        f = r.read(1.0)
        self.assertEqual((f.seq, f.image[0, 0]), (2, 2))
        self.assertTrue(wait_for(lambda: self.counts == [1, 0, 1]))


class PermissionTest(ReaderCase):
    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_unreadable_ring_raises_permission_error(self):
        self.server()
        self.writer()
        os.chmod(self.path, 0)
        with self.assertRaisesRegex(PermissionError, "group video"):
            VisionReader(self.path, self.ctl)

    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_read_raises_permission_error_and_recovers(self):
        srv = self.server()
        w = self.writer()
        r = self.reader()
        self.put(w, srv, 1)
        self.assertEqual(r.read(1.0).seq, 1)
        w2 = self.writer()
        os.chmod(self.path, 0)
        self.put(w2, srv, 2)
        with self.assertRaisesRegex(PermissionError, "group video"):
            r.read(1.0)
        os.chmod(self.path, 0o640)
        self.assertEqual(r.read(1.0).seq, 1)


class VersionTest(ReaderCase):
    def test_ring_with_other_major_version_raises(self):
        self.server()
        self.writer()
        fd = os.open(self.path, os.O_RDWR)
        mm = mmap.mmap(fd, 64)
        struct.pack_into("<H", mm, 4, PROTO_VERSION + 1)
        mm.close()
        os.close(fd)
        with self.assertRaises(ProtocolVersionError):
            VisionReader(self.path, self.ctl)

    def test_ring_with_unknown_data_type_raises(self):
        self.server()
        self.writer()
        fd = os.open(self.path, os.O_RDWR)
        mm = mmap.mmap(fd, 64)
        struct.pack_into("<I", mm, 48, 2)
        mm.close()
        os.close(fd)
        with self.assertRaisesRegex(ProtocolError, "unknown data_type 2"):
            VisionReader(self.path, self.ctl)

    def test_control_socket_with_other_major_version_raises(self):
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        srv.bind(self.ctl)
        srv.listen(1)
        self.addCleanup(srv.close)

        def answer():
            conn, _ = srv.accept()
            conn.recv(MAX_MSG)
            conn.send(b'{"ok": true, "proto": [%d, 0], "info": {}}' % (PROTO_VERSION + 1))
            conn.recv(MAX_MSG)  # until the reader closes
            conn.close()
        t = threading.Thread(target=answer, daemon=True)
        t.start()
        with self.assertRaisesRegex(ProtocolVersionError, "protocol version {0}.0".format(PROTO_VERSION + 1)):
            VisionReader(self.path, self.ctl)
        t.join(2)
        self.assertFalse(t.is_alive())


class FrameTest(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(3)
        self.nv12 = rng.integers(0, 256, size=(H * 3 // 2, W), dtype=np.uint8)
        self.gray = rng.integers(0, 256, size=(H, W), dtype=np.uint8)
        self.bgr = rng.integers(0, 256, size=(H, W, 3), dtype=np.uint8)

    def test_nv12_gray_is_a_view_of_y(self):
        f = Frame(self.nv12, PixelFormat.NV12, W, H, 1, 0)
        g = f.gray()
        self.assertEqual(g.shape, (H, W))
        self.assertTrue(np.shares_memory(g, f.image))
        self.assertIs(f.gray(), g)

    def test_gray8(self):
        f = Frame(self.gray, PixelFormat.GRAY8, W, H, 1, 0)
        self.assertIs(f.gray(), f.image)
        b = f.bgr()
        self.assertEqual(b.shape, (H, W, 3))
        np.testing.assert_array_equal(b[:, :, 1], self.gray)
        self.assertIs(f.bgr(), b)

    def test_bgr_passthrough(self):
        f = Frame(self.bgr, PixelFormat.BGR, W, H, 1, 0)
        self.assertIs(f.bgr(), f.image)

    @unittest.skipIf(cv2 is None, "OpenCV not installed")
    def test_cv2_conversions(self):
        f = Frame(self.nv12, PixelFormat.NV12, W, H, 1, 0)
        b = f.bgr()
        np.testing.assert_array_equal(b, cv2.cvtColor(self.nv12, cv2.COLOR_YUV2BGR_NV12))
        self.assertIs(f.bgr(), b)
        f = Frame(self.bgr, PixelFormat.BGR, W, H, 1, 0)
        g = f.gray()
        np.testing.assert_array_equal(g, cv2.cvtColor(self.bgr, cv2.COLOR_BGR2GRAY))
        self.assertIs(f.gray(), g)


if __name__ == "__main__":
    unittest.main()
