"""Photo and record commands: stdin lines, control-socket record op, photo branch, runtime recording."""
import json
import os
import shutil
import struct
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

try:
    import piexif
except ImportError:
    piexif = None

if h.HAVE_GST:
    from pipeline import branches as br
    from pipeline import commands, control, photo
    from rpanion_vision import send_record

    GLib = h.GLib


def jpeg_size(path):
    """(width, height) from the SOF marker."""
    with open(path, "rb") as fh:
        data = fh.read()
    assert data[:2] == b"\xff\xd8", "not a JPEG"
    i = 2
    while i < len(data):
        marker, length = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
        if marker in (0xC0, 0xC1, 0xC2):
            hgt, wid = struct.unpack(">HH", data[i + 5:i + 9])
            return wid, hgt
        i += 2 + length
    raise AssertionError("no SOF marker")


def mjpeg_source():
    return br.SourceSpec(kind="mjpeg", width=W, height=H, fps=FPS, elements=[
        "videotestsrc is-live=true", "video/x-raw,width={0},height={1},framerate={2}/1".format(W, H, FPS),
        "jpegenc", "queue max-size-buffers=2 leaky=downstream", "jpegdec max-errors=-1",
        "queue max-size-buffers=2 leaky=downstream"])


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class ParseTest(unittest.TestCase):
    def test_commands(self):
        self.assertEqual(commands.parse("photo nan nan nan /media/a b"), ("photo", "/media/a b", None))
        self.assertEqual(commands.parse("photo nan nan nan  /lead"), ("photo", " /lead", None))
        self.assertEqual(commands.parse("photo 50.0661 -19.9195 210.5 /m"),
                         ("photo", "/m", {"lat": 50.0661, "lon": -19.9195, "alt": 210.5}))
        self.assertEqual(commands.parse("photo -33.5 151 nan /m"), ("photo", "/m", {"lat": -33.5, "lon": 151.0,
                                                                                     "alt": None}))
        self.assertEqual(commands.parse("photo 50 nan 10 /m"), ("photo", "/m", None))
        self.assertEqual(commands.parse("record start /media/x y "), ("record start", "/media/x y ", None))
        self.assertEqual(commands.parse("record start"), ("record start", None, None))
        self.assertEqual(commands.parse("record stop"), ("record stop", None, None))
        self.assertEqual(commands.parse("stream off"), ("stream off", None, None))
        self.assertEqual(commands.parse("stream on"), ("stream on", None, None))
        for bad in ("photo", "photo ", "photo /media/a", "photo 1 2 /media/a", "photo 1 2 3 ", "photo 91 0 0 /m",
                    "photo 0 181 0 /m", "photo inf 0 0 /m", "photo 1 2 x /m", "record", "record stop now",
                    "snap /tmp", "RECORD STOP", "record  stop", "stream", "stream pause"):
            with self.assertRaises(ValueError, msg=bad):
                commands.parse(bad)


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class PhotoQueueTest(unittest.TestCase):
    def test_one_buffer_per_request_and_inflight_limit(self):
        q = photo.PhotoQueue(inflight=2, max_requests=4)
        reqs = [photo.PhotoRequest("/d", None, None) for _ in range(4)]
        self.assertTrue(all(q.add(r) for r in reqs))
        self.assertFalse(q.add(photo.PhotoRequest("/d", None, None)))
        self.assertIs(q.take(10), reqs[0])
        self.assertIs(q.take(20), reqs[1])
        self.assertIsNone(q.take(30))
        self.assertIs(q.complete(20), reqs[1])
        self.assertIs(q.take(40), reqs[2])
        self.assertIs(q.complete(10), reqs[0])
        self.assertIs(q.complete(40), reqs[2])
        self.assertIsNone(q.complete(50))
        self.assertTrue(q.waiting())
        self.assertEqual(q.expire(reqs[3].created + 10, 5), [reqs[3]])
        self.assertTrue(q.empty())

    def test_file_names(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        wall = time.mktime((2026, 11, 24, 10, 5, 7, 0, 0, -1)) + 0.042
        path = photo.photo_path(d, wall)
        self.assertEqual(os.path.basename(path), "RPN20261124_100507_042.jpg")
        self.assertEqual(photo.write_new(path, b"a"), path)
        self.assertEqual(os.path.basename(photo.write_new(path, b"b")), "RPN20261124_100507_042_1.jpg")
        self.assertEqual(sorted(os.listdir(d)), ["RPN20261124_100507_042.jpg", "RPN20261124_100507_042_1.jpg"])

    def test_write_goes_through_a_part_file(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        path = os.path.join(d, "RPN1.jpg")
        seen = []

        def finish(part):
            seen.append((os.path.basename(part), sorted(os.listdir(d))))
            with open(part, "ab") as fh:
                fh.write(b"exif")

        self.assertEqual(photo.write_new(path, b"jpeg", finish), path)
        self.assertEqual(seen, [(".RPN1.jpg.part", [".RPN1.jpg.part"])])
        with open(path, "rb") as fh:
            self.assertEqual(fh.read(), b"jpegexif")

        def broken(part):
            raise OSError("geotag failed")

        with self.assertRaises(OSError):
            photo.write_new(os.path.join(d, "RPN2.jpg"), b"jpeg", broken)
        self.assertEqual(os.listdir(d), ["RPN1.jpg"])


@unittest.skipUnless(h.HAVE_GST, "GStreamer bindings not installed")
class PhotoDescriptionTest(unittest.TestCase):
    def test_descriptions(self):
        raw = br.SourceSpec(kind="raw", elements=["videotestsrc"])
        self.assertEqual(br.photo_description(raw, 180),
                         "rpanionguard name=ph_guard ! queue name=ph_queue max-size-buffers=3 leaky=downstream ! "
                         "videoconvert name=ph_convert ! videoflip name=ph_flip video-direction=180 ! "
                         "jpegenc name=ph_enc ! appsink name=ph_sink sync=false async=false emit-signals=true "
                         "max-buffers=0 drop=false")
        argus = br.SourceSpec(kind="raw", elements=["nvarguscamerasrc"], nvmm=True)
        self.assertIn("leaky=downstream ! nvvidconv name=ph_nvconv ! video/x-raw ! videoconvert",
                      br.photo_description(argus))
        from pipeline import decoders
        ip = br.SourceSpec(kind="encoded", elements=["rtspsrc"], codec="H265")
        desc = br.photo_description(ip, 0, decoders.Decoder("avdec_h265", ()))
        self.assertTrue(desc.startswith("queue name=ph_queue max-size-buffers=0 max-size-bytes=0 "
                                        "max-size-time=1000000000 leaky=downstream ! rpanionguard name=ph_guard ! "
                                        "avdec_h265 name=ph_dec ! queue name=ph_dqueue max-size-buffers=3 "
                                        "leaky=downstream ! videoconvert name=ph_convert ! jpegenc"), desc)


class CommandCase(ProducerCase):
    def setUp(self):
        super().setUp()
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)

    def send(self, r, op, directory=None, position=None):
        """Command as from stdin."""
        reply = commands.LineReply(r.out)
        r.producer.submit(commands.Command(op, directory, reply, position))

    def wait_lines(self, r, prefix, n, timeout=8):
        ok = h.wait_for(lambda: len(r.out.lines(prefix)) >= n, timeout)
        self.assertTrue(ok, r.out.text)
        return r.out.lines(prefix)

    def photos(self, d=None):
        d = d or self.dir
        return sorted(f for f in os.listdir(d) if f.endswith(".jpg"))


class PhotoTest(CommandCase):
    def test_one_photo_per_request_burst_while_streaming(self):
        r = self.start(self.config())
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        enc_in = self.counter(self.element(r, br.BRANCH_PHOTO, "ph_enc"))
        # five requests in one main-loop turn, then three spread out
        GLib.idle_add(lambda: [self.send(r, "photo", self.dir) for _ in range(5)] and False)
        before = c.count
        for _ in range(3):
            time.sleep(0.15)
            self.send(r, "photo", self.dir)
        lines = self.wait_lines(r, "Photo saved to ", 8)
        time.sleep(0.5)
        self.assertEqual(len(r.out.lines("Photo saved to ")), 8)
        self.assertEqual(enc_in.count, 8)
        files = self.photos()
        self.assertEqual(len(files), 8)
        self.assertEqual(sorted(os.path.basename(l.split(" to ", 1)[1]) for l in lines), files)
        for f in files:
            self.assertRegex(f, r"^RPN\d{8}_\d{6}_\d{3}(_\d+)?\.jpg$")
            self.assertEqual(jpeg_size(os.path.join(self.dir, f)), (W, H))
        self.assertGreater(c.count, before + 10)
        self.assertTrue(c.flowing(10))
        self.assertNotIn("Photo failed", r.out.text)

    def test_rotation_full_frame_and_new_directory(self):
        r = self.start(self.config("--rotation=90"))
        d = os.path.join(self.dir, "sub dir")
        self.send(r, "photo", d)
        line = self.wait_lines(r, "Photo saved to ", 1)[0]
        self.assertEqual(jpeg_size(line.split(" to ", 1)[1]), (H, W))

    @unittest.skipUnless(h.has_elements("jpegenc", "jpegdec"), "JPEG elements missing")
    def test_mjpeg_photo_with_all_branches_closed(self):
        r = self.start(self.config("--transport=off", source=mjpeg_source()))
        dec = br.find_by_factory(r.producer.pipeline, ("jpegdec",))
        dec_out = self.counter(dec, "src")
        time.sleep(0.5)
        self.assertEqual(dec_out.count, 0)
        for _ in range(3):
            self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 3)
        self.assertEqual(len(self.photos()), 3)
        # a few frames in flight between the gate and the photo probe
        self.assertLessEqual(dec_out.count, 10)
        n = dec_out.count
        time.sleep(0.5)
        self.assertEqual(dec_out.count, n)
        self.assertEqual(r.producer.gate.rate, 0)

    @unittest.skipUnless(piexif is not None, "piexif not installed")
    def test_geotag_from_the_command_position(self):
        r = self.start(self.config())
        rfd, wfd = os.pipe()
        self.addCleanup(os.close, rfd)
        self.addCleanup(os.close, wfd)
        r.call(lambda: r.producer.watch_stdin(rfd))
        os.write(wfd, "photo 50.0661 -19.9195 210.5 {0}\nphoto 50.1 19.9 nan {0}\n".format(self.dir).encode())
        lines = self.wait_lines(r, "Photo saved to ", 2)
        g = piexif.load(lines[0].split(" to ", 1)[1])["GPS"]
        self.assertEqual(g[piexif.GPSIFD.GPSLatitudeRef], b"N")
        self.assertEqual(g[piexif.GPSIFD.GPSLongitudeRef], b"W")
        self.assertEqual(g[piexif.GPSIFD.GPSLatitude][0], (50, 1))
        self.assertEqual(g[piexif.GPSIFD.GPSAltitude], (21050, 100))
        self.assertEqual(jpeg_size(lines[0].split(" to ", 1)[1]), (W, H))
        g = piexif.load(lines[1].split(" to ", 1)[1])["GPS"]
        self.assertEqual(g[piexif.GPSIFD.GPSLatitude][0], (50, 1))
        self.assertNotIn(piexif.GPSIFD.GPSAltitude, g)
        self.assertEqual(self.photos(), sorted(os.listdir(self.dir)))

    def test_no_position_no_tag(self):
        r = self.start(self.config())
        self.send(r, "photo", self.dir)
        path = self.wait_lines(r, "Photo saved to ", 1)[0].split(" to ", 1)[1]
        if piexif is not None:
            self.assertFalse(piexif.load(path)["GPS"])

    def test_low_disk_space_fails_the_photo(self):
        free = [False]
        r = self.start(self.config(disk_ok=lambda d: free[0]))
        self.send(r, "photo", self.dir)
        line = self.wait_lines(r, "Photo failed: ", 1)[0]
        self.assertEqual(line, "Photo failed: free disk space below the minimum")
        free[0] = True
        self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 1)
        self.assertEqual(len(self.photos()), 1)

    def test_photo_frame_is_a_copy_of_the_pool_buffer(self):
        r = self.start(self.config())
        pools = {"tee": [], "photo": []}

        def keep(key):
            def probe(pad, info):
                pools[key].append(info.get_buffer().pool)
                return h.Gst.PadProbeReturn.OK
            return probe

        r.producer.tee.get_static_pad("sink").add_probe(h.Gst.PadProbeType.BUFFER, keep("tee"))
        self.element(r, br.BRANCH_PHOTO, "ph_queue").get_static_pad("sink").add_probe(
            h.Gst.PadProbeType.BUFFER, keep("photo"))
        for _ in range(2):
            self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 2)
        self.assertTrue(pools["tee"] and all(p is not None for p in pools["tee"]))
        self.assertEqual(pools["photo"], [None, None])

    def test_unwritable_directory(self):
        r = self.start(self.config())
        self.send(r, "photo", "/proc/rpanion-photo")
        self.wait_lines(r, "Photo failed: ", 1)
        self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 1)

    def test_branch_error_fails_photo_and_stream_continues(self):
        orig = br.photo_description

        def failing(*a, **kw):
            return orig(*a, **kw).replace("jpegenc name=ph_enc", "identity error-after=1 ! jpegenc name=ph_enc")

        with mock.patch.object(br, "photo_description", failing):
            r = self.start(self.config())
            c = self.client(r)
            self.assertTrue(c.flowing(10))
            self.send(r, "photo", self.dir)
            self.wait_lines(r, "Photo failed: ", 1)
            self.assertTrue(h.wait_for(lambda: br.BRANCH_PHOTO not in r.producer.bins, 3))
        # attached again (without the failing element) by the next request
        self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 1)
        self.assertTrue(c.flowing(20))
        self.assertEqual(r.producer.exit_code, 0)

    def test_stalled_writer_does_not_stall_stream(self):
        r = self.start(self.config())
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        release = threading.Event()
        orig = photo.write_new

        def slow(path, data, finish=None):
            release.wait(10)
            return orig(path, data, finish)

        with mock.patch.object(photo, "write_new", slow):
            for _ in range(6):
                self.send(r, "photo", self.dir)
            self.assertTrue(c.flowing(60, timeout=5))
            release.set()
            self.wait_lines(r, "Photo saved to ", 6)
        self.assertEqual(len(self.photos()), 6)

    def test_photo_timeout(self):
        r = self.start(self.config())
        p = mock.patch.object(r.producer.photos, "take", lambda pts: None)
        p.start()
        self.addCleanup(p.stop)
        with mock.patch.object(control, "PHOTO_TIMEOUT_S", 1.0):
            self.send(r, "photo", self.dir)
            line = self.wait_lines(r, "Photo failed: ", 1, timeout=5)[0]
        self.assertIn("no frame within", line)


@unittest.skipUnless(h.has_elements("avdec_h264"), "avdec_h264 missing")
class EncodedPhotoTest(CommandCase):
    def test_photo_decoded_at_keyframe_and_decoder_detached(self):
        with mock.patch.object(control, "PHOTO_LINGER_MS", 500):
            r = self.start(self.config("--video=rtsp://test/cam", "--format=video/x-h264",
                                       source=encoded_source("H264", key_int=15)))
            self.assertNotIn(br.BRANCH_PHOTO, r.producer.bins)
            c = self.client(r)
            self.assertTrue(c.flowing(10))
            for _ in range(2):
                self.send(r, "photo", self.dir)
            lines = self.wait_lines(r, "Photo saved to ", 2)
            for l in lines:
                self.assertEqual(jpeg_size(l.split(" to ", 1)[1]), (W, H))
            self.assertTrue(h.wait_for(lambda: br.BRANCH_PHOTO not in r.producer.bins, 3))
            self.send(r, "photo", self.dir)
            self.wait_lines(r, "Photo saved to ", 3)
        self.assertTrue(c.flowing(20))
        self.assertEqual(r.producer.exit_code, 0)


class RecordTest(CommandCase):
    def mp4(self, path):
        with open(path, "rb") as fh:
            data = fh.read()
        self.assertIn(b"moov", data)
        self.assertGreater(len(data), 5000)

    def test_start_stop_at_runtime_while_streaming(self):
        r = self.start(self.config())
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        self.send(r, "record stop")
        self.wait_lines(r, "Recording stop failed: not recording", 1)
        self.send(r, "record start", self.dir)
        path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
        self.assertTrue(r.producer.stream_status()["recording"])
        self.send(r, "record start", self.dir)
        self.wait_lines(r, "Recording start failed: already recording", 1)
        self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 1)
        time.sleep(1.5)
        self.send(r, "record stop")
        self.send(r, "record start", self.dir)
        self.wait_lines(r, "Recording start failed: previous recording is being finalized", 1)
        saved = self.wait_lines(r, "Recording saved to ", 1)[0].split(" to ", 1)[1]
        self.assertEqual(saved, path)
        self.assertFalse(r.producer.stream_status()["recording"])
        self.mp4(path)
        self.assertTrue(c.flowing(20))
        self.assertTrue(r.loop.is_running())
        # a second recording to a new file
        self.send(r, "record start", self.dir)
        path2 = self.wait_lines(r, "Recording started to ", 2)[1].split(" to ", 1)[1]
        self.assertNotEqual(path2, path)
        time.sleep(1.0)
        self.send(r, "record stop")
        self.wait_lines(r, "Recording saved to ", 2)
        self.mp4(path2)
        self.assertEqual(r.producer.exit_code, 0)

    def test_transport_off_encoder_runs_only_while_recording(self):
        r = self.start(self.config("--transport=off"))
        enc_in = self.counter(r.producer.encoder)
        time.sleep(0.5)
        self.assertEqual(enc_in.count, 0)
        self.send(r, "record start", self.dir)
        path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
        time.sleep(1.5)
        self.assertGreater(enc_in.count, 20)
        self.send(r, "record stop")
        self.wait_lines(r, "Recording saved to ", 1)
        self.mp4(path)
        n = enc_in.count
        time.sleep(0.5)
        self.assertEqual(enc_in.count, n)
        self.assertTrue(r.loop.is_running())
        self.assertEqual(r.producer.exit_code, 0)

    def test_disk_low_stops_recording(self):
        free = [True]
        with mock.patch.object(control, "DISK_CHECK_S", 1):
            r = self.start(self.config(disk_ok=lambda d: free[0]))
            c = self.client(r)
            self.assertTrue(c.flowing(10))
            self.send(r, "record start", self.dir)
            path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
            time.sleep(1.0)
            free[0] = False
            self.wait_lines(r, "Recording stopped (disk space low)", 1, timeout=6)
        self.assertFalse(r.producer.recording)
        self.mp4(path)
        self.assertTrue(c.flowing(20))
        self.send(r, "record start", self.dir)
        self.wait_lines(r, "Recording start failed: free disk space below the minimum", 1)

    def test_record_on_start_then_stop_command(self):
        r = self.start(self.config("--record=" + self.dir))
        path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
        time.sleep(1.0)
        self.send(r, "record stop")
        self.assertEqual(self.wait_lines(r, "Recording saved to ", 1)[0].split(" to ", 1)[1], path)
        self.mp4(path)

    def test_control_socket_record_op(self):
        r = self.start(self.config("--vision", media_dir=self.dir))
        reply = send_record("start", self.ctl)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(os.path.dirname(reply["path"]), self.dir)
        self.assertTrue(r.producer.stream_status()["recording"])
        self.assertEqual(send_record("start", self.ctl)["ok"], False)
        time.sleep(1.0)
        reply = send_record("stop", self.ctl)
        self.assertTrue(reply["ok"], reply)
        self.assertTrue(h.wait_for(lambda: not r.producer._record_stopping, 5))
        self.mp4(reply["path"])
        self.assertEqual(send_record("stop", self.ctl), {"ok": False, "error": "not recording"})
        # Node sees the recording on stdout; rejected socket commands print nothing
        self.assertEqual(self.wait_lines(r, "Recording ", 2),
                         ["Recording started to " + reply["path"], "Recording saved to " + reply["path"]])
        r.call(lambda: setattr(r.producer, "media_dir", None))
        self.assertEqual(send_record("start", self.ctl), {"ok": False, "error": "no directory"})
        self.assertEqual(len(r.out.lines("Recording ")), 2)

    def test_control_socket_timeout_drops_the_command(self):
        r = self.start(self.config("--vision", media_dir=self.dir))
        release = threading.Event()
        GLib.idle_add(lambda: release.wait(5) and False)
        self.addCleanup(release.set)
        with mock.patch.object(control, "MAIN_LOOP_TIMEOUT", 0.3):
            reply = send_record("start", self.ctl)
        self.assertEqual(reply["ok"], False)
        self.assertIn("did not answer", reply["error"])
        release.set()
        time.sleep(0.5)
        self.assertFalse(r.producer.recording)
        self.assertEqual(os.listdir(self.dir), [])
        self.assertTrue(send_record("start", self.ctl)["ok"])

    def test_stop_with_no_frames_deletes_the_file(self):
        r = self.start(self.config())
        with mock.patch.object(br.KeyframeGate, "accept", lambda gate, buf: False):
            self.send(r, "record start", self.dir)
            path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
            time.sleep(0.5)
            self.send(r, "record stop")
            line = self.wait_lines(r, "Recording stop failed: ", 1)[0]
        self.assertEqual(line, "Recording stop failed: no frames recorded")
        self.assertFalse(os.path.exists(path))
        self.assertEqual(r.out.lines("Recording saved to "), [])


class StreamCommandTest(CommandCase):
    def test_stream_off_and_on_with_a_client_while_recording(self):
        r = self.start(self.config())
        c = self.client(r)
        self.assertTrue(c.flowing(10))
        enc_in = self.counter(r.producer.encoder)
        self.send(r, "stream off")
        self.wait_lines(r, "Stream off", 1)
        self.assertFalse(r.producer.stream_status()["streaming"])
        self.assertTrue(h.wait_for(lambda: '"streaming": false' in r.out.text, 3))
        time.sleep(0.5)
        n = c.count
        time.sleep(1.0)
        self.assertEqual(c.count, n)
        self.assertFalse(r.producer.op_open)
        e = enc_in.count
        time.sleep(0.3)
        self.assertEqual(enc_in.count, e)
        # recording opens valve_op; the client still gets nothing
        self.send(r, "record start", self.dir)
        path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
        time.sleep(1.5)
        self.assertEqual(c.count, n)
        self.send(r, "photo", self.dir)
        self.wait_lines(r, "Photo saved to ", 1)
        self.send(r, "stream on")
        self.wait_lines(r, "Stream on", 1)
        self.assertTrue(c.flowing(20))
        self.assertTrue(r.producer.stream_status()["streaming"])
        self.send(r, "record stop")
        self.wait_lines(r, "Recording saved to ", 1)
        self.mp4(path)
        self.assertTrue(c.flowing(20))
        self.assertEqual(r.producer.exit_code, 0)

    def mp4(self, path):
        with open(path, "rb") as fh:
            self.assertIn(b"moov", fh.read())

    def test_rtp_push_stops(self):
        udp = h.next_port()
        r = self.start(self.config("--transport=RTP", "--udp=127.0.0.1:{0}".format(udp)))
        out = self.counter(self.element(r, br.BRANCH_STREAM_OUT, "st_out_queue"))
        self.assertTrue(h.wait_for(lambda: out.count > 10, 5))
        self.send(r, "stream off")
        self.wait_lines(r, "Stream off", 1)
        time.sleep(0.3)
        n = out.count
        time.sleep(1.0)
        self.assertEqual(out.count, n)
        self.assertFalse(r.producer.op_open)
        self.send(r, "stream on")
        self.assertTrue(h.wait_for(lambda: out.count > n + 10, 5))

    def test_transport_off_reports_no_stream(self):
        r = self.start(self.config("--transport=off"))
        self.assertFalse(r.producer.stream_status()["streaming"])
        self.send(r, "stream on")
        self.wait_lines(r, "Stream on", 1)
        self.assertFalse(r.producer.stream_status()["streaming"])


class ShutdownCommandTest(CommandCase):
    def test_sigterm_during_a_slow_record_stop_waits_for_the_trailer(self):
        r = self.start(self.config())
        self.send(r, "record start", self.dir)
        path = self.wait_lines(r, "Recording started to ", 1)[0].split(" to ", 1)[1]
        time.sleep(1.0)
        release = threading.Event()
        self.addCleanup(release.set)

        def hold(pad, info):
            release.wait(10)
            return h.Gst.PadProbeReturn.OK

        sink = self.element(r, br.BRANCH_RECORD, "rec_sink").get_static_pad("sink")
        sink.add_probe(h.Gst.PadProbeType.BUFFER, hold)
        self.send(r, "record stop")
        time.sleep(0.2)
        t0 = time.monotonic()
        GLib.idle_add(r.producer.shutdown)
        # past the 2.3 s forced quit of a stop started by the signal, within the 3 s stop timeout
        threading.Timer(2.5, release.set).start()
        r.thread.join(6)
        elapsed = time.monotonic() - t0
        self.assertTrue(r.producer.cleanup())
        self.assertIn("Recording saved to " + path, r.out.lines("Recording saved to "))
        self.assertLess(elapsed, control.SHUTDOWN_BUDGET_S)
        with open(path, "rb") as fh:
            self.assertIn(b"moov", fh.read())

    def test_sigterm_writes_photos_already_in_the_writer(self):
        r = self.start(self.config())
        orig = photo.write_new
        entered = threading.Semaphore(0)

        def slow(path, data, finish=None):
            entered.release()
            time.sleep(0.6)
            return orig(path, data, finish)

        with mock.patch.object(photo, "write_new", slow):
            for _ in range(2):
                self.send(r, "photo", self.dir)
            self.assertTrue(entered.acquire(timeout=5))
            self.assertTrue(h.wait_for(lambda: r.producer._photos_writing == 2, 3))
            t0 = time.monotonic()
            GLib.idle_add(r.producer.shutdown)
            r.thread.join(6)
            elapsed = time.monotonic() - t0
        self.assertEqual(len(r.out.lines("Photo saved to ")), 2, r.out.text)
        self.assertLess(elapsed, control.PHOTO_DRAIN_S)
        self.assertEqual(len(self.photos()), 2)
        self.assertEqual(self.photos(), sorted(os.listdir(self.dir)))


@unittest.skipUnless(h.has_elements("x264enc", "videoconvertscale", "rtspsrc"), "GStreamer elements missing")
class StdinTest(CommandCase):
    def test_lines_invalid_commands_and_eof(self):
        r = self.start(self.config())
        rfd, wfd = os.pipe()
        self.addCleanup(os.close, rfd)
        r.call(lambda: r.producer.watch_stdin(rfd))
        os.write(wfd, "bogus\nphoto\nphoto nan nan nan {0}\nrecord stop now\n\n".format(self.dir).encode())
        os.write(wfd, b"x" * 70000 + b"\n")
        os.write(wfd, "record st".encode())
        time.sleep(0.1)
        os.write(wfd, "art {0}\n\xff\xfe\n".format(self.dir).encode("latin-1"))
        self.wait_lines(r, "Photo saved to ", 1)
        self.wait_lines(r, "Recording started to ", 1)
        errors = r.out.lines("Command failed: ")
        self.assertEqual(len(errors), 5, r.out.text)
        self.assertIn("line too long", errors[3])
        os.close(wfd)
        self.assertTrue(h.wait_for(lambda: r.producer.stdin_reader.source_id is None, 3))
        time.sleep(0.5)
        self.assertTrue(r.loop.is_running())
        self.assertTrue(r.producer.recording)
        self.assertEqual(r.producer.exit_code, 0)


if __name__ == "__main__":
    unittest.main()
