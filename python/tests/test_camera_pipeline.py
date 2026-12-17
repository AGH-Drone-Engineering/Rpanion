"""Pipeline descriptions, encoder/decoder choice and helpers of the camera producer (no pipelines run)."""
import platform
import unittest
from collections import namedtuple
from unittest import mock

try:
    from . import camera_helpers as h
except ImportError:
    import camera_helpers as h

if h.HAVE_GST:
    from pipeline import branches as br
    from pipeline import decoders, encoders
    from pipeline.control import fit_vision_fps, fps_from_pts, nearest_divisor

Uname = namedtuple("Uname", "system node release version machine")
CSI = "/base/soc/i2c0mux/i2c@1/imx219@10"


def finder(*names):
    return lambda name: name in names


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class DescriptionCase(unittest.TestCase):
    pi5 = True
    elements = ("x264enc", "x265enc")
    tegra = False

    def setUp(self):
        self.vs = h.video_server()
        uname = platform.uname()
        release = "5.15.148-tegra" if self.tegra else "6.6.0-rpi"
        patches = [
            mock.patch.object(self.vs, "is_pi_5_or_later", lambda: self.pi5),
            mock.patch.object(h.Gst.ElementFactory, "find", staticmethod(finder(*self.elements))),
            mock.patch.object(self.vs.platform, "uname", lambda: Uname(uname.system, uname.node, release,
                                                                         uname.version, uname.machine)),
            mock.patch.object(self.vs, "local_addresses", lambda: ["192.168.1.2"]),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def config(self, *argv):
        return self.vs.buildProducerConfig(h.parse_args("--rtsp-port=18554", *argv))

    def descriptions(self, *argv):
        cfg = self.config(*argv)
        src = br.source_description(cfg.source)
        st = br.stream_description(cfg.source, cfg.stream)
        vis = None
        if cfg.vision:
            dec = decoders.pick_decoder(cfg.source.codec, finder("avdec_h264", "avdec_h265")) \
                if cfg.source.kind == "encoded" else None
            vis = br.vision_description(cfg.source, cfg.vision, dec)
        return cfg, src, st, vis


class Pi5DescriptionTest(DescriptionCase):
    def test_testsrc_with_and_without_vision(self):
        cfg, src, st, vis = self.descriptions("--video=testsrc", "--width=1280", "--height=720", "--fps=30")
        self.assertEqual(src, "videotestsrc pattern=ball is-live=true ! video/x-raw,width=1280,height=720,"
                              "framerate=30/1 ! tee name=t allow-not-linked=true")
        self.assertEqual(st, "queue name=st_queue max-size-buffers=2 leaky=downstream ! "
                             "valve name=valve_op drop=true drop-mode=forward-sticky-events ! "
                             "videoconvertscale name=st_scale n-threads=4 ! video/x-raw,format=NV12 ! "
                             "videoconvert ! video/x-raw,format=NV12 ! queue max-size-buffers=2 ! "
                             "x264enc tune=zerolatency bitrate=2000 speed-preset=superfast key-int-max=25 "
                             "threads=0 ! h264parse")
        self.assertIsNone(vis)
        self.assertEqual(cfg.stream.sink, "udpsink name=st_sink host=127.0.0.1 port=15700 sync=false async=false")

        cfg, src, st2, vis = self.descriptions("--video=testsrc", "--width=1280", "--height=720", "--fps=30",
                                               "--vision", "--vision-fps=10", "--vision-format=GRAY8")
        self.assertEqual(st2, st)
        self.assertEqual(vis, "queue name=vis_queue max-size-buffers=2 leaky=downstream ! "
                              "valve name=valve_vis drop=true drop-mode=forward-sticky-events ! "
                              "rpanionguard name=vis_guard ! videoconvertscale name=vis_scale add-borders=false ! "
                              "video/x-raw,format=GRAY8,width=640,height=360,pixel-aspect-ratio=1/1 ! "
                              "appsink name=vis_sink sync=false async=false drop=true max-buffers=1 emit-signals=true")

    def test_mjpeg_decodes_once_before_tee(self):
        """No conversion before the tee; one conversion pass to 4:2:0 in the stream branch."""
        cfg, src, st, vis = self.descriptions("--video=/dev/video0", "--format=image/jpeg", "--width=1280",
                                              "--height=720", "--fps=30", "--vision")
        self.assertEqual(cfg.source.kind, "mjpeg")
        self.assertTrue(src.endswith("jpegdec max-errors=-1 ! queue max-size-buffers=2 leaky=downstream ! "
                                     "tee name=t allow-not-linked=true"), src)
        self.assertNotIn("videoconvert", src)
        self.assertEqual(st.count("videoconvertscale"), 1)
        self.assertIn("videoconvertscale name=st_scale n-threads=4 ! video/x-raw,format=NV12 ! "
                      "videoconvert ! video/x-raw,format=NV12", st)
        # the old per-client pipeline keeps its I420 conversion
        old = self.vs.getPipeline("/dev/video0", 720, 1280, 2000, "image/jpeg", 0, 30, False, "H264")
        self.assertIn("jpegdec max-errors=-1 ! videoconvert n-threads=4 ! video/x-raw,format=I420", old)

    def test_h265_software_input_is_i420(self):
        cfg, src, st, vis = self.descriptions("--video=/dev/video0", "--format=video/x-raw", "--compression=H265")
        self.assertIn("videoconvertscale name=st_scale n-threads=4 ! video/x-raw,format=I420 ! videoconvert ! "
                      "video/x-raw,format=I420", st)
        self.assertTrue(st.endswith("x265enc tune=zerolatency bitrate=2000 speed-preset=superfast key-int-max=25 "
                                    "! h265parse"))

    def test_stream_size_rate_rotation_and_overlay(self):
        cfg, src, st, vis = self.descriptions("--video=testsrc", "--width=1280", "--height=720", "--fps=30",
                                              "--stream-width=360", "--stream-height=640", "--stream-fps=15",
                                              "--rotation=90", "--timestamp", "--vision", "--vision-width=180",
                                              "--vision-height=320")
        # branch rates are set by RateGate probes (no videorate behind a valve)
        self.assertNotIn("videorate", st)
        self.assertNotIn("videorate", vis)
        # scaled before the rotation, so the caps carry pre-rotation dimensions
        self.assertIn("video/x-raw,format=NV12,width=640,height=360 ! videoflip video-direction=90r ! "
                      "videoconvert ! clockoverlay", st)
        self.assertIn("video/x-raw,format=NV12,width=320,height=180,pixel-aspect-ratio=1/1 ! "
                      "videoflip name=vis_flip video-direction=90r ! "
                      "video/x-raw,width=180,height=320,pixel-aspect-ratio=1/1 ! appsink", vis)
        self.assertNotIn("clockoverlay", vis)
        self.assertNotIn("clockoverlay", src)
        self.assertEqual(cfg.info["stream"]["width"], 360)
        self.assertEqual(cfg.info["buffer"], {"width": 180, "height": 320, "fps": 15, "format": "NV12"})
        self.assertEqual(cfg.info["rotation"], 90)

    def test_rotation_default_dimensions_swapped_in_info(self):
        cfg = self.config("--video=testsrc", "--width=1280", "--height=720", "--rotation=270")
        self.assertEqual((cfg.info["stream"]["width"], cfg.info["stream"]["height"]), (720, 1280))

    def test_rtsp_h264_source_passthrough(self):
        cfg, src, st, vis = self.descriptions("--video=rtsp://admin:pw@192.168.1.10:554/11",
                                              "--format=video/x-h264", "--vision")
        self.assertEqual(src, "rtspsrc location=\"rtsp://admin:pw@192.168.1.10:554/11\" is-live=true latency=0 "
                              "udp-buffer-size=212992 ! rtph264depay ! h264parse config-interval=-1 ! "
                              "video/x-h264,stream-format=byte-stream,alignment=au ! "
                              "tee name=t allow-not-linked=true")
        # passthrough must not drop delta units on a short stall: 1 s queue, keyframe gate in control.py
        self.assertEqual(st, "queue name=st_queue max-size-buffers=0 max-size-bytes=0 max-size-time=1000000000 "
                             "leaky=downstream ! valve name=valve_op drop=true drop-mode=forward-sticky-events")
        self.assertIsNone(cfg.stream.encoder_name)
        self.assertEqual(vis.split(" ! ")[:5], [
            "queue name=vis_queue max-size-buffers=0 max-size-bytes=0 max-size-time=1000000000 leaky=downstream",
            "valve name=valve_vis drop=true drop-mode=forward-sticky-events",
            "rpanionguard name=vis_guard", "avdec_h264 name=vis_dec",
            "queue name=vis_dqueue max-size-buffers=2 leaky=downstream"])
        info = cfg.info
        self.assertEqual(info["source"], {"kind": "ip", "device": "rtsp://192.168.1.10:554/11", "name": None})
        self.assertEqual(info["capture"], {"width": None, "height": None, "fps": None, "format": "H264"})
        self.assertEqual(info["stream"]["urls"], ["rtsp://192.168.1.2:18554/19216811055411"])
        self.assertIsNone(info["stream"]["bitrate_kbps"])

    def test_rtsp_h265_source(self):
        cfg, src, st, vis = self.descriptions("--video=rtsp://10.0.0.2/main", "--format=video/x-h265", "--vision")
        self.assertIn("rtph265depay ! h265parse config-interval=-1 ! "
                      "video/x-h265,stream-format=byte-stream,alignment=au ! tee", src)
        self.assertIn("avdec_h265 name=vis_dec", vis)
        self.assertEqual(br.stream_out_description(cfg.stream).split(" ! ")[2], "rtph265pay config-interval=1 pt=96")

    def test_csi_pi5_rgbx(self):
        cfg, src, st, vis = self.descriptions("--video=" + CSI, "--width=1920", "--height=1080", "--fps=30")
        self.assertIn("format=RGBx", src)
        self.assertEqual(cfg.info["source"]["kind"], "csi")
        self.assertIn("videoconvertscale name=st_scale n-threads=4 ! video/x-raw,format=NV12", st)

    def test_rtp_and_off_transports(self):
        cfg = self.config("--video=testsrc", "--transport=RTP", "--udp=239.1.1.1:5600")
        self.assertEqual(cfg.stream.sink, "udpsink name=st_sink host=239.1.1.1 port=5600 sync=false async=false "
                                          "auto-multicast=true")
        self.assertEqual(cfg.info["stream"]["urls"], ["udp://239.1.1.1:5600"])
        cfg = self.config("--video=testsrc", "--transport=off")
        self.assertEqual(cfg.stream.sink, "")
        self.assertEqual(cfg.info["stream"]["urls"], [])

    def test_record_branch(self):
        rec = br.record_description(br.RecordSpec("/media/RPN1.mp4"), "H264")
        self.assertTrue(rec.startswith("queue name=rec_queue max-size-buffers=0 max-size-bytes=0 "
                                       "max-size-time=5000000000 leaky=downstream ! rpanionguard name=rec_guard"))
        self.assertTrue(rec.endswith("filesink name=rec_sink location=\"/media/RPN1.mp4\" async=false"))

    def test_media_dir(self):
        self.assertIsNone(self.config("--video=testsrc").media_dir)
        self.assertEqual(self.config("--video=testsrc", "--media-dir=/media/a b").media_dir, "/media/a b")

    def test_software_encoder_flag(self):
        cfg = self.config("--video=testsrc", "--encoder=software")
        self.assertEqual(cfg.stream.encoder_name, "x264enc")
        self.assertFalse(cfg.stream.fallback)


class Pi4DescriptionTest(DescriptionCase):
    pi5 = False
    elements = ("v4l2h264enc", "x264enc", "x265enc", "v4l2jpegdec")

    def test_csi_encoder_chain_unchanged(self):
        cfg, src, st, vis = self.descriptions("--video=" + CSI, "--width=1280", "--height=720", "--fps=30",
                                              "--rotation=180")
        expected = ("videoflip video-direction=180 ! videoconvert ! v4l2h264enc extra-controls=\"controls,"
                    "repeat_sequence_header=1,h264_profile=4,video_bitrate=2000000,h264_i_frame_period=5\" ! "
                    "video/x-h264,profile=high,level=(string)4 ! h264parse")
        self.assertTrue(st.endswith("video/x-raw,format=I420 ! " + expected), st)
        old = self.vs.getPipeline(CSI, 720, 1280, 2000, "video/x-raw", 180, 30, False, "H264")
        self.assertIn("format=I420 ! videorate drop-only=true max-rate=30 ! video/x-raw,framerate=30/1 ! "
                      "queue max-size-buffers=3 leaky=downstream ! " + expected, old)
        self.assertEqual(cfg.stream.encoder_kind, "hardware")
        self.assertEqual(cfg.stream.input_format, "I420")

    def test_usb_uses_software_encoder(self):
        cfg = self.config("--video=/dev/video0", "--format=image/jpeg")
        self.assertEqual(cfg.stream.encoder_name, "x264enc")
        self.assertEqual(cfg.stream.input_format, "I420")
        self.assertIn("v4l2jpegdec capture-io-mode=4 ! queue", br.source_description(cfg.source))

    def test_software_fallback(self):
        cfg = self.config("--video=" + CSI, "--encoder=software")
        self.assertEqual(cfg.stream.encoder_name, "x264enc")
        self.assertTrue(cfg.stream.fallback)
        self.assertIn("x264enc", br.stream_description(cfg.source, cfg.stream))


class JetsonDescriptionTest(DescriptionCase):
    pi5 = False
    tegra = True
    elements = ("nvv4l2h264enc", "nvv4l2h265enc", "x264enc")

    def test_argus_encoder_chain_unchanged(self):
        cfg, src, st, vis = self.descriptions("--video=argus0", "--width=1920", "--height=1080", "--fps=30",
                                              "--rotation=90", "--vision")
        chain = "nvvidconv flip-method=3 ! nvv4l2h264enc bitrate=2000000 iframeinterval=5 preset-level=1 " \
                "insert-sps-pps=true ! h264parse"
        self.assertEqual(st, "queue name=st_queue max-size-buffers=2 leaky=downstream ! "
                             "valve name=valve_op drop=true drop-mode=forward-sticky-events ! " + chain)
        old = self.vs.getPipeline("argus0", 1080, 1920, 2000, "video/x-raw", 90, 30, False, "H264")
        self.assertIn("format=NV12,framerate=30/1 ! " + chain, old)
        self.assertIn("nvvidconv name=vis_nvconv ! video/x-raw ! videoconvertscale", vis)
        self.assertIn("videoflip name=vis_flip video-direction=90r", vis)

    def test_argus_stream_resize_in_nvmm(self):
        cfg, src, st, vis = self.descriptions("--video=argus0", "--width=1920", "--height=1080",
                                              "--stream-width=1280", "--stream-height=720")
        self.assertIn("nvvidconv  ! video/x-raw(memory:NVMM),width=1280,height=720 ! nvv4l2h264enc", st)


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class EncoderLabelTest(unittest.TestCase):
    def test_select_encoder(self):
        pi4 = finder("v4l2h264enc", "x264enc", "x265enc")
        self.assertEqual(encoders.select_encoder(CSI, "video/x-raw", "H264", find=pi4), "v4l2h264enc")
        self.assertEqual(encoders.select_encoder("/dev/video0", "image/jpeg", "H264", find=pi4), "x264enc")
        self.assertEqual(encoders.select_encoder("testsrc", "video/x-raw", "H264", find=pi4), "x264enc")
        self.assertEqual(encoders.select_encoder(CSI, "video/x-raw", "H264", software=True, find=pi4), "x264enc")
        self.assertIsNone(encoders.select_encoder("rtsp://x/y", "video/x-h264", "H264", find=pi4))

    def test_device_labels(self):
        pi4 = finder("v4l2h264enc", "x264enc", "x265enc")
        self.assertEqual(encoders.device_encoders(CSI, find=pi4), {"H264": "hardware", "H265": "software"})
        # the producer uses x264 for USB and test sources even with v4l2h264enc present
        self.assertEqual(encoders.device_encoders("/dev/video0", find=pi4), {"H264": "software", "H265": "software"})
        self.assertEqual(encoders.device_encoders("testsrc", find=pi4), {"H264": "software", "H265": "software"})
        pi5 = finder("x264enc", "x265enc")
        self.assertEqual(encoders.device_encoders(CSI, find=pi5), {"H264": "software", "H265": "software"})
        jetson = finder("nvv4l2h264enc", "nvv4l2h265enc", "x264enc")
        self.assertEqual(encoders.device_encoders("argus0", find=jetson), {"H264": "hardware", "H265": "hardware"})
        self.assertEqual(encoders.device_encoders("/dev/video0", find=finder("x264enc")),
                         {"H264": "software", "H265": None})
        self.assertEqual(encoders.device_encoders("0rpicam", find=pi4), {"H264": "hardware", "H265": None})


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class PickDecoderTest(unittest.TestCase):
    def names(self, codec, *available):
        return [d.name for d in decoders.available(codec, finder(*available))]

    def test_pi5(self):
        have = ("v4l2slh265dec", "avdec_h265", "libde265dec", "avdec_h264", "openh264dec")
        self.assertEqual(self.names("H265", *have), ["avdec_h265", "v4l2slh265dec", "libde265dec"])
        self.assertEqual(decoders.pick_decoder("H264", finder(*have)).name, "avdec_h264")
        self.assertEqual(decoders.pick_decoder("H265", finder(*have), exclude=["avdec_h265"]).name, "v4l2slh265dec")
        self.assertEqual(decoders.pick_decoder("H265", finder("v4l2slh265dec", "libde265dec")).name, "v4l2slh265dec")

    def test_jetson(self):
        have = ("nvv4l2decoder", "avdec_h264")
        dec = decoders.pick_decoder("H264", finder(*have))
        self.assertEqual(dec.description(), "nvv4l2decoder name=vis_dec ! nvvidconv ! video/x-raw")
        self.assertEqual(decoders.pick_decoder("H265", finder(*have)).name, "nvv4l2decoder")

    def test_vaapi(self):
        have = ("vah264dec", "vah265dec", "avdec_h264")
        self.assertEqual(decoders.pick_decoder("H265", finder(*have)).description(),
                         "vah265dec name=vis_dec ! video/x-raw")
        self.assertEqual(decoders.pick_decoder("H264", finder(*have)).name, "vah264dec")

    def test_software_only(self):
        self.assertEqual(self.names("H265", "libde265dec", "avdec_h265"), ["avdec_h265", "libde265dec"])
        self.assertEqual(self.names("H264", "openh264dec"), ["openh264dec"])
        self.assertEqual(decoders.pick_decoder("H264", finder("openh264dec")).post, ())

    def test_none(self):
        self.assertIsNone(decoders.pick_decoder("H265", finder("avdec_h264")))
        self.assertEqual(decoders.no_decoder_error("H265"), "no decoder for H.265")


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class HelperTest(unittest.TestCase):
    def test_payloader_wfb(self):
        self.assertEqual(br.payloader("H264"), "rtph264pay config-interval=1 pt=96")
        self.assertEqual(br.payloader("H264", True), "rtph264pay config-interval=1 pt=96 mtu=1400")
        self.assertEqual(br.payloader("H265", True), "rtph265pay config-interval=1 pt=97 mtu=1400")

    def test_stream_out_wfb(self):
        st = br.StreamSpec(transport="RTP", codec="H265", wfb=True, sink="fakesink")
        self.assertIn("pt=97 mtu=1400", br.stream_out_description(st))
        self.assertNotIn("mtu", br.stream_out_description(br.StreamSpec(transport="RTP", codec="H265")))

    def test_wfb_flag(self):
        self.assertTrue(h.parse_args("--wfb").wfb)
        self.assertFalse(h.parse_args().wfb)

    def test_fit_vision_fps(self):
        self.assertEqual(fit_vision_fps(30, 15), (15, None))
        self.assertEqual(fit_vision_fps(None, 15), (15, None))
        self.assertEqual(fit_vision_fps(25, 14)[0], 5)
        self.assertEqual(fit_vision_fps(25, 15)[0], 25)
        self.assertIn("does not divide", fit_vision_fps(25, 15)[1])
        self.assertEqual(fit_vision_fps(25, 30)[0], 25)
        self.assertEqual(nearest_divisor(30, 7), 6)
        # ties go to the higher divisor
        self.assertEqual(nearest_divisor(24, 7), 8)
        self.assertEqual(nearest_divisor(30, 8), 10)
        self.assertEqual(nearest_divisor(30, 4), 5)
        self.assertEqual(fit_vision_fps(30, 8), (10, "vision fps 8 does not divide camera 30 fps; using 10"))

    def test_fps_from_pts_with_b_frames(self):
        frame = h.Gst.SECOND // 30
        # decode order of I P B B groups: PTS 0 3 1 2 6 4 5 ...
        order = []
        for g in range(0, 30, 3):
            order += [g, g + 3, g + 1, g + 2] if g == 0 else [g + 3, g + 1, g + 2]
        self.assertEqual(fps_from_pts([i * frame for i in order]), 30)
        self.assertEqual(fps_from_pts([i * h.Gst.SECOND // 25 for i in range(20)]), 25)
        self.assertIsNone(fps_from_pts([5, 5]))

    def test_rate_gate_resyncs_when_pts_goes_back(self):
        gate = br.RateGate(30, 10)
        period = h.Gst.SECOND // 30

        def run(start, n):
            passed = []
            for i in range(start, start + n):
                info = mock.Mock()
                info.get_buffer.return_value = mock.Mock(pts=i * period)
                if gate.probe(None, info) == h.Gst.PadProbeReturn.OK:
                    passed.append(i)
            return passed

        self.assertEqual(len(run(300, 300)), 100)
        # PTS restart at 0 (new segment): frames keep passing at the gate rate
        self.assertEqual(len(run(0, 30)), 10)

    def test_source_gate_rate_is_lcm_of_branch_rates(self):
        self.assertEqual(br.source_gate_rate([], 30), 0)
        self.assertIsNone(br.source_gate_rate([10, 15], 30))
        self.assertIsNone(br.source_gate_rate([6, 10], 30))
        self.assertIsNone(br.source_gate_rate([15, 10], 30))
        self.assertIsNone(br.source_gate_rate([30], 30))
        self.assertEqual(br.source_gate_rate([5, 10], 30), 10)
        self.assertEqual(br.source_gate_rate([3, 5], 30), 15)
        self.assertEqual(br.source_gate_rate([2, 3], 30), 6)
        self.assertEqual(br.source_gate_rate([15], None), 15)
        # not a divisor of the camera rate: all frames rather than uneven ones
        self.assertIsNone(br.source_gate_rate([4], 30))

    def test_mixed_branch_rates_have_even_intervals(self):
        """Source gate then a branch gate per branch, as in the MJPEG pipeline."""
        period = h.Gst.SECOND // 30
        for rates in ((10, 15), (6, 10), (15, 10), (5, 10), (3, 5)):
            source = br.RateGate(30, br.source_gate_rate(rates, 30))
            gates = [br.RateGate(30, r) for r in rates]
            passed = [[] for _ in rates]
            for i in range(300):
                pts = i * period + (2 if i % 2 else -2) * h.Gst.MSECOND
                info = mock.Mock()
                info.get_buffer.return_value = mock.Mock(pts=pts)
                if source.probe(None, info) != h.Gst.PadProbeReturn.OK:
                    continue
                for g, out in zip(gates, passed):
                    if g.probe(None, info) == h.Gst.PadProbeReturn.OK:
                        out.append(i)
            for r, out in zip(rates, passed):
                steps = {b - a for a, b in zip(out, out[1:])}
                self.assertEqual(steps, {30 // r}, (rates, r))

    def test_keyframe_gate(self):
        F = h.Gst.BufferFlags

        def buf(*flags):
            b = h.Gst.Buffer.new()
            for f in flags:
                b.set_flags(f)
            return b

        gate = br.KeyframeGate(armed=False)
        seq = [buf(), buf(F.DELTA_UNIT), buf(F.DELTA_UNIT, F.DISCONT), buf(F.DELTA_UNIT), buf(), buf(F.DELTA_UNIT),
               buf(F.DISCONT), buf(F.DELTA_UNIT)]
        self.assertEqual([gate.accept(b) for b in seq], [True, True, False, False, True, True, True, True])
        gate.on_event(h.Gst.Event.new_gap(0, h.Gst.SECOND))
        self.assertFalse(gate.accept(buf(F.DELTA_UNIT)))
        self.assertTrue(gate.accept(buf()))
        self.assertEqual(gate.dropped, 3)

    def test_rate_gate(self):
        gate = br.RateGate(30)
        Info = namedtuple("Info", "buf")

        class Buf:
            def __init__(self, pts):
                self.pts = pts

        def run(n, jitter=0):
            passed = 0
            for i in range(n):
                j = (jitter if i % 2 else -jitter)
                info = mock.Mock()
                info.get_buffer.return_value = Buf(i * h.Gst.SECOND // 30 + j)
                if gate.probe(None, info) == h.Gst.PadProbeReturn.OK:
                    passed += 1
            return passed

        gate.set_rate(0)
        self.assertEqual(run(30), 0)
        gate.set_rate(15)
        self.assertEqual(run(300, jitter=4 * h.Gst.MSECOND), 150)
        gate.set_rate(10)
        self.assertEqual(run(300), 100)
        gate.set_rate(None)
        self.assertEqual(run(30), 30)
        del Info


if __name__ == "__main__":
    unittest.main()
