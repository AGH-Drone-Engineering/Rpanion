import grp
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import rpanion_vision

SRC = os.path.dirname(os.path.dirname(os.path.abspath(rpanion_vision.__file__)))
PROCS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_procs.py")


def wait_for(pred, timeout=3.0, step=0.01):
    t_end = time.monotonic() + timeout
    while time.monotonic() < t_end:
        if pred():
            return True
        time.sleep(step)
    return pred()


def video_gid():
    """gid of group video if this process may chown to it, else None."""
    try:
        gid = grp.getgrnam("video").gr_gid
    except KeyError:
        return None
    return gid if gid in os.getgroups() or gid == os.getegid() else None


def spawn(*args):
    """Run tests/_procs.py with `args`; waits for its first stdout line."""
    env = dict(os.environ)
    env["PYTHONPATH"] = SRC + os.pathsep + env.get("PYTHONPATH", "")
    p = subprocess.Popen([sys.executable, PROCS] + [str(a) for a in args], stdout=subprocess.PIPE,
                         text=True, env=env)
    line = p.stdout.readline().strip()
    if not line:
        p.kill()
        p.wait()
        raise RuntimeError("child {0} exited without output".format(args))
    return p, line


def kill(p):
    if p.poll() is None:
        p.kill()
    p.wait()
    if p.stdout:
        p.stdout.close()


class TempDirCase(unittest.TestCase):
    """Unique ring and control-socket paths per test, on tmpfs when available."""

    def setUp(self):
        base = "/dev/shm" if os.path.isdir("/dev/shm") else None
        self.dir = tempfile.mkdtemp(prefix="rpv-test-", dir=base)
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "ring")
        self.ctl = os.path.join(self.dir, "ctl")
