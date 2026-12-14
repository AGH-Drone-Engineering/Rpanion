"""Camera producer pipelines run in-process on test sources: valves, gate, timestamps, isolation."""
import os
import stat
import tempfile
import threading
import time
import unittest
from unittest import mock

try:
    from . import camera_helpers as h
except ImportError:
    import camera_helpers as h

if h.HAVE_GST:
    from pipeline import branches as br
    from pipeline import decoders
    from pipeline.control import EXIT_ENCODER_FAILED
    from rpanion_vision import VisionReader

W, H, FPS = 320, 240, 30


@unittest.skipUnless(h.has_elements("x264enc", "videoconvertscale", "rtspsrc"), "GStreamer elements missing")
class ProducerCase(unittest.TestCase):
    def setUp(self):
        self.port = h.next_port()
        self.ring, self.ctl = h.shm_paths()
        self.addCleanup(self._remove_files)

    def _remove_files(self):
        for p in (self.ring, self.ctl):
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass

    def config(self, *argv, **kw):
        base = ["--video=testsrc", "--width={0}".format(W), "--height={0}".format(H), "--fps={0}".format(FPS),
                "--bitrate=500", "--rtsp-port={0}".format(self.port), "--vision-path=" + self.ring,
                "--vision-ctl-path=" + self.ctl]
        with mock.patch.object(h.video_server(), "local_addresses", lambda: []):
            cfg = h.video_server().buildProducerConfig(h.parse_args(*(base + list(argv))))
        if "source" in kw:
            cfg = cfg._replace(source=kw.pop("source"))
        if "stream" in kw:
            cfg = cfg._replace(stream=cfg.stream._replace(**kw.pop("stream")))
        return cfg._replace(**kw)

    def start(self, cfg, rtsp=True):
        r = h.Running(cfg, rtsp_port=self.port if rtsp and cfg.stream.transport == "RTSP" else None)
        self.assertTrue(r.ok, r.out.text)
        self.addCleanup(r.stop)
        return r

    def client(self, r, codec="H264"):
        c = h.RtspClient(r.url, codec)
        self.addCleanup(c.close)
        return c

    def reader(self):
        rd = VisionReader(self.ring, self.ctl)
        self.addCleanup(rd.close)
        return rd

    def element(self, r, branch, name):
        return r.producer.bins[branch].get_by_name(name)

    def counter(self, element, pad="sink", **kw):
        return h.BufferCounter(element.get_static_pad(pad), **kw)

    def rate(self, counter, seconds=2.0):
        n0 = counter.count
        time.sleep(seconds)
        return (counter.count - n0) / seconds


def encoded_source(codec="H265", fmt="I420", key_int=30, pattern="ball", extra=()):
    """Stand-in for an IP camera: encoder output parsed as video-server.py does for rtspsrc."""
    enc = ("x265enc tune=zerolatency speed-preset=ultrafast key-int-max={0}".format(key_int) if codec == "H265" else
           "x264enc tune=zerolatency speed-preset=ultrafast key-int-max={0}".format(key_int))
    parse = "h265parse" if codec == "H265" else "h264parse"
    return br.SourceSpec(kind="encoded", codec=codec, elements=[
        "videotestsrc is-live=true pattern={0}".format(pattern),
        "video/x-raw,format={0},width={1},height={2},framerate={3}/1".format(fmt, W, H, FPS),
        enc] + list(extra) + [parse + " config-interval=-1",
                              "video/x-{0},stream-format=byte-stream,alignment=au".format(codec.lower())])


class ValveTest(ProducerCase):
    def test_valves_follow_readers_and_clients(self):
        r = self.start(self.config("--vision"))
        enc = r.producer.encoder
        self.assertEqual(enc.get_factory().get_name(), "x264enc")
        enc_in = self.counter(enc)
        vis_in = self.counter(self.element(r, "vision", "vis_sink"), keep_pts=True)
        time.sleep(1.5)
        self.assertEqual((enc_in.count, vis_in.count), (0, 0))
        self.assertTrue(h.wait_for(lambda: '"readers": 0' in r.out.text))

        rd = self.reader()
        f = rd.read(timeout=5)
        self.assertIsNotNone(f)
        self.assertEqual((f.width, f.height, f.format.name), (640, 360, "NV12"))
        self.assertEqual(rd.info["buffer"], {"width": 640, "height": 360, "fps": 15, "format": "NV12"})
        self.assertNotEqual(rd.info["capture"]["format"], "RAW")
        self.assertTrue(h.wait_for(lambda: '"active": true, "readers": 1' in r.out.text, 4))
        self.assertAlmostEqual(self.rate(vis_in), 15, delta=2)
        self.assertEqual(enc_in.count, 0)

        c = self.client(r)
        self.assertTrue(c.flowing(10))
        self.assertTrue(h.wait_for(lambda: '"clients": 1' in r.out.text, 3))
        rd.close()
        time.sleep(0.5)
        self.assertEqual(self.rate(vis_in, 1.0), 0)
        # a reader after a pause gets the vision rate, not a catch-up burst
        time.sleep(1.5)
        rd = self.reader()
        self.assertIsNotNone(rd.read(timeout=5))
        self.assertAlmostEqual(self.rate(vis_in), 15, delta=2)
        rd.close()
        c.close()
        self.assertTrue(h.wait_for(lambda: r.producer.op_open is False, 5))
        time.sleep(0.3)
        self.assertEqual(self.rate(enc_in, 1.0), 0)

    def test_transport_off_encoder_idle(self):
        r = self.start(self.config("--transport=off", "--vision"))
        self.assertNotIn("stream_out", r.producer.bins)
        enc_in = self.counter(r.producer.encoder)
        self.assertIsNotNone(self.reader().read(timeout=5))
        self.assertFalse(r.producer.op_open)
        self.assertEqual(enc_in.count, 0)

    def test_rotation_and_pixel_aspect(self):
        r = self.start(self.config("--vision", "--rotation=90", "--vision-width=180", "--vision-height=320",
                                   "--vision-format=BGR"))
        rd = self.reader()
        f = rd.read(timeout=5)
        self.assertEqual((f.width, f.height, f.image.shape), (180, 320, (320, 180, 3)))
        caps = self.element(r, "vision", "vis_sink").get_static_pad("sink").get_current_caps()
        s = h.Gst.Caps.to_string(caps)
        self.assertIn("pixel-aspect-ratio=(fraction)1/1", s)
        self.assertIn("width=(int)180, height=(int)320", s)


class CaptureTimeTest(ProducerCase):
    def test_capture_ns_is_base_time_plus_source_pts(self):
        """Vision at 15 fps from a 30 fps source with +-4 ms PTS jitter keeps the source PTS."""
        src = br.SourceSpec(kind="raw", width=W, height=H, fps=FPS, elements=[
            "appsrc name=feed is-live=true format=time caps=video/x-raw,format=I420,width={0},height={1},"
            "framerate={2}/1".format(W, H, FPS)])
        r = self.start(self.config("--vision", "--vision-fps=15", "--transport=off", source=src))
        pipe = r.producer.pipeline
        tee_in = self.counter(pipe.get_by_name("t"), keep_pts=True)
        feed = pipe.get_by_name("feed")
        stop = threading.Event()
        frame = bytes(W * H * 3 // 2)

        def push():
            i = 0
            while not stop.is_set():
                now = pipe.get_clock().get_time() - pipe.get_base_time()
                buf = h.Gst.Buffer.new_wrapped(frame)
                buf.pts = now + (4 if i % 2 else -4) * h.Gst.MSECOND
                buf.duration = h.Gst.SECOND // FPS
                feed.emit("push-buffer", buf)
                i += 1
                time.sleep(1 / FPS)

        t = threading.Thread(target=push, daemon=True)
        t.start()
        self.addCleanup(t.join)
        self.addCleanup(stop.set)
        rd = self.reader()
        frames = []
        end = time.monotonic() + 3
        while time.monotonic() < end:
            f = rd.read(timeout=1)
            if f is not None:
                frames.append(f)
        base = pipe.get_base_time()
        source_pts = set(tee_in.pts)
        self.assertGreater(len(frames), 30)
        self.assertLess(len(frames), 55)
        for f in frames:
            self.assertIn(f.capture_ns - base, source_pts)
        now = time.monotonic_ns()
        self.assertLess(now - frames[-1].capture_ns, 500 * h.Gst.MSECOND)


@unittest.skipUnless(h.has_elements("jpegenc", "jpegdec"), "JPEG elements missing")
class MjpegGateTest(ProducerCase):
    def test_decoder_runs_at_fastest_open_branch_rate(self):
        src = br.SourceSpec(kind="mjpeg", width=W, height=H, fps=FPS, elements=[
            "videotestsrc is-live=true", "video/x-raw,width={0},height={1},framerate={2}/1".format(W, H, FPS),
            "jpegenc", "queue max-size-buffers=2 leaky=downstream", "jpegdec max-errors=-1",
            "queue max-size-buffers=2 leaky=downstream"])
        r = self.start(self.config("--vision", "--vision-fps=15", "--stream-fps=15", source=src))
        dec = br.find_by_factory(r.producer.pipeline, ("jpegdec",))
        # the gate drops on the decoder sink pad, so count the frames offered on the peer
        dec_in = h.BufferCounter(dec.get_static_pad("sink").get_peer())
        dec_out = self.counter(dec, "src")
        time.sleep(0.5)
        self.assertAlmostEqual(self.rate(dec_in), 30, delta=4)
        self.assertEqual(self.rate(dec_out, 1.0), 0)

        rd = self.reader()
        self.assertIsNotNone(rd.read(timeout=5))
        self.assertAlmostEqual(self.rate(dec_out), 15, delta=2)
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        self.assertAlmostEqual(self.rate(dec_out), 15, delta=2)
        self.assertAlmostEqual(self.rate(c.counter), 15, delta=3)


class ConversionTest(ProducerCase):
    def test_y42b_source_single_conversion_to_420(self):
        """4:2:2 input reaches x264 as 4:2:0 after one conversion; profile High."""
        src = br.SourceSpec(kind="raw", width=W, height=H, fps=FPS, elements=[
            "videotestsrc is-live=true", "video/x-raw,format=Y42B,width={0},height={1},framerate={2}/1".format(
                W, H, FPS)])
        udp = h.next_port()
        r = self.start(self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), source=src))
        enc = r.producer.encoder
        self.assertTrue(h.wait_for(lambda: enc.get_static_pad("src").get_current_caps() is not None))
        in_caps = h.Gst.Caps.to_string(enc.get_static_pad("sink").get_current_caps())
        out_caps = h.Gst.Caps.to_string(enc.get_static_pad("src").get_current_caps())
        expected = "NV12" if h.video_server().is_pi_5_or_later() else "I420"
        self.assertIn("format=(string){0}".format(expected), in_caps)
        self.assertIn("profile=(string)high,", out_caps)
        stream = r.producer.bins["stream"]
        scale = stream.get_by_name("st_scale")
        self.assertFalse(scale.is_passthrough())
        converts = [e for e in iter_elements(stream) if e.get_factory().get_name() == "videoconvert"]
        self.assertEqual(len(converts), 1)
        self.assertTrue(converts[0].is_passthrough())


def iter_elements(b):
    it = b.iterate_recurse()
    out = []
    while True:
        ok, el = it.next()
        if ok != h.Gst.IteratorResult.OK:
            return out
        out.append(el)


class IsolationTest(ProducerCase):
    def test_vision_error_detaches_branch_only(self):
        orig = br.vision_tail

        def failing_tail(vis, nvmm=False):
            parts = orig(vis, nvmm)
            return parts[:-1] + ["identity name=vis_fail error-after=10"] + parts[-1:]

        with mock.patch.object(br, "vision_tail", failing_tail):
            r = self.start(self.config("--vision"))
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        rd = self.reader()
        rd.read(timeout=3)
        self.assertTrue(h.wait_for(lambda: "vision" not in r.producer.bins, 5))
        self.assertTrue(h.wait_for(lambda: "vis_fail" in (r.producer.vision_status()["error"] or ""), 3))
        self.assertTrue(c.flowing(30, timeout=5))
        self.assertTrue(r.loop.is_running())
        self.assertEqual(r.producer.exit_code, 0)
        self.assertTrue(h.wait_for(lambda: '"error": "vis_fail' in r.out.text, 3))

    def test_record_write_error_keeps_stream(self):
        r = self.start(self.config(record=br.RecordSpec("/dev/full")))
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        self.assertTrue(h.wait_for(lambda: "Recording stopped (write error)" in r.out.text, 8), r.out.text)
        self.assertFalse(r.producer.recording)
        self.assertTrue(c.flowing(30, timeout=5))
        self.assertEqual(r.producer.exit_code, 0)

    def test_record_to_unopenable_path_keeps_stream(self):
        r = self.start(self.config(record=br.RecordSpec("/nonexistent-dir/x.mp4")))
        c = self.client(r)
        self.assertTrue(h.wait_for(lambda: "Recording stopped" in r.out.text, 5), r.out.text)
        self.assertTrue(c.flowing(10))

    def test_recording_is_finalized(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, "rec.mp4")
        r = self.start(self.config(record=br.RecordSpec(path)))
        self.assertTrue(r.producer.op_open)
        time.sleep(2)
        done = threading.Event()
        h.GLib.idle_add(lambda: r.producer.stop_recording("test", done=done.set) and False)
        self.assertTrue(done.wait(5))
        with open(path, "rb") as fh:
            data = fh.read()
        self.assertIn(b"moov", data)
        self.assertGreater(len(data), 10000)
        os.unlink(path)
        os.rmdir(d)

    def test_hardware_encoder_error_exits_with_encoder_failed(self):
        udp = h.next_port()
        cfg = self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), stream=dict(
            encoder=["x264enc tune=zerolatency speed-preset=ultrafast", "identity error-after=10", "h264parse"],
            encoder_name="identity", encoder_kind="hardware"))
        r = self.start(cfg)
        self.assertTrue(h.wait_for(lambda: r.producer.exit_code != 0, 5))
        self.assertEqual(r.producer.exit_code, EXIT_ENCODER_FAILED)
        self.assertTrue(h.wait_for(lambda: not r.loop.is_running(), 2))
        self.assertRegex(r.out.text, r"(?m)^ENCODER_FAILED identity\d*: ")


class StallTest(ProducerCase):
    def test_blocked_vision_sink(self):
        r = self.start(self.config("--vision"))
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        blocked = threading.Event()
        release = threading.Event()

        def stuck(sample):
            blocked.set()
            release.wait(10)

        self.addCleanup(release.set)
        with mock.patch.object(r.producer, "_write_sample", stuck):
            rd = self.reader()
            rd.read(timeout=0.5)
            self.assertTrue(blocked.wait(5))
            self.assertAlmostEqual(self.rate(c.counter, 3), 30, delta=5)
            release.set()

    def test_blocked_record_sink(self):
        d = tempfile.mkdtemp()
        fifo = os.path.join(d, "rec.fifo")
        os.mkfifo(fifo)
        # a reader that never reads: writes block once the pipe buffer is full
        fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
        self.addCleanup(lambda: (os.unlink(fifo), os.rmdir(d)))
        r = self.start(self.config(record=br.RecordSpec(fifo)))
        self.addCleanup(os.close, fd)
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        sink = r.producer.bins["record"].get_by_name("rec_sink")
        written = self.counter(sink)
        time.sleep(3)
        stalled_at = written.count
        self.assertAlmostEqual(self.rate(c.counter, 3), 30, delta=5)
        self.assertLessEqual(written.count, stalled_at + 1)
        self.assertTrue(stat.S_ISFIFO(os.stat(fifo).st_mode))

    @unittest.skipUnless(h.has_elements("avdec_h264"), "avdec_h264 missing")
    def test_stalled_ip_decoder(self):
        slow = decoders.Decoder("avdec_h264", ("identity name=vis_slow sleep-time=300000",))
        with mock.patch.object(decoders, "pick_decoder", lambda *a, **k: slow):
            r = self.start(self.config("--vision", "--video=rtsp://test/cam", "--format=video/x-h264",
                                       source=encoded_source("H264")))
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        overruns = []
        self.element(r, "vision", "vis_queue").connect("overrun", lambda q: overruns.append(1))
        rearmed = []
        orig = br.FlowGuard.arm_keyframe
        with mock.patch.object(br.FlowGuard, "arm_keyframe", lambda g: (rearmed.append(1), orig(g))):
            rd = self.reader()
            rd.read(timeout=3)
            self.assertAlmostEqual(self.rate(c.counter, 4), 30, delta=5)
        self.assertTrue(overruns)
        # once on open, then after each overrun
        self.assertGreater(len(rearmed), 1)


@unittest.skipUnless(h.has_elements("x265enc", "avdec_h265"), "H.265 elements missing")
class EncodedSourceTest(ProducerCase):
    def ip_config(self, src, *argv):
        return self.config("--vision", "--video=rtsp://test/cam", "--format=video/x-h265", *argv, source=src)

    def test_decoder_only_with_reader_and_first_frame_is_idr(self):
        r = self.start(self.ip_config(encoded_source(key_int=30), "--vision-fps=20"))
        dec = self.element(r, "vision", "vis_dec")
        dec_in = self.counter(dec)
        # encoders offset PTS by 1000 h in their segment; capture_ns is base_time + running time
        tee_in = self.counter(r.producer.pipeline.get_by_name("t"), keep_pts=True, flags=True, running=True)
        c = self.client(r, "H265")
        self.assertTrue(c.flowing(10))
        time.sleep(0.7)  # register in the middle of a GOP
        self.assertEqual(dec_in.count, 0)
        rd = self.reader()
        f = rd.read(timeout=5)
        self.assertIsNotNone(f)
        first = f.capture_ns - r.producer.pipeline.get_base_time()
        self.assertIn(first, tee_in.keyframes)
        # the measured stream rate replaces the unknown IP camera mode
        self.assertTrue(h.wait_for(lambda: rd.info is not None and r.producer.info["capture"]["fps"] == 30, 5))
        st = r.producer.vision_status()
        self.assertEqual(st["decoder"], decoders.pick_decoder("H265").name)
        # informational, not an error
        self.assertEqual(st["note"], "vision fps 20 does not divide camera 30 fps; using 15")
        self.assertIsNone(st["error"])
        self.assertEqual(r.producer.info["capture"]["width"], W)
        self.assertEqual(r.producer.info["buffer"]["fps"], 15)
        rd.close()
        rd2 = self.reader()
        self.assertEqual(rd2.read(timeout=5) is not None, True)
        self.assertEqual(rd2.info["capture"]["fps"], 30)

    @unittest.skipUnless(h.has_elements("v4l2slh265dec", "avdec_h265"), "needs a hardware decoder that rejects 4:4:4")
    def test_decoder_fallback_on_444_stream(self):
        # avdec_h265 decodes 4:4:4, so the decoder that rejects it is put first
        self.enterContext(mock.patch.dict(decoders.CANDIDATES, H265=("v4l2slh265dec", "avdec_h265")))
        r = self.start(self.ip_config(encoded_source(fmt="Y444")))
        c = self.client(r, "H265")
        rd = self.reader()
        f = None
        end = time.monotonic() + 10
        while f is None and time.monotonic() < end:
            f = rd.read(timeout=1)
        self.assertIsNotNone(f)
        self.assertEqual(r.producer.tried_decoders, ["v4l2slh265dec", "avdec_h265"])
        self.assertEqual(r.producer.vision_status()["decoder"], "avdec_h265")
        self.assertIsNone(r.producer.vision_status()["error"])
        self.assertTrue(c.flowing(10))

    def test_no_decoder(self):
        with mock.patch.object(decoders, "pick_decoder", lambda *a, **k: None):
            r = self.start(self.ip_config(encoded_source()))
        c = self.client(r, "H265")
        self.assertTrue(c.flowing(10))
        st = r.producer.vision_status()
        self.assertEqual(st["error"].split(";")[0], "no decoder for H.265")
        self.assertFalse(st["active"])

    def run_corrupted(self, skip=(), codec="H265"):
        """Damages every 11th delta frame of a static stream; returns (frame diffs, damaged count, decoder)."""
        hits = []
        count = [0]

        def damage(identity, buf):
            count[0] += 1
            if buf.has_flags(h.Gst.BufferFlags.DELTA_UNIT) and count[0] % 11 == 0:
                ok, mi = buf.map(h.Gst.MapFlags.READ | h.Gst.MapFlags.WRITE)
                if ok:
                    n = len(mi.data)
                    mi.data[n // 3:n // 3 + 24] = bytes(range(24))
                    buf.unmap(mi)
                    hits.append(buf.pts)

        orig = decoders.pick_decoder
        pick = mock.patch.object(decoders, "pick_decoder", lambda codec, find=None, exclude=(): orig(
            codec, find, exclude=list(exclude) + list(skip)))
        src = encoded_source(codec, key_int=30, pattern="smpte", extra=["identity name=damage signal-handoffs=true"])
        with pick:
            r = self.start(self.config("--vision", "--video=rtsp://test/cam", "--format=video/x-" + codec.lower(),
                                       "--vision-fps=30", "--vision-format=GRAY8", source=src))
        r.producer.pipeline.get_by_name("damage").connect("handoff", damage)
        c = self.client(r, codec)
        rd = self.reader()
        frames = []
        end = time.monotonic() + 6
        while time.monotonic() < end:
            f = rd.read(timeout=1)
            if f is not None:
                frames.append(f.image.astype("int16"))
        self.assertTrue(c.flowing(10))
        self.assertEqual(r.producer.exit_code, 0)
        self.assertGreater(len(hits), 5)
        self.assertGreater(len(frames), 30)
        import numpy
        ref = numpy.median(numpy.stack(frames), axis=0)
        return [float(abs(fr - ref).mean()) for fr in frames], len(hits), r.producer.decoder.name

    def test_corrupted_bytes_h265_software(self):
        """The decoder survives damaged data; avdec_h265 conceals it, no garbage frames."""
        diffs, hits, name = self.run_corrupted(skip=["nvv4l2decoder", "vah265dec"])
        self.assertEqual(name, "avdec_h265")
        self.assertLess(max(diffs), 10.0)

    @unittest.skipUnless(h.has_elements("avdec_h264"), "avdec_h264 missing")
    def test_corrupted_bytes_h264_software(self):
        """The decoder survives damaged data; avdec_h264 does not pass garbage frames."""
        diffs, hits, name = self.run_corrupted(skip=["v4l2slh264dec", "v4l2h264dec", "nvv4l2decoder", "vah264dec"],
                                               codec="H264")
        self.assertEqual(name, "avdec_h264")
        self.assertLess(max(diffs), 10.0)

    def test_corrupted_flag_drops_until_keyframe(self):
        r = self.start(self.ip_config(encoded_source()))
        bad, good = h.Gst.Buffer.new(), h.Gst.Buffer.new()
        bad.set_flags(h.Gst.BufferFlags.CORRUPTED)
        with mock.patch.object(r.producer, "_on_vision_overrun") as overrun:
            self.assertEqual(r.producer._on_decoded(None, mock.Mock(get_buffer=lambda: good)), h.Gst.PadProbeReturn.OK)
            overrun.assert_not_called()
            self.assertEqual(r.producer._on_decoded(None, mock.Mock(get_buffer=lambda: bad)), h.Gst.PadProbeReturn.DROP)
            overrun.assert_called_once()

    @unittest.skipUnless(h.has_elements("v4l2slh265dec"), "no V4L2 stateless H.265 decoder")
    def test_corrupted_bytes_hardware_decoder(self):
        """The Pi 5 decoder neither drops nor flags damaged frames: at most those frames differ."""
        diffs, hits, name = self.run_corrupted(skip=["nvv4l2decoder", "vah265dec", "avdec_h265"])
        self.assertEqual(name, "v4l2slh265dec")
        self.assertLessEqual(sum(d >= 10.0 for d in diffs), hits)


if __name__ == "__main__":
    unittest.main()
