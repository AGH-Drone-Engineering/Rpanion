"""Reads camera frames from Rpanion's vision buffer in /dev/shm. Ctrl+C stops."""
import cv2
from rpanion_vision import VisionReader

with VisionReader() as reader:
    saved = False
    try:
        while True:
            frame = reader.read(timeout=2.0)
            if frame is None:
                print("no frame: Onboard Vision Output enabled in Rpanion?")
                continue
            img = frame.bgr()  # numpy (h, w, 3) uint8; frame.gray() gives (h, w)
            print("frame", frame.seq, img.shape)
            if not saved:
                cv2.imwrite("frame.png", img)
                saved = True
    except KeyboardInterrupt:
        pass
