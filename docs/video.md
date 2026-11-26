# Video

How Rpanion-server handles one camera: the persistent GStreamer pipeline with photos, recording and stream on/off, the Video page, the onboard vision buffer, the MAVLink camera and the contract between Node and `python/video-server.py`.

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
| `commands.py` | parsing of stdin and control-socket commands, replies, command queue |
| `control.py` | `Producer`: pipeline, bus handling, valves, commands, status lines, vision ring |
| `decoders.py` | decoder choice for encoded sources |
| `encoders.py` | encoder choice |
| `geotag.py` | EXIF GPS tags, also used by `python/photovideo.py`; `piexif` is optional |
| `photo.py` | photo requests and the JPEG writer thread |
| `status.py` | `VISION` and `STREAM` status lines |

```
source -> [jpegdec] -> tee -+- stream: queue -> valve -> videorate -> scale -> encoder -> udpsink
                            |                                                     |
                            |                                    RTSP relay or RTP out
                            +- record: queue -> muxer -> file (attached on `record start`)
                            +- photo: probe -> queue -> jpegenc -> appsink -> JPEG file
                            +- vision: queue -> valve -> videorate -> scale -> appsink -> ring in /dev/shm
```

### Branches

- **Stream:** `queue leaky` -> `valve` -> `videorate drop-only` -> `videoconvertscale` (when the stream size differs from the camera mode) -> `videoflip` (when rotated) -> `clockoverlay` (optional) -> encoder -> `udpsink`. For RTSP, the `udpsink` feeds a local relay (`RelayFactory`), so the RTSP server never opens the camera. The valve is open while at least one RTSP client is connected, while the transport is RTP, or while recording.
- **Record:** takes the encoded stream, so the recording has the stream's resolution and bitrate. The branch is attached on `record start` (or at process start with `--record`) and detached on `record stop`, while the pipeline keeps running. The queue is `leaky=downstream` and holds 5 s, so a slow SD card loses part of the recording and not the live picture. Free disk space is checked every 5 s and the branch is stopped below the minimum. See [Photos, recording and stream on/off](#photos-recording-and-stream-onoff).
- **Photo:** `tee` -> pad probe -> `queue` -> `videoconvert` -> `jpegenc` -> `appsink`. The probe lets exactly one buffer through per request; the request counter is decremented in the streaming thread, because opening a valve from another thread could pass zero or two frames. The `queue` keeps `jpegenc` from blocking the `tee`. Photos are rotated like the other branches (`videoflip` on the full frame, once per photo).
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
  | H.265 | `nvv4l2decoder`, `vah265dec`, `avdec_h265`, `v4l2slh265dec`, `libde265dec` |
  | H.264 | `v4l2slh264dec`, `v4l2h264dec`, `nvv4l2decoder`, `vah264dec`, `avdec_h264`, `openh264dec` |

  `avdec_h265` comes before `v4l2slh265dec`, see decision "IP camera decoder". With no decoder available, the status reports `no decoder for H.265` and the stream keeps running. The chosen decoder appears in the status and in the camera info. The Jetson and VA-API entries come from the GStreamer documentation and are untested on that hardware.
- Each entry has its own elements after the decoder: `nvv4l2decoder ! nvvidconv ! video/x-raw`, `vah26xdec` with system-memory caps, no extras for the others.
- A decoder error before the first decoded frame (unsupported profile such as 4:4:4 or 10-bit, failed negotiation) rebuilds the vision branch with the next decoder of the list while the valve is closed. After the first frame, damaged data is handled as described in "Process safeguards".
- The photo branch of an IP camera has its own decoder (same choice, keyframe gate), attached on request and detached 2 s after the last photo. A decoder error before its first frame replaces the decoder with the next one of the list; with none left the photo fails with `no decoder for H.265`. The decoder of the vision branch is not shared, so a failure in one branch does not rebuild the other, at the price of decoding twice while a photo is taken. A photo from an IP camera waits for the camera's next keyframe plus decoder start, at most 10 s.
- `avdec_h264` needs `gstreamer1.0-libav`, which `deploy/install_common_libraries.sh` installs.
- The camera has no second stream, so the buffer decodes the main stream at the camera's full frame rate; lowering the buffer rate does not lower decoding cost. See decision "IP camera decoder" for measured numbers.
- After the first `register`, the decoder waits for a keyframe. With a camera GOP of 2-4 s the first `read(timeout=1.0)` returns `None`. Set a short GOP (1 s or less) in the camera.
- The producer measures the real frame rate of the stream after start and fits the vision branch rate to the nearest divisor (the higher one on a tie). The change is reported in the `note` of the `VISION` line.

## Photos, recording and stream on/off

The pipeline serves all three beside each other; none of them restarts it. Node sends one command per line on stdin of `video-server.py` (see [Commands on stdin](#commands-on-stdin)); the control socket accepts `record` only.

### Photos

- The first frame after the request is taken, rotated, converted, encoded with `jpegenc` and written. Every source takes the same path, MJPEG cameras included, so there is one code path; the cost is 10-20 ms per photo.
- USB, CSI and `testsrc` sources: the `photo` branch is attached at start. At most two frames are in the branch at once. `ph_guard` in front of the queue copies the frame to system memory (once per photo, in the `tee` thread), so the source buffer (`v4l2src` mmap, `libcamerasrc` dmabuf) returns to the pool without waiting for `jpegenc`. NVMM buffers (Jetson) are not copied. The MJPEG gate passes frames while a request is pending.
- A writer thread saves the file, so a slow card does not stall the branch: first a hidden `.RPN...jpg.part`, then the geotag, then a rename, so an interrupted write leaves no truncated JPEG. Names are `RPN%Y%m%d_%H%M%S_<ms>.jpg`.
- Free space in the target directory is checked before each photo, with the same minimum as for recording (200 MB). No frame within 5 s gives `Photo failed: no frame within 5 s`.
- Geotag: Node passes the position in the command. The producer does not read `/tmp/rpanion_gps.json`; only `python/photovideo.py` still does. `geotag.py` needs `piexif`; without it the photo is saved untagged and a message goes to stderr.
- At SIGTERM, pending photos and photos in the branch fail with `Photo failed: shutting down`; photos already in the writer are saved and answered before exit (up to 2 s).

### Recording

- `record start` attaches the record branch to the encoder `tee` and forces a keyframe. A second `record start` is refused and does not touch the running recording.
- `record stop` answers when the trailer is written (up to 3 s). A recording through which no frame passed is deleted and answered with `Recording stop failed: no frames recorded`.
- Stops without a command (disk space, write error, SIGTERM) print `Recording stopped (<reason>) - live stream continues.`
- From the control socket, the directory is `--media-dir`, else the `--record` directory, else the error `no directory`. Socket recordings print `Recording started to` and `Recording saved to` as well, so Node refreshes the media list. Commands rejected on the socket print nothing.
- With `--transport off` the stream branch and encoder exist, and the output valve opens only while recording.

### Stream on/off

- `stream off` closes the valve at the start of the stream branch and keeps the encoder valve closed whatever the RTSP clients do, unless a recording runs (the encoder then feeds only the recording). RTSP clients stay connected and get no frames; RTP output stops.
- `stream on` opens the valve, forces a keyframe and a keyframe gate behind the valve drops delta frames until it.
- `STREAM.streaming` is true when the transport is not `off` and no `stream off` is in force. Node keeps the state: it resends `stream off` after a process restart, and a start from the page turns the stream on.

## Video page

Sections of the page, in order:

1. **Camera**
   - Video Device;
   - RTSP Source URL (IP camera);
   - Camera Mode: every mode of the camera as `WxH format (max N fps)`. When nothing is saved, MJPEG 1280x720 is selected if the camera offers it, otherwise the first mode;
   - Framerate: rates the mode supports; the preselected mode starts at its highest rate;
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

There is no camera mode switch: photos and recordings use the running pipeline. Buttons: Start Camera and Stop Camera; while the camera runs Take Photo, Start or Stop Recording and, with a transport other than Off, Stop Stream or Start Stream. The photo and recording buttons are always shown while the camera runs. Failure lines from the camera process (`Photo failed: ...`, `Recording start failed: ...`) appear as errors on the page. A banner shows an automatic restart (attempt number and delay) and the software encoder fallback.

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

With "Enable camera heartbeats" on, Node sends camera heartbeats as component 100 (`MAV_COMP_ID_CAMERA`) and answers the MAVLink camera protocol: `CAMERA_INFORMATION`, `CAMERA_SETTINGS` and `VIDEO_STREAM_INFORMATION` (sent at camera start and on request), storage and capture status, `MAV_CMD_IMAGE_START_CAPTURE`, `MAV_CMD_VIDEO_START_CAPTURE`, `MAV_CMD_VIDEO_STOP_CAPTURE`, `MAV_CMD_VIDEO_START_STREAMING`, `MAV_CMD_VIDEO_STOP_STREAMING`, `MAV_CMD_SET_CAMERA_MODE` and `MAV_CMD_DO_DIGICAM_CONTROL`. QGroundControl reads the stream address from `VIDEO_STREAM_INFORMATION`.

Photos and recordings run in the pipeline beside the stream, so no command switches processes:

- `CAMERA_INFORMATION.flags` carry `CAPTURE_IMAGE`, `CAPTURE_VIDEO`, `HAS_VIDEO_STREAM`, `HAS_MODES`, `CAN_CAPTURE_IMAGE_IN_VIDEO_MODE` and `CAN_CAPTURE_VIDEO_IN_IMAGE_MODE`; the last three tell the autopilot and the GCS that both work at once. `resolutionH` and `resolutionV` are the camera mode.
- `SET_CAMERA_MODE` stores the reported mode (image or video, saved in `camera.mavMode`) and acknowledges. `CAMERA_SETTINGS` reports that stored mode, not the recording state, otherwise QGroundControl would undo the user's choice.
- `IMAGE_START_CAPTURE` and `DO_DIGICAM_CONTROL` write `photo` to stdin and are acknowledged (`ACCEPTED`) when the command is written. `CAMERA_TRIGGER` and `CAMERA_IMAGE_CAPTURED` (`capture_result` 1, `image_index` rising only on success) follow `Photo saved to`. After `Photo failed:` or when the process exits, `CAMERA_IMAGE_CAPTURED` carries `capture_result` 0 and `image_index` -1. The position in `CAMERA_IMAGE_CAPTURED` is the one sent with the command. Replies return in request order, except immediate rejections (for example 16 photos pending); the positions of two photos taken in the same moment may then swap, the geotag in the file stays correct.
- Photo requests are a FIFO queue per process.
- `VIDEO_START_CAPTURE` sends `record start`, `VIDEO_STOP_CAPTURE` always sends `record stop`. The recording toggle counts a sent command as the state until the reply arrives.
- `VIDEO_STOP_STREAMING` sends `stream off` and `VIDEO_START_STREAMING` sends `stream on`; when the pipeline is not running, `VIDEO_START_STREAMING` starts it. Recording, photos and the vision buffer keep running. `VIDEO_STREAM_INFORMATION.flags` has `RUNNING` only while the stream is on.
- A command that needs the pipeline while it is not running starts it with the saved (or default) settings and is answered `IN_PROGRESS` meanwhile. While a start is in progress (page, boot), the command waits for it; if the start fails it is answered `TEMPORARILY_REJECTED`, or `FAILED` when the command started the camera itself. During an automatic restart the command gets `TEMPORARILY_REJECTED`.

Settings for photos and recordings (destination, Record on Start) are in the Stream, Recording and Photos section of the page. Locally saved files appear on the Flight Logs and Media page. With ArduPilot, `CAMn_TYPE=6` (MAVLinkCamV2) lets the autopilot trigger photos and recording.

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
| `--media-dir` | directory | none | media directory of Node; target of `record start` from the control socket when no directory is given |

`--videosource`, `--height`, `--width`, `--fps`, `--bitrate`, `--format`, `--compression`, `--rotation`, `--udp`, `--timestamp` and `--multirtsp` keep their upstream meaning.

### Output on stdout

- every second, when `--vision` is set, one line `VISION {"active": bool, "readers": int, "fps": float, "width": int, "height": int, "format": str, "decoder": str|null, "error": str|null, "note": str|null}`. `note` is information (for example the buffer rate fitted to the camera), not an error. Node does not log these lines;
- every second `STREAM {"clients": int, "encoder": str, "fallback": bool, "recording": bool, "streaming": bool}`; `streaming` is false with transport `off` or after `stream off`;
- `ENCODER_FAILED <description>` followed by exit code 3, see "Encoder fallback";
- one reply line per stdin command, see [Replies](#replies).

### Commands on stdin

One line per command. Lines longer than 4096 bytes are refused. EOF on stdin disables commands only; the producer keeps running. Commands from stdin and from the control socket go into one queue handled in the GLib loop.

| Command | Meaning |
|---|---|
| `photo <lat> <lon> <alt_msl> <directory>` | take a photo; degrees and metres (MSL), each number may be `nan`; the directory is the rest of the line and may contain spaces |
| `record start <directory>` | start recording into the directory |
| `record start` | start recording into the `--media-dir` directory |
| `record stop` | stop recording |
| `stream off`, `stream on` | stop and resume sending the stream (RTSP and RTP) regardless of RTSP clients; recording, photos and the vision buffer keep running |

A position has no fix when `lat` or `lon` is `nan`; an unknown altitude leaves out the altitude tags.

### Replies

One line per command on stdout. The path and the reason are the rest of the line and may contain spaces.

| Line | Meaning |
|---|---|
| `Photo saved to <path>` | photo written |
| `Recording started to <path>` | recording started |
| `Recording saved to <path>` | recording finished, trailer written |
| `Stream on`, `Stream off` | stream state changed |
| `Photo failed: <reason>` | for example `free disk space below the minimum`, `no frame within 5 s`, `no decoder for H.265`, `shutting down` |
| `Recording start failed: <reason>` | for example `already recording to <path>`, `previous recording is being finalized`, `free disk space below the minimum`, `no stream branch` |
| `Recording stop failed: <reason>` | `not recording`, `no frames recorded`, `trailer not written ...` |
| `Command failed: <reason>` | unknown or incomplete command, line over 4096 bytes |

These lines are command results, not process errors. `server/videostream.js` shows them on the page (`camera:failure`) and does not store them as the process's `lastError`, except `Recording stop failed: not recording`, which is ignored.

### Control socket

`AF_UNIX` `SOCK_SEQPACKET`, one JSON object per message, at most 64 KiB.

| Request | Reply |
|---|---|
| `{"op": "register"}` | `{"ok": true, "proto": [major, minor], "info": {...}}`; the connection stays open, counts as a reader and receives one byte (`F`) per written frame |
| `{"op": "status"}` | the `VISION` status; `readers` is filled in if missing; connection closed |
| `{"op": "record", "action": "start"\|"stop"}` | `{"ok": true, "path": ...}` or `{"ok": false, "error": ...}`; `stop` answers at once and the trailer is written up to 3 s later |

The control socket has no photo operation. An unknown operation gets `{"ok": false, "error": ...}`. A connection that sends nothing for 5 s is closed. Callbacks of the producer run in the socket thread and hand work to the GLib loop (`GLib.idle_add`), waiting at most 2 s for the result. When the loop does not answer in 2 s, a command that has not started is removed from the queue (it never runs later) and the socket gets a timeout error.

The protocol minor version is 1. Changes that add to the protocol raise the minor version. The minor version went from 0 to 1 with the `data_type` field and with the removal of an operation that nothing used, a subscriber count reported to the producer. A change that breaks readers raises the major version, which stays 1.

### Settings (`settings-store`)

- `camera.visionBuffer`: `{ "enabled": false, "width": 640, "height": 360, "fps": 15, "pixelFormat": "NV12" }`. A disabled buffer creates no branch and no files in `/dev/shm`. With rotation by 90 or 270 degrees, width and height are swapped.
- `camera.mavMode`: `"image"` or `"video"`, the mode reported over MAVLink.
- `camera.videoSettings` adds `streamWidth`, `streamHeight` (`null` = camera mode), `streamFps` (`null` = camera rate) and `transport` (`"off"`, `"RTSP"` or `"RTP"`). Saved settings with `useUDP` read as `"RTP"` when true and `"RTSP"` when false. `recordLocally` keeps its name; the page calls it Record on Start.

### API and socket.io

- `POST /api/camera/start` takes `transport`, `streamWidth`, `streamHeight`, `streamFps`, `visionEnabled`, `visionWidth`, `visionHeight`, `visionFps` and `visionFormat`. A validation error returns 422.
- `POST /api/camera/stream` takes `{"on": boolean}` and sends `stream on` or `stream off`; the camera keeps running. It returns 400 when the camera is not running, the transport is `off` or `on` is not a boolean, and 500 when the command cannot be written. The state is `streaming` in `CameraPipelineStatus`.
- `POST /api/capturestillphoto` and the recording toggle write `photo` and `record start|stop` to the process. They are available while the pipeline runs. `/api/camera/still_devices` does not exist.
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
| SIGTERM with photos or a recording pending | pending and in-branch photos get `Photo failed: shutting down`; photos in the writer thread are saved and answered (up to 2 s); the loop exit counts from the time `record stop` has left (its 3 s plus 0.3 s for NULL), not from a fixed 2.3 s; the whole shutdown fits in 4 s |
| New process starts before the old one releases the camera | `stopCamera()` waits for the exit (SIGKILL after 5 s); the PID file covers a process left from an earlier run. The producer finishes recording, closes the control socket and sets NULL within 4 s |

A fatal error in a branch that the safeguards above do not catch stops the stream for the time of the restart, 1-2 s.

Related limits:

- a stalled branch is contained by its leaky `queue`; a full queue without `leaky` would block the `tee` and with it the stream;
- recording has the stream's parameters, so a stream limited by the radio link records at the same quality;
- the seqlock is written in Python without memory barriers. On ARM64 stores could in theory be reordered. The cross-core test did not show it and with three slots the risk is small; a consumer that needs integrity must check content. A fix needs a small native function with `__atomic_thread_fence`.

## Decisions

### Camera mode of USB cameras

1080p MJPEG gives about 8 fps with 116 ms delivery latency on a CM5 and the link and CPU do not allow it. When nothing is saved, the page and the MAVLink start select MJPEG 1280x720 at its highest rate if the camera offers it, otherwise the first mode. Photos follow the camera mode.

Measured on a CM5 with a USB camera that delivered about 8.6 fps in low light in every 30 fps mode, so the differences are CPU cost, not bandwidth. Producer CPU in % of one core (vision reader only / RTSP only / both), p50 latency:

| Mode | CPU | Latency |
|---|---|---|
| MJPEG 1280x720 | 11.5 / 19.4 / 28.3 | 130 ms |
| MJPEG 640x480 | 2.1 / 6.3 / 8.3 | 119 ms |
| MJPEG 640x360 | 1.8 / 5.1 / 6.4 | 118 ms |
| YUYV 1280x720 (10 fps at most) | 7.6 / 29.5 / 35.1 | 108 ms |

1280x720 was chosen although it costs more CPU than 640x480; the user can pick any mode.

### Ring of three slots

A reader that copies a frame in less than two frame periods never meets the writer in the same slot. A reader preempted longer is overtaken by the writer and reads the frame again; that retry is a normal path and the tests cover it. See the version counter in `packages/rpanion-vision/README.md`.

### IP camera decoder

The decoder is chosen at start from the list in [IP camera decoder](#ip-camera-decoder). For H.265, `avdec_h265` comes before `v4l2slh265dec`. Measured on a Pi 5 (H.265, 30 fps, 1280x720): `avdec_h265` uses 7.5 ms of CPU per frame and passed no damaged frame in the corrupted-data test; `v4l2slh265dec` uses 13.2 ms per frame and passed one damaged frame; `libde265dec` uses 13.5 ms per frame and leaves gaps in the picture. The Pi 5 hardware decoder does not save CPU, because the CPU still reads the decoded frame from decoder memory. `nvv4l2decoder` (Jetson) and `vah265dec` (VA-API) stay before `avdec_h265`. H.264 on a Pi 5 is decoded in software only. The cost occurs only while a reader or a photo needs the decoder.

### Photos through `jpegenc`

Photos are always encoded with `jpegenc`, MJPEG cameras included. One path serves every source; 10-20 ms per photo does not matter at a few photos per second.

### Other decisions

- NV12 is the default buffer format, half the size of BGR; GRAY8 needs no conversion for ArUco-like use (first plane of NV12), and YOLO-like code uses `Frame.bgr()`.
- The stream resolution and rate are separate from the camera mode; the buffer may need a higher camera mode than the stream.
- Access goes through group `video`, which `rpanion` and `pi` belong to, so the systemd unit is unchanged. Scripts run by another user need `sudo usermod -aG video <user>` and a new login.
- `video-server.py` changes stay small; the pipeline code is in `python/pipeline/`.
- `python/photovideo.py` is no longer started by Node; it stays until it is removed in a later commit and imports `pipeline.geotag`.

## Development

- Python tests: `npm run testpython`. The interpreter is `$RPANION_PYTHON`, else `python/.venv/bin/python3`, else `python3`. The runs cover `python/tests` and `packages/rpanion-vision/tests`. Tests that need GStreamer elements, picamera2 or libcamera skip when these are missing.
- `video-server.py` and `python/tests/camera_helpers.py` add `packages/rpanion-vision/src` to `sys.path` before they import `pipeline.*`, so the package is used straight from the checkout (or from `app/packages/rpanion-vision/src` in the `.deb`) and is not installed into the venv.
- Tests and manual runs use `--vision-path`, `--vision-ctl-path` and a non-default `--rtsp-port`, because the running service owns `/dev/shm/rpanion-vision` and port 8554.
- Node tests: `npm run testback`; page tests: `npm run testfront`.
- Python dependencies come from apt: `python3-gst-1.0`, `python3-numpy`, `python3-opencv`, `gstreamer1.0-libav`; `python3-picamera2`, `python3-libcamera` and `python3-piexif` come with Raspberry Pi OS.
