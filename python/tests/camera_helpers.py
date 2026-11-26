"""Shared helpers for the camera producer tests."""
import importlib.util
import os
import sys
import tempfile
import threading
import time
import uuid

PYTHON_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(PYTHON_DIR)
VIDEO_SERVER = os.path.join(PYTHON_DIR, "video-server.py")
VISION_SRC = os.path.join(REPO, "packages", "rpanion-vision", "src")

if PYTHON_DIR not in sys.path:
    sys.path.insert(0, PYTHON_DIR)
sys.path.insert(0, VISION_SRC)

try:
    import gi
    gi.require_version("Gst", "1.0")
    gi.require_version("GstRtspServer", "1.0")
    from gi.repository import GLib, Gst
    Gst.init(None)
    HAVE_GST = True
except (ImportError, ValueError):
    HAVE_GST = False
    GLib = Gst = None


def has_elements(*names):
    return HAVE_GST and all(Gst.ElementFactory.find(n) for n in names)


_vs = None


def video_server():
    """python/video-server.py as a module."""
    global _vs
    if _vs is None:
        spec = importlib.util.spec_from_file_location("video_server", VIDEO_SERVER)
        _vs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_vs)
    return _vs


def parse_args(*argv):
    return video_server().buildArgParser().parse_args(list(argv))


_port = [18554 + (os.getpid() % 200) * 10]


def next_port():
    _port[0] += 1
    return _port[0]


def shm_paths():
    base = "/dev/shm" if os.path.isdir("/dev/shm") else tempfile.gettempdir()
    tag = "rpanion-test-{0}-{1}".format(os.getpid(), uuid.uuid4().hex[:8])
    return os.path.join(base, tag), os.path.join(base, tag + ".ctl")


def wait_for(pred, timeout=5.0, step=0.02):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(step)
    return pred()


class Out:
    """Thread-safe stdout replacement collecting lines."""

    def __init__(self):
        self._buf = ""
        self._lock = threading.Lock()

    def write(self, s):
        with self._lock:
            self._buf += s

    def flush(self):
        pass

    @property
    def text(self):
        with self._lock:
            return self._buf

    def lines(self, prefix=""):
        return [l for l in self.text.splitlines() if l.startswith(prefix)]


class Running:
    """Producer with its GLib loop in a background thread and an optional RTSP relay."""

    def __init__(self, cfg, rtsp_port=None, device="testsrc"):
        from pipeline.control import Producer
        vs = video_server()
        self.loop = GLib.MainLoop()
        self.out = Out()
        self.producer = Producer(cfg, self.loop, out=self.out)
        self.server = None
        self.port = rtsp_port
        self.mount = vs.getMountName(device)
        self.ok = self.producer.start()
        if not self.ok:
            return
        if rtsp_port:
            self.server = vs.GstServer(self.loop, rtsp_port)
            if not self.server.sourceID:
                raise RuntimeError("cannot bind RTSP port {0}".format(rtsp_port))
            self.server.addFactory(device, vs.RelayFactory(cfg.stream.codec, vs.relayPort(rtsp_port)))
            self.producer.set_rtsp_server(self.server.server)
        self.thread = threading.Thread(target=self.loop.run, daemon=True)
        self.thread.start()
        wait_for(self.loop.is_running, 2)

    @property
    def url(self):
        return "rtsp://127.0.0.1:{0}/{1}".format(self.port, self.mount)

    def call(self, fn, timeout=5.0):
        """Run fn on the producer's loop and return its result."""
        return self.producer._on_main(fn, timeout)

    def stop(self):
        if self.ok and self.loop.is_running():
            GLib.idle_add(self.loop.quit)
            self.thread.join(5)
        stopped = self.producer.cleanup()
        if self.server is not None and self.server.sourceID:
            GLib.source_remove(self.server.sourceID)
        return stopped


class BufferCounter:
    """Counts buffers on a pad (probe); keeps their PTS when keep_pts."""

    def __init__(self, pad, keep_pts=False, flags=False, running=False):
        self.count = 0
        self.pts = []
        self.keyframes = []
        self._keep = keep_pts
        self._flags = flags
        self._running = running
        self.probe_id = pad.add_probe(Gst.PadProbeType.BUFFER, self._probe)
        self.pad = pad

    def _probe(self, pad, info):
        buf = info.get_buffer()
        self.count += 1
        if self._keep:
            pts = buf.pts
            if self._running:
                seg = pad.get_sticky_event(Gst.EventType.SEGMENT, 0).parse_segment()
                pts = seg.to_running_time(Gst.Format.TIME, pts)
            self.pts.append(pts)
            if self._flags and not buf.has_flags(Gst.BufferFlags.DELTA_UNIT):
                self.keyframes.append(pts)
        return Gst.PadProbeReturn.OK

    def remove(self):
        self.pad.remove_probe(self.probe_id)


class RtspClient:
    """RTSP client pipeline counting depayloaded frames."""

    def __init__(self, url, codec="H264"):
        depay = "rtph265depay" if codec == "H265" else "rtph264depay"
        self.pipe = Gst.parse_launch(
            "rtspsrc location={0} latency=0 ! {1} ! fakesink name=c sync=false async=false".format(url, depay))
        self.counter = BufferCounter(self.pipe.get_by_name("c").get_static_pad("sink"))
        self.pipe.set_state(Gst.State.PLAYING)

    @property
    def count(self):
        return self.counter.count

    def flowing(self, frames=5, timeout=10.0):
        start = self.count
        return wait_for(lambda: self.count >= start + frames, timeout)

    def close(self):
        self.pipe.set_state(Gst.State.NULL)
