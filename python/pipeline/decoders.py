"""H.264/H.265 decoder choice for the vision branch of encoded sources."""
from typing import Callable, List, NamedTuple, Optional, Sequence

CANDIDATES = {
    # avdec_h265 before v4l2slh265dec: faster on Pi 5 and drops damaged frames (docs/video.md, IP camera decoder)
    "H265": ("nvv4l2decoder", "vah265dec", "avdec_h265", "v4l2slh265dec", "libde265dec"),
    "H264": ("v4l2slh264dec", "v4l2h264dec", "nvv4l2decoder", "vah264dec", "avdec_h264", "openh264dec"),
}

# Elements after the decoder that bring frames to system memory (docs/video.md, IP camera decoder)
POST_CHAIN = {
    "nvv4l2decoder": ("nvvidconv", "video/x-raw"),
    "vah264dec": ("video/x-raw",),
    "vah265dec": ("video/x-raw",),
}

CODEC_LABEL = {"H264": "H.264", "H265": "H.265"}


class Decoder(NamedTuple):
    name: str
    post: Sequence[str]

    def description(self, element_name: str = "vis_dec") -> str:
        return " ! ".join(["{0} name={1}".format(self.name, element_name)] + list(self.post))


def available(codec: str, find: Optional[Callable] = None) -> List[Decoder]:
    """Decoders for codec present on this system, in order of preference."""
    if find is None:
        import gi
        gi.require_version("Gst", "1.0")
        from gi.repository import Gst
        find = Gst.ElementFactory.find
    return [Decoder(name, POST_CHAIN.get(name, ())) for name in CANDIDATES.get(codec, ()) if find(name)]


def pick_decoder(codec: str, find: Optional[Callable] = None, exclude: Sequence[str] = ()) -> Optional[Decoder]:
    """First available decoder for codec that is not in exclude, or None."""
    for dec in available(codec, find):
        if dec.name not in exclude:
            return dec
    return None


def no_decoder_error(codec: str) -> str:
    return "no decoder for {0}".format(CODEC_LABEL.get(codec, codec))
