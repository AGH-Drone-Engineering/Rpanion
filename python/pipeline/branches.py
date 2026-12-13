"""Branches behind the source tee: stream, vision, record and photo.

Each branch is a Gst.Bin linked to a tee request pad and starts with a leaky
queue, so a stalled branch drops frames instead of blocking the tee. Vision and
record branches are not allowed to end the process: a flow error behind their
guard element is not returned to the tee (it would stop the source) but posted
as a bus error, and the branch is then detached. Their serialized queries are
failed at the branch sink pad, so a stalled branch cannot hold the tee thread,
and their guard does not restrict the caps the source negotiates.
"""
import math
import threading
from typing import Callable, List, NamedTuple, Optional, Sequence

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, GObject, Gst  # noqa: E402

# FlowGuard's pad templates are built at import
Gst.init(None)

GUARD_FACTORY = "rpanionguard"
BRANCH_STREAM = "stream"
BRANCH_STREAM_OUT = "stream_out"
BRANCH_VISION = "vision"
BRANCH_RECORD = "record"
BRANCH_PHOTO = "photo"

RECORD_QUEUE_NS = 5 * Gst.SECOND
ENCODED_QUEUE_NS = Gst.SECOND
DETACH_EOS_TIMEOUT_MS = 3000

ROTATIONS = {90: "videoflip video-direction=90r", 180: "videoflip video-direction=180",
             270: "videoflip video-direction=90l"}


class SourceSpec(NamedTuple):
    """kind: 'raw', 'mjpeg' or 'encoded'. width/height/fps: camera mode, None when unknown (IP camera)."""
    kind: str
    elements: Sequence[str]
    width: Optional[int] = None
    height: Optional[int] = None
    fps: Optional[int] = None
    codec: Optional[str] = None
    nvmm: bool = False


class StreamSpec(NamedTuple):
    """Stream branch: scaling, filters (getFilters) and encoder chain (getEncoder).

    width/height are after rotation. input_format: encoder input format set by
    the scaling pass, None when the encoder chain does its own conversion (Jetson).
    """
    transport: str
    codec: str
    filters: Sequence[str] = ()
    encoder: Sequence[str] = ()
    encoder_name: Optional[str] = None
    encoder_kind: Optional[str] = None
    input_format: Optional[str] = None
    width: Optional[int] = None
    height: Optional[int] = None
    fps: Optional[int] = None
    rotation: int = 0
    sink: str = ""
    fallback: bool = False
    wfb: bool = False


class VisionSpec(NamedTuple):
    width: int
    height: int
    fps: int
    format: str
    rotation: int = 0


class RecordSpec(NamedTuple):
    location: str


# ---- guard element -------------------------------------------------------

class KeyframeGate:
    """Drops delta units after a discontinuity until the next keyframe.

    Armed by arm(), by a DISCONT buffer (queue leak, valve reopen, packet loss
    in the depayloader) and by GAP/FLUSH_STOP events. A queue emits `overrun`
    before it leaks, so a keyframe dequeued in between disarms an overrun-armed
    gate too early; the DISCONT flag the queue sets on the buffer after the
    leak re-arms it. Raw video has no delta units and always passes.
    """

    def __init__(self, armed: bool = True):
        self.armed = armed
        self.dropped = 0

    def arm(self):
        self.armed = True

    def accept(self, buf: Gst.Buffer) -> bool:
        if buf.has_flags(Gst.BufferFlags.DISCONT):
            self.armed = True
        if self.armed:
            # access units (alignment=au) carry SPS/PPS inside the keyframe buffer
            if buf.has_flags(Gst.BufferFlags.DELTA_UNIT):
                self.dropped += 1
                return False
            self.armed = False
        return True

    def on_event(self, event: Gst.Event):
        if event.type in (Gst.EventType.GAP, Gst.EventType.FLUSH_STOP):
            self.armed = True

    def probe(self, pad, info):
        """Pad probe for GATE_PROBE."""
        if info.type & Gst.PadProbeType.BUFFER:
            return Gst.PadProbeReturn.OK if self.accept(info.get_buffer()) else Gst.PadProbeReturn.DROP
        event = info.get_event()
        if event is not None:
            self.on_event(event)
        return Gst.PadProbeReturn.OK


GATE_PROBE = Gst.PadProbeType.BUFFER | Gst.PadProbeType.EVENT_DOWNSTREAM


class FlowGuard(Gst.Element):
    """Always returns OK upstream. A downstream flow error or refused caps is
    posted once as a bus error from this element; later buffers are dropped.
    Delta units after a discontinuity are dropped until the next keyframe
    (KeyframeGate). copy_buffers: pushes a system-memory copy, so the source
    pool buffer returns at once."""

    __gstmetadata__ = ("Rpanion branch guard", "Generic",
                       "Keeps downstream flow errors of a branch from reaching the tee", "Rpanion")
    __gsttemplates__ = (
        Gst.PadTemplate.new("sink", Gst.PadDirection.SINK, Gst.PadPresence.ALWAYS, Gst.Caps.new_any()),
        Gst.PadTemplate.new("src", Gst.PadDirection.SRC, Gst.PadPresence.ALWAYS, Gst.Caps.new_any()),
    )

    def __init__(self):
        super().__init__()
        self.sinkpad = Gst.Pad.new_from_template(self.get_pad_template("sink"), "sink")
        self.srcpad = Gst.Pad.new_from_template(self.get_pad_template("src"), "src")
        self.sinkpad.set_chain_function_full(self._chain)
        # CAPS events and caps/allocation queries are only proxied by pads with
        # the PROXY_* flags, which Python cannot set
        self.sinkpad.set_event_function_full(self._sink_event)
        self.sinkpad.set_query_function_full(self._sink_query)
        self.srcpad.set_event_function_full(self._src_event)
        self.srcpad.set_query_function_full(self._src_query)
        self.add_pad(self.sinkpad)
        self.add_pad(self.srcpad)
        self.failed: Optional[str] = None
        self.gate = KeyframeGate(armed=False)
        self.passed = 0
        self.copy_buffers = False

    def arm_keyframe(self):
        self.gate.arm()

    def _sink_query(self, pad, parent, query):
        # tee intersects the caps of all its peers, so a branch that cannot take
        # the source caps would fail the source; the CAPS event fails the branch instead
        if query.type == Gst.QueryType.CAPS:
            filt = query.parse_caps()
            query.set_caps_result(filt if filt is not None else Gst.Caps.new_any())
            return True
        if query.type == Gst.QueryType.ACCEPT_CAPS:
            query.set_accept_caps_result(True)
            return True
        if query.type == Gst.QueryType.ALLOCATION:
            return self.srcpad.peer_query(query)
        return pad.query_default(parent, query)

    def _src_query(self, pad, parent, query):
        if query.type in (Gst.QueryType.CAPS, Gst.QueryType.ACCEPT_CAPS):
            return self.sinkpad.peer_query(query)
        return pad.query_default(parent, query)

    def _fail(self, reason: str, debug: str):
        if self.failed is not None:
            return
        self.failed = reason
        err = GLib.Error.new_literal(Gst.StreamError.quark(), "branch stopped: " + reason, Gst.StreamError.FAILED)
        self.post_message(Gst.Message.new_error(self, err, debug))

    def _sink_event(self, pad, parent, event):
        self.gate.on_event(event)
        if self.failed is not None and event.type != Gst.EventType.EOS:
            return True
        if not self.srcpad.push_event(event) and event.type == Gst.EventType.CAPS:
            self._fail("caps not accepted", "{0} behind {1}".format(event.parse_caps().to_string(), self.get_name()))
        # a refused sticky event comes back to the queue as a flow error, and the queue returns it to the tee
        return True

    def _src_event(self, pad, parent, event):
        return self.sinkpad.push_event(event)

    def _chain(self, pad, parent, buf):
        if self.failed is not None or not self.gate.accept(buf):
            return Gst.FlowReturn.OK
        if self.copy_buffers:
            buf = buf.copy_deep()
        ret = self.srcpad.push(buf)
        if ret == Gst.FlowReturn.OK:
            self.passed += 1
        elif ret not in (Gst.FlowReturn.FLUSHING, Gst.FlowReturn.EOS):
            name = Gst.flow_get_name(ret)
            self._fail(name, "flow {0} behind {1}".format(name, self.get_name()))
        return Gst.FlowReturn.OK


_registered = False


def register_elements():
    global _registered
    if _registered:
        return
    GObject.type_register(FlowGuard)
    if not Gst.Element.register(None, GUARD_FACTORY, Gst.Rank.NONE, FlowGuard):
        raise RuntimeError("cannot register " + GUARD_FACTORY)
    _registered = True


# ---- descriptions --------------------------------------------------------

def leaky_queue(name: str, buffers: int = 2) -> str:
    return "queue name={0} max-size-buffers={1} leaky=downstream".format(name, buffers)


def time_queue(name: str, ns: int) -> str:
    return "queue name={0} max-size-buffers=0 max-size-bytes=0 max-size-time={1} leaky=downstream".format(name, ns)


def valve(name: str, drop: bool = True) -> str:
    return "valve name={0} drop={1} drop-mode=forward-sticky-events".format(name, "true" if drop else "false")


def pre_rotation(width: int, height: int, rotation: int):
    return (height, width) if rotation in (90, 270) else (width, height)


def source_description(src: SourceSpec) -> str:
    return " ! ".join(list(src.elements) + ["tee name=t allow-not-linked=true"])


def stream_description(src: SourceSpec, st: StreamSpec) -> str:
    """Tee to the encoded elementary stream (ghost src pad).

    Encoded sources pass through a time-limited queue: a dropped delta unit
    breaks the picture until the next keyframe, so short stalls must not drop.
    """
    if src.kind == "encoded":
        return " ! ".join([time_queue("st_queue", ENCODED_QUEUE_NS), valve("valve_op")])
    parts = [leaky_queue("st_queue"), valve("valve_op")]
    w, h = pre_rotation(st.width, st.height, st.rotation) if st.width and st.height else (None, None)
    resize = w is not None and (w, h) != (src.width, src.height)
    encoder = list(st.encoder)
    if st.input_format:
        caps = "video/x-raw,format={0}".format(st.input_format)
        if resize:
            caps += ",width={0},height={1}".format(w, h)
        parts += ["videoconvertscale name=st_scale n-threads=4", caps]
    elif resize and encoder:
        # Jetson: nvvidconv at the head of the encoder chain scales in NVMM memory
        # (nvvidconv also rotates, so these are output dimensions)
        encoder.insert(1, "video/x-raw(memory:NVMM),width={0},height={1}".format(st.width, st.height))
    return " ! ".join(parts + list(st.filters) + encoder)


def payloader(codec: str, wfb: bool = False) -> str:
    h265 = codec == "H265"
    pay = "rtph265pay config-interval=1 pt={0}" if h265 else "rtph264pay config-interval=1 pt={0}"
    pay = pay.format(97 if wfb and h265 else 96)
    return pay + " mtu=1400" if wfb else pay


def stream_out_description(st: StreamSpec) -> str:
    """valve_out: closed by the stream off command."""
    return " ! ".join([valve("valve_out", drop=False), "queue name=st_out_queue", payloader(st.codec, st.wfb), st.sink])


def udp_sink(host: str, port: int, multicast: bool = False) -> str:
    sink = "udpsink name=st_sink host={0} port={1} sync=false async=false".format(host, port)
    return sink + " auto-multicast=true" if multicast else sink


def record_description(rec: RecordSpec, codec: str) -> str:
    """Own parser: the stream's parser may have fixed byte-stream caps before the
    branch is attached, and mp4mux needs avc."""
    parse = "h265parse" if codec == "H265" else "h264parse"
    return ("{0} ! {1} name=rec_guard ! {2} name=rec_parse ! video/x-{3},stream-format={4},alignment=au ! "
            "mp4mux name=rec_mux ! filesink name=rec_sink location=\"{5}\" async=false").format(
                time_queue("rec_queue", RECORD_QUEUE_NS), GUARD_FACTORY, parse, codec.lower(),
                "hvc1" if codec == "H265" else "avc", rec.location)


def vision_caps(vis: VisionSpec, width: int, height: int, fmt: bool = True) -> str:
    caps = "video/x-raw"
    if fmt:
        caps += ",format={0}".format(vis.format)
    return caps + ",width={0},height={1},pixel-aspect-ratio=1/1".format(width, height)


def vision_tail(vis: VisionSpec, nvmm: bool = False) -> List[str]:
    """Scale, rotation and sink shared by both vision branches (the frame rate is set by a RateGate)."""
    parts = []
    if nvmm:
        parts += ["nvvidconv name=vis_nvconv", "video/x-raw"]
    w, h = pre_rotation(vis.width, vis.height, vis.rotation)
    parts += ["videoconvertscale name=vis_scale add-borders=false", vision_caps(vis, w, h)]
    if vis.rotation in ROTATIONS:
        parts += [ROTATIONS[vis.rotation].replace("videoflip", "videoflip name=vis_flip", 1),
                  vision_caps(vis, vis.width, vis.height, fmt=False)]
    parts.append("appsink name=vis_sink sync=false async=false drop=true max-buffers=1 emit-signals=true")
    return parts


def photo_description(src: SourceSpec, rotation: int = 0, decoder=None, inflight: int = 2) -> str:
    """Full camera frame to JPEG. A probe on the branch sink (raw sources) or on
    ph_dqueue (encoded sources, decoder attached per photo) passes one frame per request.
    Raw sources: ph_guard copies the frame in the tee thread (copy_buffers), so no
    source pool buffer waits for the JPEG encoder.

    decoder: decoders.Decoder for encoded sources.
    """
    if src.kind == "encoded":
        parts = [time_queue("ph_queue", ENCODED_QUEUE_NS), "{0} name=ph_guard".format(GUARD_FACTORY),
                 decoder.description("ph_dec"), leaky_queue("ph_dqueue", inflight + 1)]
    else:
        parts = ["{0} name=ph_guard".format(GUARD_FACTORY), leaky_queue("ph_queue", inflight + 1)]
    if src.nvmm:
        parts += ["nvvidconv name=ph_nvconv", "video/x-raw"]
    parts.append("videoconvert name=ph_convert")
    if rotation in ROTATIONS:
        parts.append(ROTATIONS[rotation].replace("videoflip", "videoflip name=ph_flip", 1))
    parts += ["jpegenc name=ph_enc",
              "appsink name=ph_sink sync=false async=false emit-signals=true max-buffers=0 drop=false"]
    return " ! ".join(parts)


def vision_description(src: SourceSpec, vis: VisionSpec, decoder=None) -> str:
    """decoder: decoders.Decoder for encoded sources."""
    if src.kind == "encoded":
        head = [time_queue("vis_queue", ENCODED_QUEUE_NS), valve("valve_vis"),
                "{0} name=vis_guard".format(GUARD_FACTORY), decoder.description("vis_dec"),
                leaky_queue("vis_dqueue")]
    else:
        head = [leaky_queue("vis_queue"), valve("valve_vis"), "{0} name=vis_guard".format(GUARD_FACTORY)]
    return " ! ".join(head + vision_tail(vis, src.nvmm))


# ---- attach / detach -----------------------------------------------------

def make_branch(name: str, description: str) -> Gst.Bin:
    b = Gst.parse_bin_from_description(description, True)
    b.set_name(name)
    return b


def drop_serialized_query(pad, info):
    """Fails serialized queries (allocation, drain) at the branch sink pad.

    A queue holds a serialized query until its streaming thread has passed it
    on, so a stalled branch would block the tee thread in the query although
    its queue drops buffers. tee ignores a pad whose allocation query failed.
    """
    if Gst.query_type_get_flags(info.get_query().type) & Gst.QueryTypeFlags.SERIALIZED:
        return Gst.PadProbeReturn.DROP
    return Gst.PadProbeReturn.OK


def attach(pipeline: Gst.Pipeline, tee: Gst.Element, branch: Gst.Bin, sync: bool = True,
           isolate_queries: bool = False) -> Gst.Pad:
    """Add branch to the pipeline and link a new tee pad to its sink. Returns the tee pad.

    sync: bring the branch to the pipeline state before linking. A tee pad
    linked to a branch still in NULL returns FLUSHING, and the source pauses
    its task on it without an error message.
    """
    pipeline.add(branch)
    sinkpad = branch.get_static_pad("sink")
    if isolate_queries:
        # tee sends allocation queries to the peer pads directly, past its own src pad probes
        sinkpad.add_probe(Gst.PadProbeType.QUERY_DOWNSTREAM, drop_serialized_query)
    if sync and not branch.sync_state_with_parent():
        branch.set_state(Gst.State.NULL)
        pipeline.remove(branch)
        raise RuntimeError("cannot start {0}".format(branch.get_name()))
    teepad = tee.request_pad_simple("src_%u")
    try:
        ret = teepad.link(sinkpad)
    except Exception as exc:  # Gst overrides raise LinkError
        ret = exc
    if ret != Gst.PadLinkReturn.OK:
        tee.release_request_pad(teepad)
        branch.set_state(Gst.State.NULL)
        pipeline.remove(branch)
        raise RuntimeError("cannot link {0} to {1}: {2}".format(tee.get_name(), branch.get_name(), ret))
    return teepad


def detach(pipeline: Gst.Pipeline, tee: Gst.Element, branch: Gst.Bin, eos_sink: Optional[str] = None,
           done: Optional[Callable[[], None]] = None, timeout_ms: int = DETACH_EOS_TIMEOUT_MS):
    """Unlink branch from tee and remove it without blocking the tee.

    eos_sink: name of the sink inside branch that must receive EOS before
    removal (mp4mux trailer); waited for at most timeout_ms. The EOS is dropped
    there, since a pipeline whose only sink got EOS posts EOS; the file is
    closed when the branch reaches NULL. The branch is set
    to NULL in a worker thread, so a sink stuck in a write cannot block the
    main loop. done() runs on the main loop after removal; branch.eos_reached
    is then True when the EOS arrived at eos_sink.
    """
    sinkpad = branch.get_static_pad("sink")
    teepad = sinkpad.get_peer() if sinkpad else None
    state = {"finished": False}
    branch.eos_reached = False

    def finish():
        if state["finished"]:
            return GLib.SOURCE_REMOVE
        state["finished"] = True
        if teepad is not None:
            tee.release_request_pad(teepad)

        def to_null():
            branch.set_state(Gst.State.NULL)
            GLib.idle_add(removed)

        threading.Thread(target=to_null, name="detach-" + branch.get_name(), daemon=True).start()
        return GLib.SOURCE_REMOVE

    def removed():
        if branch.get_parent() is pipeline:
            pipeline.remove(branch)
        if done:
            done()
        return GLib.SOURCE_REMOVE

    def after_unlink():
        sink = branch.get_by_name(eos_sink) if eos_sink else None
        if sink is None:
            return finish()

        def on_event(pad, info):
            if info.get_event().type == Gst.EventType.EOS:
                branch.eos_reached = True
                GLib.idle_add(finish)
                return Gst.PadProbeReturn.DROP
            return Gst.PadProbeReturn.OK

        sink.get_static_pad("sink").add_probe(Gst.PadProbeType.EVENT_DOWNSTREAM, on_event)
        sinkpad.send_event(Gst.Event.new_eos())
        GLib.timeout_add(timeout_ms, finish)
        return GLib.SOURCE_REMOVE

    if teepad is None:
        GLib.idle_add(after_unlink)
        return

    def on_idle(pad, info):
        # Runs when the tee is not pushing on this pad
        if pad.is_linked():
            pad.unlink(sinkpad)
        GLib.idle_add(after_unlink)
        return Gst.PadProbeReturn.REMOVE

    teepad.add_probe(Gst.PadProbeType.IDLE, on_idle)


def branch_of(element: Optional[Gst.Object], pipeline: Gst.Pipeline) -> Optional[str]:
    """Name of the top-level branch bin that contains element, None for source elements."""
    names = (BRANCH_STREAM, BRANCH_STREAM_OUT, BRANCH_VISION, BRANCH_RECORD, BRANCH_PHOTO)
    top = None
    while element is not None and element is not pipeline:
        top = element
        element = element.get_parent()
    if top is None:
        return None
    name = top.get_name()
    if name in names:
        return name
    if name == "enc_t":
        return BRANCH_STREAM
    return None


def contains(container: Gst.Object, element: Optional[Gst.Object]) -> bool:
    while element is not None:
        if element is container:
            return True
        element = element.get_parent()
    return False


# ---- frame rate gates ----------------------------------------------------

class RateGate:
    """Buffer probe that drops frames by PTS down to `rate` frames/s; caps and
    timestamps are not changed. Before the MJPEG decoder it passes what the
    fastest open branch needs (0: nothing); in a branch it sets the branch rate.

    Used instead of videorate drop-only behind a valve: videorate keeps an
    output grid counted from the segment start, so after the valve was closed
    it passes every frame until the grid catches up, for as long as the gap was.
    """

    def __init__(self, source_fps: Optional[int], rate: Optional[int] = 0):
        self._src_period = 0
        self.set_source_fps(source_fps)
        self.rate = rate        # frames/s, 0 = closed, None = all frames
        self._next = None
        self.passed = 0
        self.dropped = 0
        # returns True while a frame must pass whatever the rate (pending photo)
        self.force: Optional[Callable[[], bool]] = None

    def set_source_fps(self, fps: Optional[int]):
        self._src_period = Gst.SECOND // fps if fps else 0

    def set_rate(self, rate: Optional[int]):
        if rate != self.rate:
            self.rate = rate
            self._next = None

    def probe(self, pad, info):
        rate = self.rate
        force = self.force
        if rate is None or (force is not None and force()):
            self.passed += 1
            return Gst.PadProbeReturn.OK
        if rate == 0:
            self.dropped += 1
            return Gst.PadProbeReturn.DROP
        pts = info.get_buffer().pts
        if pts == Gst.CLOCK_TIME_NONE:
            self.passed += 1
            return Gst.PadProbeReturn.OK
        period = Gst.SECOND // rate
        if self._next is not None and pts < self._next - 2 * period:
            # PTS went back (new segment, source restart); a frame in sequence
            # is less than 1.5 periods behind _next
            self._next = None
        # half a camera frame period absorbs PTS jitter
        tol = self._src_period // 2 if self._src_period else period // 4
        if self._next is not None and pts < self._next - tol:
            self.dropped += 1
            return Gst.PadProbeReturn.DROP
        if self._next is None or pts - self._next >= period:
            self._next = pts + period
        else:
            self._next += period
        self.passed += 1
        return Gst.PadProbeReturn.OK


def source_gate_rate(rates: Sequence[int], camera_fps: Optional[int]) -> Optional[int]:
    """Rate of the gate before the MJPEG decoder: 0 with no open branch, None for all frames.

    Least common multiple of the branch rates, so each branch gate gets frames
    at even intervals (10 and 15 from 30 fps need all 30; the maximum would
    give 15 fps, from which 10 fps alternates 67 and 133 ms).
    """
    rates = [r for r in rates if r]
    if not rates:
        return 0
    lcm = 1
    for r in rates:
        lcm = lcm * r // math.gcd(lcm, r)
    if camera_fps and (lcm >= camera_fps or camera_fps % lcm):
        return None
    return lcm


def find_by_factory(container: Gst.Bin, names: Sequence[str]) -> Optional[Gst.Element]:
    it = container.iterate_recurse()
    while True:
        ok, el = it.next()
        if ok != Gst.IteratorResult.OK:
            return None
        f = el.get_factory()
        if f is not None and f.get_name() in names:
            return el
