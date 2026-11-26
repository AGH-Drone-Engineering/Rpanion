"""Producer faults: mid-stream attach, source watchdog, RTSP clients, record-only EOS, encoder
failure at start, keyframe gates, caps of inactive branches, vision re-attach, shutdown budget."""
import os
import tempfile
import threading
import time
import unittest
from unittest import mock

try:
    from . import camera_helpers as h
    from .test_camera_producer import FPS, H, W, ProducerCase, encoded_source
except ImportError:
    import camera_helpers as h
    from test_camera_producer import FPS, H, W, ProducerCase, encoded_source

if h.HAVE_GST:
    from gi.repository import GObject
    from pipeline import branches as br
    from pipeline import control, decoders
    from rpanion_vision import VisionReader  # noqa: F401

    Gst = h.Gst
    GLib = h.GLib

    class FailingEncoder(Gst.Element):
        """Stand-in for a hardware encoder whose device cannot be opened (NULL->READY)."""
        __gstmetadata__ = ("Failing encoder", "Codec/Encoder/Video", "Fails to open its device", "Rpanion tests")
        __gsttemplates__ = (
            Gst.PadTemplate.new("sink", Gst.PadDirection.SINK, Gst.PadPresence.ALWAYS, Gst.Caps.new_any()),
            Gst.PadTemplate.new("src", Gst.PadDirection.SRC, Gst.PadPresence.ALWAYS, Gst.Caps.new_any()),
        )

        def __init__(self):
            super().__init__()
            self.add_pad(Gst.Pad.new_from_template(self.get_pad_template("sink"), "sink"))
            self.add_pad(Gst.Pad.new_from_template(self.get_pad_template("src"), "src"))

        def do_change_state(self, transition):
            if transition == Gst.StateChange.NULL_TO_READY:
                err = GLib.Error.new_literal(Gst.ResourceError.quark(), "cannot open encoder device",
                                             Gst.ResourceError.OPEN_READ_WRITE)
                self.post_message(Gst.Message.new_error(self, err, "test"))
                return Gst.StateChangeReturn.FAILURE
            return Gst.Element.do_change_state(self, transition)

    _failenc = []

    def register_failing_encoder():
        if not _failenc:
            GObject.type_register(FailingEncoder)
            Gst.Element.register(None, "rpaniontestfailenc", Gst.Rank.NONE, FailingEncoder)
            _failenc.append(True)


class FrameLog:
    """(pts, delta) of the buffers on a pad."""

    def __init__(self, pad):
        self.items = []
        self._lock = threading.Lock()
        pad.add_probe(Gst.PadProbeType.BUFFER, self._probe)

    def _probe(self, pad, info):
        buf = info.get_buffer()
        with self._lock:
            self.items.append((buf.pts, buf.has_flags(Gst.BufferFlags.DELTA_UNIT)))
        return Gst.PadProbeReturn.OK

    def snapshot(self):
        with self._lock:
            return list(self.items)


def broken_references(source, received):
    """Delta units in `received` whose predecessor there is not their predecessor in `source`."""
    index = {pts: i for i, (pts, _) in enumerate(source)}
    bad = []
    prev = None
    for pts, delta in received:
        i = index.get(pts)
        if i is None:
            continue
        # the first logged buffer has no known predecessor
        if delta and prev is not None and prev != i - 1:
            bad.append(pts)
        prev = i
    return bad


def gaps(source, received):
    """Number of places where `received` skips source frames."""
    index = {pts: i for i, (pts, _) in enumerate(source)}
    seq = [index[p] for p, _ in received if p in index]
    return sum(1 for a, b in zip(seq, seq[1:]) if b != a + 1)


class OnceBlock:
    """Buffer probe that blocks the streaming thread once for `seconds` after `after` buffers."""

    def __init__(self, pad, seconds, after=30):
        self.seconds = seconds
        self.after = after
        self.n = 0
        self.done = threading.Event()
        pad.add_probe(Gst.PadProbeType.BUFFER, self._probe)

    def _probe(self, pad, info):
        self.n += 1
        if self.n == self.after:
            time.sleep(self.seconds)
            self.done.set()
        return Gst.PadProbeReturn.OK


@unittest.skipUnless(h.has_elements("videotestsrc", "fakesink"), "GStreamer elements missing")
class AttachTest(unittest.TestCase):
    def pipeline(self):
        br.register_elements()
        p = Gst.parse_launch("videotestsrc is-live=true ! video/x-raw,width=64,height=48,framerate=200/1 ! "
                             "tee name=t allow-not-linked=true t. ! queue ! fakesink sync=false async=false")
        self.addCleanup(p.set_state, Gst.State.NULL)
        tee = p.get_by_name("t")
        counter = h.BufferCounter(tee.get_static_pad("sink"))
        p.set_state(Gst.State.PLAYING)
        self.assertTrue(h.wait_for(lambda: counter.count > 10, 3))
        return p, tee, counter

    def test_branch_is_playing_when_tee_pushes_into_it(self):
        """A tee pad linked to a branch in NULL returns FLUSHING and the source task pauses."""
        p, tee, counter = self.pipeline()
        b = br.make_branch(br.BRANCH_VISION, "queue max-size-buffers=2 leaky=downstream ! rpanionguard ! "
                                             "fakesink sync=false async=false")
        states = []

        def linked(pad, peer):
            states.append(b.get_state(0)[1])
            time.sleep(0.1)  # the tee pushes into the new pad meanwhile

        b.get_static_pad("sink").connect("linked", linked)
        br.attach(p, tee, b, sync=True, isolate_queries=True)
        self.assertEqual(states, [Gst.State.PLAYING])
        n = counter.count
        self.assertTrue(h.wait_for(lambda: counter.count > n + 50, 3), "source stopped")

    def test_unstartable_branch_is_removed(self):
        p, tee, counter = self.pipeline()
        b = br.make_branch(br.BRANCH_RECORD, "queue ! filesink location=/nonexistent-dir/x async=false")
        with self.assertRaises(RuntimeError):
            br.attach(p, tee, b, sync=True, isolate_queries=True)
        self.assertIsNone(b.get_parent())
        self.assertEqual(tee.get_property("num-src-pads"), 1)
        n = counter.count
        self.assertTrue(h.wait_for(lambda: counter.count > n + 50, 3))

    def test_repeated_attach_detach_under_gil_contention(self):
        p, tee, counter = self.pipeline()
        loop = GLib.MainLoop()
        threading.Thread(target=loop.run, daemon=True).start()
        self.addCleanup(loop.quit)
        stop = threading.Event()
        self.addCleanup(stop.set)

        def spin():
            # holds the GIL in 2 ms slices; a busy loop without pauses starves the GLib thread for seconds
            while not stop.is_set():
                t = time.perf_counter() + 0.002
                while time.perf_counter() < t:
                    pass
                time.sleep(0.0005)

        threading.Thread(target=spin, daemon=True).start()
        end = time.monotonic() + 8
        cycles = 0
        while time.monotonic() < end and cycles < 40:
            b = br.make_branch(br.BRANCH_VISION, "queue max-size-buffers=2 leaky=downstream ! valve drop=false ! "
                                                 "rpanionguard ! fakesink sync=false async=false")
            attached, removed = threading.Event(), threading.Event()
            GLib.idle_add(lambda: (br.attach(p, tee, b, sync=True, isolate_queries=True), attached.set(), False)[2])
            self.assertTrue(attached.wait(5))
            GLib.idle_add(lambda: (br.detach(p, tee, b, done=removed.set), False)[1])
            self.assertTrue(removed.wait(5))
            cycles += 1
        stop.set()
        n = counter.count
        self.assertTrue(h.wait_for(lambda: counter.count > n + 50, 3), "source stopped after {0} cycles".format(cycles))
        self.assertGreater(cycles, 3)


@unittest.skipUnless(h.has_elements("x264enc", "fakesink"), "GStreamer elements missing")
class GuardTest(unittest.TestCase):
    def test_delta_after_discont_waits_for_keyframe(self):
        """A queue leak sets DISCONT on the next buffer; the guard drops deltas from there to the next keyframe."""
        br.register_elements()
        p = Gst.parse_launch("appsrc name=src format=time caps=video/x-h264,stream-format=byte-stream,alignment=au "
                             "! rpanionguard ! fakesink name=s sync=false async=false")
        self.addCleanup(p.set_state, Gst.State.NULL)
        log = FrameLog(p.get_by_name("s").get_static_pad("sink"))
        p.set_state(Gst.State.PLAYING)
        F = Gst.BufferFlags
        flags = [(), (F.DELTA_UNIT,), (F.DELTA_UNIT, F.DISCONT), (F.DELTA_UNIT,), (), (F.DELTA_UNIT,)]
        src = p.get_by_name("src")
        for i, fl in enumerate(flags):
            buf = Gst.Buffer.new_wrapped(b"\x00\x00\x00\x01\x09")
            buf.pts = i * Gst.SECOND // 30
            for f in fl:
                buf.set_flags(f)
            src.emit("push-buffer", buf)
        self.assertTrue(h.wait_for(lambda: len(log.snapshot()) >= 4, 2))
        time.sleep(0.2)
        self.assertEqual([round(pts * 30 / Gst.SECOND) for pts, _ in log.snapshot()], [0, 1, 4, 5])

    def test_branch_that_refuses_source_caps_does_not_fail_the_link(self):
        """Mid-stream attach of a decoder chain that cannot take the stream: branch error, source untouched."""
        br.register_elements()
        p = Gst.parse_launch("videotestsrc is-live=true ! video/x-raw,width=320,height=240,framerate=30/1 ! "
                             "x264enc tune=zerolatency ! h264parse config-interval=-1 ! "
                             "video/x-h264,stream-format=byte-stream,alignment=au ! tee name=t allow-not-linked=true "
                             "t. ! queue ! fakesink name=s sync=false async=false")
        self.addCleanup(p.set_state, Gst.State.NULL)
        tee = p.get_by_name("t")
        counter = h.BufferCounter(p.get_by_name("s").get_static_pad("sink"))
        p.set_state(Gst.State.PLAYING)
        self.assertTrue(h.wait_for(lambda: counter.count > 5, 5))
        b = br.make_branch(br.BRANCH_VISION, "queue max-size-buffers=2 leaky=downstream ! "
                                             "valve name=v drop=false drop-mode=forward-sticky-events ! "
                                             "rpanionguard name=g ! capsfilter caps=video/x-h264,profile=baseline ! "
                                             "fakesink sync=false async=false")
        br.attach(p, tee, b, sync=True, isolate_queries=True)
        msg = p.get_bus().timed_pop_filtered(3 * Gst.SECOND, Gst.MessageType.ERROR)
        self.assertIsNotNone(msg)
        self.assertEqual(msg.src.get_name(), "g")
        self.assertRegex(msg.parse_error()[0].message, "caps not accepted|not-negotiated")
        n = counter.count
        self.assertTrue(h.wait_for(lambda: counter.count > n + 30, 3), "source stopped")


class WatchdogTest(ProducerCase):
    def appsrc(self):
        return br.SourceSpec(kind="raw", width=W, height=H, fps=FPS, elements=[
            "appsrc name=feed is-live=true format=time do-timestamp=true caps=video/x-raw,format=I420,width={0},"
            "height={1},framerate={2}/1".format(W, H, FPS)])

    def test_stalled_source_exits_for_restart(self):
        p = mock.patch.object(control, "SOURCE_STALL_S", 1.0)
        p.start()
        self.addCleanup(p.stop)
        r = self.start(self.config("--transport=off", "--vision", source=self.appsrc()))
        feed = r.producer.pipeline.get_by_name("feed")
        frame = bytes(W * H * 3 // 2)
        for _ in range(15):
            feed.emit("push-buffer", Gst.Buffer.new_wrapped(frame))
            time.sleep(1 / FPS)
        self.assertTrue(h.wait_for(lambda: not r.loop.is_running(), 5))
        self.assertEqual(r.producer.exit_code, control.EXIT_FATAL)

    @unittest.skipUnless(h.has_elements("jpegenc", "jpegdec"), "JPEG elements missing")
    def test_mjpeg_with_all_branches_closed_is_not_a_stall(self):
        p = mock.patch.object(control, "SOURCE_STALL_S", 1.0)
        p.start()
        self.addCleanup(p.stop)
        src = br.SourceSpec(kind="mjpeg", width=W, height=H, fps=FPS, elements=[
            "videotestsrc is-live=true", "video/x-raw,width={0},height={1},framerate={2}/1".format(W, H, FPS),
            "jpegenc", "queue max-size-buffers=2 leaky=downstream", "jpegdec max-errors=-1",
            "queue max-size-buffers=2 leaky=downstream"])
        r = self.start(self.config("--vision", source=src))
        time.sleep(3)
        self.assertTrue(r.loop.is_running())
        self.assertEqual(r.producer.exit_code, 0)
        self.assertEqual(r.producer.gate.rate, 0)


class RtspClientTest(ProducerCase):
    def test_two_clients_and_reconnect_while_old_session_open(self):
        r = self.start(self.config())
        c1 = self.client(r)
        self.assertTrue(c1.flowing(10))
        c2 = self.client(r)
        self.assertTrue(c2.flowing(10))
        self.assertTrue(c1.flowing(10))
        # a reconnecting client opens its new session before the old one is closed
        c3 = self.client(r)
        self.assertTrue(c3.flowing(10))
        c1.close()
        self.assertTrue(h.wait_for(lambda: len(r.producer.clients) == 2, 5))
        self.assertTrue(r.producer.op_open)
        self.assertTrue(c2.flowing(10))
        self.assertTrue(c3.flowing(10))

    def test_client_signals_change_state_on_main_loop(self):
        r = self.start(self.config())
        on_loop = []
        orig = r.producer._update_valves

        def spy():
            on_loop.append(GLib.main_context_default().is_owner())
            orig()

        client = mock.Mock()
        with mock.patch.object(r.producer, "_update_valves", spy):
            # closed and play-request come from the RTSP server's client thread
            t = threading.Thread(target=lambda: (r.producer._on_client_connected(None, client),
                                                 r.producer._on_play_request(client, None),
                                                 r.producer._on_client_closed(client)))
            t.start()
            t.join(2)
            self.assertTrue(h.wait_for(lambda: len(on_loop) >= 2, 3))
        self.assertEqual(on_loop, [True, True])
        self.assertEqual(r.producer.clients, set())
        self.assertFalse(r.producer.op_open)


class RecordOnlyTest(ProducerCase):
    def test_stopping_the_only_sink_keeps_the_pipeline(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, "rec.mp4")
        self.addCleanup(lambda: (os.path.exists(path) and os.unlink(path), os.rmdir(d)))
        r = self.start(self.config("--transport=off", record=br.RecordSpec(path)))
        self.assertNotIn(br.BRANCH_STREAM_OUT, r.producer.bins)
        time.sleep(1.5)
        done = threading.Event()
        GLib.idle_add(lambda: r.producer.stop_recording("test", done=done.set) and False)
        self.assertTrue(done.wait(5))
        time.sleep(1.0)
        self.assertTrue(r.loop.is_running())
        self.assertEqual(r.producer.exit_code, 0)
        with open(path, "rb") as fh:
            self.assertIn(b"moov", fh.read())


class EncoderStartTest(ProducerCase):
    def test_hardware_encoder_failing_at_start_exits_with_encoder_failed(self):
        register_failing_encoder()
        udp = h.next_port()
        cfg = self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), stream=dict(
            encoder=["rpaniontestfailenc", "x264enc tune=zerolatency speed-preset=ultrafast", "h264parse"],
            encoder_name="rpaniontestfailenc", encoder_kind="hardware"))
        r = h.Running(cfg)
        self.addCleanup(r.producer.cleanup)
        self.assertFalse(r.ok)
        self.assertEqual(r.producer.exit_code, control.EXIT_ENCODER_FAILED)
        self.assertRegex(r.out.text, r"(?m)^ENCODER_FAILED \S+: cannot open encoder device")

    def test_other_start_failure_is_fatal(self):
        register_failing_encoder()
        udp = h.next_port()
        cfg = self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), stream=dict(
            encoder=["rpaniontestfailenc", "x264enc tune=zerolatency speed-preset=ultrafast", "h264parse"],
            encoder_name="x264enc", encoder_kind="software"))
        r = h.Running(cfg)
        self.addCleanup(r.producer.cleanup)
        self.assertFalse(r.ok)
        self.assertEqual(r.producer.exit_code, control.EXIT_FATAL)
        self.assertNotIn("ENCODER_FAILED", r.out.text)


class KeyframeGateTest(ProducerCase):
    def test_encoded_passthrough_resumes_at_keyframe_after_stall(self):
        """A 1.6 s stall behind the 1 s stream queue leaks; the stream continues at a keyframe."""
        udp = h.next_port()
        r = self.start(self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), "--video=rtsp://test/cam",
                                   "--format=video/x-h264", source=encoded_source("H264", key_int=10)))
        source = FrameLog(r.producer.tee.get_static_pad("sink"))
        enc_in = r.producer.enc_tee.get_static_pad("sink")
        out = FrameLog(enc_in)
        block = OnceBlock(enc_in, 1.6)
        self.assertTrue(block.done.wait(5))
        time.sleep(1.0)
        src, got = source.snapshot(), out.snapshot()
        self.assertGreater(gaps(src, got), 0)
        self.assertEqual(broken_references(src, got), [])
        self.assertGreater(r.producer.stream_gate.dropped, 0)

    def test_short_stall_of_encoded_passthrough_drops_nothing(self):
        udp = h.next_port()
        r = self.start(self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp), "--video=rtsp://test/cam",
                                   "--format=video/x-h264", source=encoded_source("H264", key_int=30)))
        source = FrameLog(r.producer.tee.get_static_pad("sink"))
        enc_in = r.producer.enc_tee.get_static_pad("sink")
        out = FrameLog(enc_in)
        block = OnceBlock(enc_in, 0.4)
        self.assertTrue(block.done.wait(5))
        time.sleep(0.5)
        self.assertEqual(gaps(source.snapshot(), out.snapshot()), 0)

    def test_record_queue_leak_resumes_at_keyframe(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, "rec.mp4")
        self.addCleanup(lambda: (os.path.exists(path) and os.unlink(path), os.rmdir(d)))
        p = mock.patch.object(br, "RECORD_QUEUE_NS", Gst.SECOND)
        p.start()
        self.addCleanup(p.stop)
        r = self.start(self.config("--transport=off", record=br.RecordSpec(path)))
        rec = r.producer.bins[br.BRANCH_RECORD]
        source = FrameLog(r.producer.enc_tee.get_static_pad("sink"))
        out = FrameLog(rec.get_by_name("rec_parse").get_static_pad("sink"))
        block = OnceBlock(rec.get_by_name("rec_guard").get_static_pad("sink"), 1.6)
        self.assertTrue(block.done.wait(5))
        time.sleep(1.5)
        src, got = source.snapshot(), out.snapshot()
        self.assertGreater(gaps(src, got), 0)
        self.assertEqual(broken_references(src, got), [])

    @unittest.skipUnless(h.has_elements("avdec_h264"), "avdec_h264 missing")
    def test_vision_decoder_input_has_no_delta_after_a_leak(self):
        slow = decoders.Decoder("avdec_h264", ("identity name=vis_slow sleep-time=150000",))
        with mock.patch.object(decoders, "pick_decoder", lambda *a, **k: slow):
            r = self.start(self.config("--vision", "--video=rtsp://test/cam", "--format=video/x-h264",
                                       source=encoded_source("H264", key_int=10)))
        source = FrameLog(r.producer.tee.get_static_pad("sink"))
        out = FrameLog(self.element(r, "vision", "vis_dec").get_static_pad("sink"))
        rd = self.reader()
        rd.read(timeout=3)
        time.sleep(4)
        src, got = source.snapshot(), out.snapshot()
        self.assertGreater(gaps(src, got), 0)
        self.assertEqual(broken_references(src, got), [])


@unittest.skipUnless(h.has_elements("avdec_h264"), "avdec_h264 missing")
class NarrowCapsDecoderTest(ProducerCase):
    def test_fallback_past_a_decoder_that_refuses_the_stream(self):
        """Decoder replacement with a mid-stream attach of a decoder whose caps exclude the stream (constrained-baseline)."""
        failing = decoders.Decoder("identity error-after=1", ("avdec_h264",))
        narrow = decoders.Decoder("capsfilter caps=video/x-h264,profile=high", ("avdec_h264",))
        real = decoders.Decoder("avdec_h264", ())

        def pick(codec, find=None, exclude=()):
            for d in (failing, narrow, real):
                if d.name not in exclude:
                    return d
            return None

        with mock.patch.object(decoders, "pick_decoder", pick):
            r = self.start(self.config("--vision", "--video=rtsp://test/cam", "--format=video/x-h264",
                                       source=encoded_source("H264")))
            c = self.client(r)
            self.assertTrue(c.flowing(10))
            rd = self.reader()
            f = None
            end = time.monotonic() + 10
            while f is None and time.monotonic() < end:
                f = rd.read(timeout=1)
        self.assertIsNotNone(f)
        self.assertEqual(r.producer.tried_decoders, [failing.name, narrow.name, real.name])
        self.assertTrue(c.flowing(10))
        self.assertEqual(r.producer.exit_code, 0)


class VisionReattachTest(ProducerCase):
    def test_reattach_after_error_with_backoff(self):
        builds = []
        orig = br.vision_tail

        def tail(vis, nvmm=False):
            parts = orig(vis, nvmm)
            builds.append(time.monotonic())
            if len(builds) <= 2:
                return parts[:-1] + ["identity name=vis_fail error-after=5"] + parts[-1:]
            return parts

        for p in (mock.patch.object(br, "vision_tail", tail), mock.patch.object(control, "VISION_RETRY_MIN_S", 0.5)):
            p.start()
            self.addCleanup(p.stop)
        r = self.start(self.config("--vision"))
        c = self.client(r)
        rd = self.reader()
        frames = 0
        end = time.monotonic() + 10
        while time.monotonic() < end and not (len(builds) >= 3 and frames >= 20):
            if rd.read(timeout=0.5) is not None and len(builds) >= 3:
                frames += 1
        self.assertEqual(len(builds), 3)
        self.assertGreaterEqual(frames, 20)
        # 0.5 s, then 1 s after the second failure
        self.assertGreaterEqual(builds[2] - builds[1], 1.0)
        self.assertLess(builds[1] - builds[0], builds[2] - builds[1])
        self.assertIsNone(r.producer.vision_status()["error"])
        self.assertTrue(c.flowing(10))
        self.assertEqual(r.producer.exit_code, 0)


class StaleFrameTest(ProducerCase):
    def test_reader_returning_later_gets_no_old_frame(self):
        r = self.start(self.config("--vision", "--transport=off"))
        rd = self.reader()
        self.assertIsNotNone(rd.read(timeout=5))
        rd.close()
        self.assertTrue(h.wait_for(lambda: r.producer.vis_open is False, 3))
        time.sleep(1.5)
        rd2 = self.reader()
        f = rd2.read(timeout=5)
        self.assertIsNotNone(f)
        self.assertLess(time.monotonic_ns() - f.capture_ns, 500 * Gst.MSECOND)


class ShutdownTest(ProducerCase):
    def test_shutdown_within_budget_with_stuck_record_sink(self):
        """Node kills 5 s after SIGTERM: recording EOS, control socket and NULL fit in the budget."""
        d = tempfile.mkdtemp()
        path = os.path.join(d, "rec.mp4")
        self.addCleanup(lambda: (os.path.exists(path) and os.unlink(path), os.rmdir(d)))
        r = self.start(self.config("--vision", record=br.RecordSpec(path)))
        release = threading.Event()
        stuck = threading.Event()

        def write(pad, info):
            # a write that does not return, as on a failing SD card
            stuck.set()
            release.wait(30)
            return Gst.PadProbeReturn.OK

        r.producer.bins["record"].get_by_name("rec_sink").get_static_pad("sink").add_probe(
            Gst.PadProbeType.BUFFER, write)
        self.addCleanup(release.set)
        rd = self.reader()
        self.assertIsNotNone(rd.read(timeout=5))
        self.assertTrue(stuck.wait(5))
        t0 = time.monotonic()
        GLib.idle_add(r.producer.shutdown)
        r.thread.join(6)
        stopped = r.producer.cleanup()
        elapsed = time.monotonic() - t0
        self.assertFalse(stopped)
        self.assertLess(elapsed, control.SHUTDOWN_BUDGET_S + 0.3)
        release.set()

    def test_status_query_does_not_hold_up_cleanup(self):
        """A status request waits for the main loop; after the loop has quit, cleanup cancels the wait."""
        from rpanion_vision import query_status
        r = self.start(self.config("--vision", "--transport=off"))
        GLib.idle_add(r.loop.quit)
        r.thread.join(3)
        def query():
            try:
                query_status(self.ctl, 5)
            except OSError:
                pass

        th = threading.Thread(target=query, daemon=True)
        th.start()
        time.sleep(0.3)
        t0 = time.monotonic()
        r.producer.cleanup()
        self.assertLess(time.monotonic() - t0, 1.0)
        th.join(5)


if __name__ == "__main__":
    unittest.main()
