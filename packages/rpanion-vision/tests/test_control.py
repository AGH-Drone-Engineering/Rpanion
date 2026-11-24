import os
import socket
import sys
import threading
import time
import unittest
from unittest import mock

from rpanion_vision import (PROTO_MINOR, PROTO_VERSION, CtlClient, CtlServer, PixelFormat, RingWriter,
                            VisionReader, query_status, request, send_record)

from rpanion_vision.control import MAX_MSG

from .helpers import TempDirCase, kill, spawn, video_gid, wait_for


class CtlServerCase(TempDirCase):
    def setUp(self):
        super().setUp()
        self.counts = []
        self.records = []
        self.server = self.make_server()

    def make_server(self, **kw):
        kw.setdefault("info", {"buffer": {"width": 64}})
        kw.setdefault("on_count", self.counts.append)
        kw.setdefault("status_fn", lambda: {"active": True, "fps": 15.0})
        kw.setdefault("on_record", self._on_record)
        s = CtlServer(self.ctl, **kw)
        s.start()
        self.addCleanup(s.stop)
        return s

    def _on_record(self, action):
        if action == "stop" and not self.records:
            raise RuntimeError("not recording")
        self.records.append(action)
        return {"path": "/tmp/x.mkv"} if action == "start" else None

    def client(self):
        c = CtlClient(self.ctl)
        self.addCleanup(c.close)
        return c


class RegisterRaceTest(CtlServerCase):
    def test_notifications_never_precede_register_reply(self):
        stop = threading.Event()

        def spam():
            while not stop.is_set():
                self.server.notify()
        t = threading.Thread(target=spam, daemon=True)
        old = sys.getswitchinterval()
        sys.setswitchinterval(1e-6)
        t.start()
        try:
            for _ in range(500):
                c = CtlClient(self.ctl)
                c.register(2.0)
                c.close()
                # the first packet on the wire is the reply, whatever the client does with it
                s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                s.settimeout(2.0)
                s.connect(self.ctl)
                s.send(b'{"op": "register"}')
                self.assertEqual(s.recv(MAX_MSG)[:1], b"{")
                s.close()
        finally:
            stop.set()
            t.join(2)
            sys.setswitchinterval(old)

    def test_register_skips_notifications_before_reply(self):
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        srv.bind(self.ctl + ".fake")
        srv.listen(1)
        self.addCleanup(srv.close)

        def answer():
            conn, _ = srv.accept()
            conn.recv(MAX_MSG)
            conn.send(b"F")
            conn.send(b"F")
            conn.send(b'{"ok": true, "proto": [%d, 0], "info": {"a": 1}}' % PROTO_VERSION)
            conn.recv(MAX_MSG)
            conn.close()
        th = threading.Thread(target=answer, daemon=True)
        th.start()
        c = self.client()
        c.path = self.ctl + ".fake"
        self.assertEqual(c.register(2.0)["info"], {"a": 1})
        c.close()
        th.join(2)


class FirstMessageTimeoutTest(CtlServerCase):
    def test_silent_connection_is_closed(self):
        self.server.stop()
        self.server = self.make_server(first_message_timeout=0.2)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(s.close)
        s.connect(self.ctl)
        s.settimeout(3.0)
        t0 = time.monotonic()
        self.assertEqual(s.recv(MAX_MSG), b"")
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertEqual(self.server.count, 0)

    def test_registered_reader_is_not_timed_out(self):
        self.server.stop()
        self.server = self.make_server(first_message_timeout=0.2)
        c = self.client()
        c.register()
        time.sleep(0.6)
        self.assertEqual(self.server.count, 1)
        self.server.notify()
        self.assertTrue(c.wait(1.0))
        self.assertEqual(c.drain(), 1)


class RegisterTest(CtlServerCase):
    def test_connect_close_counts(self):
        c1, c2 = self.client(), self.client()
        reply = c1.register()
        self.assertEqual(reply["info"], {"buffer": {"width": 64}})
        self.assertEqual(reply["proto"], [PROTO_VERSION, PROTO_MINOR])
        self.assertTrue(wait_for(lambda: self.server.count == 1))
        c2.register()
        self.assertTrue(wait_for(lambda: self.server.count == 2))
        c1.close()
        self.assertTrue(wait_for(lambda: self.server.count == 1))
        c2.close()
        self.assertTrue(wait_for(lambda: self.counts == [1, 2, 1, 0]))

    def test_info_callable_and_set_info(self):
        self.server.set_info(lambda: {"n": 1})
        self.assertEqual(self.client().register()["info"], {"n": 1})
        self.server.set_info({"n": 2})
        self.assertEqual(self.client().register()["info"], {"n": 2})

    def test_failing_info_is_not_counted(self):
        def boom():
            raise ValueError("no camera")
        self.server.set_info(boom)
        with self.assertLogs("rpanion_vision.control", "ERROR"), \
                self.assertRaisesRegex(RuntimeError, "no camera"):
            self.client().register()
        time.sleep(0.1)
        self.assertEqual((self.server.count, self.counts), (0, []))

    def test_kill_9_reader_drops_listener(self):
        p, line = spawn("reader", self.path, self.ctl)
        self.addCleanup(kill, p)
        self.assertEqual(line, "registered")
        self.assertTrue(wait_for(lambda: self.server.count == 1))
        p.kill()
        p.wait()
        self.assertTrue(wait_for(lambda: self.counts == [1, 0]))

    def test_socket_mode_0660_and_group_video(self):
        st = os.stat(self.ctl)
        self.assertEqual(st.st_mode & 0o777, 0o660)
        gid = video_gid()
        if gid is not None:
            self.assertEqual(st.st_gid, gid)
        self.assertEqual(sorted(os.listdir(self.dir)), ["ctl"])  # no temp socket left

    def test_stop_removes_only_own_socket(self):
        other = os.path.join(self.dir, "ctl2")
        s = CtlServer(other)
        s.start()
        self.assertTrue(os.path.exists(other))
        s.stop()
        self.assertFalse(os.path.exists(other))
        # a newer server took over the path: stopping the old one leaves it
        s_old = CtlServer(other)
        s_old.start()
        s_new = CtlServer(other)
        s_new.start()
        s_old.stop()
        self.assertTrue(os.path.exists(other))
        self.assertEqual(query_status(other)["readers"], 0)
        s_new.stop()


class OneShotTest(CtlServerCase):
    def test_status_is_not_counted(self):
        c = self.client()
        c.register()
        st = query_status(self.ctl)
        self.assertEqual(st, {"active": True, "fps": 15.0, "readers": 1})
        self.assertTrue(wait_for(lambda: self.counts == [1]))
        time.sleep(0.05)
        self.assertEqual(self.counts, [1])

    def test_status_fn_values_win(self):
        self.server._status_fn = lambda: {"readers": 7}
        self.assertEqual(query_status(self.ctl)["readers"], 7)

    def test_record(self):
        self.assertEqual(send_record("start", self.ctl), {"ok": True, "path": "/tmp/x.mkv"})
        self.assertEqual(send_record("stop", self.ctl), {"ok": True})
        self.assertEqual(self.records, ["start", "stop"])
        self.assertFalse(send_record("pause", self.ctl)["ok"])
        self.assertEqual(self.counts, [])

    def test_record_error_and_unsupported(self):
        self.assertEqual(send_record("stop", self.ctl), {"ok": False, "error": "not recording"})
        other = os.path.join(self.dir, "ctl2")
        s = CtlServer(other)
        s.start()
        self.addCleanup(s.stop)
        self.assertFalse(send_record("start", other)["ok"])

    def test_unknown_op_and_invalid_json(self):
        self.assertFalse(request({"op": "photo"}, self.ctl)["ok"])
        s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        s.settimeout(2)
        s.connect(self.ctl)
        s.send(b"not json")
        self.assertIn(b"invalid JSON", s.recv(4096))
        self.assertEqual(s.recv(4096), b"")  # closed after the reply
        s.close()


class NotifyTest(CtlServerCase):
    def test_notifications_wake_and_drain(self):
        c = self.client()
        c.register()
        self.assertTrue(wait_for(lambda: self.server.count == 1))
        self.assertFalse(c.wait(0.05))
        self.server.notify()
        self.server.notify()
        self.assertTrue(c.wait(1.0))
        self.assertEqual(c.drain(), 2)
        self.assertFalse(c.wait(0.05))

    def test_eof_after_server_stop(self):
        c = self.client()
        c.register()
        self.server.stop()
        self.assertTrue(c.wait(1.0))
        with self.assertRaises(ConnectionError):
            c.drain()

    def test_reader_that_never_reads_does_not_slow_the_producer(self):
        stuck = self.client()
        stuck.register()
        r = VisionReader(self.path, self.ctl)
        self.addCleanup(r.close)
        w = RingWriter(self.path, max_frame_bytes=64 * 48)
        self.addCleanup(w.close)
        self.assertTrue(wait_for(lambda: self.server.count == 2))
        frame = bytes(64 * 48)
        n = 3000
        worst = 0.0
        t0 = time.monotonic()
        for _ in range(n):
            w.write(PixelFormat.GRAY8, 64, 48, frame, time.monotonic_ns())
            t = time.monotonic()
            self.server.notify()
            worst = max(worst, time.monotonic() - t)
        total = time.monotonic() - t0
        self.assertLess(worst, 0.02)
        self.assertLess(total, 2.0)
        # notifications beyond the socket queue were dropped, not queued without limit
        self.assertLess(stuck.drain(), n)
        f = r.read(0)
        self.assertEqual(f.seq, n)
        t = time.monotonic()
        self.assertIsNone(r.read(0.1))
        self.assertGreaterEqual(time.monotonic() - t, 0.09)  # stale notifications were drained, read waited


if __name__ == "__main__":
    unittest.main()
