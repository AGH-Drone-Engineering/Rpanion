# rpanion_vision

Shared-memory frame protocol between Rpanion-server's camera producer
`python/video-server.py`, run by the system Python, and reader processes such
as user scripts. Depends only on numpy; OpenCV is imported
on first use by `Frame.bgr()` for NV12 and `Frame.gray()` for BGR.
Requires Python >= 3.11. `video-server.py` adds `python/lib` to `sys.path`; for the
system `python3` the .deb installs `/usr/lib/python3/dist-packages/rpanion.pth`, which points
to `/usr/share/rpanion-server/app/python/lib`. The package is not installed into the venv.
The pipeline, the Camera page and the Node contract are described in
[video.md](video.md).

## Reader

```python
from rpanion_vision import VisionReader

with VisionReader() as r:            # /dev/shm/rpanion-vision, /dev/shm/rpanion-vision.ctl
    f = r.read(timeout=1.0)          # Frame or None
    if f is not None:
        f.image                      # numpy copy; NV12 as (h*3/2, w), GRAY8 (h, w), BGR (h, w, 3)
        f.gray(), f.bgr()            # computed once per frame; gray() of NV12 is a view of the Y plane
        f.seq, f.capture_ns          # capture_ns is CLOCK_MONOTONIC
    r.info                           # dict from the producer's register reply
```

- `read(timeout)` returns the newest frame not returned before and skips
  older ones. With no such frame it waits for the producer's notification up
  to `timeout` seconds; `timeout=0` never waits, `None` waits without limit.
- The reader may start before the producer. It connects on `read()` and
  reconnects with backoff after control-socket EOF, a superseded ring, or seq
  going backwards. A different generation resets the seq filter.
- A different major protocol version raises `ProtocolVersionError`. A ring
  whose `data_type` is not known raises `ProtocolError`.
- The reader process needs group `video`.
- `VisionReader` is not thread-safe.

## Producer

```python
from rpanion_vision import CtlServer, PixelFormat, RingWriter, frame_bytes

ring = RingWriter(path, slots=3, max_frame_bytes=frame_bytes(PixelFormat.NV12, 640, 360))
ctl = CtlServer(ctl_path, info=get_camera_info, on_count=set_valve, status_fn=get_status,
                on_record=record)
ctl.start()
...
ring.write(PixelFormat.NV12, 640, 360, data, capture_ns, strides=[s0, s1], offsets=[o0, o1])
ctl.notify()
...
ctl.stop(); ring.close()
```

- Create the `RingWriter` or call `supersede(path)` before `ctl.start()`,
  so a ring file left by a killed producer is never read as current.
- `RingWriter.write` is single-threaded. `ctl.notify()` never blocks.
- `RingWriter.invalidate()` sets `latest` to `0xFFFFFFFF` until the next
  write. A producer that stops writing when the reader count drops to 0
  calls it, so a reader registering later gets no frame of that age; its
  `read()` waits for the next write. seq continues.
- Callbacks run in the control-socket thread; marshal to the GLib loop as needed.

## Files

| Default path | Type | Mode | Group |
|---|---|---|---|
| `/dev/shm/rpanion-vision` | ring, regular file | `0640` | `video` |
| `/dev/shm/rpanion-vision.ctl` | `AF_UNIX` `SOCK_SEQPACKET` | `0660` | `video` |

If group `video` does not exist or `chown` is refused, the files keep the
process group.

The writer creates the ring under a temporary name in the same directory,
sets group and mode, sizes it, writes the header and `rename()`s it onto the
path. An existing file is never truncated: readers that still map it would
get SIGBUS. Before the rename the writer sets the superseded flag in the old
file; `RingWriter.close()` sets it in its own file.

## Ring layout

Little-endian. Global header at offset 0, 64 bytes:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | magic `0x42565052`, ASCII "RPVB" |
| 4 | u16 | protocol major = 1; readers refuse another value |
| 6 | u16 | protocol minor = 1; additive changes only |
| 8 | u64 | generation, random per `RingWriter` |
| 16 | u32 | header size = 64 + slots × 128 |
| 20 | u32 | slot count |
| 24 | u64 | slot capacity in bytes, multiple of 4096 |
| 32 | u64 | data offset, multiple of 4096 |
| 40 | u32 | superseded: 1 when the file is no longer written |
| 44 | u32 | latest slot index, `0xFFFFFFFF` before the first write and after `invalidate()` |
| 48 | u32 | data_type: 0 image; readers refuse any other value |

Bytes 52-63 are reserved and zero. Rings written before `data_type` was added
hold zeros at offset 48 and read as images.

Slot header `i` at `64 + i × 128`:

| Offset | Type | Field |
|---|---|---|
| 0 | u64 | version, odd while the writer is inside the slot |
| 8 | u64 | seq, from 1, +1 per frame |
| 16 | u64 | capture_ns, CLOCK_MONOTONIC |
| 24 | u32 | format: 1 NV12, 2 GRAY8, 3 BGR |
| 28 | u32 | width |
| 32 | u32 | height |
| 36 | u32 | payload length |
| 40 | u32 | plane count: NV12 2, others 1 |
| 44 | 3 × (u32, u32) | stride and offset of each plane, relative to the slot data |

Slot `i` data starts at `data_offset + i × slot_capacity`.

Planes: NV12 has Y with `height` rows of `width` bytes and interleaved UV
with `height/2` rows of `width` bytes; width and height are even. GRAY8 has
`height` rows of `width` bytes, BGR `height` rows of `3 × width` bytes. A row
stride may exceed the row size; readers pack rows without padding.

### Write

1. slot = (latest + 1) mod slots
2. version += 1, now odd
3. copy payload; write seq, capture_ns, format, size, planes
4. version += 1, now even
5. latest = slot
6. notify readers on the control socket

### Read

1. superseded set: reconnect
2. slot = latest; version v1; odd: retry
3. seq ≤ last returned seq: no new frame; seq < last − 1: reconnect, see below
4. copy payload, read version v2; v2 ≠ v1: retry

Retrying is a normal path: a reader preempted for longer than two frame
periods inside the copy meets the writer in the same slot. Because `latest`
is stored after the version, a reader can return seq S from a slot while
`latest` still names the slot of S − 1, so a drop of one is not a reset.

CPython has no memory barriers. The seqlock is checked across processes by
the tests on the Cortex-A76 target CPU.

Known limitation: ARM64 has weak memory ordering, and the writer's stores to the
version, payload, header and `latest` are not separated by barriers, and the
reader's loads are not either. The hardware may therefore reorder them, and a
reader can accept a torn frame whose version looked even and unchanged. This
is not observed in the tests but is not excluded. Consumers that need
integrity must check the content, for example with a checksum or a model-level
consistency check. A fix needs a native extension with `dmb ish` or C11 acquire/release.

## Control socket

One JSON object per SEQPACKET message, at most 64 KiB.

| Request | Reply | Connection |
|---|---|---|
| `{"op": "register"}` | `{"ok": true, "proto": [1, 1], "info": {...}}` | stays open; counted as a reader until EOF from close, exit or kill -9 |
| `{"op": "status"}` | producer status, same as the `VISION` line; `readers` filled in if missing | closed after reply, not counted |
| `{"op": "record", "action": "start"\|"stop"}` | `{"ok": true, ...}` or `{"ok": false, "error": str}` | closed after reply |

Errors: `{"ok": false, "error": str}`; a failed register is not counted.

A connection that sends no first message within 5 s is closed by the producer;
`CtlServer(first_message_timeout=...)` sets the timeout. The `CtlServer` callbacks
`info`, `status_fn`, `on_record` and `on_count` run in the single server thread
and must return quickly: while one runs, no connection is accepted or served.
The Rpanion producer waits at most 2 s for each of them.

After each frame the producer sends a one-byte message `F` to every
registered connection with `MSG_DONTWAIT`. When a reader's socket queue is
full the message is dropped; the producer never waits for a reader. Readers
drain the queue before reading and decide freshness by seq only.

Helpers: `query_status(path)`, `send_record(action, path)`, `request(msg, path)`.

## Protocol version

The major version, currently 1, changes only when readers must be updated. The
minor version, currently 1, counts additive changes. It went from 0 to 1 with the
`data_type` field and with the removal of an unused control operation that
reported a subscriber count to the producer; that removal counts as a minor
change because nothing used the operation.

## Tests

```
npm run testpython        # from the repository root, all Python tests
```

One package only:

```
PYTHONPATH=python/lib python3 -m unittest discover \
    -s python/tests/vision -t python
```
