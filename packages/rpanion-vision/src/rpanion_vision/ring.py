"""Ring of frame slots in a shared-memory file: one writer, many readers.

Each slot has its own seqlock: the writer makes the slot version odd, copies
the payload, writes the slot header and makes the version even again. A
reader accepts a copy only if the version was even and unchanged across the
copy. CPython has no memory-barrier primitive; the cross-process tests in
tests/test_ring.py exercise this on the target CPU.
"""
import errno
import grp
import mmap
import os
from typing import Optional, Sequence

import numpy as np

from .layout import (DATA_ALIGN, DATA_TYPE_OFF, DEFAULT_GROUP, DEFAULT_SLOTS, GLOBAL, GLOBAL_SIZE,
                     LATEST_OFF, MAGIC, NO_SLOT, PROTO_MINOR, PROTO_VERSION, RING_MODE, SLOT_FIELDS,
                     SLOT_FIELDS_OFF, SLOT_HDR_SIZE, SUPERSEDED_OFF, U32, U64, DataType, PixelFormat, align,
                     frame_bytes, header_size, plane_shapes, tight_layout)


class ProtocolError(RuntimeError):
    """The file or the control socket does not speak this protocol."""


class ProtocolVersionError(ProtocolError):
    """The producer uses a different major protocol version."""


class RingInvalidated(Exception):
    """The mapped ring is no longer valid for this reader.

    reason: "superseded" (the writer replaced or closed it) or "seq" (seq went backwards).
    """

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def _cv2():
    try:
        import cv2
    except ImportError as exc:
        raise ImportError("OpenCV (cv2) is required for this pixel format conversion") from exc
    return cv2


class Frame:
    """One frame copied out of the ring."""

    __slots__ = ("image", "format", "width", "height", "seq", "capture_ns", "_gray", "_bgr")

    def __init__(self, image: np.ndarray, fmt: PixelFormat, width: int, height: int, seq: int, capture_ns: int):
        self.image = image
        self.format = PixelFormat(fmt)
        self.width = width
        self.height = height
        self.seq = seq
        self.capture_ns = capture_ns
        self._gray = None
        self._bgr = None

    def gray(self) -> np.ndarray:
        """(h, w) uint8. For NV12 a view of the Y plane of `image`."""
        if self._gray is None:
            if self.format == PixelFormat.NV12:
                self._gray = self.image[:self.height]
            elif self.format == PixelFormat.GRAY8:
                self._gray = self.image
            else:
                cv2 = _cv2()
                self._gray = cv2.cvtColor(self.image, cv2.COLOR_BGR2GRAY)
        return self._gray

    def bgr(self) -> np.ndarray:
        """(h, w, 3) uint8 BGR."""
        if self._bgr is None:
            if self.format == PixelFormat.BGR:
                self._bgr = self.image
            elif self.format == PixelFormat.GRAY8:
                self._bgr = np.repeat(self.image[:, :, None], 3, axis=2)
            else:
                cv2 = _cv2()
                self._bgr = cv2.cvtColor(self.image, cv2.COLOR_YUV2BGR_NV12)
        return self._bgr

    def __repr__(self):
        return "Frame(seq={0}, {1} {2}x{3}, capture_ns={4})".format(
            self.seq, self.format.name, self.width, self.height, self.capture_ns)


def _image_shape(fmt: PixelFormat, width: int, height: int):
    if fmt == PixelFormat.NV12:
        return (height * 3 // 2, width)
    if fmt == PixelFormat.GRAY8:
        return (height, width)
    return (height, width, 3)


def _slot_hdr(idx: int) -> int:
    return GLOBAL_SIZE + idx * SLOT_HDR_SIZE


def _resolve_gid(group: Optional[str]) -> Optional[int]:
    if not group:
        return None
    try:
        return grp.getgrnam(group).gr_gid
    except KeyError:
        return None


def set_group(fd_or_path, group: Optional[str]) -> bool:
    """chown to `group`; False (process group kept) if it does not exist or chown is refused."""
    gid = _resolve_gid(group)
    if gid is None:
        return False
    try:
        if isinstance(fd_or_path, int):
            os.fchown(fd_or_path, -1, gid)
        else:
            os.chown(fd_or_path, -1, gid)
    except OSError:
        return False
    return True


def supersede(path: str) -> bool:
    """Set the superseded flag in the ring file at `path`, if it is one and writable.

    A producer calls this (RingWriter does it itself) before replacing the file,
    so readers still mapping it reconnect.
    """
    try:
        fd = os.open(path, os.O_RDWR | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        if os.fstat(fd).st_size < GLOBAL_SIZE:
            return False
        mm = mmap.mmap(fd, GLOBAL_SIZE)
        try:
            if U32.unpack_from(mm, 0)[0] != MAGIC:
                return False
            U32.pack_into(mm, SUPERSEDED_OFF, 1)
        finally:
            mm.close()
    except OSError:
        return False
    finally:
        os.close(fd)
    return True


class RingWriter:
    """Creates the ring file and writes frames into it. Single thread only."""

    def __init__(self, path: str, slots: int = DEFAULT_SLOTS, *, max_frame_bytes: int,
                 group: Optional[str] = DEFAULT_GROUP, mode: int = RING_MODE):
        if slots < 1:
            raise ValueError("slots must be >= 1")
        if max_frame_bytes < 1:
            raise ValueError("max_frame_bytes must be >= 1")
        self.path = path
        self.slots = slots
        self.slot_capacity = align(max_frame_bytes, DATA_ALIGN)
        self.data_offset = align(header_size(slots), DATA_ALIGN)
        self.size = self.data_offset + slots * self.slot_capacity
        self.generation = int.from_bytes(os.urandom(8), "little") or 1
        self.seq = 0
        self._latest = NO_SLOT
        self._vers = [0] * slots
        self._closed = False

        directory = os.path.dirname(os.path.abspath(path))
        tmp = os.path.join(directory, ".{0}.{1}.{2:08x}.tmp".format(
            os.path.basename(path), os.getpid(), self.generation & 0xFFFFFFFF))
        # A new inode replaces the old file: truncating a file other processes
        # have mapped makes their accesses past the new end raise SIGBUS.
        fd = os.open(tmp, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
        mm = None
        try:
            self.group_set = set_group(fd, group)
            os.fchmod(fd, mode)
            os.ftruncate(fd, self.size)
            self._allocate(fd, path)
            mm = mmap.mmap(fd, self.size)
            GLOBAL.pack_into(mm, 0, MAGIC, PROTO_VERSION, PROTO_MINOR, self.generation, header_size(slots),
                             slots, self.slot_capacity, self.data_offset)
            U32.pack_into(mm, SUPERSEDED_OFF, 0)
            U32.pack_into(mm, LATEST_OFF, NO_SLOT)
            U32.pack_into(mm, DATA_TYPE_OFF, DataType.IMAGE)
            st = os.fstat(fd)
            self._ino = (st.st_dev, st.st_ino)
            supersede(path)
            os.rename(tmp, path)
        except BaseException:
            if mm is not None:
                mm.close()
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise
        finally:
            os.close(fd)
        self._mm = mm
        self._mv = memoryview(mm)

    def write(self, fmt: PixelFormat, width: int, height: int, data, capture_ns: int,
              strides: Optional[Sequence[int]] = None, offsets: Optional[Sequence[int]] = None) -> int:
        """Copy one frame into the next slot; returns its seq.

        capture_ns is CLOCK_MONOTONIC. strides/offsets describe the planes in
        `data` (default: no row padding). NV12 needs even width and height.
        """
        if self._closed:
            raise ValueError("writer is closed")
        fmt = PixelFormat(fmt)
        src = memoryview(data)
        if src.ndim != 1 or src.format != "B":
            src = src.cast("B")
        n = src.nbytes
        if n > self.slot_capacity:
            raise ValueError("payload {0} exceeds slot capacity {1}".format(n, self.slot_capacity))
        if fmt == PixelFormat.NV12 and (width % 2 or height % 2):
            raise ValueError("NV12 needs even width and height")
        shapes = plane_shapes(fmt, width, height)
        if strides is None and offsets is None:
            strides, offsets = tight_layout(fmt, width, height)
        if strides is None or offsets is None or len(strides) != len(shapes) or len(offsets) != len(shapes):
            raise ValueError("{0} needs {1} plane strides and offsets".format(fmt.name, len(shapes)))
        planes = []
        for (rows, row_bytes), stride, off in zip(shapes, strides, offsets):
            if stride < row_bytes or off < 0 or (rows and off + stride * (rows - 1) + row_bytes > n):
                raise ValueError("plane (stride {0}, offset {1}) does not fit in {2} bytes".format(stride, off, n))
            planes += [stride, off]
        planes += [0] * (6 - len(planes))

        idx = 0 if self._latest == NO_SLOT else (self._latest + 1) % self.slots
        hdr = _slot_hdr(idx)
        base = self.data_offset + idx * self.slot_capacity
        seq = self.seq + 1
        ver = self._vers[idx] + 1
        U64.pack_into(self._mm, hdr, ver)
        self._mv[base:base + n] = src
        SLOT_FIELDS.pack_into(self._mm, hdr + SLOT_FIELDS_OFF, seq, capture_ns, fmt, width, height, n,
                              len(shapes), *planes)
        U64.pack_into(self._mm, hdr, ver + 1)
        self._vers[idx] = ver + 1
        U32.pack_into(self._mm, LATEST_OFF, idx)
        self._latest = idx
        self.seq = seq
        return seq

    def invalidate(self):
        """Hide the last frame from readers until the next write (latest = NO_SLOT).

        For a producer that stops writing while no reader is registered: a
        reader arriving later would otherwise get a frame of that age. seq and
        the slot order continue with the next write.
        """
        if self._closed:
            raise ValueError("writer is closed")
        U32.pack_into(self._mm, LATEST_OFF, NO_SLOT)

    def _allocate(self, fd: int, path: str):
        # A sparse file on a full tmpfs raises SIGBUS on the first write to a missing page.
        try:
            os.posix_fallocate(fd, 0, self.size)
        except OSError as exc:
            if exc.errno in (errno.EOPNOTSUPP, errno.EINVAL):
                return
            if exc.errno in (errno.ENOSPC, errno.EDQUOT):
                raise OSError(exc.errno, "not enough space for the {0} byte ring {1}".format(self.size, path)) from exc
            raise

    def close(self, unlink: bool = True):
        """Mark the ring superseded and, if `path` still names it, remove it."""
        if self._closed:
            return
        self._closed = True
        U32.pack_into(self._mm, SUPERSEDED_OFF, 1)
        if unlink:
            try:
                st = os.stat(self.path)
                if (st.st_dev, st.st_ino) == self._ino:
                    os.unlink(self.path)
            except FileNotFoundError:
                pass
        self._mv.release()
        self._mm.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class RingReader:
    """Read-only mapping of a ring file."""

    def __init__(self, path: str):
        self.path = path
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
        try:
            st = os.fstat(fd)
            if st.st_size < GLOBAL_SIZE:
                raise ProtocolError("{0}: {1} bytes, too short for a ring header".format(path, st.st_size))
            self._mm = mmap.mmap(fd, st.st_size, access=mmap.ACCESS_READ)
        finally:
            os.close(fd)
        self.ino = (st.st_dev, st.st_ino)
        self.torn = 0
        try:
            self._check_header(st.st_size)
        except BaseException:
            self._mm.close()
            raise

    def _check_header(self, size: int):
        magic, major, minor, gen, hsize, slots, cap, data_off = GLOBAL.unpack_from(self._mm, 0)
        if magic != MAGIC:
            raise ProtocolError("{0}: not an rpanion-vision ring (magic {1:#x})".format(self.path, magic))
        if major != PROTO_VERSION:
            raise ProtocolVersionError("{0}: protocol version {1}.{2}, this reader supports {3}.x".format(
                self.path, major, minor, PROTO_VERSION))
        data_type = U32.unpack_from(self._mm, DATA_TYPE_OFF)[0]
        try:
            DataType(data_type)
        except ValueError:
            raise ProtocolError("{0}: unknown data_type {1}, this reader supports only 0 (image)".format(
                self.path, data_type)) from None
        if slots < 1 or hsize != header_size(slots) or data_off < hsize or data_off + slots * cap > size:
            raise ProtocolError("{0}: inconsistent ring header".format(self.path))
        self.proto_minor = minor
        self.generation = gen
        self.slots = slots
        self.slot_capacity = cap
        self.data_offset = data_off

    @property
    def superseded(self) -> bool:
        return U32.unpack_from(self._mm, SUPERSEDED_OFF)[0] != 0

    def _ver(self, idx: int) -> int:
        return U64.unpack_from(self._mm, _slot_hdr(idx))[0]

    def read(self, last_seq: int = 0, retries: int = 16) -> Optional[Frame]:
        """Copy of the newest frame if its seq > last_seq, else None.

        None also when every attempt met the writer in the slot; the caller
        waits for the next notification. Raises RingInvalidated when the ring
        is superseded or seq is lower than last_seq - 1.
        """
        for _ in range(retries):
            if self.superseded:
                raise RingInvalidated("superseded", "ring superseded")
            idx = U32.unpack_from(self._mm, LATEST_OFF)[0]
            if idx == NO_SLOT:
                return None
            if idx >= self.slots:
                raise ProtocolError("latest slot index {0} out of range".format(idx))
            v1 = self._ver(idx)
            if v1 & 1:
                self.torn += 1
                continue
            fields = SLOT_FIELDS.unpack_from(self._mm, _slot_hdr(idx) + SLOT_FIELDS_OFF)
            seq = fields[0]
            if seq <= last_seq:
                if self._ver(idx) != v1:
                    self.torn += 1
                    continue
                # latest is stored after the slot version, so a reader that took a
                # stale index before a wrap-around can return seq S while latest
                # still names S - 1
                if seq + 1 < last_seq:
                    raise RingInvalidated("seq", "seq went backwards ({0} < {1})".format(seq, last_seq))
                return None
            try:
                image = self._copy_payload(idx, fields)
            except (ValueError, TypeError) as exc:
                if self._ver(idx) != v1:
                    self.torn += 1
                    continue
                raise ProtocolError("invalid slot header: {0}".format(exc)) from exc
            if self._ver(idx) != v1:
                self.torn += 1
                continue
            _, capture_ns, fmt, width, height = fields[:5]
            return Frame(image, fmt, width, height, seq, capture_ns)
        return None

    def _copy_payload(self, idx: int, fields) -> np.ndarray:
        """Copy the slot payload into a tight array; ValueError/TypeError on an inconsistent header."""
        _, _, fmt, width, height, n, n_planes = fields[:7]
        planes = fields[7:]
        fmt = PixelFormat(fmt)
        shapes = plane_shapes(fmt, width, height)
        if n_planes != len(shapes) or n > self.slot_capacity:
            raise ValueError("bad plane count or payload length")
        total = frame_bytes(fmt, width, height)
        base = self.data_offset + idx * self.slot_capacity
        strides, offsets = list(planes[0:2 * n_planes:2]), list(planes[1:2 * n_planes:2])
        if (strides, offsets) == tuple(tight_layout(fmt, width, height)) and total <= n:
            out = np.frombuffer(self._mm, dtype=np.uint8, count=total, offset=base).copy()
        else:
            out = np.empty(total, dtype=np.uint8)
            pos = 0
            for (rows, row_bytes), stride, off in zip(shapes, strides, offsets):
                if stride < row_bytes or (rows and off + stride * (rows - 1) + row_bytes > n):
                    raise ValueError("plane outside payload")
                src = np.ndarray((rows, row_bytes), dtype=np.uint8, buffer=self._mm, offset=base + off,
                                 strides=(stride, 1))
                out[pos:pos + rows * row_bytes].reshape(rows, row_bytes)[:] = src
                pos += rows * row_bytes
        return out.reshape(_image_shape(fmt, width, height))

    def close(self):
        try:
            self._mm.close()
        except (ValueError, BufferError):
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
