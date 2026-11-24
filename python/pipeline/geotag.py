"""EXIF GPS tags: from a position given by the caller (camera producer) or the position file (photovideo.py)."""
import json
import os
import sys
from typing import Callable, Optional

try:
    import piexif
    HAS_PIEXIF = True
except ImportError:
    piexif = None
    HAS_PIEXIF = False

GPS_FILE = "/tmp/rpanion_gps.json"


def to_deg(value, loc):
    """Decimal degrees to EXIF rationals ((deg, 1), (min, 1), (sec*100, 100)) and the N/S or E/W reference."""
    if value < 0:
        loc_value = loc[1]
    else:
        loc_value = loc[0]
    abs_value = abs(value)
    deg = int(abs_value)
    t1 = (deg, 1)
    minutes = int((abs_value - deg) * 60)
    t2 = (minutes, 1)
    sec = round((abs_value - deg - minutes / 60) * 3600 * 100)
    t3 = (sec, 100)
    return (t1, t2, t3), loc_value


def read_position(gps_file: str = GPS_FILE) -> Optional[dict]:
    """{"lat", "lon", "alt", ...} or None when the file is missing or unreadable."""
    try:
        with open(gps_file, "r") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or "lat" not in data or "lon" not in data:
        return None
    return data


def _stdout(msg: str):
    print(msg, flush=True)


def _stderr(msg: str):
    print(msg, file=sys.stderr, flush=True)


def geotag_image(filepath: str, gps_file: str = GPS_FILE, position: Optional[dict] = None,
                 remove: bool = False, log: Callable[[str], None] = _stdout,
                 log_error: Callable[[str], None] = _stderr) -> bool:
    """Writes the GPS IFD into the JPEG at filepath. True when tagged.

    position: taken instead of reading gps_file. remove: delete gps_file after tagging.
    """
    if not HAS_PIEXIF:
        log("EXIF library not available. Skipping geotag.")
        return False
    data = position if position is not None else read_position(gps_file)
    if data is None:
        log("GPS coordinate data not found in {0}".format(gps_file))
        return False
    try:
        if data["lat"] == 0 and data["lon"] == 0:
            log("Warning: GPS Lat/Lon are 0.0 (No Fix). Skipping geotag.")
            return False

        lat_deg, lat_ref = to_deg(data["lat"], ["N", "S"])
        lon_deg, lon_ref = to_deg(data["lon"], ["E", "W"])
        gps = {
            piexif.GPSIFD.GPSLatitudeRef: lat_ref,
            piexif.GPSIFD.GPSLatitude: lat_deg,
            piexif.GPSIFD.GPSLongitudeRef: lon_ref,
            piexif.GPSIFD.GPSLongitude: lon_deg,
        }
        # MSL; None: unknown, no altitude tags
        alt = data.get("alt", 0)
        if alt is not None:
            gps[piexif.GPSIFD.GPSAltitudeRef] = 0 if alt >= 0 else 1
            gps[piexif.GPSIFD.GPSAltitude] = (int(abs(alt) * 100), 100)

        exif_dict = piexif.load(filepath)
        exif_dict["GPS"] = gps
        piexif.insert(piexif.dump(exif_dict), filepath)
        log("Geotagged image with Lat: {0}, Lon: {1}".format(data["lat"], data["lon"]))
        if remove:
            os.remove(gps_file)
        return True
    except Exception as e:
        log_error("Error Geotagging: {0}".format(e))
        return False
