"""Child processes for the tests. Prints one line when ready.

  writer PATH CTL SECONDS RATE W H [SLOTS]
      GRAY8 frames filled with seq % 251 + 1, capture_ns = seq * 1000;
      CTL "-" = no control socket, SECONDS 0 = until killed, RATE 0 = no sleep
  reader PATH CTL                    registered VisionReader that never reads
"""
import os
import sys
import time

import numpy as np

from rpanion_vision import CtlServer, PixelFormat, RingWriter, VisionReader


def fill_for(seq):
    return seq % 251 + 1


def writer(path, ctl, seconds, rate, w, h, slots=3):
    seconds, rate, w, h = float(seconds), float(rate), int(w), int(h)
    rw = RingWriter(path, int(slots), max_frame_bytes=w * h)
    srv = None
    if ctl != "-":
        srv = CtlServer(ctl, info={"pid": os.getpid(), "generation": rw.generation})
        srv.start()
    print("ready {0}".format(rw.generation), flush=True)
    period = 1.0 / rate if rate else 0.0
    t_end = time.monotonic() + seconds if seconds else float("inf")
    buf = np.empty(w * h, dtype=np.uint8)
    while time.monotonic() < t_end:
        seq = rw.seq + 1
        buf.fill(fill_for(seq))
        rw.write(PixelFormat.GRAY8, w, h, buf, seq * 1000)
        if srv:
            srv.notify()
        time.sleep(period if period else 0.0005)
    rw.close(unlink=False)
    if srv:
        srv.stop()


def reader(path, ctl):
    r = VisionReader(path, ctl)
    print("registered" if r.info is not None else "unregistered", flush=True)
    time.sleep(60)


if __name__ == "__main__":
    {"writer": writer, "reader": reader}[sys.argv[1]](*sys.argv[2:])
