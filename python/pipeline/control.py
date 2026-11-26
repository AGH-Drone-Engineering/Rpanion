"""Persistent camera pipeline: valves, RTSP client counting, vision ring, errors and status."""
import os
import signal
import subprocess
import sys
import threading
import time
from typing import Callable, List, NamedTuple, Optional, Sequence

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstVideo", "1.0")
from gi.repository import GLib, Gst, GstVideo  # noqa: E402

from . import branches as br  # noqa: E402
from . import decoders  # noqa: E402
from . import status  # noqa: E402
from rpanion_vision import CtlServer, PixelFormat, RingWriter  # noqa: E402
from rpanion_vision.layout import DEFAULT_CTL_PATH, DEFAULT_PATH  # noqa: E402

EXIT_OK = 0
EXIT_FATAL = 1
EXIT_ENCODER_FAILED = 3

MAIN_LOOP_TIMEOUT = 2.0
STATUS_INTERVAL_MS = 1000
DISK_CHECK_S = 5
# Node sends SIGKILL 5 s after SIGTERM (docs/video.md, Process safeguards): recording EOS, control socket
# and NULL together stay within SHUTDOWN_BUDGET_S
SHUTDOWN_BUDGET_S = 4.0
SHUTDOWN_EOS_MS = 2000
TEARDOWN_TIMEOUT = 2.0
TEARDOWN_MIN_S = 0.3
# No source buffer for this long while PLAYING exits for a restart (docs/video.md, Process safeguards)
SOURCE_STALL_S = 5.0
WATCHDOG_INTERVAL_MS = 1000
VISION_RETRY_MIN_S = 2.0
VISION_RETRY_MAX_S = 30.0
VISION_STABLE_S = 60.0
# The relay media is created on DESCRIBE/SETUP and only plays after PLAY
CLIENT_KEYFRAME_DELAYS_MS = (100, 500, 1500)
FPS_SAMPLE_FRAMES = 30
FPS_SAMPLE_NS = 3 * Gst.SECOND

GST_FORMATS = {"NV12": GstVideo.VideoFormat.NV12, "GRAY8": GstVideo.VideoFormat.GRAY8,
               "BGR": GstVideo.VideoFormat.BGR}
CAPTURE_FORMATS = {"image/jpeg": "MJPEG", "video/x-h264": "H264", "video/x-h265": "H265"}


class ProducerConfig(NamedTuple):
    source: br.SourceSpec
    stream: Optional[br.StreamSpec]
    vision: Optional[br.VisionSpec] = None
    record: Optional[br.RecordSpec] = None
    vision_path: str = DEFAULT_PATH
    vision_ctl_path: str = DEFAULT_CTL_PATH
    info: Optional[dict] = None
    disk_ok: Optional[Callable[[], bool]] = None
    find: Optional[Callable] = None


def caps_fields(caps: Gst.Caps) -> dict:
    """name, width, height, format and fps of the first caps structure."""
    st = caps.get_structure(0)
    if hasattr(st, "get_name"):
        return _structure_fields(st)
    # GStreamer 1.25-1.26.2 Python overrides only give the structure as a context manager
    with st as s:
        return _structure_fields(s)


def _structure_fields(s) -> dict:
    f = {"name": s.get_name()}
    for key in ("width", "height"):
        ok, v = s.get_int(key)
        if ok:
            f[key] = v
    fmt = s.get_string("format")
    if fmt:
        f["format"] = fmt
    ok, num, den = s.get_fraction("framerate")
    if ok and num > 0 and den > 0:
        f["fps"] = int(round(num / den))
    return f


def local_addresses() -> List[str]:
    try:
        out = subprocess.run(["ip", "-4", "-o", "addr", "show"], capture_output=True, text=True, timeout=2).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    addrs = []
    for line in out.splitlines():
        parts = line.split()
        if "inet" in parts:
            ip = parts[parts.index("inet") + 1].split("/")[0]
            if not ip.startswith("127."):
                addrs.append(ip)
    return addrs


def nearest_divisor(fps: int, wanted: int) -> int:
    """Divisor of fps closest to wanted; the higher one on a tie."""
    divs = [d for d in range(1, fps + 1) if fps % d == 0]
    return min(divs, key=lambda d: (abs(d - wanted), -d))


def fps_from_pts(pts: Sequence[int]) -> Optional[int]:
    """Frame rate from the median PTS step; PTS are sorted first (B-frames arrive out of order)."""
    ordered = sorted(set(pts))
    steps = sorted(b - a for a, b in zip(ordered, ordered[1:]))
    if not steps:
        return None
    return int(round(Gst.SECOND / steps[len(steps) // 2]))


def fit_vision_fps(camera_fps: Optional[int], wanted: int):
    """(fps to use, message or None)."""
    if not camera_fps or camera_fps <= 0:
        return wanted, None
    if wanted >= camera_fps:
        if wanted > camera_fps:
            return camera_fps, "vision fps {0} above camera {1} fps; using {1}".format(wanted, camera_fps)
        return wanted, None
    if camera_fps % wanted == 0:
        return wanted, None
    fps = nearest_divisor(camera_fps, wanted)
    return fps, "vision fps {0} does not divide camera {1} fps; using {2}".format(wanted, camera_fps, fps)


class Producer:
    def __init__(self, cfg: ProducerConfig, loop: GLib.MainLoop, rtsp_server=None, out=None):
        self.cfg = cfg
        self.loop = loop
        self.rtsp_server = rtsp_server
        self.out = out or sys.stdout
        self.exit_code = EXIT_OK
        self.pipeline: Optional[Gst.Pipeline] = None
        self.tee = None
        self.enc_tee = None
        self.bins = {}
        self.encoder = None
        self.gate: Optional[br.RateGate] = None
        self.stream_rate: Optional[br.RateGate] = None
        self.vision_rate: Optional[br.RateGate] = None
        self.ring = None
        self.ctl = None
        self.clients = set()
        self.readers = 0
        self.op_open = False
        self.vis_open = False
        self.recording = False
        self.vision_error: Optional[str] = None
        self.fps_note: Optional[str] = None
        self.vision_fps = cfg.vision.fps if cfg.vision else None
        self.decoder: Optional[decoders.Decoder] = None
        self.tried_decoders: List[str] = []
        self.decoded = False
        self.camera_fps = cfg.source.fps
        self.meter = status.RateMeter()
        self._ring_lock = threading.Lock()
        self._closing = False
        self._vinfo_caps = None
        self._vinfo = None
        self._shutting_down = False
        self._fps_pts: List[int] = []
        self._caps_seen = False
        self._timers: List[int] = []
        self.info = dict(cfg.info or {})
        self.sample_errors = 0
        self.stream_gate: Optional[br.KeyframeGate] = None
        self.source_buffers = 0
        self._watched = (0, None)
        self._deadline: Optional[float] = None
        self._stopping = threading.Event()
        self._vision_retry_s = VISION_RETRY_MIN_S
        self._vision_attached_at = 0.0
        self._vision_retry_timer = None
        self._bus_watch = False

    # ---- helpers ---------------------------------------------------------
    def log(self, msg: str):
        print(msg, file=sys.stderr, flush=True)

    def _on_main(self, fn, timeout: float = MAIN_LOOP_TIMEOUT):
        """Run fn on the GLib loop and wait for the result (control-socket thread)."""
        if GLib.main_context_default().is_owner():
            return fn()
        done = threading.Event()
        box = {}

        def runner():
            try:
                box["r"] = fn()
            except Exception as exc:  # returned to the caller below
                box["e"] = exc
            done.set()
            return GLib.SOURCE_REMOVE

        GLib.idle_add(runner)
        end = time.monotonic() + timeout
        # cleanup() sets _stopping after the loop has quit, so ctl.stop() does not wait out the timeout
        while not done.wait(0.05):
            if self._stopping.is_set():
                raise TimeoutError("shutting down")
            if time.monotonic() >= end:
                raise TimeoutError("main loop did not answer in {0} s".format(timeout))
        if "e" in box:
            raise box["e"]
        return box.get("r")

    def _timeout(self, ms: int, fn):
        self._timers.append(GLib.timeout_add(ms, fn))

    @staticmethod
    def _main_async(fn, *args):
        """Run fn on the GLib loop; RTSP client signals arrive on the server's client thread."""
        def runner():
            fn(*args)
            return GLib.SOURCE_REMOVE
        GLib.idle_add(runner)

    # ---- build -----------------------------------------------------------
    def build(self):
        cfg = self.cfg
        br.register_elements()
        self.pipeline = Gst.parse_launch(br.source_description(cfg.source))
        if not isinstance(self.pipeline, Gst.Pipeline):
            raise RuntimeError("source description did not produce a pipeline")
        # capture_ns = base_time + PTS assumes the monotonic system clock
        self.pipeline.use_clock(Gst.SystemClock.obtain())
        self.tee = self.pipeline.get_by_name("t")
        self.tee.get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, self._on_source_buffer)

        watch = self.tee.get_static_pad("sink")
        if cfg.source.kind == "mjpeg":
            dec = br.find_by_factory(self.pipeline, ("jpegdec", "v4l2jpegdec"))
            if dec is not None:
                self.gate = br.RateGate(cfg.source.fps)
                dec.get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, self.gate.probe)
                # the gate passes nothing while all branches are closed
                watch = dec.get_static_pad("sink").get_peer() or watch
        watch.add_probe(Gst.PadProbeType.BUFFER, self._count_source_buffer)

        if cfg.stream is not None and (cfg.stream.transport != "off" or cfg.record is not None):
            self._build_stream()
        if cfg.vision is not None:
            if cfg.source.fps:
                self.vision_fps, self.fps_note = fit_vision_fps(cfg.source.fps, cfg.vision.fps)
                self.info["buffer"] = dict(self.info.get("buffer") or {}, fps=self.vision_fps)
            self._build_vision_ring()
            self._build_vision()

        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        self._bus_watch = True
        bus.connect("message", self._on_bus)
        self._update_valves()

    def _build_stream(self):
        cfg = self.cfg
        st = cfg.stream
        stream = br.make_branch(br.BRANCH_STREAM, br.stream_description(cfg.source, st))
        stream.description = br.stream_description(cfg.source, st)
        src = cfg.source
        if src.kind != "encoded" and st.fps and src.fps and st.fps < src.fps:
            self.stream_rate = br.RateGate(src.fps, st.fps)
            stream.get_by_name("valve_op").get_static_pad("src").add_probe(
                Gst.PadProbeType.BUFFER, self.stream_rate.probe)
        if src.kind == "encoded":
            # IP cameras cannot be asked for a keyframe: after a leak or a closed
            # valve the stream resumes at the camera's next keyframe (its GOP)
            self.stream_gate = br.KeyframeGate()
            stream.get_by_name("valve_op").get_static_pad("src").add_probe(br.GATE_PROBE, self.stream_gate.probe)
            stream.get_by_name("st_queue").connect("overrun", lambda q: self.stream_gate.arm())
        br.attach(self.pipeline, self.tee, stream, sync=False)
        self.bins[br.BRANCH_STREAM] = stream
        self.enc_tee = Gst.ElementFactory.make("tee", "enc_t")
        self.enc_tee.set_property("allow-not-linked", True)
        self.pipeline.add(self.enc_tee)
        if not stream.link(self.enc_tee):
            raise RuntimeError("cannot link stream branch to enc_t")
        if st.encoder_name:
            self.encoder = br.find_by_factory(stream, (st.encoder_name,))
        if st.transport != "off":
            out = br.make_branch(br.BRANCH_STREAM_OUT, br.stream_out_description(st))
            out.description = br.stream_out_description(st)
            br.attach(self.pipeline, self.enc_tee, out, sync=False)
            self.bins[br.BRANCH_STREAM_OUT] = out
        # the record branch is attached after PLAYING (start_recording), so a
        # destination that cannot be opened does not stop the pipeline
        self.recording = cfg.record is not None

    def start_recording(self, rec: br.RecordSpec):
        desc = br.record_description(rec, self.cfg.stream.codec)
        b = br.make_branch(br.BRANCH_RECORD, desc)
        b.description = desc
        self.bins[br.BRANCH_RECORD] = b
        guard = b.get_by_name("rec_guard")
        guard.arm_keyframe()
        # a leak while the card stalls leaves a gap; the gate waits for the next keyframe
        b.get_by_name("rec_queue").connect("overrun", lambda q: guard.arm_keyframe())
        self.recording = True
        self._update_valves()
        try:
            br.attach(self.pipeline, self.enc_tee, b, sync=True, isolate_queries=True)
        except RuntimeError as exc:
            self.bins.pop(br.BRANCH_RECORD, None)
            self.recording = False
            self._update_valves()
            self.log("Recording not started: {0}".format(exc))
            print("Recording stopped (cannot start) - live stream continues.", file=self.out, flush=True)
            return
        self.force_keyframe()
        if br.BRANCH_RECORD in self.bins:
            print("Recording started to {0}".format(rec.location), file=self.out, flush=True)

    def _build_vision_ring(self):
        vis = self.cfg.vision
        vinfo = GstVideo.VideoInfo.new()
        vinfo.set_format(GST_FORMATS[vis.format], vis.width, vis.height)
        # created before the control socket so a reader never takes a ring left by a killed producer as current
        self.ring = RingWriter(self.cfg.vision_path, max_frame_bytes=vinfo.size)
        self.ctl = CtlServer(self.cfg.vision_ctl_path, info=self.info, on_count=self._on_reader_count,
                             status_fn=lambda: self._on_main(self.vision_status))

    def _build_vision(self, sync: bool = False):
        cfg = self.cfg
        vis = cfg.vision._replace(fps=self.vision_fps)
        if cfg.source.kind == "encoded":
            self.decoder = decoders.pick_decoder(cfg.source.codec, cfg.find, exclude=self.tried_decoders)
            if self.decoder is None:
                self.vision_error = decoders.no_decoder_error(cfg.source.codec) if not self.tried_decoders else \
                    "{0}: no remaining decoder after {1}".format(decoders.no_decoder_error(cfg.source.codec),
                                                                  self.vision_error or "errors")
                self.log("Vision: " + self.vision_error)
                return
            self.tried_decoders.append(self.decoder.name)
            self.decoded = False
        desc = br.vision_description(cfg.source, vis, self.decoder)
        b = br.make_branch(br.BRANCH_VISION, desc)
        b.description = desc
        self._configure_decoder(b)
        b.get_by_name("vis_sink").connect("new-sample", self._on_vision_sample)
        self.vision_rate = br.RateGate(self.camera_fps, self._vision_gate_rate())
        b.get_by_name("vis_nvconv" if cfg.source.nvmm else "vis_scale").get_static_pad("sink").add_probe(
            Gst.PadProbeType.BUFFER, self.vision_rate.probe)
        if cfg.source.kind == "encoded":
            b.get_by_name("vis_queue").connect("overrun", self._on_vision_overrun)
            b.get_by_name("vis_dqueue").get_static_pad("sink").add_probe(
                Gst.PadProbeType.BUFFER, self._on_decoded)
            self.log("Vision decoder: {0}".format(self.decoder.name))
        br.attach(self.pipeline, self.tee, b, sync=sync, isolate_queries=True)
        self.bins[br.BRANCH_VISION] = b
        self.vis_open = False
        self._vision_attached_at = time.monotonic()

    def _vision_gate_rate(self) -> Optional[int]:
        if self.camera_fps and self.vision_fps >= self.camera_fps:
            return None
        return self.vision_fps

    @staticmethod
    def _configure_decoder(b: Gst.Bin):
        """Damaged frames are dropped instead of failing the decoder or reaching the ring (docs/video.md, Process safeguards)."""
        dec = b.get_by_name("vis_dec")
        if dec is None:
            return
        for prop, value in (("max-errors", -1), ("output-corrupt", False), ("discard-corrupted-frames", True),
                            ("automatic-request-sync-points", True)):
            if dec.find_property(prop) is not None:
                dec.set_property(prop, value)

    # ---- probes and callbacks -------------------------------------------
    def _on_source_buffer(self, pad, info):
        """Reads the negotiated mode once; for encoded sources also measures the frame rate."""
        buf = info.get_buffer()
        if not self._caps_seen:
            self._caps_seen = True
            caps = pad.get_current_caps()
            if caps is not None and caps.get_size():
                GLib.idle_add(self._apply_source_caps, caps_fields(caps))
        if self.cfg.source.kind != "encoded":
            return Gst.PadProbeReturn.REMOVE
        if buf.pts != Gst.CLOCK_TIME_NONE and not buf.has_flags(Gst.BufferFlags.HEADER):
            self._fps_pts.append(buf.pts)
        pts = self._fps_pts
        if len(pts) > FPS_SAMPLE_FRAMES or (len(pts) > 2 and max(pts) - min(pts) > FPS_SAMPLE_NS):
            fps = fps_from_pts(pts)
            if fps:
                GLib.idle_add(self._apply_measured_fps, fps)
            return Gst.PadProbeReturn.REMOVE
        return Gst.PadProbeReturn.OK

    def _count_source_buffer(self, pad, info):
        self.source_buffers += 1
        return Gst.PadProbeReturn.OK

    def _watchdog(self):
        """Exits when the source stops delivering while PLAYING (a source task
        paused on a flow error posts nothing to the bus)."""
        n = self.source_buffers
        now = time.monotonic()
        last_n, since = self._watched
        _, state, _ = self.pipeline.get_state(0)
        if n != last_n or since is None or state != Gst.State.PLAYING or n == 0 or self._shutting_down:
            self._watched = (n, now)
            return GLib.SOURCE_CONTINUE
        if now - since >= SOURCE_STALL_S:
            self.log("Source stalled: no frames for {0:.0f} s".format(now - since))
            self.fail(EXIT_FATAL)
        return GLib.SOURCE_CONTINUE

    def _apply_source_caps(self, f: dict):
        cap = dict(self.info.get("capture") or {})
        if f.get("width", 0) > 1 and f.get("height", 0) > 1:
            cap["width"], cap["height"] = f["width"], f["height"]
        fmt = f.get("format") if f["name"] == "video/x-raw" else CAPTURE_FORMATS.get(f["name"])
        if fmt and self.cfg.source.kind != "mjpeg":
            cap["format"] = fmt
        if f.get("fps") and self.cfg.source.kind != "encoded":
            cap["fps"] = f["fps"]
        self._set_info(capture=cap)
        return GLib.SOURCE_REMOVE

    def _apply_measured_fps(self, fps: int):
        self.camera_fps = fps
        cap = dict(self.info.get("capture") or {})
        cap["fps"] = fps
        self._set_info(capture=cap)
        if self.cfg.vision is not None:
            new, note = fit_vision_fps(fps, self.cfg.vision.fps)
            self.fps_note = note
            self.vision_fps = new
            if self.vision_rate is not None:
                self.vision_rate.set_source_fps(fps)
                self.vision_rate.set_rate(self._vision_gate_rate())
            if new != (self.info.get("buffer") or {}).get("fps"):
                buf = dict(self.info.get("buffer") or {})
                buf["fps"] = new
                self._set_info(buffer=buf)
            if note:
                self.log("Vision: " + note)
        return GLib.SOURCE_REMOVE

    def _set_info(self, **fields):
        info = dict(self.info)
        info.update(fields)
        self.info = info
        if self.ctl is not None:
            self.ctl.set_info(info)

    def _on_vision_overrun(self, queue):
        # a dropped H.264/H.265 frame breaks references until the next keyframe
        b = self.bins.get(br.BRANCH_VISION)
        guard = b.get_by_name("vis_guard") if b else None
        if guard is not None:
            guard.arm_keyframe()

    def _on_decoded(self, pad, info):
        self.decoded = True
        if info.get_buffer().has_flags(Gst.BufferFlags.CORRUPTED):
            # Drop the frame and everything until the next keyframe
            self._on_vision_overrun(None)
            return Gst.PadProbeReturn.DROP
        return Gst.PadProbeReturn.OK

    def _on_vision_sample(self, sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        try:
            self._write_sample(sample)
        except Exception as exc:
            self.sample_errors += 1
            if self.sample_errors == 1:
                self.log("Vision: frame write failed: {0}".format(exc))
        return Gst.FlowReturn.OK

    def _write_sample(self, sample):
        buf = sample.get_buffer()
        caps = sample.get_caps()
        if self._vinfo_caps is None or not caps.is_equal(self._vinfo_caps):
            self._vinfo = GstVideo.VideoInfo.new_from_caps(caps)
            self._vinfo_caps = caps
        vi = self._vinfo
        meta = GstVideo.buffer_get_video_meta(buf)
        n = vi.finfo.n_planes
        src = meta if meta is not None else vi
        strides = [src.stride[i] for i in range(n)]
        offsets = [src.offset[i] for i in range(n)]
        rt = sample.get_segment().to_running_time(Gst.Format.TIME, buf.pts)
        capture_ns = self.pipeline.get_base_time() + rt
        fmt = PixelFormat[self.cfg.vision.format]
        ok, mi = buf.map(Gst.MapFlags.READ)
        if not ok:
            return
        try:
            with self._ring_lock:
                # a frame still in the branch after the last reader left would be stale for the next one
                if self._closing or not self.vis_open:
                    return
                rows = [vi.height] if n == 1 else [vi.height, (vi.height + 1) // 2]
                end = max(o + s * r for o, s, r in zip(offsets, strides, rows))
                self.ring.write(fmt, vi.width, vi.height, mi.data[:min(end, len(mi.data))], capture_ns,
                                strides=strides, offsets=offsets)
        finally:
            buf.unmap(mi)
        self.ctl.notify()
        self.meter.tick()

    # ---- valves ----------------------------------------------------------
    def _on_reader_count(self, n: int):
        GLib.idle_add(self._set_readers, n)

    def _set_readers(self, n: int):
        self.readers = n
        self._update_valves()
        return GLib.SOURCE_REMOVE

    def _update_valves(self):
        st = self.cfg.stream
        stream = self.bins.get(br.BRANCH_STREAM)
        if stream is not None:
            want = len(self.clients) > 0 or st.transport == "RTP" or self.recording
            if want != self.op_open:
                self.op_open = want
                stream.get_by_name("valve_op").set_property("drop", not want)
                if want:
                    self.force_keyframe()
        vision = self.bins.get(br.BRANCH_VISION)
        if vision is not None:
            want = self.readers > 0
            if want != self.vis_open:
                self.vis_open = want
                guard = vision.get_by_name("vis_guard")
                if want and self.cfg.source.kind == "encoded":
                    guard.arm_keyframe()
                vision.get_by_name("valve_vis").set_property("drop", not want)
        else:
            self.vis_open = False
        if not self.vis_open and self.readers == 0:
            self._invalidate_ring()
        if self.gate is not None:
            rates = []
            if self.op_open:
                rates.append(st.fps or self.cfg.source.fps)
            if self.vis_open:
                rates.append(self.vision_fps)
            self.gate.set_rate(br.source_gate_rate(rates, self.cfg.source.fps))

    def _invalidate_ring(self):
        if self.ring is None:
            return
        with self._ring_lock:
            if not self._closing:
                self.ring.invalidate()

    def force_keyframe(self):
        if self.encoder is not None:
            self.encoder.send_event(GstVideo.video_event_new_upstream_force_key_unit(Gst.CLOCK_TIME_NONE, True, 0))
        return GLib.SOURCE_REMOVE

    # ---- RTSP clients ----------------------------------------------------
    def set_rtsp_server(self, server):
        self.rtsp_server = server
        server.connect("client-connected", self._on_client_connected)

    def _on_client_connected(self, server, client):
        client.connect("closed", self._on_client_closed)
        client.connect("play-request", self._on_play_request)
        self._main_async(self._client_added, client)

    def _on_client_closed(self, client):
        self._main_async(self._client_removed, client)

    def _on_play_request(self, client, ctx):
        self._main_async(self._client_playing)

    def _client_added(self, client):
        self.clients.add(client)
        self._update_valves()

    def _client_removed(self, client):
        self.clients.discard(client)
        self._update_valves()

    def _client_playing(self):
        for ms in CLIENT_KEYFRAME_DELAYS_MS:
            GLib.timeout_add(ms, self.force_keyframe)

    # ---- errors ----------------------------------------------------------
    def _on_bus(self, bus, msg):
        if msg.type == Gst.MessageType.ERROR:
            self._on_error(msg)
        elif msg.type == Gst.MessageType.EOS:
            if not self._shutting_down:
                self.log("GStreamer: unexpected end of stream")
                self.exit_code = EXIT_FATAL
            self.loop.quit()
        return True

    def _on_error(self, msg):
        err, dbg = msg.parse_error()
        src = msg.src
        name = src.get_name() if src else "?"
        if self._encoder_failed(msg):
            self.fail(EXIT_ENCODER_FAILED)
            return
        if not br.contains(self.pipeline, src):
            # posted by a branch that has since been removed (and possibly disposed)
            self.log("Ignored error of a removed branch ({0}): {1}".format(name, err.message))
            return
        branch = br.branch_of(src, self.pipeline)
        b = self.bins.get(branch)
        if branch in (br.BRANCH_VISION, br.BRANCH_RECORD):
            if b is None or not br.contains(b, src):
                return  # from a branch already detached
            self.log("{0} branch error ({1}): {2} ({3})".format(branch, name, err.message, dbg))
            if branch == br.BRANCH_VISION:
                self._vision_failed("{0}: {1}".format(name, err.message))
            else:
                self.stop_recording("write error")
            return
        self.log("GStreamer error ({0}): {1} ({2})".format(name, err.message, dbg))
        self.fail(EXIT_FATAL)

    def _encoder_failed(self, msg) -> bool:
        """An error from the hardware encoder prints ENCODER_FAILED, exit code 3 follows (docs/video.md, Encoder fallback)."""
        st = self.cfg.stream
        if self.encoder is None or st is None or st.encoder_kind != "hardware" or not br.contains(self.encoder, msg.src):
            return False
        err, _ = msg.parse_error()
        print("ENCODER_FAILED {0}: {1}".format(msg.src.get_name(), err.message), file=self.out, flush=True)
        return True

    def fail(self, code: int):
        if self.exit_code == EXIT_OK:
            self.exit_code = code
        self.loop.quit()

    def _vision_failed(self, reason: str):
        b = self.bins.pop(br.BRANCH_VISION, None)
        if b is None:
            return
        self.vis_open = False
        b.get_by_name("valve_vis").set_property("drop", True)
        self.vision_error = reason
        br.detach(self.pipeline, self.tee, b, done=self._schedule_vision_attach)
        self._update_valves()

    def _schedule_vision_attach(self):
        """A decoder that failed before its first frame is replaced by the next
        one at once; after any other failure the branch is attached again after
        a backoff (VISION_RETRY_MIN_S doubling to VISION_RETRY_MAX_S, reset after
        VISION_STABLE_S without failure); docs/video.md, IP camera decoder."""
        if self._shutting_down:
            return
        if self.cfg.source.kind == "encoded" and not self.decoded:
            self.log("Vision: decoder {0} failed before the first frame, trying the next one".format(
                self.decoder.name if self.decoder else "?"))
            self._attach_vision_again()
            return
        if time.monotonic() - self._vision_attached_at >= VISION_STABLE_S:
            self._vision_retry_s = VISION_RETRY_MIN_S
        delay = self._vision_retry_s
        self._vision_retry_s = min(self._vision_retry_s * 2, VISION_RETRY_MAX_S)
        if self.decoder is not None and self.decoder.name in self.tried_decoders:
            # the decoder that has decoded frames is picked again
            self.tried_decoders.remove(self.decoder.name)
        self.log("Vision: attaching again in {0:g} s".format(delay))
        self._vision_retry_timer = GLib.timeout_add(int(delay * 1000), self._attach_vision_again)
        self._update_valves()

    def _attach_vision_again(self):
        self._vision_retry_timer = None
        if self._shutting_down or br.BRANCH_VISION in self.bins:
            return GLib.SOURCE_REMOVE
        try:
            self._build_vision(sync=True)
        except RuntimeError as exc:
            self.log("Vision: {0}".format(exc))
            self.vision_error = str(exc)
            self._vision_attached_at = time.monotonic()
            self._schedule_vision_attach()
            return GLib.SOURCE_REMOVE
        if br.BRANCH_VISION in self.bins:
            self.vision_error = None
        self._update_valves()
        return GLib.SOURCE_REMOVE

    def stop_recording(self, reason: str = "", done: Optional[Callable[[], None]] = None,
                       timeout_ms: int = br.DETACH_EOS_TIMEOUT_MS):
        """Detach the record branch after EOS so mp4mux writes its trailer."""
        b = self.bins.pop(br.BRANCH_RECORD, None)
        if b is None:
            if done:
                done()
            return

        def removed():
            suffix = " ({0})".format(reason) if reason else ""
            print("Recording stopped{0} - live stream continues.".format(suffix), file=self.out, flush=True)
            if done:
                done()

        self.recording = False
        br.detach(self.pipeline, self.enc_tee, b, eos_sink="rec_sink", done=removed, timeout_ms=timeout_ms)
        self._update_valves()

    def _check_disk(self):
        if br.BRANCH_RECORD not in self.bins:
            return GLib.SOURCE_REMOVE
        if self.cfg.disk_ok is not None and not self.cfg.disk_ok():
            self.log("Free disk space below the minimum - stopping local recording.")
            self.stop_recording("disk space low")
            return GLib.SOURCE_REMOVE
        return GLib.SOURCE_CONTINUE

    # ---- status ----------------------------------------------------------
    def vision_status(self) -> dict:
        vis = self.cfg.vision
        attached = br.BRANCH_VISION in self.bins
        return status.vision_status(
            active=attached and self.vis_open and self.meter.recent(2.0),
            readers=self.ctl.count if self.ctl else 0,
            fps=self.meter.rate() if attached else 0.0,
            width=vis.width, height=vis.height, fmt=vis.format,
            decoder=self.decoder.name if self.decoder and attached else None,
            error=self.vision_error, note=self.fps_note)

    def stream_status(self) -> dict:
        st = self.cfg.stream
        return status.stream_status(clients=len(self.clients),
                                    encoder=(st.encoder_name if st else None) or "passthrough",
                                    fallback=bool(st and st.fallback), recording=self.recording)

    def _emit_status(self):
        if self.cfg.vision is not None:
            status.emit("VISION", self.vision_status(), self.out)
        status.emit("STREAM", self.stream_status(), self.out)
        return GLib.SOURCE_CONTINUE

    # ---- lifecycle -------------------------------------------------------
    def start(self) -> bool:
        """Build and start; False when the pipeline cannot start."""
        self.build()
        ret = self.pipeline.set_state(Gst.State.PLAYING)
        if ret == Gst.StateChangeReturn.FAILURE:
            self.log("Pipeline failed to start")
            self.exit_code = EXIT_ENCODER_FAILED if self._drain_errors() else EXIT_FATAL
            return False
        if self.ctl is not None:
            self.ctl.start()
        self._timeout(STATUS_INTERVAL_MS, self._emit_status)
        self._timeout(WATCHDOG_INTERVAL_MS, self._watchdog)
        if self.cfg.record is not None and self.enc_tee is not None:
            self.start_recording(self.cfg.record)
        if br.BRANCH_RECORD in self.bins and self.cfg.disk_ok is not None:
            self._timers.append(GLib.timeout_add_seconds(DISK_CHECK_S, self._check_disk))
        return True

    def _drain_errors(self) -> bool:
        """Logs the errors of a failed start; True when one came from the hardware encoder."""
        bus = self.pipeline.get_bus()
        encoder = False
        while True:
            msg = bus.pop_filtered(Gst.MessageType.ERROR)
            if msg is None:
                return encoder
            err, dbg = msg.parse_error()
            self.log("GStreamer error ({0}): {1} ({2})".format(msg.src.get_name() if msg.src else "?",
                                                               err.message, dbg))
            if not encoder and self._encoder_failed(msg):
                encoder = True

    def shutdown(self):
        """SIGTERM/SIGINT: finalize the recording, then leave the loop."""
        if self._shutting_down:
            return GLib.SOURCE_REMOVE
        self._shutting_down = True
        self._deadline = time.monotonic() + SHUTDOWN_BUDGET_S
        if br.BRANCH_RECORD in self.bins:
            self.stop_recording("shutdown", done=self.loop.quit, timeout_ms=SHUTDOWN_EOS_MS)
            # the branch reaches NULL in a worker thread, which a stuck sink blocks
            GLib.timeout_add(SHUTDOWN_EOS_MS + 300, lambda: (self.loop.quit(), GLib.SOURCE_REMOVE)[1])
        else:
            self.loop.quit()
        return GLib.SOURCE_REMOVE

    def install_signals(self):
        for sig in (signal.SIGTERM, signal.SIGINT):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self.shutdown)

    def cleanup(self) -> bool:
        """Stop everything. False when the pipeline did not reach NULL in time."""
        for t in self._timers:
            GLib.source_remove(t)
        self._timers = []
        if self._vision_retry_timer is not None:
            GLib.source_remove(self._vision_retry_timer)
            self._vision_retry_timer = None
        self._stopping.set()
        if self.ctl is not None:
            self.ctl.stop()
        with self._ring_lock:
            self._closing = True
        stopped = True
        if self.pipeline is not None:
            timeout = TEARDOWN_TIMEOUT
            if self._deadline is not None:
                timeout = min(timeout, max(TEARDOWN_MIN_S, self._deadline - time.monotonic()))
            # a sink stuck in a write would block set_state indefinitely
            t = threading.Thread(target=self.pipeline.set_state, args=(Gst.State.NULL,), daemon=True)
            t.start()
            t.join(timeout)
            stopped = not t.is_alive()
            if stopped and self._bus_watch:
                self._bus_watch = False
                self.pipeline.get_bus().remove_signal_watch()
        if self.ring is not None:
            self.ring.close()
        return stopped

    def description(self) -> str:
        """Launch-line form of the pipeline with its branches, for the log."""
        cfg = self.cfg
        lines = [br.source_description(cfg.source)]
        for name, b in self.bins.items():
            lines.append("{0}: {1}".format(name, b.description))
        return "\n".join(lines)

    def run(self, on_started: Optional[Callable[[], None]] = None) -> int:
        try:
            if not self.start():
                self.cleanup()
                return self.exit_code
            if on_started is not None:
                on_started()
            if self.exit_code == EXIT_OK:
                self.loop.run()
        except Exception as exc:
            self.log("Producer error: {0}".format(exc))
            self.exit_code = EXIT_FATAL
        if not self.cleanup():
            self.log("Pipeline did not stop in time")
            self.out.flush()
            os._exit(self.exit_code)
        return self.exit_code
