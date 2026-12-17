#!/usr/bin/env python3
# -*- coding:utf-8 vi:ts=4:noexpandtab
# Simple RTSP server. Run as-is or with a command-line to replace the default pipeline
# Taken from https://github.com/tamaggo/gstreamer-examples/blob/master/test_gst_rtsp_server.py
# gst-launch-1.0 rtspsrc location=rtsp://127.0.0.1:8554/video latency=0 ! decodebin ! autovideosink

import argparse
import platform
import ipaddress
import os
import shutil
import sys
import time
from typing import List
import subprocess
import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstRtsp", "1.0")
gi.require_version("GstRtspServer", "1.0")
from gi.repository import Gst, GstRtspServer, GLib

# rpanion_vision from python/lib next to this script, not installed in the venv
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))

from pipeline.branches import RecordSpec, SourceSpec, StreamSpec, VisionSpec, udp_sink
from pipeline.control import Producer, ProducerConfig, local_addresses
from pipeline.encoders import encoder_kind, is_encoded_source, select_encoder
from rpanion_vision.layout import DEFAULT_CTL_PATH, DEFAULT_PATH

# Local port used to bridge the persistent capture pipeline (stream branch ->
# RTP over loopback) into the RTSP server's relay pipeline - see RelayFactory
# below. Offset by the RTSP port so a second instance does not feed this one.
RECORDING_RELAY_PORT = 5700
DEFAULT_RTSP_PORT = 8554


# Returns true if this is a Raspi5 or later
# https://www.raspberrypi.com/documentation/computers/raspberry-pi.html#raspberry-pi-revision-codes
def is_pi_5_or_later() -> bool:
    cmd = "cat /proc/cpuinfo | awk '/Revision/ {print $3}'"
    revcode = subprocess.check_output(cmd, shell=True)

    if revcode == "":
        return False

    try:
        code = int(revcode, 16)
        new = (code >> 23) & 0x1
        model = (code >> 4) & 0xff
        # mem = (code >> 20) & 0x7

        if new and model >= 0x17:
            return True
        else:
            return False
    except:
        return False


def is_multicast(ip: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(ip)
        # Multicast addresses are in the range 224.0.0.0 to 239.255.255.255
        return ip_obj.is_multicast
    except ValueError:
        # If the IP address is not valid, return False
        return False


def resolvePayloadCodec(device, format, compression) -> str:
    # Determine whether the encoded output is H264 or H265, matching the
    # choice getPipeline() itself makes: precompressed sources (RTSP source or
    # native v4l2 h264) are governed by `format`; everything else is encoded
    # in this script and governed by the user's `compression` choice.
    if format in ["video/x-h264", "video/x-h265"] or device.startswith("rtsp://"):
        return "H265" if format == "video/x-h265" else "H264"
    return "H265" if compression == "H265" else "H264"


def getSource(device, height, width, bitrate, format, rotation, framerate, timestamp, decodeFormat="I420"):
    """Source elements up to decoded (or parsed-ready encoded) video. None for a bad source.

    decodeFormat: format after the MJPEG decoder; None leaves conversion to the branches.
    """
    pipeline: List[str] = []

    # -1 is no framerate specified
    if framerate == -1:
        framestr = ""
    else:
        framestr = ",framerate={0}/1".format(framerate)

    # start with device
    if device == "testsrc":
        # live, so frames are timestamped at capture and paced without a syncing sink
        pipeline.append("videotestsrc pattern=ball is-live=true")
        pipeline.append("video/x-raw,width={0},height={1}{2}".format(width, height, framestr))
    elif device.startswith("rtsp://"):
        # rtsp streaming source
        pipeline.append("rtspsrc location=\"{0}\" is-live=true latency=0 udp-buffer-size=212992".format(device))
        if format == "video/x-h264":
            pipeline.append("rtph264depay")
        elif format == "video/x-h265":
            pipeline.append("rtph265depay")
        else:
            print("Error: Need to specify video/x-h264 or video/x-h265 for rtsp source in --format")
            return None
    elif device in ["argus0", "argus1"]:
        pipeline.append("nvarguscamerasrc sensor-id={0}".format(device[-1]))
        pipeline.append("video/x-raw(memory:NVMM),width={0},height={1},format=NV12{2}".format(width, height, framestr))
    elif device in ["0rpicam", "1rpicam"]:
        # Old (Buster and earlier) can use the rpicamsrc interface
        ts = ""
        if timestamp:
            ts = "annotation-mode=12 annotation-text-colour=0"
        pipeline.append("rpicamsrc {2} bitrate={0} rotation={1} camera-number={3} preview=false".format(
            bitrate*1000, rotation, ts, device[0]))
        pipeline.append("video/x-h264,width={0},height={1}{2}".format(
            width, height, framestr))
    elif device.startswith("/base/soc/i2c") or device.startswith("/base/axi/pcie"):
        # Bullseye uses the new libcamera interface ... so need a different pipeline
        # Note that the Pi5 uses a different format
        if is_pi_5_or_later():
            format = "RGBx"
        else:
            format = "I420"  # https://forums.raspberrypi.com/viewtopic.php?t=93560
        pipeline.append("libcamerasrc camera-name={0}".format(device))
        pipeline.append("capsfilter caps=video/x-raw,width={0},height={1},format={2}".format(width, height, format))
        if framerate != -1:
            # Sensors without frame duration control (fr_imx900) deliver only their mode rate
            pipeline.append("videorate drop-only=true max-rate={0}".format(framerate))
            pipeline.append("video/x-raw{0}".format(framestr))
        pipeline.append("queue max-size-buffers=3 leaky=downstream")
    elif format == "video/x-raw":
        # Use io-mode=2 (mmap) for better performance
        pipeline.append("v4l2src device={0} io-mode=2".format(device))
        pipeline.append("videorate drop-only=true")
        pipeline.append("{2},width={0},height={1}{3}".format(width, height, format, framestr))
        pipeline.append("queue max-size-buffers=2 leaky=downstream")
    elif format == "video/x-h264":
        pipeline.append("v4l2src device={0}".format(device))
        pipeline.append("{2},width={0},height={1}{3}".format(width, height, format, framestr))
    elif format == "image/jpeg":
        # Use io-mode=2 (mmap) for better performance with JPEG sources
        pipeline.append("v4l2src device={0} io-mode=2".format(device))
        # Drop frames immediately if processing can't keep up
        pipeline.append("videorate drop-only=true max-rate={0}".format(
            framerate if framerate != -1 else 30))
        pipeline.append("{2},width={0},height={1}{3}".format(
            width, height, format, framestr))
        # Reduce buffer to 2 and make it leaky to drop old frames faster
        pipeline.append("queue max-size-buffers=2 leaky=downstream")
        # Use hardware JPEG decoder if available, otherwise software
        if Gst.ElementFactory.find("v4l2jpegdec"):
            # Hardware decoder with output buffer optimization
            pipeline.append("v4l2jpegdec capture-io-mode=4")
        else:
            # Software decoder - allow error recovery
            pipeline.append("jpegdec max-errors=-1")
        if decodeFormat:
            # Output format from decoder - use I420 for better encoder compatibility
            pipeline.append("videoconvert n-threads=4")
            pipeline.append("video/x-raw,format={0}".format(decodeFormat))
        # Add another small queue after decode to prevent blocking
        pipeline.append("queue max-size-buffers=2 leaky=downstream")
    else:
        print("Bad camera")
        return None
    return pipeline


def getFilters(device, format, rotation, timestamp) -> List[str]:
    """Rotation and timestamp overlay for raw video."""
    pipeline: List[str] = []
    # now for rotations, overlays and compression, if required. Note we can't modify an x264 source stream
    if format not in ["video/x-h264", "video/x-h265"] and not device.startswith("rtsp://"):
        # now add rotations for not-jetson and not-legacy-pi-camera
        if device not in ["0rpicam", "1rpicam"] and 'tegra' not in platform.uname().release:
            if rotation == 90:
                pipeline.append("videoflip video-direction=90r")
            elif rotation == 180:
                pipeline.append("videoflip video-direction=180")
            elif rotation == 270:
                pipeline.append("videoflip video-direction=90l")

        # and then timestamps
        if timestamp and device not in ["0rpicam", "1rpicam"] and 'tegra' not in platform.uname().release:
            pipeline.append("videoconvert")
            pipeline.append("clockoverlay time-format=\"%d-%b-%Y %H:%M:%S\"")
    return pipeline


def getEncoder(device, format, bitrate, rotation, timestamp, compression, software=False) -> List[str]:
    """Encoder chain ending in the parser. software: no hardware encoder (--encoder software)."""
    pipeline: List[str] = []
    if format not in ["video/x-h264", "video/x-h265"] and not device.startswith("rtsp://"):
        encoder = select_encoder(device, format, compression, software, Gst.ElementFactory.find)
        # 3 options for H264: Rpi hardware compression (v4l2h264enc), Jetson hardware compression (nvv4l2h264enc)
        # or software compression (x264enc)
        # 2 options for H265: Jetson hardware compression (nvv4l2h265enc) or software compression (x265enc)
        # Use v4l2-ctl -d 11 --list-ctrls-menu to get v4l2h264enc options
        if encoder in ("nvv4l2h264enc", "nvv4l2h265enc"):
            # Jetson, with h/w rotation
            if rotation == 90:
                devrotation = "flip-method=3"
            elif rotation == 180:
                devrotation = "flip-method=2"
            elif rotation == 270:
                devrotation = "flip-method=1"
            else:
                devrotation = ""
            pipeline.append("nvvidconv {0}".format(devrotation))
            if timestamp:
                pipeline.append("clockoverlay time-format=\"%d-%b-%Y %H:%M:%S\"")
                pipeline.append("nvvidconv")
            if compression == "H265":
                pipeline.append("nvv4l2h265enc bitrate={0} iframeinterval=5 preset-level=1 insert-sps-pps=true".format(bitrate*1000))
            elif compression == "H264":
                pipeline.append("nvv4l2h264enc bitrate={0} iframeinterval=5 preset-level=1 insert-sps-pps=true".format(bitrate*1000))
        elif encoder == "v4l2h264enc":
            # Pi or similar arm platforms running on RasPiOS. Note that Pi5 onwards don't support hardware encoding
            # Only use a higher h264 level if the bitrate requires it. I find that level 4.1 can be a little
            # crashy sometimes.
            # The hardware encoder doesn't support USB or testvideo sources realiably, so use software x264 instead
            if bitrate > 20000:
                level = "4.1"
            else:
                level = "4"
            pipeline.append("videoconvert")
            pipeline.append("v4l2h264enc extra-controls=\"controls,repeat_sequence_header=1,h264_profile=4,video_bitrate={0},h264_i_frame_period=5\"".format(bitrate*1000))
            pipeline.append("video/x-h264,profile=high,level=(string){0}".format(level))
        else:
            # s/w encoder - x86, Pi5, etc
            pipeline.append("videoconvert")
            if is_pi_5_or_later() and compression == "H264":
                pipeline.append("video/x-raw,format=NV12")
            else:
                pipeline.append("video/x-raw,format=I420")
            # testcamerasrc doesn't like leaky queues
            if device != "testsrc":
                pipeline.append("queue max-size-buffers=2 leaky=downstream")
            else:
                pipeline.append("queue max-size-buffers=2")
            if compression == "H264":
                # Use multiple threads for software encoding
                pipeline.append("x264enc tune=zerolatency bitrate={0} speed-preset=superfast key-int-max=25 threads=0".format(bitrate))
            elif compression == "H265":
                pipeline.append("x265enc tune=zerolatency bitrate={0} speed-preset=superfast key-int-max=25".format(bitrate))

    # Ensure exactly one parse element sits right before the tee/pay/mux
    # point, regardless of which branch above produced the stream - mp4mux
    # (used for local recording) needs avc-aligned access units, and the RTP
    # payloader benefits from parsed input too.
    if resolvePayloadCodec(device, format, compression) == "H265":
        pipeline.append("h265parse")
    else:
        pipeline.append("h264parse")
    return pipeline


def getPipeline(device, height, width, bitrate, format, rotation, framerate, timestamp, compression) -> str:
    source = getSource(device, height, width, bitrate, format, rotation, framerate, timestamp)
    if source is None:
        return ""
    pipeline = (source + getFilters(device, format, rotation, timestamp) +
                getEncoder(device, format, bitrate, rotation, timestamp, compression))
    if resolvePayloadCodec(device, format, compression) == "H265":
        pay_element = "rtph265pay config-interval=1 name=pay0 pt=96"
    else:
        pay_element = "rtph264pay config-interval=1 name=pay0 pt=96"

    main_str = " ! ".join(pipeline)
    full = "{0} ! queue ! {1}".format(main_str, pay_element)

    # return as full string
    print(full)
    return full


class MyFactory(GstRtspServer.RTSPMediaFactory):
    def __init__(self, device, h, w, bitrate, format, rotation, framerate, timestamp, compression):
        GstRtspServer.RTSPMediaFactory.__init__(self)
        self.device = device
        self.height = h
        self.width = w
        self.bitrate = bitrate
        self.format = format
        self.rotation = rotation
        self.framerate = framerate
        self.timestamp = timestamp
        self.compression = compression

        # Configure for low latency streaming
        self.set_latency(0)  # Minimize latency
        self.set_buffer_size(0)  # Use default but don't accumulate
        self.set_transport_mode(GstRtspServer.RTSPTransportMode.PLAY)

    def do_create_element(self, url):
        pipeline_str = getPipeline(self.device, self.height, self.width, self.bitrate, self.format, self.rotation,
                                   self.framerate, self.timestamp, self.compression)
        return Gst.parse_launch(pipeline_str)

    def do_configure(self, media):
        # Configure the media for each client connection
        # This is called when a client connects
        self.set_eos_shutdown(True)  # Clean shutdown on EOS


class RelayFactory(GstRtspServer.RTSPMediaFactory):
    """Shared RTSP relay: re-payloads the RTP stream that the persistent
    capture pipeline sends to 127.0.0.1:port, so the camera pipeline runs
    independent of RTSP client connections.
    """

    def __init__(self, codec, port=RECORDING_RELAY_PORT):
        GstRtspServer.RTSPMediaFactory.__init__(self)
        self.codec = codec
        self.port = port
        self.set_latency(0)
        self.set_transport_mode(GstRtspServer.RTSPTransportMode.PLAY)
        # one udpsrc on the relay port: a second unshared media cannot receive
        # while the first one holds the port
        self.set_shared(True)

    def do_create_element(self, url):
        depay = "rtph265depay" if self.codec == "H265" else "rtph264depay"
        pay = "rtph265pay" if self.codec == "H265" else "rtph264pay"
        # address=127.0.0.1 is required - without it udpsrc binds 0.0.0.0 (all
        # interfaces), letting anyone on the network inject RTP packets into
        # this relay even though the capture pipeline's udpsink only ever
        # sends here over loopback.
        pipeline_str = (
            "udpsrc port={0} address=127.0.0.1 caps=\"application/x-rtp,media=video,clock-rate=(int)90000,encoding-name=(string){1}\" "
            "! rtpjitterbuffer latency=0 ! {2} ! {3} config-interval=1 name=pay0 pt=96"
        ).format(self.port, self.codec, depay, pay)
        return Gst.parse_launch(pipeline_str)


# Minimum free space (MB) required at the recording or photo destination - a margin
# over the ~5s disk space check interval, sized against the max bitrate the
# UI allows (50 Mbps -> ~31MB/5s), not just the default (1100kbps -> <1MB/5s).
# Local recording is stopped once free space drops below this, before the
# disk actually fills.
MIN_RECORDING_DISK_SPACE_MB = 200


def hasEnoughDiskSpace(record_path):
    try:
        free_mb = shutil.disk_usage(record_path).free / (1024 * 1024)
    except OSError:
        return True  # can't tell - don't block recording on a stat failure
    return free_mb >= MIN_RECORDING_DISK_SPACE_MB


def getMountName(device):
    if not device.startswith("rtsp://"):
        return ''.join(filter(str.isalnum, device))
    # remove any rtsp username or passwords, format rtsp://admin:admin@192.168.1.217:554/11
    if "@" in device:
        name = device.split('@')[1]
    else:
        name = device.replace("rtsp://", "")
    return ''.join(filter(str.isalnum, name))


class GstServer():
    def __init__(self, loop, port=DEFAULT_RTSP_PORT):
        self.server = GstRtspServer.RTSPServer()
        self.loop = loop
        self.port = port
        self.server.set_service(str(port))

        # Configure server for low-latency streaming
        self.server.set_backlog(5)  # Limit queued connections

        self.sourceID = self.server.attach(None)
        if self.sourceID:
            print("Server available on rtsp://<IP>:{0}".format(port))

    def addStream(self, device, h, w, bitrate, format, rotation, framerate, timestamp, compression):
        f = MyFactory(device, h, w, bitrate, format,
                      rotation, framerate, timestamp,
                      compression)

        # Don't share the media pipeline - each client gets their own
        # This prevents one slow client from affecting others
        f.set_shared(False)
        self.addFactory(device, f)

    def addFactory(self, device, f):
        # Enable clock synchronization for smoother playback
        f.set_clock(None)  # Use default system clock

        name = getMountName(device)
        self.server.get_mount_points().add_factory("/" + name, f)

        print("Added " + "rtsp://<IP>:{0}/".format(self.port) + name)
        print("Use: gst-launch-1.0 rtspsrc location=rtsp://<IP>:{0}/".format(self.port) +
              name + " latency=0 ! queue ! decodebin ! autovideosink sync=false")


def relayPort(rtsp_port):
    port = RECORDING_RELAY_PORT + rtsp_port - DEFAULT_RTSP_PORT
    return port if 1024 <= port <= 65535 else RECORDING_RELAY_PORT


def encoderInputFormat(encoder, compression):
    """Format the stream branch's scaling pass converts to (see getEncoder())."""
    if encoder in ("nvv4l2h264enc", "nvv4l2h265enc"):
        return None  # nvvidconv converts in NVMM memory
    if encoder == "x264enc" and is_pi_5_or_later() and compression == "H264":
        return "NV12"
    return "I420"


def sourceKind(device, format):
    if is_encoded_source(device, format):
        return "encoded"
    special = (device == "testsrc" or device in ["argus0", "argus1"] or
               device.startswith("/base/soc/i2c") or device.startswith("/base/axi/pcie"))
    return "mjpeg" if format == "image/jpeg" and not special else "raw"


def cameraInfo(args, codec, vision, urls):
    """Reply to vision readers on register (docs/video.md, Vision buffer)."""
    device = args.videosource
    if device.startswith("rtsp://"):
        kind = "ip"
        device = "rtsp://" + device.split("@")[1] if "@" in device else device
    elif device == "testsrc":
        kind = "testsrc"
    elif device.startswith("/dev/video"):
        kind = "usb"
    else:
        kind = "csi"
    ip = kind == "ip"
    fps = args.fps if args.fps > 0 and not ip else None
    capture = {"width": None if ip else args.width, "height": None if ip else args.height, "fps": fps,
               "format": {"image/jpeg": "MJPEG", "video/x-h264": "H264", "video/x-h265": "H265"}.get(
                   args.format, "RAW")}
    encoded = is_encoded_source(args.videosource, args.format)
    out_w, out_h = (args.height, args.width) if args.rotation in (90, 270) else (args.width, args.height)
    stream = {"width": None if ip else (args.stream_width or out_w),
              "height": None if ip else (args.stream_height or out_h),
              "fps": fps if encoded else (args.stream_fps or fps),
              "codec": codec, "bitrate_kbps": None if encoded else args.bitrate,
              "transport": args.transport, "urls": urls}
    buffer = {"width": vision.width, "height": vision.height, "fps": vision.fps,
              "format": vision.format} if vision else None
    return {"source": {"kind": kind, "device": device, "name": None}, "capture": capture,
            "buffer": buffer, "stream": stream, "rotation": args.rotation}


def buildProducerConfig(args):
    """Pipeline specs for the persistent pipeline. None for a bad source."""
    device, format, compression = args.videosource, args.format, args.compression
    kind = sourceKind(device, format)
    codec = resolvePayloadCodec(device, format, compression)
    source = getSource(device, args.height, args.width, args.bitrate, format, args.rotation, args.fps,
                       args.timestamp, decodeFormat=None)
    if source is None:
        return None
    software = args.encoder == "software"
    filters, encoder_chain, encoder, input_format = [], [], None, None
    if kind == "encoded":
        # SPS/PPS with every keyframe, so the vision decoder can start at any IDR
        parse = getEncoder(device, format, args.bitrate, args.rotation, args.timestamp, compression)
        source += [parse[-1] + " config-interval=-1",
                   "video/x-{0},stream-format=byte-stream,alignment=au".format(codec.lower())]
    else:
        filters = getFilters(device, format, args.rotation, args.timestamp)
        encoder_chain = getEncoder(device, format, args.bitrate, args.rotation, args.timestamp, compression, software)
        encoder = select_encoder(device, format, compression, software, Gst.ElementFactory.find)
        input_format = encoderInputFormat(encoder, compression)
    ip = device.startswith("rtsp://")
    src = SourceSpec(kind=kind, elements=source, width=None if ip else args.width,
                     height=None if ip else args.height, fps=args.fps if args.fps > 0 and not ip else None,
                     codec=codec if kind == "encoded" else None, nvmm=device in ["argus0", "argus1"])

    port = args.rtsp_port
    urls = []
    if args.transport == "RTSP":
        sink = udp_sink("127.0.0.1", relayPort(port))
        urls = ["rtsp://{0}:{1}/{2}".format(addr, port, getMountName(device)) for addr in local_addresses()]
    elif args.transport == "RTP":
        host, udp_port = args.udp.split(':')[0], int(args.udp.split(':')[1])
        sink = udp_sink(host, udp_port, is_multicast(host))
        urls = ["udp://{0}:{1}".format(host, udp_port)]
    else:
        sink = ""
    auto = select_encoder(device, format, compression, False, Gst.ElementFactory.find)
    stream = StreamSpec(transport=args.transport, codec=codec, filters=filters, encoder=encoder_chain,
                        encoder_name=encoder, encoder_kind=encoder_kind(encoder), input_format=input_format,
                        width=args.stream_width, height=args.stream_height, fps=args.stream_fps,
                        rotation=args.rotation, sink=sink,
                        fallback=software and encoder_kind(auto) == "hardware", wfb=args.wfb)

    vision = None
    if args.vision:
        vision = VisionSpec(width=args.vision_width, height=args.vision_height, fps=args.vision_fps,
                            format=args.vision_format, rotation=args.rotation)

    record = None
    record_path = args.record
    # Checked before the recording branch is built: the periodic check only
    # starts 5s after the pipeline goes PLAYING
    if record_path and not hasEnoughDiskSpace(record_path):
        print("Free disk space at {0} is below the {1} MB minimum - not starting local recording.".format(
            record_path, MIN_RECORDING_DISK_SPACE_MB), flush=True)
        record_path = ""
    if record_path:
        record = RecordSpec(location=os.path.join(record_path, time.strftime("RPN%Y%m%d_%H%M%S.mp4")))

    return ProducerConfig(source=src, stream=stream, vision=vision, record=record,
                          vision_path=args.vision_path, vision_ctl_path=args.vision_ctl_path,
                          info=cameraInfo(args, codec, vision, urls),
                          disk_ok=hasEnoughDiskSpace, media_dir=args.media_dir or None)


def runProducer(args, loop):
    cfg = buildProducerConfig(args)
    if cfg is None:
        return 1
    producer = Producer(cfg, loop)

    def started():
        if args.transport == "RTSP":
            s = GstServer(loop, args.rtsp_port)
            if not s.sourceID:
                print("Cannot open RTSP port {0}".format(args.rtsp_port), file=sys.stderr, flush=True)
                producer.fail(1)
                return
            s.addFactory(args.videosource, RelayFactory(cfg.stream.codec, relayPort(args.rtsp_port)))
            producer.set_rtsp_server(s.server)
        elif args.transport == "RTP":
            print("Server sending UDP stream to " + args.udp)
        print(producer.description(), flush=True)

    producer.install_signals()
    try:
        stdin_fd = sys.stdin.fileno()
    except (AttributeError, ValueError, OSError):
        stdin_fd = None
    if stdin_fd is not None:
        producer.watch_stdin(stdin_fd)
    return producer.run(on_started=started)


def positiveInt(value):
    n = int(value)
    if n <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return n


def buildArgParser():
    parser = argparse.ArgumentParser(description="RTSP Server using Gstreamer")
    parser.add_argument("--videosource", help="Video Device. Can be device (/dev/video0) or rtsp source (rtsp://192.168.1.100:8554/stream)",
                        default="/dev/video0", type=str)
    parser.add_argument("--height", help="Height", default=480, type=int)
    parser.add_argument("--width", help="Width", default=640, type=int)
    parser.add_argument("--fps", help="Framerate", default=10, type=int)
    parser.add_argument(
        "--bitrate", help="Max bitrate (kbps)", default=2000, type=int)
    parser.add_argument("--format", help="Video format",
                        default="video/x-raw", type=str)
    parser.add_argument("--compression", help="encoder choice",
                        default='H264', type=str, choices=['H264', 'H265'])
    parser.add_argument("--rotation", help="rotation angle",
                        default=0, type=int, choices=[0, 90, 180, 270])
    parser.add_argument("--transport", help="Transport protocol selection",
                        default="RTSP", type=str, choices=['off', 'RTSP', 'RTP'])
    parser.add_argument("--wfb", help="wfb-ng payloader settings for RTP", default=False, action='store_true')
    parser.add_argument(
        "--udp", help="If using RTP, the destinatinon IP:port", default="127.0.0.1:5600", type=str)
    parser.add_argument(
        "--multirtsp", help="CSV of multi-camera RTSP setup. Format is videosource,height,width,bitrate,formatstr,rotation, fps;source2,etc", default="", type=str)
    parser.add_argument("--timestamp", help="add timestamp",
                        default=False, action='store_true')
    parser.add_argument(
        "--record", help="Absolute directory path to also record the stream locally to (mp4). Empty disables local recording.",
        default="", type=str)
    parser.add_argument("--media-dir", help="Directory for recordings started through the vision control socket",
                        default="", type=str)
    parser.add_argument("--stream-width", help="Stream width (default: camera mode)", type=positiveInt)
    parser.add_argument("--stream-height", help="Stream height (default: camera mode)", type=positiveInt)
    parser.add_argument("--stream-fps", help="Stream framerate, a divisor of --fps (default: --fps)", type=positiveInt)
    parser.add_argument("--vision", help="Enable the onboard vision output", default=False, action='store_true')
    parser.add_argument("--vision-width", default=640, type=positiveInt)
    parser.add_argument("--vision-height", default=360, type=positiveInt)
    parser.add_argument("--vision-fps", default=15, type=positiveInt)
    parser.add_argument("--vision-format", default="NV12", choices=["NV12", "GRAY8", "BGR"])
    parser.add_argument("--vision-path", default=DEFAULT_PATH)
    parser.add_argument("--vision-ctl-path", default=DEFAULT_CTL_PATH)
    parser.add_argument("--encoder", default="auto", choices=["auto", "software"],
                        help="software: x264/x265 instead of a hardware encoder")
    parser.add_argument("--rtsp-port", default=DEFAULT_RTSP_PORT, type=positiveInt)
    return parser


if __name__ == '__main__':
    args = buildArgParser().parse_args()
    if bool(args.stream_width) != bool(args.stream_height):
        print("--stream-width and --stream-height must be given together", file=sys.stderr)
        sys.exit(2)

    loop = GLib.MainLoop()
    Gst.init(None)

    Gst.debug_set_active(True)
    Gst.debug_set_default_threshold(3)

    if args.multirtsp != "":
        # Multi-camera streaming, delimited via ';'
        # Example commandline is:
        # ./video-server.py --multirtsp="/dev/video0,480,640,2000,video/x-raw,0,10;/dev/video2,480,640,2000,video/x-raw,0,10"

        cams = args.multirtsp.split(';')
        s = GstServer(loop, args.rtsp_port)

        # Add each camera (local recording is not supported in multi-camera mode)
        for cam in cams:
            try:
                (videosource, height, width, bitrate, formatstr,
                 rotation, fps, timestamp) = cam.split(',')
            except:
                print("Bad format: " + cam)
                break
            if not (height.isdigit() and width.isdigit() and bitrate.isdigit() and rotation.isdigit() and fps.isdigit()):
                print("Bad format: " + cam)
                break
            s.addStream(videosource, height, width, bitrate,
                        formatstr, rotation, fps, timestamp, args.compression)

        try:
            loop.run()
        except:
            print("Exiting RTSP Server")
            loop.quit()
    else:
        sys.exit(runProducer(args, loop))
