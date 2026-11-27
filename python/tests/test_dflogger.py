import os
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

try:
    from pymavlink import mavutil
    import dflogger
except ImportError:
    dflogger = None

ARMED = 128


class FakeHeartbeat:
    def __init__(self, base_mode, payload=b'hb'):
        self.base_mode = base_mode
        self.payload = payload

    def get_msgbuf(self):
        return self.payload


class FakeMaster:
    def probably_vehicle_heartbeat(self, msg):
        return True


@unittest.skipIf(dflogger is None, 'pymavlink not installed')
class DFLoggerTlogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tlogdir = os.path.join(self.tmp.name, 'telemetry')
        self.bindir = os.path.join(self.tmp.name, 'bin')
        self.logger = dflogger.DataFlashLogger(
            'udp:127.0.0.1:0', tlogdir=self.tlogdir, bindir=self.bindir)
        self.logger.master = FakeMaster()
        self.logger.rotate_on_disarm = True

    def tearDown(self):
        if self.logger.tlogfile is not None:
            self.logger.tlogfile.close()
        self.tmp.cleanup()

    def test_directories_created(self):
        self.assertTrue(os.path.isdir(self.tlogdir))
        self.assertTrue(os.path.isdir(self.bindir))

    def test_logdir_fallback(self):
        d = os.path.join(self.tmp.name, 'both')
        lg = dflogger.DataFlashLogger('udp:127.0.0.1:0', logdir=d)
        self.assertEqual(lg.tlogdir, d)
        self.assertEqual(lg.bindir, d)

    def test_rotates_on_disarm_only(self):
        lg = self.logger
        lg.open_tlog()
        first = lg.tlogfile.name
        # Distinct timestamp for the next file name
        with mock.patch('dflogger.datetime') as dt:
            dt.now.return_value.strftime.return_value = '2000-01-01_00-00-00'
            lg.handle_tlog_heartbeat(FakeHeartbeat(0))
            self.assertEqual(lg.tlogfile.name, first)
            lg.handle_tlog_heartbeat(FakeHeartbeat(ARMED))
            self.assertEqual(lg.tlogfile.name, first)
            lg.handle_tlog_heartbeat(FakeHeartbeat(ARMED | 1))
            self.assertEqual(lg.tlogfile.name, first)
            lg.handle_tlog_heartbeat(FakeHeartbeat(1))
        self.assertNotEqual(lg.tlogfile.name, first)
        self.assertTrue(lg.tlogfile.name.endswith('2000-01-01_00-00-00.tlog'))
        self.assertEqual(os.path.dirname(lg.tlogfile.name), self.tlogdir)

    def test_no_rotation_without_rotate_on_disarm(self):
        lg = self.logger
        lg.rotate_on_disarm = False
        lg.open_tlog()
        first = lg.tlogfile.name
        lg.handle_tlog_heartbeat(FakeHeartbeat(ARMED))
        lg.handle_tlog_heartbeat(FakeHeartbeat(0))
        self.assertEqual(lg.tlogfile.name, first)

    def test_disarm_heartbeat_written_before_rotation(self):
        lg = self.logger
        lg.open_tlog()
        first = lg.tlogfile.name
        lg.handle_tlog_heartbeat(FakeHeartbeat(ARMED, b'armed'))
        with mock.patch('dflogger.datetime') as dt:
            dt.now.return_value.strftime.return_value = '2000-01-01_00-00-00'
            lg.handle_tlog_heartbeat(FakeHeartbeat(0, b'disarm'))
        self.assertNotEqual(lg.tlogfile.name, first)
        with open(first, 'rb') as f:
            data = f.read()
        self.assertTrue(data.endswith(b'disarm'))
        self.assertEqual(os.path.getsize(lg.tlogfile.name), 0)

    def test_same_second_name_not_reused(self):
        lg = self.logger
        lg.open_tlog()
        first = lg.tlogfile.name
        lg.open_tlog()
        self.assertNotEqual(lg.tlogfile.name, first)
        self.assertTrue(os.path.exists(first))

    def test_non_autopilot_heartbeat_ignored(self):
        lg = self.logger
        lg.master.probably_vehicle_heartbeat = lambda m: False
        lg.open_tlog()
        first = lg.tlogfile.name
        lg.tlog_armed = True
        lg.handle_tlog_heartbeat(FakeHeartbeat(0))
        self.assertEqual(lg.tlogfile.name, first)

    def test_fsync_only_when_dirty(self):
        lg = self.logger
        lg.open_tlog()
        with mock.patch('os.fsync') as fs:
            lg.last_sync_time = time.time() - 6
            lg.sync_files()
            fs.assert_not_called()
            lg.tlog_dirty = True
            lg.last_sync_time = time.time() - 6
            lg.sync_files()
            self.assertEqual(fs.call_count, 1)
            self.assertFalse(lg.tlog_dirty)
            lg.tlog_dirty = True
            lg.sync_files()
            fs.assert_called_once()

    def test_fsync_on_rotation(self):
        lg = self.logger
        lg.open_tlog()
        with mock.patch('os.fsync') as fs:
            lg.tlog_armed = True
            lg.handle_tlog_heartbeat(FakeHeartbeat(0))
            self.assertEqual(fs.call_count, 1)



class FakeMsg:
    def __init__(self, mtype, payload=b'msg', base_mode=0):
        self.mtype = mtype
        self.payload = payload
        self.base_mode = base_mode

    def get_type(self):
        return self.mtype

    def get_msgbuf(self):
        return self.payload


class RunMaster(FakeMaster):
    """Returns the queued messages, then stops the logger"""

    def __init__(self, logger, msgs):
        self.logger = logger
        self.msgs = list(msgs)
        self.mav = mock.Mock()
        self.mav.srcSystem = 255
        self.mav.srcComponent = 0

    def recv_match(self, **kwargs):
        if self.msgs:
            return self.msgs.pop(0)
        self.logger.idle_task()
        self.logger.running = False
        return None

    def motors_armed(self):
        return False

    def close(self):
        pass


@unittest.skipIf(dflogger is None, 'pymavlink not installed')
class DFLoggerModesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tlogdir = os.path.join(self.tmp.name, 'telemetry')
        self.bindir = os.path.join(self.tmp.name, 'bin')

    def tearDown(self):
        self.tmp.cleanup()

    def run_logger(self, lg, msgs):
        master = RunMaster(lg, msgs)

        def connect():
            lg.master = master
            return True
        lg.connect = connect
        with mock.patch('time.sleep'):
            self.assertTrue(lg.run())
        return master

    def test_requires_a_directory(self):
        with self.assertRaises(ValueError):
            dflogger.DataFlashLogger('udp:127.0.0.1:0')

    def test_tlog_only(self):
        lg = dflogger.DataFlashLogger('udp:127.0.0.1:0', tlogdir=self.tlogdir)
        self.assertIsNone(lg.bindir)
        block = FakeMsg('REMOTE_LOG_DATA_BLOCK')
        block.target_system = 255
        block.target_component = 0
        block.seqno = 0
        block.data = b'x' * 200
        block.get_srcSystem = lambda: 1
        block.get_srcComponent = lambda: 1
        master = self.run_logger(lg, [FakeMsg('ATTITUDE', b'att'), block])
        master.mav.remote_log_block_status_send.assert_not_called()
        self.assertEqual(len(os.listdir(self.tlogdir)), 1)
        self.assertFalse(os.path.exists(self.bindir))
        self.assertIsNone(lg.logfile)

    def test_bin_only(self):
        lg = dflogger.DataFlashLogger('udp:127.0.0.1:0', bindir=self.bindir)
        self.assertIsNone(lg.tlogdir)
        lg.rotate_on_disarm = True
        master = self.run_logger(lg, [FakeMsg('HEARTBEAT', b'hb', ARMED), FakeMsg('HEARTBEAT', b'hb', 0)])
        self.assertTrue(master.mav.remote_log_block_status_send.called)
        self.assertIsNone(lg.tlogfile)
        self.assertFalse(os.path.exists(self.tlogdir))
        self.assertTrue(os.path.isdir(self.bindir))

    def test_tlog_stdout_line(self):
        lg = dflogger.DataFlashLogger('udp:127.0.0.1:0', tlogdir=self.tlogdir)
        with mock.patch('builtins.print') as p:
            self.run_logger(lg, [])
        lines = [c.args[0] for c in p.call_args_list if c.args]
        self.assertTrue(any(line.startswith('TLOG: ' + self.tlogdir) for line in lines))
        self.assertFalse(any(line.startswith('BIN') for line in lines))

    def test_cli_accepts_one_directory(self):
        for args, tlog, binlog in ((['--tlogdir', 't'], 't', None),
                                   (['--bindir', 'b'], None, 'b'),
                                   (['--logdir', 'l'], 'l', 'l')):
            with mock.patch.object(sys, 'argv', ['dflogger.py', '--connection', 'udp:x:1'] + args), \
                    mock.patch('dflogger.DataFlashLogger') as cls, \
                    mock.patch('signal.signal'), \
                    mock.patch.object(sys.stdout, 'reconfigure', create=True):
                cls.return_value.run.return_value = True
                with self.assertRaises(SystemExit) as cm:
                    dflogger.main()
                self.assertEqual(cm.exception.code, 0)
                kw = cls.call_args.kwargs
                self.assertEqual(kw['tlogdir'] or kw['logdir'], tlog)
                self.assertEqual(kw['bindir'] or kw['logdir'], binlog)

    def test_cli_requires_a_directory(self):
        with mock.patch.object(sys, 'argv', ['dflogger.py', '--connection', 'udp:x:1']), \
                mock.patch('sys.stderr'):
            with self.assertRaises(SystemExit) as cm:
                dflogger.main()
            self.assertEqual(cm.exception.code, 2)

if __name__ == '__main__':
    unittest.main()
