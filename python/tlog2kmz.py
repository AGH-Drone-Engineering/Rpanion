#!/usr/bin/env python3
"""
Heavily based on ArduPilot tools code.

Requires mav2gpx from pymavlink

"""

import glob
import os
import shutil
import subprocess
import sys
import timeit
import zipfile
from datetime import datetime
import argparse


def run_cmd(cmd):
    """Run a command given as an argument list."""
    print("Running: %s" % " ".join('"%s"' % x for x in cmd))
    subprocess.check_call(cmd)


def mavtogpx_filepath():
    """Get mavtogpx script path."""
    # Check same bin dir as the running Python first (covers venv usage)
    candidate = os.path.join(os.path.dirname(sys.executable), 'mavtogpx.py')
    if os.path.exists(candidate):
        return candidate
    # Fall back to PATH search (covers system/user installs)
    found = shutil.which('mavtogpx.py')
    if found:
        return found
    raise FileNotFoundError("mavtogpx.py not found. Install pymavlink: pip install pymavlink")


def remove(path):
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def convert_tlog(m, kmzdir):
    """Convert one tlog to <kmzdir>/<tlog name>.kmz. Returns an error string or None."""
    name = os.path.basename(m)
    gpx = m + '.gpx'
    kml = m + '.kml'
    kmz = os.path.join(kmzdir, name + '.kmz')
    part = kmz + '.part'
    step = 'mavtogpx'
    try:
        run_cmd([sys.executable, mavtogpx_filepath(), m])
        step = 'gpsbabel'
        run_cmd(['gpsbabel', '-i', 'gpx', '-f', gpx,
                 '-o', 'kml,units=m,floating=1,extrude=1', '-F', kml])
        step = 'zip'
        with zipfile.ZipFile(part, 'w', zipfile.ZIP_DEFLATED) as z:
            z.write(kml, arcname=name + '.kml')
        os.replace(part, kmz)
        return None
    except subprocess.CalledProcessError as e:
        return "{}: {} exit code {}".format(name, step, e.returncode)
    except OSError as e:
        return "{}: {} {}".format(name, step, e.strerror or e)
    finally:
        for path in (gpx, kml, part):
            remove(path)


def convert_tlog_files(folder, kmzdir):
    """Convert any finished tlog files to KMZ."""
    mavlog = glob.glob(os.path.join(folder, "*.tlog"))
    if not mavlog:
        return True
    os.makedirs(kmzdir, exist_ok=True)
    latest_file = max(mavlog, key=os.path.getctime)
    kmz_names = {os.path.basename(k) for k in glob.glob(os.path.join(kmzdir, "*.kmz"))}
    passed = True
    for m in mavlog:

        # Do not reprocess a TLOG when it is the latest
        if m == latest_file:
            print("[tlog2kmz.py] Ignoring {file} seens being in use.".format(file=m))
            continue

        # Do not reprocess a TLOG
        if os.path.basename(m) + '.kmz' in kmz_names:
            continue

        error = convert_tlog(m, kmzdir)
        if error:
            print("[tlog2kmz.py] " + error, file=sys.stderr)
            passed = False

        # TO DO: enable PNG files from missions:
        # this command runs quite well but needs MAVProxy as a module. May some conversation necessary.
        # run_cmd("../MAVProxy/MAVProxy/tools/mavflightview.py --imagefile=%s.png %s" % (m, m))
    return passed


def main():
    parser = argparse.ArgumentParser(description='Convert tlog files to KMZ format')
    parser.add_argument('folder', help='folder containing tlog files')
    parser.add_argument('kmzdir', help='folder for the converted kmz files')
    args = parser.parse_args()

    starttime = timeit.default_timer()
    print("[tlog2kmz.py] Starting:", starttime)

    run_result = convert_tlog_files(args.folder, args.kmzdir)

    print("[tlog2kmz.py] Passed = {passed} | Time = {time} seconds | now = {now}".format(passed=run_result, time=(timeit.default_timer() - starttime), now=(datetime.now())))
    sys.exit(0 if run_result else 1)


if __name__ == "__main__":
    main()
