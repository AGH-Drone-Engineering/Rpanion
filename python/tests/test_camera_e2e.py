"""python/video-server.py as a process: status lines, readers, RTSP, signals and /dev/shm cleanup."""
import glob
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

try:
    from . import camera_helpers as h
except ImportError:
    import camera_helpers as h

if h.HAVE_GST:
    from rpanion_vision import VisionReader, query_status

SMOKE_SECONDS = int(os.environ.get("RPANION_SMOKE_SECONDS", "120"))


class Producer:
    def __init__(self, *argv):
        self.proc = subprocess.Popen([sys.executable, "-u", h.VIDEO_SERVER] + list(argv), stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True)
        self.lines = []
        self.errors = []
        self._lock = threading.Lock()
        threading.Thread(target=self._read, args=(self.proc.stdout, self.lines), daemon=True).start()
        threading.Thread(target=self._read, args=(self.proc.stderr, self.errors), daemon=True).start()

    def _read(self, stream, out):
        for line in stream:
            with self._lock:
                out.append(line.rstrip("\n"))

    def status(self, kind):
        with self._lock:
            lines = [l for l in self.lines if l.startswith(kind + " ")]
        return json.loads(lines[-1].split(" ", 1)[1]) if lines else None

    def text(self):
        with self._lock:
            return "\n".join(self.lines)

    def rss_kb(self):
        with open("/proc/{0}/status".format(self.proc.pid)) as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])

    def stop(self, sig=signal.SIGTERM, timeout=6):
        if self.proc.poll() is None:
            self.proc.send_signal(sig)
        try:
            return self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            return None
        finally:
            time.sleep(0.1)
            self.proc.stdout.close()
            self.proc.stderr.close()


@unittest.skipUnless(h.has_elements("x264enc", "videoconvertscale", "rtspsrc"), "GStreamer elements missing")
class EndToEndTest(unittest.TestCase):
    def setUp(self):
        self.port = h.next_port()
        self.ring, self.ctl = h.shm_paths()
        self.addCleanup(self._remove_files)

    def _remove_files(self):
        for p in glob.glob(self.ring + "*") + glob.glob(os.path.join(os.path.dirname(self.ring),
                                                                         "." + os.path.basename(self.ring) + "*")):
            os.unlink(p)

    def our_files(self):
        d, base = os.path.dirname(self.ring), os.path.basename(self.ring)
        return sorted(f for f in os.listdir(d) if base in f)

    def producer(self, *extra, vision=True):
        argv = ["--video=testsrc", "--width=320", "--height=240", "--fps=30", "--bitrate=500",
                "--rtsp-port={0}".format(self.port)]
        if vision:
            argv += ["--vision", "--vision-path=" + self.ring, "--vision-ctl-path=" + self.ctl]
        p = Producer(*(argv + list(extra)))
        self.addCleanup(p.stop, signal.SIGKILL, 2)
        return p

    def client(self):
        c = h.RtspClient("rtsp://127.0.0.1:{0}/testsrc".format(self.port))
        self.addCleanup(c.close)
        return c

    def test_status_reader_rtsp_and_sigterm(self):
        p = self.producer()
        self.assertTrue(h.wait_for(lambda: p.status("VISION") is not None, 10), p.errors)
        self.assertEqual(p.status("VISION")["readers"], 0)
        self.assertFalse(p.status("VISION")["active"])
        self.assertEqual(p.status("STREAM"), {"clients": 0, "encoder": "x264enc", "fallback": False,
                                              "recording": False})
        self.assertEqual(self.our_files(), sorted([os.path.basename(self.ring), os.path.basename(self.ctl)]))

        rd = VisionReader(self.ring, self.ctl)
        self.addCleanup(rd.close)
        f = rd.read(timeout=5)
        self.assertIsNotNone(f)
        self.assertEqual(rd.info["source"], {"kind": "testsrc", "device": "testsrc", "name": None})
        self.assertTrue(h.wait_for(lambda: p.status("VISION")["readers"] == 1 and p.status("VISION")["active"], 4))
        self.assertTrue(h.wait_for(lambda: abs(p.status("VISION")["fps"] - 15) <= 2, 4), p.status("VISION"))
        self.assertEqual(query_status(self.ctl)["readers"], 1)

        c = self.client()
        self.assertTrue(c.flowing(10))
        self.assertTrue(h.wait_for(lambda: p.status("STREAM")["clients"] == 1, 4))
        c.close()
        rd.close()
        self.assertEqual(p.stop(), 0)
        self.assertEqual(self.our_files(), [])

    def test_kill9_and_restart_leave_only_current_files(self):
        p = self.producer()
        rd = VisionReader(self.ring, self.ctl)
        self.addCleanup(rd.close)
        self.assertIsNotNone(rd.read(timeout=5))
        gen = rd.generation
        p.stop(signal.SIGKILL)
        self.assertEqual(self.our_files(), sorted([os.path.basename(self.ring), os.path.basename(self.ctl)]))
        p2 = self.producer()
        self.assertTrue(h.wait_for(lambda: p2.status("VISION") is not None, 10))
        f = None
        end = time.monotonic() + 10
        while f is None and time.monotonic() < end:
            f = rd.read(timeout=1)
        self.assertIsNotNone(f)
        self.assertNotEqual(rd.generation, gen)
        self.assertEqual(self.our_files(), sorted([os.path.basename(self.ring), os.path.basename(self.ctl)]))
        rd.close()
        self.assertEqual(p2.stop(), 0)
        self.assertEqual(self.our_files(), [])

    def test_recording_finalized_on_sigterm(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        p = self.producer("--record=" + d, vision=False)
        self.assertTrue(h.wait_for(lambda: "Recording started to" in p.text(), 10), p.errors)
        self.assertTrue(h.wait_for(lambda: (p.status("STREAM") or {}).get("recording"), 4))
        time.sleep(2)
        self.assertEqual(p.stop(), 0)
        self.assertIn("Recording stopped (shutdown)", p.text())
        files = glob.glob(os.path.join(d, "RPN*.mp4"))
        self.assertEqual(len(files), 1)
        with open(files[0], "rb") as fh:
            self.assertIn(b"moov", fh.read())
        self.assertIsNone(p.status("VISION"))

    def test_bad_source_exits_before_output(self):
        p = self.producer("--video=/dev/video-missing", vision=False)
        code = p.proc.wait(10)
        self.assertNotEqual(code, 0)
        time.sleep(0.2)
        self.assertEqual(p.text(), "")

    def test_rtsp_port_in_use(self):
        p = self.producer(vision=False)
        self.assertTrue(h.wait_for(lambda: p.status("STREAM") is not None, 10))
        p2 = Producer("--video=testsrc", "--width=320", "--height=240", "--fps=30",
                      "--rtsp-port={0}".format(self.port))
        self.addCleanup(p2.stop, signal.SIGKILL, 2)
        self.assertEqual(p2.proc.wait(10), 1)
        self.assertTrue(any("Cannot open RTSP port" in l for l in p2.errors))

    def test_long_run_smoke(self):
        """Readers and RTSP clients come and go; RSS stays flat; kill -9 leaves only current files."""
        p = self.producer()
        self.assertTrue(h.wait_for(lambda: p.status("VISION") is not None, 10))
        start = time.monotonic()
        samples = []
        frames = 0
        cycle = 0
        while time.monotonic() - start < SMOKE_SECONDS:
            cycle += 1
            rd = VisionReader(self.ring, self.ctl)
            client = h.RtspClient("rtsp://127.0.0.1:{0}/testsrc".format(self.port)) if cycle % 2 else None
            t_end = time.monotonic() + 3
            while time.monotonic() < t_end:
                if rd.read(timeout=1) is not None:
                    frames += 1
            if client is not None:
                self.assertGreater(client.count, 0)
                client.close()
            rd.close()
            time.sleep(1)
            samples.append((time.monotonic() - start, p.rss_kb()))
        self.assertIsNone(p.proc.poll())
        self.assertGreater(frames, cycle * 20)
        warm = [kb for t, kb in samples if t >= min(30, SMOKE_SECONDS / 3)]
        self.assertLess(warm[-1] - warm[0], 8 * 1024, samples)
        p.stop(signal.SIGKILL)
        p2 = self.producer()
        self.assertTrue(h.wait_for(lambda: p2.status("VISION") is not None, 10))
        self.assertEqual(self.our_files(), sorted([os.path.basename(self.ring), os.path.basename(self.ctl)]))
        self.assertEqual(p2.stop(), 0)
        self.assertEqual(self.our_files(), [])
        self.rss_samples = samples


if __name__ == "__main__":
    unittest.main()
