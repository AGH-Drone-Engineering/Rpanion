# Video

How Rpanion-server handles one camera: the persistent GStreamer pipeline, the Video page, the onboard vision buffer, the MAVLink camera and the contract between Node and `python/video-server.py`.

Contents:

1. [Pipeline](#pipeline)
2. [Video page](#video-page)
3. [Vision buffer](#vision-buffer)
4. [MAVLink camera](#mavlink-camera)
5. [Node and video-server.py contract](#node-and-video-serverpy-contract)
6. [Process safeguards](#process-safeguards)
7. [Decisions](#decisions)
8. [Development](#development)

## Pipeline

`python/video-server.py` opens the camera once and keeps one GStreamer pipeline running while the camera is started. Everything that needs frames branches off a `tee` behind the source (and behind the decoder for MJPEG sources). Code lives in `python/pipeline/`:

| Module | Content |
|---|---|
| `branches.py` | branch descriptions, attach and detach on the `tee`, rate gates, keyframe gate |
| `control.py` | `Producer`: pipeline, bus handling, valves, status lines, vision ring |
| `decoders.py` | decoder choice for encoded sources |
| `encoders.py` | encoder choice |
| `status.py` | `VISION` and `STREAM` status lines |

```
source -> [jpegdec] -> tee -+- stream: queue -> valve -> videorate -> scale -> encoder -> udpsink
                            |                                                     |
                            |                                    RTSP relay or RTP out
                            +- record: queue -> muxer -> file
                            +- vision: queue -> valve -> videorate -> scale -> appsink -> ring in /dev/shm
```

### Branches

- **Stream:** `queue leaky` -> `valve` -> `videorate drop-only` -> `videoconvertscale` (when the stream size differs from the camera mode) -> `videoflip` (when rotated) -> `clockoverlay` (optional) -> encoder -> `udpsink`. For RTSP, the `udpsink` feeds a local relay (`RelayFactory`), so the RTSP server never opens the camera. The valve is open while at least one RTSP client is connected, while the transport is RTP, or while recording.
- **Record:** takes the encoded stream, so the recording has the stream's resolution and bitrate. The queue is `leaky=downstream` and holds 5 s, so a slow SD card loses part of the recording and not the live picture. Free disk space is checked every 5 s and the branch is stopped below the minimum.
- **Vision:** `queue leaky` -> `valve` -> `videorate drop-only` -> `videoconvertscale` -> `videoflip` (when rotated) -> caps with `pixel-aspect-ratio=1/1` -> `appsink sync=false drop=true max-buffers=1` -> `RingWriter`. The valve is open while at least one reader is registered on the control socket. With no reader the branch costs no CPU.
- **Keyframes:** a keyframe is forced when the stream valve opens and for every new RTSP client. Encoded IP camera streams cannot be forced; a new client starts at the camera's next keyframe, so start time depends on the camera's GOP.
- **Frame timestamps:** `capture_ns` is the pipeline `base_time` plus the buffer PTS, read in the `appsink`. The pipeline clock is `CLOCK_MONOTONIC`; for `v4l2src` and `libcamerasrc` the PTS is the driver timestamp. `videorate` is used only with `drop-only=true`, which keeps the original PTS; without it `videorate` moves timestamps onto an even grid with up to about 100 ms error. For IP cameras the PTS is the packet arrival time in `rtspsrc`, so `capture_ns` is late by the camera and network delay.
- **Rotation:** applied in each branch after scaling. For rotation by 90 or 270 degrees, width and height swap in validation and in the camera info.
- **Isolation:** every branch has named elements and a leaky `queue` at its input. A bus error is assigned to the branch of its source element and only that branch is detached (`tee` pad blocked, elements removed); the error appears in the status and RTSP keeps running. A source error or a stream branch error ends the process.
- **MJPEG gate:** a pad probe in front of `jpegdec` passes only the frames the fastest open branch needs, chosen by PTS. With all branches closed no frame is decoded. Each MJPEG frame is independent, so dropping before the decoder is safe.
- **`--multirtsp`** keeps the old per-client pipeline (`MyFactory`) without vision buffer and is not covered by the current tests.

### Stream branch conversion

No conversion runs before the `tee`. For MJPEG the source ends at `jpegdec`. The stream branch converts once, to the size of the stream and to the format its encoder takes: NV12 for x264, I420 for x265. A camera that sends 4:2:2 JPEG therefore reaches the encoder as 4:2:0; without this x264 would produce High 4:2:2, which QGroundControl cannot play.

### Encoder fallback

The encoder is the hardware encoder when one exists (`v4l2h264enc` on Pi 4, `nvv4l2h264enc` on Jetson), otherwise x264 or x265. H.265 without a hardware encoder is selectable and labelled "H.265 (software)". Rough CPU cost on a CM5 (`superfast`, `zerolatency`, 30 fps): at 640x360 x264 uses 3.6 ms per frame and x265 19.1 ms; at 1280x720 x264 uses 15.1 ms and x265 69 ms.

An error from a hardware encoder element prints `ENCODER_FAILED <description>` and ends the process with exit code 3. Node starts it again with `--encoder=software` and the status shows the fallback.

### IP camera decoder

An IP camera is passed to the stream without re-encoding, so the decoder exists only in the vision branch and runs only while a reader is registered:

```
IP camera -> depay -> parse -> tee -+- unchanged -> RTSP to the ground station
                                    +- queue leaky -> valve -> keyframe gate -> decoder -> queue leaky -> videorate -> scale -> ring
```

- A dropped P frame corrupts the picture until the next keyframe, so nothing between the gate and the decoder drops frames. The first queue must still be `leaky`, otherwise a stalled decoder would block the `tee` and the stream with it. When that queue drops a frame (`overrun`), the keyframe gate drops everything until the next keyframe. The ring gets a gap, not damaged frames.
- The decoder is picked at start: the first available element of the list.

  | Codec | Order |
  |---|---|
  | H.265 | `v4l2slh265dec`, `nvv4l2decoder`, `vah265dec`, `avdec_h265`, `libde265dec` |
  | H.264 | `v4l2slh264dec`, `v4l2h264dec`, `nvv4l2decoder`, `vah264dec`, `avdec_h264`, `openh264dec` |

  With no decoder available, the status reports `no decoder for H.265` and the stream keeps running. The chosen decoder appears in the status and in the camera info. The Jetson and VA-API entries come from the GStreamer documentation and are untested on that hardware.
- Each entry has its own elements after the decoder: `nvv4l2decoder ! nvvidconv ! video/x-raw`, `vah26xdec` with system-memory caps, no extras for the others.
- A decoder error before the first decoded frame (unsupported profile such as 4:4:4 or 10-bit, failed negotiation) rebuilds the vision branch with the next decoder of the list while the valve is closed. After the first frame, damaged data is handled as described in "Process safeguards".
- `avdec_h264` needs `gstreamer1.0-libav`, which `deploy/install_common_libraries.sh` installs.
- The camera has no second stream, so the buffer decodes the main stream at the camera's full frame rate; lowering the buffer rate does not lower decoding cost. See decision "IP camera decoder" for measured numbers.
- After the first `register`, the decoder waits for a keyframe. With a camera GOP of 2-4 s the first `read(timeout=1.0)` returns `None`. Set a short GOP (1 s or less) in the camera.
- The producer measures the real frame rate of the stream after start and fits the vision branch rate to the nearest divisor (the higher one on a tie). The change is reported in the `note` of the `VISION` line.

## Video page

Sections of the page, in order:

1. **Camera**
   - Video Device;
   - RTSP Source URL (IP camera);
   - Camera Mode: every mode of the camera as `WxH format (max N fps)`, chosen by hand;
   - Framerate: rates the mode supports;
   - Rotation.
2. **Stream, Recording and Photos**
   - Streaming Mode: Off, RTSP or RTP. With Off the camera runs for the buffer, photos and recordings and no picture is sent;
   - Destination IP and Port (RTP);
   - Stream Resolution: "Same as camera" or a reduction with the same aspect ratio;
   - Stream Framerate: divisors of the camera rate (30 gives 30, 15, 10, 6, 5, 3, 2, 1), because another value gives uneven frame spacing with `videorate drop-only`;
   - Compression: H.264, H.265 labelled "(software)" or "(hardware)"; for IP cameras the codec is shown as the source's and resolution, rate, bitrate and timestamp do not apply;
   - Max Bitrate;
   - Timestamp (clock overlay, off by default);
   - Media Destination;
   - Record on Start.

   Encoder fields are shown with Streaming Mode Off too, because recording uses the same encoder.
3. **Onboard Vision Output**
   - Enabled;
   - Resolution: reductions of the camera mode with the same aspect ratio (swapped for rotation by 90 or 270 degrees); a list of typical sizes for IP cameras;
   - Framerate: divisors of the camera rate;
   - Pixel Format: NV12, GRAY8 or BGR;
   - status table: state, readers, measured frame rate, decoder (IP camera), error, note, path `/dev/shm/rpanion-vision`.
4. **MAVLink Video Streaming Service**, see [MAVLink camera](#mavlink-camera).

Buttons: Start Camera and Stop Camera; while running Take Photo and Start or Stop Recording. A banner shows an automatic restart (attempt number and delay) and the software encoder fallback.

Validation, in the backend and in the page with the same rules:

- a vision or stream size must not exceed the camera mode and must have its aspect ratio (differences up to 1 % count as equal, so a 1640x922 mode accepts 16:9 sizes);
- NV12 needs even width and height;
- a frame rate must divide the camera frame rate;
- an IP camera mode reports 1x1 and is not checked for size; the page assumes 30 fps for its divisor lists.

The compression label (`encoders`) matches the encoder the producer actually uses for that source; USB and `testsrc` sources use software encoding even on a Pi with `v4l2h264enc`.

## Vision buffer

The Onboard Vision Output is a frame ring in `/dev/shm/rpanion-vision` plus a control socket `/dev/shm/rpanion-vision.ctl`, both in group `video` (modes `0640` and `0660`). The Python package `packages/rpanion-vision` implements both sides; its README holds the byte layout and the Python API. Other processes read the ring with `rpanion_vision.VisionReader`.

Why shared memory: measured on a CM5 with a synthetic 30 fps source, one repetition of 20 s each.

| Variant | Size | Receivers | CPU total [ms/frame] | Latency p50 | Loss |
|---|---|---|---|---|---|
| shared-memory ring | 640x360 | 1 / 3 | 20.5 / 21.1 | 15 ms | 0 % |
| local RTSP receive | 640x360 | 1 | 68.7 | 107 ms | 0.2 % |
| shared-memory ring | 1080p | 3 | 30.2 | 17 ms | 0 % |

The decode branch is gated: with no reader the producer used 11 % CPU instead of 49-64 %.

Behaviour:

- the ring has 3 slots and one writer; each slot has its own version counter (seqlock) and a torn read is retried;
- the file is created under a temporary name and moved with `rename()`, never truncated, because a reader with the old file mapped would get SIGBUS; the old file is marked superseded first, and readers reconnect;
- the producer creates the ring before it starts the control socket, so a ring left by a killed producer is never taken for the current one;
- `read(timeout)` returns the newest frame not returned before and always copies it; the copy of a 640x360 NV12 frame takes 0.01 ms on a CM5;
- `Frame.gray()` and `Frame.bgr()` convert on first call and cache the result (640x360: `gray()` of NV12 is a view of the Y plane, `bgr()` from NV12 takes 0.11 ms with system OpenCV 4.10, `gray()` from BGR 0.08 ms); OpenCV is imported at that call;
- `register` counts a reader until the connection closes, including `kill -9`; the reply carries the camera info and the protocol version.

Camera info in the `register` reply:

```
{"source": {"kind": "usb|csi|ip|testsrc", "device": str, "name": null},
 "capture": {"width", "height", "fps", "format": "MJPEG|RAW|H264|H265"},
 "buffer": {"width", "height", "fps", "format"} | null,
 "stream": {"width", "height", "fps", "codec", "bitrate_kbps", "transport", "urls"},
 "rotation": int}
```

Header field `data_type` (u32 at offset 48 of the global header, `0` = image) names the kind of data in the ring. Rings written before the field existed hold zeros there and stay valid. A reader refuses any other value with an error naming it.

## MAVLink camera

With "Enable camera heartbeats" on, Node sends camera heartbeats as component 100 (`MAV_COMP_ID_CAMERA`) and answers the MAVLink camera protocol: `CAMERA_INFORMATION`, `CAMERA_SETTINGS` and `VIDEO_STREAM_INFORMATION` (sent at camera start and on request), storage and capture status, `MAV_CMD_IMAGE_START_CAPTURE`, `MAV_CMD_VIDEO_START_CAPTURE`, `MAV_CMD_VIDEO_START_STREAMING` and `MAV_CMD_VIDEO_STOP_STREAMING`, `MAV_CMD_SET_CAMERA_MODE` and `MAV_CMD_DO_DIGICAM_CONTROL`. QGroundControl reads the stream address from `VIDEO_STREAM_INFORMATION`.

Photos and recordings through MAVLink are handled as in upstream Rpanion: they run in their own camera modes (`python/photovideo.py`), and a command that needs another mode stops the stream and starts that mode first (the command is answered `IN_PROGRESS` meanwhile). The Photo and Video Recording settings sit in the MAVLink section of the page. The persistent pipeline does not take photos.

The vision buffer is not exposed over MAVLink.

## Node and video-server.py contract

### Arguments

| Argument | Values | Default | Meaning |
|---|---|---|---|
| `--transport` | `off`, `RTSP`, `RTP` | `RTSP` | `off`: no stream is sent; the encoder runs only while recording |
| `--stream-width`, `--stream-height` | int, given together | camera mode | stream resolution |
| `--stream-fps` | int, divisor of `--fps` | `--fps` | stream frame rate |
| `--vision` | flag | off | enables the Onboard Vision Output |
| `--vision-width`, `--vision-height` | int | 640, 360 | buffer resolution |
| `--vision-fps` | int, divisor of `--fps` | 15 | buffer frame rate |
| `--vision-format` | `NV12`, `GRAY8`, `BGR` | `NV12` | buffer pixel format |
| `--vision-path`, `--vision-ctl-path` | path | `/dev/shm/rpanion-vision`, `.ctl` | ring and control socket; tests and development runs use their own |
| `--encoder` | `auto`, `software` | `auto` | `software` forces x264 or x265 |
| `--rtsp-port` | int | 8554 | RTSP server port |
| `--record` | directory | none | record from start (Record on Start) |

`--videosource`, `--height`, `--width`, `--fps`, `--bitrate`, `--format`, `--compression`, `--rotation`, `--udp`, `--timestamp` and `--multirtsp` keep their upstream meaning.

### Output on stdout

- every second, when `--vision` is set, one line `VISION {"active": bool, "readers": int, "fps": float, "width": int, "height": int, "format": str, "decoder": str|null, "error": str|null, "note": str|null}`. `note` is information (for example the buffer rate fitted to the camera), not an error. Node does not log these lines;
- every second `STREAM {"clients": int, "encoder": str, "fallback": bool, "recording": bool}`;
- `ENCODER_FAILED <description>` followed by exit code 3, see "Encoder fallback";
- `Photo saved to <path>`, `Recording started to <path>`, `Recording saved to <path>`, parsed by `server/videostream.js`.

### Control socket

`AF_UNIX` `SOCK_SEQPACKET`, one JSON object per message, at most 64 KiB.

| Request | Reply |
|---|---|
| `{"op": "register"}` | `{"ok": true, "proto": [major, minor], "info": {...}}`; the connection stays open, counts as a reader and receives one byte (`F`) per written frame |
| `{"op": "status"}` | the `VISION` status; `readers` is filled in if missing; connection closed |
| `{"op": "record", "action": "start"\|"stop"}` | `{"ok": true, ...}`; the producer of this version does not register a handler and answers `{"ok": false, "error": "recording not supported"}` |

An unknown operation gets `{"ok": false, "error": ...}`. A connection that sends nothing for 5 s is closed. Callbacks of the producer run in the socket thread and hand work to the GLib loop (`GLib.idle_add`), waiting at most 2 s for the result.

The protocol minor version is 1. Changes that add to the protocol raise the minor version. The minor version went from 0 to 1 with the `data_type` field and with the removal of an operation that nothing used, a subscriber count reported to the producer. A change that breaks readers raises the major version, which stays 1.

### Settings (`settings-store`)

- `camera.visionBuffer`: `{ "enabled": false, "width": 640, "height": 360, "fps": 15, "pixelFormat": "NV12" }`. A disabled buffer creates no branch and no files in `/dev/shm`. With rotation by 90 or 270 degrees, width and height are swapped.
- `camera.videoSettings` adds `streamWidth`, `streamHeight` (`null` = camera mode), `streamFps` (`null` = camera rate) and `transport` (`"off"`, `"RTSP"` or `"RTP"`). Saved settings with `useUDP` read as `"RTP"` when true and `"RTSP"` when false. `recordLocally` keeps its name; the page calls it Record on Start.

### API and socket.io

- `POST /api/camera/start` takes `transport`, `streamWidth`, `streamHeight`, `streamFps`, `visionEnabled`, `visionWidth`, `visionHeight`, `visionFps` and `visionFormat`. A validation error returns 422.
- `GET /api/videodevices` adds `visionSettings`, an extended `streamSelection` and `encoders: {"H264": "hardware"|"software"|null, "H265": ...}`.
- socket.io every second: `VisionBufferStatus` (the `VISION` object plus `enabled`) and `CameraPipelineStatus` (the `STREAM` object plus `restarts`, `lastError`, `restarting`, `restartInMs`).

### Process lifecycle

- Node writes the process ID to `/dev/shm/rpanion-video.pid` and checks it at start, in case the process outlived the service.
- `stopCamera()` waits for the `close` event before it calls back. SIGTERM goes first and SIGKILL follows after 5 s.

## Process safeguards

One process serves the stream, the recording and the buffer, so each failure has a defined effect.

| Case | Behaviour |
|---|---|
| Slow or full SD card while recording | the record queue is `leaky` with 5 s capacity; the disk space check and branch detaching stop the recording and keep the stream |
| Damaged data from an IP camera | decoders run with `max-errors=-1`; a frame flagged corrupted is dropped together with all frames up to the next keyframe; the ring gets a gap, not garbage |
| Fatal error | Node restarts the process after 1, 2, 4 s up to 30 s; the delay resets after 60 s of stable running; the status shows "restart (n)" and the last error. An exit during the first start still returns an error to the page, so a wrong configuration does not loop. `ENCODER_FAILED` restarts with the software encoder. The producer also exits for a restart when no source buffer arrives for 5 s while PLAYING |
| New process starts before the old one releases the camera | `stopCamera()` waits for the exit (SIGKILL after 5 s); the PID file covers a process left from an earlier run. The producer finishes recording, closes the control socket and sets NULL within 4 s |

A fatal error in a branch that the safeguards above do not catch stops the stream for the time of the restart, 1-2 s.

Related limits:

- a stalled branch is contained by its leaky `queue`; a full queue without `leaky` would block the `tee` and with it the stream;
- recording has the stream's parameters, so a stream limited by the radio link records at the same quality;
- the seqlock is written in Python without memory barriers. On ARM64 stores could in theory be reordered. The cross-core test did not show it and with three slots the risk is small; a consumer that needs integrity must check content. A fix needs a small native function with `__atomic_thread_fence`.

## Decisions

### Camera mode of USB cameras

1080p MJPEG gives about 8 fps with 116 ms delivery latency on a CM5 and the link and CPU do not allow it. Use 1280x720 or 640x480 MJPEG. The page does not choose a mode and does not suggest one.

### Ring of three slots

A reader that copies a frame in less than two frame periods never meets the writer in the same slot. A reader preempted longer is overtaken by the writer and reads the frame again; that retry is a normal path and the tests cover it. See the version counter in `packages/rpanion-vision/README.md`.

### IP camera decoder

The decoder is chosen at start, hardware first. Measured on a CM5 (H.265, 30 fps, conversion to NV12, synthetic picture): at 1280x720 the hardware decoder uses 12.9 ms of CPU per frame (about 39 % of a core) and the software `libde265dec` 15.3 ms; at 640x360 3.6 ms against 4.1 ms. Hardware saves only about 15 %, because the CPU still reads the decoded frame from decoder memory. Hosts with no hardware decoder use software decoding. H.264 on a Pi 5 is decoded in software only. The cost occurs only while a reader is registered.

### Other decisions

- NV12 is the default buffer format, half the size of BGR; GRAY8 needs no conversion for ArUco-like use (first plane of NV12), and YOLO-like code uses `Frame.bgr()`.
- The stream resolution and rate are separate from the camera mode; the buffer may need a higher camera mode than the stream.
- Access goes through group `video`, which `rpanion` and `pi` belong to, so the systemd unit is unchanged.
- `video-server.py` changes stay small; the pipeline code is in `python/pipeline/`.

## Development

- Python tests: `npm run testpython`. The interpreter is `$RPANION_PYTHON`, else `python/.venv/bin/python3`, else `python3`. The runs cover `python/tests` and `packages/rpanion-vision/tests`. Tests that need GStreamer elements, picamera2 or libcamera skip when these are missing.
- `video-server.py` and `python/tests/camera_helpers.py` add `packages/rpanion-vision/src` to `sys.path` before they import `pipeline.*`, so the package is used straight from the checkout (or from `app/packages/rpanion-vision/src` in the `.deb`) and is not installed into the venv.
- Tests and manual runs use `--vision-path`, `--vision-ctl-path` and a non-default `--rtsp-port`, because the running service owns `/dev/shm/rpanion-vision` and port 8554.
- Node tests: `npm run testback`; page tests: `npm run testfront`.
- Python dependencies come from apt: `python3-gst-1.0`, `python3-numpy`, `python3-opencv`, `gstreamer1.0-libav`; `python3-picamera2`, `python3-libcamera` and `python3-piexif` come with Raspberry Pi OS.
