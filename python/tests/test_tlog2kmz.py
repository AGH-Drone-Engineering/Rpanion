import os
import sys
import tempfile
import subprocess
import unittest
import zipfile
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import tlog2kmz


class ConvertTlogFilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = os.path.join(self.tmp.name, 'telemetry')
        self.kmzdir = os.path.join(self.tmp.name, 'kmz')
        os.makedirs(self.folder)
        os.makedirs(self.kmzdir)

    def tearDown(self):
        self.tmp.cleanup()

    def touch(self, directory, name):
        path = os.path.join(directory, name)
        open(path, 'w').close()
        return path

    def convert(self, ctimes):
        converted = []

        def fake_convert(m, kmzdir):
            converted.append(os.path.basename(m))

        with mock.patch('tlog2kmz.convert_tlog', fake_convert), \
                mock.patch('os.path.getctime', lambda p: ctimes[os.path.basename(p)]):
            tlog2kmz.convert_tlog_files(self.folder, self.kmzdir)
        return converted

    def test_suffixed_name_is_not_confused_with_base_name(self):
        for name in ('a.tlog', 'a-2.tlog', 'b.tlog'):
            self.touch(self.folder, name)
        self.touch(self.kmzdir, 'a-2.tlog.kmz')
        converted = self.convert({'a.tlog': 1, 'a-2.tlog': 2, 'b.tlog': 3})
        self.assertEqual(converted, ['a.tlog'])

    def test_latest_file_is_skipped_by_exact_name(self):
        self.touch(self.folder, 'a.tlog')
        self.touch(self.folder, 'a-2.tlog')
        converted = self.convert({'a.tlog': 1, 'a-2.tlog': 2})
        self.assertEqual(converted, ['a.tlog'])



class ConvertOutputTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = os.path.join(self.tmp.name, 'tele metry $(touch x); a')
        self.kmzdir = os.path.join(self.tmp.name, 'k m z')
        os.makedirs(self.folder)
        for name, ctime in (('old flight.tlog', 1), ('new.tlog', 2)):
            path = os.path.join(self.folder, name)
            open(path, 'w').close()
            os.utime(path, (ctime, ctime))
        self.old = os.path.join(self.folder, 'old flight.tlog')
        self.commands = []

    def tearDown(self):
        self.tmp.cleanup()

    def fake_run(self, fail_step=None):
        def run(cmd, *args, **kwargs):
            self.assertIsInstance(cmd, list)
            self.commands.append(cmd)
            if fail_step and fail_step in cmd[0] + cmd[-1]:
                raise subprocess.CalledProcessError(2, cmd)
            if cmd[0] == 'gpsbabel':
                self.assertEqual(cmd[cmd.index('-f') + 1], self.old + '.gpx')
                with open(cmd[cmd.index('-F') + 1], 'w') as f:
                    f.write('<kml/>')
            else:
                open(cmd[-1] + '.gpx', 'w').close()
        return run

    def convert(self, fail_step=None):
        with mock.patch('tlog2kmz.run_cmd', self.fake_run(fail_step)), \
                mock.patch('tlog2kmz.mavtogpx_filepath', return_value='mavtogpx.py'), \
                mock.patch('os.path.getctime', os.path.getmtime):
            return tlog2kmz.convert_tlog_files(self.folder, self.kmzdir)

    def test_paths_are_single_arguments(self):
        self.assertTrue(self.convert())
        self.assertEqual(self.commands[0][1:], ['mavtogpx.py', self.old])
        self.assertEqual(self.commands[1][-1], self.old + '.kml')

    def test_kmz_stores_kml_by_file_name(self):
        self.assertTrue(self.convert())
        self.assertEqual(os.listdir(self.kmzdir), ['old flight.tlog.kmz'])
        with zipfile.ZipFile(os.path.join(self.kmzdir, 'old flight.tlog.kmz')) as z:
            self.assertEqual(z.namelist(), ['old flight.tlog.kml'])
            self.assertEqual(z.read('old flight.tlog.kml'), b'<kml/>')
        self.assertEqual(sorted(os.listdir(self.folder)), ['new.tlog', 'old flight.tlog'])

    def test_failed_step_returns_false_and_cleans_up(self):
        with mock.patch('sys.stderr') as stderr:
            self.assertFalse(self.convert(fail_step='gpsbabel'))
        self.assertEqual(os.listdir(self.kmzdir), [])
        self.assertEqual(sorted(os.listdir(self.folder)), ['new.tlog', 'old flight.tlog'])
        written = ''.join(c.args[0] for c in stderr.write.call_args_list)
        self.assertIn('old flight.tlog: gpsbabel exit code 2', written)
        self.assertNotIn(self.folder, written)

    def test_main_exits_non_zero_on_failure(self):
        with mock.patch('tlog2kmz.convert_tlog_files', return_value=False), \
                mock.patch('sys.argv', ['tlog2kmz.py', self.folder, self.kmzdir]):
            with self.assertRaises(SystemExit) as cm:
                tlog2kmz.main()
        self.assertEqual(cm.exception.code, 1)


if __name__ == '__main__':
    unittest.main()
