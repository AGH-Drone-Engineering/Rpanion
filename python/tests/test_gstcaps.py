import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    import gstcaps
except ImportError:
    gstcaps = None


def finder(*names):
    return lambda name: name in names


@unittest.skipIf(gstcaps is None, 'GStreamer bindings not installed')
class DetectEncodersTest(unittest.TestCase):
    def test_software_only(self):
        enc = gstcaps.detect_encoders(finder('x264enc', 'x265enc'))
        self.assertEqual(enc, {'H264': 'software', 'H265': 'software'})

    def test_raspberry_pi_hardware_h264(self):
        enc = gstcaps.detect_encoders(finder('v4l2h264enc', 'x264enc', 'x265enc'))
        self.assertEqual(enc, {'H264': 'hardware', 'H265': 'software'})

    def test_jetson_hardware_both(self):
        enc = gstcaps.detect_encoders(finder('nvv4l2h264enc', 'nvv4l2h265enc', 'x264enc'))
        self.assertEqual(enc, {'H264': 'hardware', 'H265': 'hardware'})

    def test_missing_encoder(self):
        enc = gstcaps.detect_encoders(finder('x264enc'))
        self.assertEqual(enc, {'H264': 'software', 'H265': None})


if __name__ == '__main__':
    unittest.main()
