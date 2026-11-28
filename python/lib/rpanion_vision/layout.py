"""Constants and binary layout of the shared-memory ring (see README.md)."""
import enum
import struct

DEFAULT_PATH = "/dev/shm/rpanion-vision"
DEFAULT_CTL_PATH = "/dev/shm/rpanion-vision.ctl"
DEFAULT_GROUP = "video"
DEFAULT_SLOTS = 3
RING_MODE = 0o640
CTL_MODE = 0o660

MAGIC = 0x42565052  # b"RPVB" little-endian
PROTO_VERSION = 1   # major: readers refuse a different value
PROTO_MINOR = 1     # minor: additive changes only

NO_SLOT = 0xFFFFFFFF
MAX_PLANES = 3
DATA_ALIGN = 4096

# Global header, offset 0
#   0 u32 magic, 4 u16 proto major, 6 u16 proto minor, 8 u64 generation,
#  16 u32 header_size, 20 u32 slot_count, 24 u64 slot_capacity, 32 u64 data_offset,
#  40 u32 superseded, 44 u32 latest slot index (NO_SLOT before the first write and after invalidate),
#  48 u32 data_type (0 = image; rings written before it was added hold zeros there)
GLOBAL_SIZE = 64
GLOBAL = struct.Struct("<IHHQIIQQ")
SUPERSEDED_OFF = 40
LATEST_OFF = 44
DATA_TYPE_OFF = 48
U32 = struct.Struct("<I")
U64 = struct.Struct("<Q")

# Slot header, at GLOBAL_SIZE + i * SLOT_HDR_SIZE
#   0 u64 ver (odd while the writer is inside the slot)
#   8 u64 seq, 16 u64 capture_ns, 24 u32 fmt, 28 u32 width, 32 u32 height,
#  36 u32 payload_len, 40 u32 n_planes, 44 3 x (u32 stride, u32 offset)
SLOT_HDR_SIZE = 128
SLOT_FIELDS = struct.Struct("<QQIIIII6I")
SLOT_FIELDS_OFF = 8


class DataType(enum.IntEnum):
    IMAGE = 0


class PixelFormat(enum.IntEnum):
    NV12 = 1
    GRAY8 = 2
    BGR = 3


def header_size(slots: int) -> int:
    return GLOBAL_SIZE + slots * SLOT_HDR_SIZE


def align(x: int, n: int = DATA_ALIGN) -> int:
    return (x + n - 1) // n * n


def plane_shapes(fmt: PixelFormat, width: int, height: int):
    """(rows, row_bytes) of each plane, in plane order."""
    fmt = PixelFormat(fmt)
    if fmt == PixelFormat.NV12:
        # interleaved UV plane: width bytes per row, half the rows
        return ((height, width), (height // 2, width))
    if fmt == PixelFormat.GRAY8:
        return ((height, width),)
    return ((height, width * 3),)


def tight_layout(fmt: PixelFormat, width: int, height: int):
    """Strides and offsets of a payload without row padding."""
    strides, offsets, off = [], [], 0
    for rows, row_bytes in plane_shapes(fmt, width, height):
        strides.append(row_bytes)
        offsets.append(off)
        off += rows * row_bytes
    return strides, offsets


def frame_bytes(fmt: PixelFormat, width: int, height: int) -> int:
    """Payload size of a frame without row padding."""
    return sum(rows * row_bytes for rows, row_bytes in plane_shapes(fmt, width, height))
