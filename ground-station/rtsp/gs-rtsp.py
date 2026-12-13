#!/usr/bin/env python3
import json
import sys

CONFIG = "/etc/rpanion-gs/rtsp.json"
PORT = 8554
CODECS = {
    "H264": ("rtph264depay", "rtph264pay", 96),
    "H265": ("rtph265depay", "rtph265pay", 97),
}


def pipeline(entry):
    depay, pay, pt = CODECS[entry["codec"]]
    return (
        '( udpsrc address=127.0.0.1 port=%d caps="application/x-rtp,media=video,clock-rate=90000,'
        'encoding-name=%s" ! rtpjitterbuffer latency=0 ! %s ! '
        '%s name=pay0 pt=%d config-interval=1 )'
        % (entry["port"], entry["codec"], depay, pay, pt))


def load_config(path):
    try:
        with open(path) as f:
            entries = json.load(f)
    except FileNotFoundError:
        return []
    return [e for e in entries if e.get("codec") in CODECS]


def main():
    import gi
    gi.require_version("Gst", "1.0")
    gi.require_version("GstRtspServer", "1.0")
    from gi.repository import Gst, GstRtspServer, GLib

    try:
        entries = load_config(CONFIG)
    except (ValueError, OSError, TypeError, AttributeError) as e:
        print("invalid config %s: %s" % (CONFIG, e), file=sys.stderr)
        return 1

    Gst.init(None)
    server = GstRtspServer.RTSPServer()
    server.set_service(str(PORT))
    mounts = server.get_mount_points()
    for e in entries:
        factory = GstRtspServer.RTSPMediaFactory()
        factory.set_launch(pipeline(e))
        factory.set_shared(True)
        mounts.add_factory("/drone%d" % e["n"], factory)
        print("rtsp://<host>:%d/drone%d <- udp %d %s"
              % (PORT, e["n"], e["port"], e["codec"]), flush=True)

    if not server.attach(None):
        print("cannot bind port %d" % PORT, file=sys.stderr)
        return 1
    GLib.MainLoop().run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
