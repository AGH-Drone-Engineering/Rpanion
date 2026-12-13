import importlib.util
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    "gs_rtsp", os.path.join(HERE, "..", "rtsp", "gs-rtsp.py"))
gs_rtsp = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gs_rtsp)


class PipelineTest(unittest.TestCase):
    def test_h264(self):
        self.assertEqual(
            gs_rtsp.pipeline({"n": 1, "port": 5601, "codec": "H264"}),
            '( udpsrc address=127.0.0.1 port=5601 caps="application/x-rtp,media=video,clock-rate=90000,'
            'encoding-name=H264" ! rtpjitterbuffer latency=0 ! rtph264depay ! '
            'rtph264pay name=pay0 pt=96 config-interval=1 )')

    def test_h265(self):
        self.assertEqual(
            gs_rtsp.pipeline({"n": 2, "port": 5602, "codec": "H265"}),
            '( udpsrc address=127.0.0.1 port=5602 caps="application/x-rtp,media=video,clock-rate=90000,'
            'encoding-name=H265" ! rtpjitterbuffer latency=0 ! rtph265depay ! '
            'rtph265pay name=pay0 pt=97 config-interval=1 )')


class LoadConfigTest(unittest.TestCase):
    def write(self, data):
        f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        self.addCleanup(os.unlink, f.name)
        json.dump(data, f)
        f.close()
        return f.name

    def test_missing_file(self):
        self.assertEqual(gs_rtsp.load_config("/nonexistent/rtsp.json"), [])

    def test_skips_unsupported_codec(self):
        path = self.write([
            {"n": 1, "port": 5601, "codec": "VP8"},
            {"n": 2, "port": 5602, "codec": "H265"},
        ])
        self.assertEqual(gs_rtsp.load_config(path),
                         [{"n": 2, "port": 5602, "codec": "H265"}])


if __name__ == "__main__":
    unittest.main()
