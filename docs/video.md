# Video

Rpanion-server opens one camera in one pipeline and serves from it a stream to the ground station, local recording, a shared-memory frame buffer for onboard scripts, and photos. All of it is configured on the **Camera** page.

Contents:

1. [Use](#use)
   - [Pipeline branches](#pipeline-branches)
   - [Camera page settings](#camera-page-settings)
   - [Viewing the stream](#viewing-the-stream)
   - [Photos and recordings](#photos-and-recordings)
   - [Onboard scripts](#onboard-scripts)
   - [Limits](#limits)
   - [Troubleshooting](#troubleshooting)
2. [Internals](#internals)

## Use

### Pipeline branches

| Branch | What it does | Runs when |
|---|---|---|
| Stream | RTSP server on port 8554 or RTP/UDP push to one address; H.264 or H.265 | camera started and Stream on; RTSP encodes only while a client is connected |
| Recording | MP4 file of the encoded stream with the same resolution, frame rate, bitrate and codec | Start Recording, Record on Start, MAVLink `VIDEO_START_CAPTURE`, or a script |
| Onboard vision buffer | raw frames in `/dev/shm/rpanion-vision`, read by scripts through `rpanion-drone` `d.camera` or `rpanion-vision` `VisionReader` | Onboard Vision Output enabled; frames are produced only while a reader is connected |
| Photos | JPEG at the camera resolution, geotagged from the flight controller position | Take Photo, or MAVLink `IMAGE_START_CAPTURE` / `DO_DIGICAM_CONTROL` |

None of the branches restarts the camera. Photos and recording work with the stream on, off, or disabled.

Sources in Video Device: V4L2 USB cameras, libcamera Raspberry Pi CSI cameras, IP cameras as "RTSP Source (H.264)" / "RTSP Source (H.265)" with an RTSP URL, and "Test Source".

### Camera page settings

Settings are locked while the camera runs.

**Camera**

| Setting | Values | Default |
|---|---|---|
| Video Device | detected cameras, RTSP Source (H.264/H.265), Test Source | first device |
| RTSP Source URL | URL of the IP camera | empty |
| Camera Mode | every mode of the camera: `WxH format (max N fps)` | MJPEG 1280x720 if offered, else the first mode |
| Framerate | rates of the mode | highest rate of the mode |
| Rotation | 0°, 90°, 180°, 270°; not for IP cameras and H.264/H.265 camera modes | 0° |

**Stream, Recording and Photos**

| Setting | Values | Default |
|---|---|---|
| Stream | on/off; off = nothing is sent, camera runs for buffer, photos, recording | on |
| Stream Protocol | RTSP server that clients connect to, or RTP push to one address | RTSP |
| Resolution | "Same as camera" or a smaller size with the same aspect ratio | Same as camera |
| Framerate | divisors of the camera rate, for 30: 30, 15, 10, 6, 5, 3, 2, 1 | camera rate |
| Compression | H.264, H.265; shown as "H.265 (not available)" when no encoder exists | H.264 |
| Max Bitrate | 50–50000 kbps | 1100 |
| Timestamp | clock overlay in stream and recordings | off |
| Destination IP, Destination Port | RTP only; unicast or multicast 224–239.x.x.x | 127.0.0.1, 5600 |
| Media Destination | subdirectory of `/etc/rpanion-server/logs/media/` | empty, the media root |
| Record on Start | start recording when the camera starts | off |

Resolution, Framerate, Compression, Max Bitrate and Timestamp apply to the stream and the recording. They are also shown with Stream off. IP cameras and H.264/H.265 camera modes are passed through without re-encoding: Compression shows "(source, not re-encoded)" and these settings do not apply.

**Onboard Vision Output**

| Setting | Values | Default |
|---|---|---|
| Enabled | on/off | off |
| Resolution | smaller sizes of the camera mode with the same aspect ratio; typical sizes for IP cameras | 640x360 |
| Framerate | divisors of the camera rate | 15 |
| Pixel Format | NV12, GRAY8, BGR | NV12 |

The section shows the status Off, Idle, Active or Error, the number of readers, the measured frame rate, the decoder for IP cameras, error, note and the path `/dev/shm/rpanion-vision`.

**MAVLink Video Streaming Service**

| Setting | Meaning |
|---|---|
| Enable camera heartbeats | Rpanion acts as MAVLink camera component 100: GCS and autopilot can take photos, record, start/stop the stream, and read the stream address |
| Video source IP Address | RTSP only: address sent to the GCS in `VIDEO_STREAM_INFORMATION`; pick the one the GCS can reach |

**Buttons** in the Status section: Start Camera / Stop Camera; while running also Take Photo, Start/Stop Recording, and Stop Stream / Start Stream, which keep the camera running. The Overview page has Start Camera / Stop Camera with the saved settings, else the defaults above. A camera that was running when Rpanion-server stopped starts again after reboot.

### Viewing the stream

While the camera runs, "Connection strings" under the stream settings lists the addresses to copy.

| Protocol | Ground station |
|---|---|
| RTSP | URL `rtsp://<device IP>:8554/<source>`, one per network address. `<source>` is the device path with non-alphanumeric characters removed, for example `/dev/video0` → `devvideo0`; for IP cameras the host and path without credentials. QGroundControl: enter the URL as RTSP video source, or enable camera heartbeats and QGC takes the address from MAVLink. Mission Planner and GStreamer: the pipelines listed under "Connection strings". |
| RTP | Set Destination IP/Port to the GCS. QGroundControl: video source "UDP h.264 Video Stream" or "UDP h.265 Video Stream" on that port. Mission Planner and GStreamer: listed pipelines. |

The RTSP port is 8554. Video and MAVLink streams have no login.

### Photos and recordings

| | Photos | Recordings |
|---|---|---|
| Directory | `/etc/rpanion-server/logs/media/<Media Destination>/` | same |
| File name | `RPNyyyymmdd_HHMMSS_<ms>.jpg` | `RPNyyyymmdd_HHMMSS.mp4` |
| Content | full camera mode, rotated, JPEG | encoded stream with stream size, rate and bitrate |
| Triggers | Take Photo; MAVLink `MAV_CMD_IMAGE_START_CAPTURE`, `MAV_CMD_DO_DIGICAM_CONTROL` | Start/Stop Recording; Record on Start; MAVLink `MAV_CMD_VIDEO_START_CAPTURE` / `STOP_CAPTURE`; `d.camera.start_recording()` |

- Files appear on the **Logs & Media** page under Media, see [logging.md](logging.md).
- Geotag: GPS latitude, longitude and MSL altitude from the flight controller telemetry at the time of the request. Without telemetry, or without a GPS fix at 0, 0, the photo is saved untagged. Needs `python3-piexif`.
- Recording and photos stop or fail when free space drops below 200 MB.
- With ArduPilot, `CAMn_TYPE=6` MAVLinkCamV2 together with "Enable camera heartbeats" lets the autopilot trigger photos and recording.
- The MP4 trailer is written on stop and takes up to 3 s. A recording cut by power loss has no trailer.

### Onboard scripts

Enable **Onboard Vision Output** and start the camera. Scripts then read the newest frame from shared memory:

```python
from rpanion_drone import Drone

with Drone() as d:
    frame = d.camera.read(timeout=1.0)   # None while no frame
    if frame is not None:
        img = frame.bgr()                 # or frame.gray(), frame.image
```

- Scripting API: [drone-scripting.md](drone-scripting.md). Buffer protocol and `VisionReader`: [vision-buffer.md](vision-buffer.md).
- Any number of readers; the buffer costs CPU only while at least one reader is connected.
- The reading user needs group `video`; `pi` and `rpanion` are members. For another user: `sudo usermod -aG video <user>` and log in again.
- `frame.stamp` / `capture_ns` is `CLOCK_MONOTONIC` capture time: the driver timestamp for USB/CSI, the packet arrival time for IP cameras.
- IP camera: the first frame comes after the camera's next keyframe; set a GOP of 1 s or less in the camera.

### Limits

- Raspberry Pi 5 / CM5 have no hardware video encoder; H.264/H.265 are encoded in software with x264/x265. CPU per frame on a CM5: x264 3.6 ms at 640x360, 15.1 ms at 1280x720; x265 19.1 ms and 69 ms. Lower the stream resolution or rate if CPU is short.
- USB cameras: 1080p MJPEG gives about 8 fps on a CM5; the default is MJPEG 1280x720.
- On a Pi 4 the H.264-only hardware encoder is used only for CSI cameras; USB and Test Source use software encoding.
- The video process runs with `nice -n 10`, so mavlink-router gets CPU first.
- Frame rates of stream and buffer must divide the camera rate; sizes must not exceed the camera mode and must keep its aspect ratio; NV12 needs even width and height.
- The vision buffer is not available over MAVLink or the network.

### Troubleshooting

| Symptom | Check |
|---|---|
| Error on Start Camera | message on the page; `Media Destination is not writable`: fix the directory; validation errors: adjust size/rate |
| "Pipeline restarting (attempt n)" | the camera process failed and is restarted after 1, 2, 4 ... 30 s; last error is shown. Camera unplugged, IP camera unreachable, or no frame for 5 s |
| "Camera stopped after the pipeline could not be restarted" | a restart failed before the camera process ran, for example with Media Destination not writable; fix the cause in the last error, then Start Camera |
| QGC shows no RTSP video | correct interface address; port 8554 reachable; with heartbeats on, "Video source IP Address" must be reachable from the GCS |
| No RTP video | Destination IP is the GCS, not 127.0.0.1; codec in the GCS matches |
| `Photo failed: ...`, `Recording start failed: ...` | shown as error on the page; causes include free space below 200 MB and `no frame within 5 s` |
| Script gets `None` | Onboard Vision Output enabled? Camera running? Reader in group `video`? |
| Server log | Logs & Media → Server log, last 1000 lines of `rpanion-server.service` |

## Internals

Developer reference: pipeline structure, the contract between Node `server/videostream.js` and `python/video-server.py`, safeguards, measured decisions.

### Pipeline

`python/video-server.py` opens the camera once and keeps one GStreamer pipeline running while the camera is started. Everything that needs frames branches off a `tee` behind the source, for MJPEG sources behind the decoder. Code lives in `python/pipeline/`:

| Module | Content |
|---|---|
| `branches.py` | branch descriptions, attach and detach on the `tee`, rate gates, keyframe gate |
| `commands.py` | parsing of stdin and control-socket commands, replies, command queue |
| `control.py` | `Producer`: pipeline, bus handling, valves, commands, status lines, vision ring |
| `decoders.py` | decoder choice for encoded sources |
| `encoders.py` | encoder choice |
| `geotag.py` | EXIF GPS tags; `piexif` is optional |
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

#### Branches

- **Stream:** `queue leaky` -> `valve` -> `videorate drop-only` -> `videoconvertscale` -> `videoflip` -> `clockoverlay` -> encoder -> `udpsink`. `videoconvertscale` is present when the stream size differs from the camera mode, `videoflip` when rotated, `clockoverlay` when Timestamp is on. For RTSP, the `udpsink` feeds a local relay, `RelayFactory`, so the RTSP server never opens the camera. The valve is open while at least one RTSP client is connected, while the transport is RTP, or while recording.
- **Record:** muxes the encoded stream with `mp4mux`, so the recording has the stream's resolution and bitrate. Attached on `record start` or at process start with `--record`, and detached on `record stop`, while the pipeline keeps running. The queue is `leaky=downstream` and holds 5 s, so a slow SD card loses part of the recording and not the live picture. Free disk space is checked every 5 s and the branch is stopped below 200 MB.
- **Photo:** `tee` -> pad probe -> `queue` -> `videoconvert` -> `jpegenc` -> `appsink`. The probe lets exactly one buffer through per request; the request counter is decremented in the streaming thread, because opening a valve from another thread could pass zero or two frames. The `queue` keeps `jpegenc` from blocking the `tee`. Photos are rotated like the other branches, with `videoflip` on the full frame once per photo.
- **Vision:** `queue leaky` -> `valve` -> `videorate drop-only` -> `videoconvertscale` -> `videoflip` -> caps with `pixel-aspect-ratio=1/1` -> `appsink sync=false drop=true max-buffers=1` -> `RingWriter`; `videoflip` only when rotated. The valve is open while at least one reader is registered on the control socket.
- **Keyframes:** a keyframe is forced when the stream valve opens and for every new RTSP client. Encoded IP camera streams cannot be forced; a new client starts at the camera's next keyframe.
- **Frame timestamps:** `capture_ns` is the pipeline `base_time` plus the buffer PTS, read in the `appsink`. The pipeline clock is `CLOCK_MONOTONIC`; for `v4l2src` and `libcamerasrc` the PTS is the driver timestamp. `videorate` is used only with `drop-only=true`, which keeps the original PTS; without it `videorate` moves timestamps onto an even grid with up to about 100 ms error. For IP cameras the PTS is the packet arrival time in `rtspsrc`, so `capture_ns` is late by the camera and network delay.
- **Rotation:** applied in each branch after scaling. For 90 or 270 degrees, width and height swap in validation and in the camera info.
- **Isolation:** every branch has named elements and a leaky `queue` at its input. A bus error is assigned to the branch of its source element and only that branch is detached: its `tee` pad is blocked and its elements are removed; the error appears in the status and RTSP keeps running. A source error or a stream branch error ends the process.
- **MJPEG gate:** a pad probe in front of `jpegdec` passes only the frames the fastest open branch needs, chosen by PTS. With all branches closed no frame is decoded.
- **`--multirtsp`** keeps the old per-client pipeline `MyFactory` without vision buffer and is not covered by the current tests.

#### Stream branch conversion

No conversion runs before the `tee`. For MJPEG the source ends at `jpegdec`. The stream branch converts once, to the stream size and to the format its encoder takes: NV12 for x264, I420 for x265. A camera that sends 4:2:2 JPEG therefore reaches the encoder as 4:2:0; without this x264 would produce High 4:2:2, which QGroundControl cannot play.

#### Encoder fallback

The encoder is the hardware encoder when one exists, `v4l2h264enc` on Pi 4 for CSI sources or `nvv4l2h264enc` on Jetson, otherwise x264 or x265. The Compression list shows H.265 as "H.265 (not available)" when no encoder exists; `GET /api/videodevices` reports `encoders` per codec as `hardware`, `software` or `null`. USB and `testsrc` sources use software encoding even on a Pi with `v4l2h264enc`.

An error from a hardware encoder element prints `ENCODER_FAILED <description>` and ends the process with exit code 3. Node starts it again with `--encoder=software` and the status shows the fallback.

#### IP camera decoder

An IP camera is passed to the stream without re-encoding, so the decoder exists only in the vision branch and runs only while a reader is registered:

```
IP camera -> depay -> parse -> tee -+- unchanged -> RTSP to the ground station
                                    +- queue leaky -> valve -> keyframe gate -> decoder -> queue leaky -> videorate -> scale -> ring
```

- A dropped P frame corrupts the picture until the next keyframe, so nothing between the gate and the decoder drops frames. The first queue must still be `leaky`, otherwise a stalled decoder would block the `tee` and the stream. When that queue drops a frame on `overrun`, the keyframe gate drops everything until the next keyframe. The ring gets a gap, not damaged frames.
- The decoder is the first available element of the list:

  | Codec | Order |
  |---|---|
  | H.265 | `nvv4l2decoder`, `vah265dec`, `avdec_h265`, `v4l2slh265dec`, `libde265dec` |
  | H.264 | `v4l2slh264dec`, `v4l2h264dec`, `nvv4l2decoder`, `vah264dec`, `avdec_h264`, `openh264dec` |

  With no decoder available, the status reports `no decoder for H.265` and the stream keeps running. The chosen decoder appears in the status and in the camera info. The Jetson and VA-API entries are untested on that hardware.
- Each entry has its own elements after the decoder: `nvv4l2decoder ! nvvidconv ! video/x-raw`, `vah26xdec` with system-memory caps, no extras for the others.
- A decoder error before the first decoded frame, such as an unsupported 4:4:4 or 10-bit profile or a failed negotiation, rebuilds the vision branch with the next decoder of the list while the valve is closed.
- The photo branch of an IP camera has its own decoder with the same choice order and a keyframe gate, attached on request and detached 2 s after the last photo. A decoder error before its first frame replaces it with the next one; with none left the photo fails with `no decoder for H.265`. A photo from an IP camera waits for the camera's next keyframe plus decoder start, at most 10 s.
- `avdec_h264` needs `gstreamer1.0-libav`, which `deploy/install_common_libraries.sh` installs.
- The buffer decodes the main stream at the camera's full frame rate; lowering the buffer rate does not lower decoding cost.
- The producer measures the real frame rate of the stream after start and fits the vision branch rate to the nearest divisor, the higher one on a tie, reported in the `note` of the `VISION` line.

### Photos, recording and stream on/off

Node sends one command per line on stdin of `video-server.py`, see [Commands on stdin](#commands-on-stdin); the control socket accepts `record` only.

#### Photos

- The first frame after the request is taken, rotated, converted, encoded with `jpegenc` and written; MJPEG cameras take the same path; a photo takes 10–20 ms.
- USB, CSI and `testsrc`: the `photo` branch is attached at start. At most two frames are in the branch at once. `ph_guard` in front of the queue copies the frame to system memory once per photo in the `tee` thread, so the `v4l2src` mmap or `libcamerasrc` dmabuf source buffer returns to the pool without waiting for `jpegenc`. Jetson NVMM buffers are not copied. The MJPEG gate passes frames while a request is pending.
- A writer thread saves the file: first a hidden `.RPN...jpg.part`, then the geotag, then a rename, so an interrupted write leaves no truncated JPEG.
- Free space of at least 200 MB is checked before each photo. No frame within 5 s gives `Photo failed: no frame within 5 s`.
- Geotag: Node passes the position in the command. Without `piexif` the photo is saved untagged and a message goes to stderr.
- At SIGTERM, pending photos and photos in the branch fail with `Photo failed: shutting down`; photos already in the writer are saved and answered before exit, for up to 2 s.

#### Recording

- `record start` attaches the record branch to the encoder `tee` and forces a keyframe. A second `record start` is refused and does not touch the running recording.
- `record stop` answers when the trailer is written, up to 3 s. A recording through which no frame passed is deleted and answered with `Recording stop failed: no frames recorded`.
- Stops without a command, from disk space, a write error or SIGTERM, print `Recording stopped (<reason>) - live stream continues.`
- From the control socket, the directory is `--media-dir`, else the `--record` directory, else the error `no directory`. Socket recordings print `Recording started to` and `Recording saved to` as well, so Node refreshes the media list. Commands rejected on the socket print nothing.
- With `--transport off` the stream branch and encoder exist, and the output valve opens only while recording.

#### Stream on/off

- `stream off` closes the valve at the start of the stream branch and keeps the encoder valve closed whatever the RTSP clients do, unless a recording runs; the encoder then feeds only the recording. RTSP clients stay connected and get no frames; RTP output stops.
- `stream on` opens the valve, forces a keyframe, and a keyframe gate behind the valve drops delta frames until it.
- `STREAM.streaming` is true when the transport is not `off` and no `stream off` is in force. Node keeps the state: it resends `stream off` after a process restart, and a start from the page turns the stream on.

### Validation

Backend and page use the same rules:

- a vision or stream size must not exceed the camera mode and must have its aspect ratio; differences up to 1 % count as equal, so a 1640x922 mode accepts 16:9 sizes;
- NV12 needs even width and height;
- a frame rate must divide the camera frame rate;
- an IP camera mode reports 1x1 and is not checked for size; the page assumes 30 fps for its divisor lists.

### Vision buffer

A frame ring in `/dev/shm/rpanion-vision` plus a control socket `/dev/shm/rpanion-vision.ctl`, both in group `video` with modes `0640` and `0660`. `packages/rpanion-vision` implements both sides; [vision-buffer.md](vision-buffer.md) holds the byte layout and the Python API.

Why shared memory: measured on a CM5 with a synthetic 30 fps source, one repetition of 20 s each.

| Variant | Size | Receivers | CPU total [ms/frame] | Latency p50 | Loss |
|---|---|---|---|---|---|
| shared-memory ring | 640x360 | 1 / 3 | 20.5 / 21.1 | 15 ms | 0 % |
| local RTSP receive | 640x360 | 1 | 68.7 | 107 ms | 0.2 % |
| shared-memory ring | 1080p | 3 | 30.2 | 17 ms | 0 % |

With no reader the producer used 11 % CPU instead of 49–64 %.

Behaviour:

- 3 slots, one writer; each slot has its own seqlock version counter and a torn read is retried;
- the file is created under a temporary name and moved with `rename()`, never truncated, because a reader with the old file mapped would get SIGBUS; the old file is marked superseded first, and readers reconnect;
- the producer creates the ring before it starts the control socket, so a ring left by a killed producer is never taken for the current one;
- `read(timeout)` returns the newest frame not returned before and always copies it, 0.01 ms for 640x360 NV12 on a CM5;
- `Frame.gray()` and `Frame.bgr()` convert on first call and cache the result; OpenCV is imported at that call. At 640x360, `gray()` of NV12 is a view of the Y plane, `bgr()` from NV12 takes 0.11 ms with OpenCV 4.10 and `gray()` from BGR 0.08 ms;
- `register` counts a reader until the connection closes, including `kill -9`; the reply carries the camera info and the protocol version.

Camera info in the `register` reply:

```
{"source": {"kind": "usb|csi|ip|testsrc", "device": str, "name": null},
 "capture": {"width", "height", "fps", "format": "MJPEG|RAW|H264|H265"},
 "buffer": {"width", "height", "fps", "format"} | null,
 "stream": {"width", "height", "fps", "codec", "bitrate_kbps", "transport", "urls"},
 "rotation": int}
```

Header field `data_type`, a u32 at offset 48 of the global header, names the kind of data in the ring; `0` is image. Rings written before the field existed hold zeros there and stay valid. A reader refuses any other value with an error naming it.

### MAVLink camera

With "Enable camera heartbeats" on, Node sends camera heartbeats as component 100, `MAV_COMP_ID_CAMERA`, and answers the MAVLink camera protocol: `CAMERA_INFORMATION`, `CAMERA_SETTINGS` and `VIDEO_STREAM_INFORMATION`, sent at camera start and on request; storage and capture status; `MAV_CMD_IMAGE_START_CAPTURE`, `MAV_CMD_VIDEO_START_CAPTURE`, `MAV_CMD_VIDEO_STOP_CAPTURE`, `MAV_CMD_VIDEO_START_STREAMING`, `MAV_CMD_VIDEO_STOP_STREAMING`, `MAV_CMD_SET_CAMERA_MODE` and `MAV_CMD_DO_DIGICAM_CONTROL`. With transport `off` no `VIDEO_STREAM_INFORMATION` is sent.

- `CAMERA_INFORMATION.flags` carry `CAPTURE_IMAGE`, `CAPTURE_VIDEO`, `HAS_VIDEO_STREAM`, `HAS_MODES`, `CAN_CAPTURE_IMAGE_IN_VIDEO_MODE` and `CAN_CAPTURE_VIDEO_IN_IMAGE_MODE`. `resolutionH` and `resolutionV` are the camera mode.
- `SET_CAMERA_MODE` stores the reported mode, image or video, in `camera.mavMode` and acknowledges. `CAMERA_SETTINGS` reports that stored mode, not the recording state, otherwise QGroundControl would undo the user's choice.
- `IMAGE_START_CAPTURE` and `DO_DIGICAM_CONTROL` write `photo` to stdin and are acknowledged with `ACCEPTED` when the command is written. `CAMERA_TRIGGER` and `CAMERA_IMAGE_CAPTURED` with `capture_result` 1 follow `Photo saved to`; `image_index` rises only on success. After `Photo failed:` or when the process exits, `CAMERA_IMAGE_CAPTURED` carries `capture_result` 0 and `image_index` -1. The position in `CAMERA_IMAGE_CAPTURED` is the one sent with the command. Replies return in request order, except immediate rejections such as 16 photos pending; the positions of two photos taken in the same moment may then swap, the geotag in the file stays correct.
- Photo requests are a FIFO queue per process.
- `VIDEO_START_CAPTURE` sends `record start`, `VIDEO_STOP_CAPTURE` always sends `record stop`. The recording toggle counts a sent command as the state until the reply arrives.
- `VIDEO_STOP_STREAMING` sends `stream off` and `VIDEO_START_STREAMING` sends `stream on`; when the pipeline is not running, `VIDEO_START_STREAMING` starts it. `VIDEO_STREAM_INFORMATION.flags` has `RUNNING` only while the stream is on. `bitrate` is the Max Bitrate in bit/s; `hfov` is 0.
- A command that needs the pipeline while it is not running starts it with the saved or default settings and is answered `IN_PROGRESS` meanwhile. While a start from the page or at boot is in progress, the command waits for it; if the start fails it is answered `TEMPORARILY_REJECTED`, or `FAILED` when the command started the camera itself. During an automatic restart the command gets `TEMPORARILY_REJECTED`.

### Node and video-server.py contract

#### Arguments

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
| `--record` | directory | none | record from start, used by Record on Start |
| `--media-dir` | directory | none | media directory of Node; target of `record start` from the control socket when no directory is given |

`--videosource`, `--height`, `--width`, `--fps`, `--bitrate`, `--format`, `--compression`, `--rotation`, `--udp`, `--timestamp` and `--multirtsp` keep their upstream meaning. Node starts the process with `nice -n 10`.

#### Output on stdout

- every second, when `--vision` is set, `VISION {"active": bool, "readers": int, "fps": float, "width": int, "height": int, "format": str, "decoder": str|null, "error": str|null, "note": str|null}`. `note` is information, not an error. Node does not log these lines;
- every second `STREAM {"clients": int, "encoder": str, "fallback": bool, "recording": bool, "streaming": bool}`; `streaming` is false with transport `off` or after `stream off`;
- `ENCODER_FAILED <description>` followed by exit code 3, see [Encoder fallback](#encoder-fallback);
- one reply line per stdin command, see [Replies](#replies).

#### Commands on stdin

One line per command. Lines longer than 4096 bytes are refused. EOF on stdin disables commands only; the producer keeps running. Commands from stdin and from the control socket go into one queue handled in the GLib loop.

| Command | Meaning |
|---|---|
| `photo <lat> <lon> <alt_msl> <directory>` | take a photo; degrees and metres MSL, each number may be `nan`; the directory is the rest of the line and may contain spaces |
| `record start <directory>` | start recording into the directory |
| `record start` | start recording into the `--media-dir` directory |
| `record stop` | stop recording |
| `stream off`, `stream on` | stop and resume sending the RTSP or RTP stream regardless of RTSP clients; recording, photos and the vision buffer keep running |

A position has no fix when `lat` or `lon` is `nan`; an unknown altitude leaves out the altitude tags.

#### Replies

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

These lines are command results, not process errors. `server/videostream.js` shows them on the page through `camera:failure` and does not store them as the process's `lastError`, except `Recording stop failed: not recording`, which is ignored.

#### Control socket

`AF_UNIX` `SOCK_SEQPACKET`, one JSON object per message, at most 64 KiB.

| Request | Reply |
|---|---|
| `{"op": "register"}` | `{"ok": true, "proto": [major, minor], "info": {...}}`; the connection stays open, counts as a reader and receives one byte `F` per written frame |
| `{"op": "status"}` | the `VISION` status; `readers` is filled in if missing; connection closed |
| `{"op": "record", "action": "start"\|"stop"}` | `{"ok": true, "path": ...}` or `{"ok": false, "error": ...}`; `stop` answers at once and the trailer is written up to 3 s later |

The control socket has no photo operation. An unknown operation gets `{"ok": false, "error": ...}`. A connection that sends nothing for 5 s is closed. Callbacks of the producer run in the socket thread and hand work to the GLib loop with `GLib.idle_add`, waiting at most 2 s for the result. When the loop does not answer in 2 s, a command that has not started is removed from the queue and never runs later; the socket gets a timeout error.

Protocol version 1.1. Additions raise the minor version; the minor went from 0 to 1 with the `data_type` field and the removal of an unused operation that reported a subscriber count to the producer. A change that breaks readers raises the major version.

#### Settings (`settings-store`)

- `camera.active`: the camera is started again at Rpanion-server start when true.
- `camera.visionBuffer`: `{ "enabled": false, "width": 640, "height": 360, "fps": 15, "pixelFormat": "NV12" }`. A disabled buffer creates no branch and no files in `/dev/shm`. With rotation by 90 or 270 degrees, width and height are swapped.
- `camera.mavMode`: `"image"` or `"video"`, the mode reported over MAVLink.
- `camera.useHeartbeat`: "Enable camera heartbeats".
- `camera.videoSettings` includes `streamWidth` and `streamHeight`, `null` for the camera mode; `streamFps`, `null` for the camera rate; and `transport`: `"off"`, `"RTSP"` or `"RTP"`. Saved settings with `useUDP` read as `"RTP"` when true and `"RTSP"` when false. `recordLocally` is Record on Start. `mediaDestination` is stored relative to the media directory; `..` is refused.

#### API and socket.io

- `POST /api/camera/start` takes the page settings, including `transport`, `streamWidth`, `streamHeight`, `streamFps`, `visionEnabled`, `visionWidth`, `visionHeight`, `visionFps` and `visionFormat`. A validation error returns 422.
- `POST /api/camera/startsaved`, used by the Overview page, starts with the saved settings, or defaults for the first camera; `POST /api/camera/stop` stops.
- `POST /api/camera/stream` takes `{"on": boolean}` and sends `stream on` or `stream off`; the camera keeps running. It returns 400 when the camera is not running, the transport is `off` or `on` is not a boolean, and 500 when the command cannot be written. The state is `streaming` in `CameraPipelineStatus`.
- `POST /api/capturestillphoto` and `POST /api/togglevideorecording` write `photo` and `record start|stop` to the process; 400 when the camera is not running.
- `GET /api/videodevices` adds `visionSettings`, an extended `streamingSelection` and `encoders: {"H264": "hardware"|"software"|null, "H265": ...}`.
- socket.io every second: `VisionBufferStatus` is the `VISION` object plus `enabled`; `CameraPipelineStatus` is the `STREAM` object plus `restarts`, `lastError`, `restarting`, `restartInMs`; `VideoStreamStatus` is text for the Overview page. `camera:filesaved` and `camera:failure` carry file and failure events.

#### Process lifecycle

- Node writes the process ID to `/dev/shm/rpanion-video.pid` and checks it at start, in case the process outlived the service.
- `stopCamera()` waits for the `close` event before it calls back. SIGTERM goes first and SIGKILL follows after 5 s.

### Process safeguards

One process serves the stream, the recording and the buffer, so each failure has a defined effect.

| Case | Behaviour |
|---|---|
| Slow or full SD card while recording | the record queue is `leaky` with 5 s capacity; the disk space check and branch detaching stop the recording and keep the stream |
| Damaged data from an IP camera | decoders run with `max-errors=-1`; a frame flagged corrupted is dropped together with all frames up to the next keyframe; the ring gets a gap, not garbage |
| Fatal error | Node restarts the process after 1, 2, 4 s up to 30 s; the delay resets after 60 s of stable running; the status shows "restart (n)" and the last error. An exit during the first start returns an error to the page, so a wrong configuration does not loop. `ENCODER_FAILED` restarts with the software encoder. The producer also exits for a restart when no source buffer arrives for 5 s while PLAYING |
| SIGTERM with photos or a recording pending | pending and in-branch photos get `Photo failed: shutting down`; photos in the writer thread are saved and answered within 2 s; the loop exit counts from the time `record stop` has left: its 3 s plus 0.3 s for NULL; the whole shutdown fits in 4 s |
| New process starts before the old one releases the camera | `stopCamera()` waits for the exit, with SIGKILL after 5 s; the PID file covers a process left from an earlier run |

A fatal error in a branch that the safeguards above do not catch stops the stream for the time of the restart, 1–2 s.

Related limits:

- a stalled branch is contained by its leaky `queue`; a full queue without `leaky` would block the `tee` and with it the stream;
- recording has the stream's parameters, so a stream limited by the radio link records at the same quality;
- the seqlock is written in Python without memory barriers. On ARM64 stores could in theory be reordered. The cross-core test did not show it and with three slots the risk is small; a consumer that needs integrity must check content. A fix needs a small native function with `__atomic_thread_fence`.

### Decisions

#### Camera mode of USB cameras

1080p MJPEG gives about 8 fps with 116 ms delivery latency on a CM5. When nothing is saved, the page and the MAVLink start select MJPEG 1280x720 at its highest rate if the camera offers it, otherwise the first mode. Photos follow the camera mode.

Measured on a CM5 with a USB camera that delivered about 8.6 fps in low light in every 30 fps mode, so the differences are CPU cost, not bandwidth. Producer CPU in % of one core for vision reader only / RTSP only / both, and p50 latency:

| Mode | CPU | Latency |
|---|---|---|
| MJPEG 1280x720 | 11.5 / 19.4 / 28.3 | 130 ms |
| MJPEG 640x480 | 2.1 / 6.3 / 8.3 | 119 ms |
| MJPEG 640x360 | 1.8 / 5.1 / 6.4 | 118 ms |
| YUYV 1280x720, max 10 fps | 7.6 / 29.5 / 35.1 | 108 ms |

#### Software encoder cost

CPU per frame on a CM5 with `superfast`, `zerolatency`, 30 fps: 640x360 x264 3.6 ms, x265 19.1 ms; 1280x720 x264 15.1 ms, x265 69 ms.

#### Ring of three slots

A reader that copies a frame in less than two frame periods never meets the writer in the same slot. A reader preempted longer is overtaken by the writer and reads the frame again; that retry is a normal path and the tests cover it.

#### IP camera decoder

For H.265, `avdec_h265` comes before `v4l2slh265dec`. Measured on a Pi 5 with H.265 at 30 fps, 1280x720: `avdec_h265` 7.5 ms CPU per frame and no damaged frame in the corrupted-data test; `v4l2slh265dec` 13.2 ms per frame and one damaged frame; `libde265dec` 13.5 ms per frame with gaps in the picture. The Pi 5 hardware decoder does not save CPU, because the CPU still reads the decoded frame from decoder memory. The Jetson `nvv4l2decoder` and the VA-API `vah265dec` stay before `avdec_h265`. H.264 on a Pi 5 is decoded in software only. The cost occurs only while a reader or a photo needs the decoder.

#### Other decisions

- Photos always go through `jpegenc`, MJPEG cameras included: one path for every source; 10–20 ms per photo.
- NV12 is the default buffer format, half the size of BGR; GRAY8, the first plane of NV12, needs no conversion for ArUco-like use, and YOLO-like code uses `Frame.bgr()`.
- The stream resolution and rate are separate from the camera mode; the buffer may need a higher camera mode than the stream.
- Access goes through group `video`, which `rpanion` and `pi` belong to, so the systemd unit is unchanged.
- `video-server.py` changes stay small; the pipeline code is in `python/pipeline/`.

### Development

- Python tests: `npm run testpython`. The interpreter is `$RPANION_PYTHON`, else `python/.venv/bin/python3`, else `python3`. The runs cover `python/tests` and `packages/rpanion-vision/tests`. Tests that need GStreamer elements, picamera2 or libcamera skip when these are missing.
- `video-server.py` and `python/tests/camera_helpers.py` add `packages/rpanion-vision/src` to `sys.path` before they import `pipeline.*`, so the package is used straight from the checkout, or from `app/packages/rpanion-vision/src` in the `.deb`, and is not installed into the venv.
- Tests and manual runs use `--vision-path`, `--vision-ctl-path` and a non-default `--rtsp-port`, because the running service owns `/dev/shm/rpanion-vision` and port 8554.
- Node tests: `npm run testback`; page tests: `npm run testfront`.
- Python dependencies come from apt: `python3-gst-1.0`, `python3-numpy`, `python3-opencv`, `gstreamer1.0-libav`; `python3-picamera2`, `python3-libcamera` and `python3-piexif` come with Raspberry Pi OS.
