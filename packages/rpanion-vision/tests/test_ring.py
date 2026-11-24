import errno
import mmap
import os
import struct
from unittest import mock
import time
import unittest

import numpy as np

from rpanion_vision import (PROTO_VERSION, PixelFormat, ProtocolError, ProtocolVersionError, RingInvalidated,
                            RingReader, RingWriter, frame_bytes, supersede)
from rpanion_vision import layout

from .helpers import TempDirCase, kill, spawn, video_gid

U16 = struct.Struct("<H")
U32 = struct.Struct("<I")


def fill_for(seq):
    return seq % 251 + 1


class LayoutTest(unittest.TestCase):
    def test_sizes(self):
        self.assertEqual(frame_bytes(PixelFormat.NV12, 640, 360), 640 * 360 * 3 // 2)
        self.assertEqual(frame_bytes(PixelFormat.GRAY8, 640, 360), 640 * 360)
        self.assertEqual(frame_bytes(PixelFormat.BGR, 640, 360), 640 * 360 * 3)
        self.assertEqual(layout.tight_layout(PixelFormat.NV12, 8, 4), ([8, 8], [0, 32]))

    def test_header_fields_fit(self):
        self.assertLessEqual(layout.GLOBAL.size, layout.SUPERSEDED_OFF)
        self.assertLessEqual(layout.LATEST_OFF + 4, layout.DATA_TYPE_OFF)
        self.assertLessEqual(layout.DATA_TYPE_OFF + 4, layout.GLOBAL_SIZE)
        self.assertEqual(layout.DATA_TYPE_OFF, 48)
        self.assertLessEqual(layout.SLOT_FIELDS_OFF + layout.SLOT_FIELDS.size, layout.SLOT_HDR_SIZE)


class RingTest(TempDirCase):
    def writer(self, max_frame_bytes=1 << 16, **kw):
        w = RingWriter(self.path, max_frame_bytes=max_frame_bytes, **kw)
        self.addCleanup(w.close)
        return w

    def reader(self, cls=RingReader, *args):
        r = cls(self.path, *args)
        self.addCleanup(r.close)
        return r

    def test_roundtrip_formats_and_seq_filter(self):
        w = self.writer()
        r = self.reader()
        self.assertIsNone(r.read(0))
        rng = np.random.default_rng(1)
        cases = [(PixelFormat.NV12, (24, 16)), (PixelFormat.GRAY8, (16, 16)), (PixelFormat.BGR, (16, 16, 3))]
        last = 0
        for fmt, shape in cases:
            img = rng.integers(0, 256, size=shape, dtype=np.uint8)
            seq = w.write(fmt, 16, 16, img, 1000 + last)
            f = r.read(last)
            self.assertEqual((f.seq, f.format, f.width, f.height, f.capture_ns), (seq, fmt, 16, 16, 1000 + last))
            self.assertEqual(f.image.shape, shape)
            np.testing.assert_array_equal(f.image, img)
            self.assertIsNone(r.read(seq))
            last = seq

    def test_invalidate_hides_last_frame_until_next_write(self):
        w = self.writer()
        img = np.full((16, 16), 7, dtype=np.uint8)
        seq = w.write(PixelFormat.GRAY8, 16, 16, img, 1)
        w.invalidate()
        r = self.reader()
        self.assertIsNone(r.read(0))
        nxt = w.write(PixelFormat.GRAY8, 16, 16, img, 2)
        self.assertEqual(nxt, seq + 1)
        self.assertEqual(r.read(0).seq, nxt)
        w.close()
        self.assertRaises(ValueError, w.invalidate)

    def test_seq_order_and_slot_rotation(self):
        w = self.writer()
        r = self.reader()
        for seq in range(1, 8):
            self.assertEqual(w.write(PixelFormat.GRAY8, 4, 4, bytes([seq]) * 16, seq), seq)
        f = r.read(0)
        self.assertEqual(f.seq, 7)
        self.assertTrue((f.image == 7).all())
        self.assertIsNone(r.read(7))
        slot_seqs = sorted(layout.SLOT_FIELDS.unpack_from(r._mm, layout.GLOBAL_SIZE + i * layout.SLOT_HDR_SIZE
                                                          + layout.SLOT_FIELDS_OFF)[0] for i in range(3))
        self.assertEqual(slot_seqs, [5, 6, 7])
        latest = layout.U32.unpack_from(r._mm, layout.LATEST_OFF)[0]
        self.assertEqual(latest, (7 - 1) % 3)

    def test_strided_planes_are_packed(self):
        w = self.writer()
        r = self.reader()
        width, height, stride = 6, 4, 8
        y = np.arange(width * height, dtype=np.uint8).reshape(height, width)
        uv = (100 + np.arange(width * height // 2, dtype=np.uint8)).reshape(height // 2, width)
        buf = np.zeros(stride * height + 4 + stride * height // 2, dtype=np.uint8)
        buf[:stride * height].reshape(height, stride)[:, :width] = y
        uv_off = stride * height + 4
        buf[uv_off:].reshape(height // 2, stride)[:, :width] = uv
        w.write(PixelFormat.NV12, width, height, buf, 1, strides=[stride, stride], offsets=[0, uv_off])
        f = r.read(0)
        np.testing.assert_array_equal(f.image, np.vstack([y, uv]))

    def test_write_validation(self):
        w = self.writer(max_frame_bytes=64)
        with self.assertRaises(ValueError):
            w.write(PixelFormat.GRAY8, 128, 128, bytes(128 * 128), 0)
        with self.assertRaises(ValueError):
            w.write(PixelFormat.NV12, 3, 2, bytes(9), 0)
        with self.assertRaises(ValueError):
            w.write(PixelFormat.GRAY8, 4, 4, bytes(16), 0, strides=[2], offsets=[0])
        with self.assertRaises(ValueError):
            w.write(PixelFormat.GRAY8, 4, 4, bytes(15), 0)
        self.assertEqual(w.seq, 0)

    def test_write_in_progress_is_not_accepted(self):
        w = self.writer()
        r = self.reader()
        w.write(PixelFormat.GRAY8, 2, 2, b"old!", 1)
        latest = layout.U32.unpack_from(w._mm, layout.LATEST_OFF)[0]
        hdr = layout.GLOBAL_SIZE + latest * layout.SLOT_HDR_SIZE
        ver = layout.U64.unpack_from(w._mm, hdr)[0]
        layout.U64.pack_into(w._mm, hdr, ver + 1)  # writer inside the slot
        self.assertIsNone(r.read(0))
        self.assertGreater(r.torn, 0)
        layout.U64.pack_into(w._mm, hdr, ver)
        self.assertEqual(r.read(0).image.tobytes(), b"old!")

    def test_odd_version_in_next_slot_does_not_hide_latest(self):
        w = self.writer()
        r = self.reader()
        w.write(PixelFormat.GRAY8, 2, 2, b"done", 1)
        nxt = layout.GLOBAL_SIZE + 1 * layout.SLOT_HDR_SIZE
        layout.U64.pack_into(w._mm, nxt, 1)  # writer died inside slot 1
        f = r.read(0)
        self.assertEqual((f.seq, f.image.tobytes()), (1, b"done"))
        self.assertEqual(r.torn, 0)

    def _check_against_writer_process(self, slots, seconds=1.0):
        p, _ = spawn("writer", self.path, "-", seconds + 1.5, 0, 640, 360, slots)
        self.addCleanup(kill, p)
        r = self.reader()
        seen = bad = last = 0
        t_end = time.monotonic() + seconds
        while time.monotonic() < t_end:
            f = r.read(last)
            if f is None:
                continue
            self.assertGreater(f.seq, last)
            seen += 1
            last = f.seq
            if f.capture_ns != f.seq * 1000 or not (f.image == fill_for(f.seq)).all():
                bad += 1
        self.assertGreater(seen, 20)
        self.assertEqual(bad, 0, "accepted {0} inconsistent frames of {1} ({2} retries)".format(bad, seen, r.torn))
        return r

    def test_torn_write_detected_across_processes(self):
        # one slot: the writer keeps overwriting the slot being copied
        r = self._check_against_writer_process(slots=1)
        self.assertGreater(r.torn, 0)

    def test_seq_increases_across_processes(self):
        self._check_against_writer_process(slots=3, seconds=0.5)

    def test_mode_0640_and_group_video(self):
        gid = video_gid()
        if gid is None:
            self.skipTest("group video missing or this user is not a member")
        w = self.writer()
        st = os.stat(self.path)
        self.assertEqual(st.st_mode & 0o777, 0o640)
        self.assertEqual(st.st_gid, gid)
        self.assertTrue(w.group_set)
        self.assertEqual(os.listdir(self.dir), ["ring"])  # no temp file left

    def test_full_filesystem_raises_enospc_and_leaves_no_file(self):
        err = OSError(errno.ENOSPC, "No space left on device")
        with mock.patch("os.posix_fallocate", side_effect=err) as fa:
            with self.assertRaisesRegex(OSError, "not enough space") as cm:
                RingWriter(self.path, max_frame_bytes=1 << 16)
        self.assertEqual(cm.exception.errno, errno.ENOSPC)
        self.assertEqual(fa.call_args[0][1], 0)
        self.assertGreater(fa.call_args[0][2], 2 * (1 << 16))
        self.assertFalse(os.path.exists(self.path))
        self.assertEqual([n for n in os.listdir(self.dir) if n.endswith(".tmp")], [])

    def test_fallocate_unsupported_is_ignored(self):
        with mock.patch("os.posix_fallocate", side_effect=OSError(errno.EOPNOTSUPP, "unsupported")):
            w = self.writer()
        w.write(PixelFormat.GRAY8, 4, 4, bytes(16), 1)

    def test_missing_group_keeps_process_group(self):
        w = self.writer(group="rpv-no-such-group")
        st = os.stat(self.path)
        self.assertFalse(w.group_set)
        self.assertEqual(st.st_mode & 0o777, 0o640)
        self.assertEqual(st.st_gid, os.getegid())

    def test_replace_sets_superseded_and_keeps_old_mapping(self):
        w1 = self.writer()
        w1.write(PixelFormat.GRAY8, 2, 2, b"aaaa", 1)
        old = self.reader()
        self.assertFalse(old.superseded)
        w2 = self.writer(max_frame_bytes=1 << 20)
        self.assertNotEqual(w1.generation, w2.generation)
        self.assertTrue(old.superseded)
        with self.assertRaises(RingInvalidated) as cm:
            old.read(0)
        self.assertEqual(cm.exception.reason, "superseded")
        # the old file was renamed over, not truncated: its whole mapping stays readable
        self.assertEqual(len(bytes(old._mm[-4096:])), 4096)
        new = self.reader()
        self.assertEqual(new.generation, w2.generation)
        self.assertIsNone(new.read(0))
        w1.write(PixelFormat.GRAY8, 2, 2, b"bbbb", 2)  # late write into the old file is not visible
        self.assertIsNone(new.read(0))
        w1.close()  # does not unlink the replacement
        self.assertEqual(os.stat(self.path).st_ino, new.ino[1])

    def test_close_marks_superseded_and_unlinks(self):
        w = RingWriter(self.path, max_frame_bytes=64)
        r = self.reader()
        w.close()
        self.assertFalse(os.path.exists(self.path))
        self.assertTrue(r.superseded)

    def test_seq_backwards_invalidates(self):
        w = self.writer()
        r = self.reader()
        w.write(PixelFormat.GRAY8, 2, 2, b"aaaa", 1)
        with self.assertRaises(RingInvalidated) as cm:
            r.read(last_seq=10)
        self.assertEqual(cm.exception.reason, "seq")

    def test_latest_lagging_by_one_is_not_a_reset(self):
        w = self.writer()
        r = self.reader()
        w.write(PixelFormat.GRAY8, 2, 2, b"aaaa", 1)
        w.write(PixelFormat.GRAY8, 2, 2, b"bbbb", 2)
        layout.U32.pack_into(w._mm, layout.LATEST_OFF, 0)  # slot 1 done, latest not yet stored
        self.assertIsNone(r.read(last_seq=2))

    def _patch_header(self, offset, fmt, value):
        fd = os.open(self.path, os.O_RDWR)
        try:
            mm = mmap.mmap(fd, layout.GLOBAL_SIZE)
            fmt.pack_into(mm, offset, value)
            mm.close()
        finally:
            os.close(fd)

    def test_wrong_major_version_refused(self):
        self.writer()
        self._patch_header(4, U16, PROTO_VERSION + 1)
        with self.assertRaises(ProtocolVersionError) as cm:
            RingReader(self.path)
        self.assertIn("protocol version {0}".format(PROTO_VERSION + 1), str(cm.exception))

    def test_other_minor_version_accepted(self):
        self.writer()
        self._patch_header(6, U16, 7)
        self.assertEqual(self.reader().proto_minor, 7)

    def test_proto_version(self):
        self.assertEqual((layout.PROTO_VERSION, layout.PROTO_MINOR), (1, 1))

    def test_writer_sets_data_type_image(self):
        self.writer()
        with open(self.path, "rb") as fh:
            head = fh.read(layout.GLOBAL_SIZE)
        self.assertEqual(U32.unpack_from(head, layout.DATA_TYPE_OFF)[0], layout.DataType.IMAGE)
        self.assertEqual(layout.DataType.IMAGE, 0)

    def test_zero_data_type_of_older_ring_is_image(self):
        w = self.writer()
        self._patch_header(layout.DATA_TYPE_OFF, U32, 0)
        w.write(PixelFormat.GRAY8, 2, 2, b"aaaa", 1)
        self.assertEqual(self.reader().read().seq, 1)

    def test_unknown_data_type_refused(self):
        self.writer()
        self._patch_header(layout.DATA_TYPE_OFF, U32, 5)
        with self.assertRaises(ProtocolError) as cm:
            RingReader(self.path)
        self.assertIn("unknown data_type 5", str(cm.exception))

    def test_not_a_ring(self):
        with open(self.path, "wb") as fh:
            fh.write(bytes(8192))
        with self.assertRaises(ProtocolError):
            RingReader(self.path)
        self.assertFalse(supersede(self.path))
        with open(self.path, "rb") as fh:
            self.assertEqual(fh.read(), bytes(8192))


class SlowReaderTest(TempDirCase):
    """A reader preempted inside the copy; see "Ring of three slots" in docs/video.md."""

    class HalfCopyReader(RingReader):
        """Copies the first half, runs `pause` on the first attempt, copies the rest."""

        def __init__(self, path, pause):
            super().__init__(path)
            self.pause = pause
            self.attempts = 0
            self.first_copy = None

        def _copy_payload(self, idx, fields):
            self.attempts += 1
            fmt, width, height, n = fields[2], fields[3], fields[4], fields[5]
            base = self.data_offset + idx * self.slot_capacity
            half = n // 2
            first = bytes(self._mm[base:base + half])
            if self.attempts == 1:
                self.pause()
            second = bytes(self._mm[base + half:base + n])
            out = np.frombuffer(first + second, dtype=np.uint8).reshape(height, width)
            if self.attempts == 1:
                self.first_copy = out
            return out

    def _writer_with_frames(self, count):
        w = RingWriter(self.path, max_frame_bytes=64 * 64)
        self.addCleanup(w.close)
        for _ in range(count):
            self._write(w)
        return w

    @staticmethod
    def _write(w):
        seq = w.seq + 1
        w.write(PixelFormat.GRAY8, 64, 64, bytes([fill_for(seq)]) * 4096, seq * 1000)

    def test_two_periods_inside_copy_need_no_retry(self):
        w = self._writer_with_frames(1)
        r = self.HalfCopyReader(self.path, lambda: (self._write(w), self._write(w)))
        self.addCleanup(r.close)
        f = r.read(0)
        self.assertEqual((f.seq, r.attempts, r.torn), (1, 1, 0))
        self.assertTrue((f.image == fill_for(1)).all())

    def test_three_periods_inside_copy_retry_without_torn_frame(self):
        w = self._writer_with_frames(1)
        r = self.HalfCopyReader(self.path, lambda: [self._write(w) for _ in range(3)])
        self.addCleanup(r.close)
        f = r.read(0)
        # the discarded first copy really was torn
        self.assertNotEqual(r.first_copy[0, 0], r.first_copy[-1, -1])
        self.assertEqual((f.seq, r.attempts, r.torn), (4, 2, 1))
        self.assertTrue((f.image == fill_for(4)).all())

    def test_slow_reader_against_writer_process(self):
        rate = 200.0
        p, _ = spawn("writer", self.path, "-", 2.0, rate, 320, 240)
        self.addCleanup(kill, p)
        r = self.HalfCopyReader(self.path, lambda: time.sleep(4 / rate))
        self.addCleanup(r.close)
        last = reads = 0
        while reads < 10:
            r.attempts = 0
            f = r.read(last)
            if f is None:
                time.sleep(0.002)
                continue
            reads += 1
            last = f.seq
            self.assertEqual(f.capture_ns, f.seq * 1000)
            self.assertTrue((f.image == fill_for(f.seq)).all(), "torn frame accepted")
        self.assertGreater(r.torn, 0)


if __name__ == "__main__":
    unittest.main()
