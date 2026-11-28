<div align="left">

![Build Status](https://github.com/stephendade/Rpanion-server/actions/workflows/unitests.yml/badge.svg)![Package Status](https://github.com/stephendade/Rpanion-server/actions/workflows/package.yml/badge.svg)![Coverage Status](https://coveralls.io/repos/github/stephendade/Rpanion-server/badge.svg)

</div>

User Documentation is at https://www.docs.rpanion.com/software/rpanion-server

<p float="left">
<img src="https://raw.githubusercontent.com/stephendade/Rpanion-server/master/images/controller.png" width="200">
<img src="https://raw.githubusercontent.com/stephendade/Rpanion-server/master/images/network.png" width="200">
<img src="https://raw.githubusercontent.com/stephendade/Rpanion-server/master/images/video.png" width="200">
</p>

# Rpanion-server

This is a node.js based server for companion computers used in Mavlink-based vehicles (ie Ardupilot, PX4).

It presents a web-based interface (running on the companion computer), where system settings such as network,
telemetry and video streaming can be configured from.

Other functions such as log file management, NTRIP input and PPP connections are also supported.

## Supported Boards

| Board | Compatible OS |
|-------|--------------|
| Raspberry Pi 3B or later| Raspberry Pi OS, Ubuntu 22.04 LTS |
| Nvidia Jetson Orin | Ubuntu 22.04 LTS |
| Orange Pi Zero 3 | Ubuntu 24.04 LTS |
| Libre Computer Le Potato | Raspberry Pi OS |

On the [Libre Computer Le Potato](https://libre.computer/products/aml-s905x-cc/), Rpanion-server is compatible with their flavor of [Raspberry Pi OS](https://distro.libre.computer/ci/raspbian/).

> [!NOTE]
> Some users may have issues connecting to the UART on the Raspberry Pi 3B+. Further details and configuration fixes are at https://github.com/stephendade/Rpanion-server/issues/215#issuecomment-2049058406.

> [!NOTE]
> For the Raspberry Pi CM4, Wifi AP performance is typically poor when using the
> internal antenna. It is recommended to use an external antenna. Additionally
> any CSI cameras will not be autodetected. See [here](https://forums.raspberrypi.com/viewtopic.php?t=352540) for more details.


## Features

Rpanion-server allows the user to configure:

- Flight Controller telemetry routing to udp outputs
- Video Streaming via an RTSP server
- Network configuration
- NTRIP Streaming
- Logging (tlog, bin and terminal session logs)

## Drone facade

`rpanion_drone` is a Python package for scripts on the drone: `d.fc` controls the autopilot over MAVLink (pymavlink) and `d.camera` reads frames from the onboard vision buffer. No installation is needed; the `.deb` makes `python3 script.py` work in any directory.

```python
from rpanion_drone import Drone, FlightMode

with Drone() as d:
    d.fc.set_mode(FlightMode.EXTERNAL)
    d.fc.arm()
    d.fc.takeoff(5)
    frame = d.camera.read(timeout=1.0)
    pose = d.fc.pose_at(frame.stamp)
    d.fc.move(forward=2, right=0, up=0)
    d.fc.land()
```

See [packages/rpanion-drone/README.md](packages/rpanion-drone/README.md) for the API and autopilot setup, and [docs/video.md](docs/video.md) for the video pipeline and vision buffer.

## Log directories

Logs and media are stored in ``/etc/rpanion-server/logs/``: ``telemetry`` (.tlog), ``bin`` (.bin), ``kmz``,
``terminal`` and ``media`` (photos and videos). An update moves files from the earlier ``flightlogs/`` and
``media/`` directories (``server/migrate-logs.sh``).

## Installing

Rpanion-server has pre-built debian packges for arm64 platforms (Jetson, Raspberry Pi, etc). This
is the easiest way to get started. The packages are available from the "Releases" page.

### Disk Images

Disk images for the Raspberry Pi 5 and CM5, with the Wi-Fi access point and default users set up, are on the
"Releases" page. This is the recommended install for these boards. How the images are made: [docs/releasing.md](docs/releasing.md).

### Installation from deb package

This method installs rpanion-server (and pre-requisities) on an existing system.

First install the required packages:

```
sudo apt install -y gstreamer1.0-plugins-good libgstrtspserver-1.0-0 gir1.2-gst-rtsp-server-1.0
sudo apt install -y gstreamer1.0-plugins-base-apps gstreamer1.0-plugins-ugly gstreamer1.0-plugins-bad gstreamer1.0-libav
sudo apt install -y network-manager python3 python3-gst-1.0 python3-pip dnsmasq iw avahi-daemon
sudo apt install -y python3-lxml python3-numpy gpsbabel zip gstreamer1.0-x ppp python3-venv
sudo apt install -y python3-opencv python3-yaml v4l-utils python3-setuptools python3-wheel tmux
```

If running on RasPiOS, install the libcamera drivers:

```
sudo apt install -y gstreamer1.0-libcamera python3-picamera2 python3-libcamera python3-kms++
```

If running on a NVIDIA Jetson Orin, install the hardware accelerated gstreamer packages:
```
sudo apt install -y nvidia-l4t-gstreamer
```

Install Nodejs (from https://deb.nodesource.com/):
```
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
sudo apt-get install -y nodejs
```


To (optionally) use the Zerotier and/or Wireguard VPN's, install as follows:

```
curl -s https://install.zerotier.com | sudo bash
sudo apt install wireguard wireguard-tools
```

Download Rpanion-server from the releases page, then install Rpanion-server:
```
wget https://github.com/stephendade/Rpanion-server/releases/download/v1.0.0/rpanion-server_1.0.0_arm64.deb
sudo dpkg -i rpanion-server_1.0.0_arm64.deb
```

For device-specific configurations, see the ``./deploy`` folder for Jetson, X86 and Raspberry Pi (RasPiOS and Ubuntu) scripts.

After installation, Rpanion-server will be available at http://<device_ip>:3001

### Raspberry Pi notes

The Raspberry Pi Zero W(1) and Raspberry Pi 2 are not supported from version 0.10.0 onwards.

Note the CSI camera does not currently work on Ubuntu 22.04 and 24.04, due to incompatibilities with the Raspberry Pi.

Note the GPIO UARTs are not currently working with Ubuntu 24.04.

Ubuntu 24 requires a workaround to install ``python3-dev`` due to package versioning issues:
```
sudo apt install zlib1g=1:1.3.dfsg-3.1ubuntu2 zlib1g-dev=1:1.3.dfsg-3.1ubuntu2
```

If an older version of the Raspberry Pi OS is used (Buster, V10 or below), the ``gst-rpicamsrc`` Gstreamer element
must be installed. See https://github.com/thaytan/gst-rpicamsrc for install instructions.

### Libre Computer AML-S905X-CC aka 'Le Potato' notes

If using a usb to serial converter, you might need to modify permissions of the device.

**Temporary device permission update**

```
sudo chmod 666 /dev/ttyACM0
```

**Persistent device permission update**

Follow the steps on this site for your specific device:
https://www.xmodulo.com/change-usb-device-permission-linux.html

## Building and Running in development mode

Follow the scripts in the ``/deploy`` folder for your selected platform to set up the
development environment.

Then run the ``devExtras.sh`` file to download a compiled ``mavlink-router`` binary.

Running in development mode allows for any code changes to trigger a restart of Rpanion-server. 

Rpanion-server consists of a node.js server running on port 3001 and a React frontend application
running on port 3000 in development mode. 

Run both applications (front and back end) together, use the command:

```bash
npm run dev
```

It is important to *only* use ``npm run dev`` during development, as it will skip
the user login and authentication checks.

At this point, the website will be active at ``http://<ip of device>:3000``

The terminal is disabled in this mode because it needs the login checks. ``node-pty`` has no prebuilt binary for
Linux and is compiled by ``npm install``, which needs ``g++``, ``make`` and ``python3`` (``build-essential``).

## Packaging

Build the deb package with ``deploy/build_deb.sh``, see [docs/releasing.md](docs/releasing.md#building-the-deb).

## Default username and password

Rpanion-server has access control in place to prevent unauthorised users from
making changes to the system via the GUI.

The access control does *not* apply to any MAVLink or video streams

The default username is ``admin`` and password ``admin``. Change it on first use
on the "Device Settings" page.

Usernames and passwords are stored in ``/etc/rpanion-server/config/user.json`` (``config/user.json`` in
development mode). Restoring the file from the .deb package (``config/user.json`` in this repository)
resets the users to ``admin``/``admin``.

If Rpanion-server runs in a trusted network or you ensure access control by other means, you can choose to disable the built-in access control by setting an environment variable `DISABLE_AUTH=1` on the node process, e.g. in the systemd `rpanion-server.service`.

## Device name and SSH password

Rpanion images ship with these defaults:

| Setting | Default |
| --- | --- |
| Device name | ``rpanion`` (``rpanion.local``) |
| SSH | user ``pi``, password ``raspberry`` |
| Web GUI | user ``admin``, password ``admin`` |
| Wi-Fi access point | SSID ``rpanion``, password ``rpanion123`` |

Change them on first use: the access point on the "Network" page, the others on the "Device Settings"
("System") page. The "Device Settings" page changes:

- the device name: hostname and mDNS name (``<name>.local``). On saving, the page asks whether to set the
  SSID of the ``WiFiAP`` access point to the same name (recommended).
  1-32 characters, lowercase letters, digits and hyphens, not only digits, not ``localhost``.
  The change is applied as a whole or rolled back. An active access point restarts with the new SSID
  a few seconds later, which disconnects its clients.
- the SSH password of user ``pi`` (8-64 characters)
- the Web GUI users

Give each drone on the same network its own name. Two drones that both still use ``rpanion`` are renamed
by mDNS to ``rpanion.local`` and ``rpanion-2.local`` in start-up order. Configure new drones one at a time.

The settings are applied by ``/usr/local/sbin/rpanion-system``, installed by the .deb package and by
``deploy/configure_system.sh``. ``deploy/configure_system.sh`` also installs an ``ssh.service`` drop-in that
generates missing SSH host keys; ``deploy/clean_image.sh`` (run by the image scripts, see [docs/releasing.md](docs/releasing.md)) removes the
host keys from the image only when the drop-in is present. If the Web GUI is not reachable, the name and password can be changed
on the SD card before the first boot by editing ``user-data`` on the boot partition (``hostname:`` and ``user:``).

## Terminal

The "Terminal" page opens a shell of user ``pi`` (UID 1000, no password) in the browser, for example to
run ``main.py`` for image processing and mission control. The shell runs in a tmux session served by
``rpanion-terminal.service``. The session outlives the browser tab, a lost connection and a restart of
Rpanion-server; reconnecting attaches to the running session. It is started with "Start session" and ended
with "Stop session" (or ``sudo systemctl stop rpanion-terminal``). The terminal needs the access control of the
Web GUI and is refused when ``DISABLE_AUTH=1``.

Tabs ("+" opens one, "×" closes it, at most 8; double-click a tab or use Rename in its right-click menu to change
the name, an empty name returns to automatic naming) are the windows of the tmux session ``main`` and are shared by all
browsers and SSH clients. Each browser has its own tmux session in the group ``main`` (named ``web-<id>``, removed
when the browser disconnects), so every browser keeps its own selected tab. The last tab cannot be closed; ending
its shell with ``exit`` ends the session, and the next connection starts a new one. Tab names are up to 32
characters and are shared with SSH clients and other browsers.

Up to 10 browsers can be connected at once. Logging out closes only the terminal connections opened with that
login (other browsers logged in as the same user stay connected); deleting a user closes all of that user's
connections. A browser that loses its connection is detached after about 10 s. The session keeps running in all
cases.

The same session can be used over SSH: ``tmux -S /run/rpanion-terminal/tmux.sock attach``. If tmux is updated with
apt while a session runs, a new client may not connect to the old server; "Stop session" fixes that.

Keys as in Linux terminal emulators: Ctrl+C sends SIGINT, Ctrl+Shift+C copies the selection, Ctrl+Shift+V pastes
(Ctrl+Insert and Shift+Insert also work). Dragging selects text in the browser. The mouse wheel scrolls the tmux
history (or sends arrow keys to full-screen programs); scrolling back to the bottom leaves the history view.

### Session logs

The text of every browser terminal tab (not SSH sessions) is written to
``/etc/rpanion-server/logs/terminal/<date>_<time>_<tmux pid>_p<pane number>.log``, one file per pane. Files are
raw terminal output and are synced to the card every 5 s when data was written. A file is limited to 20 MB (the
next one gets the suffix ``-2``), logging pauses and the oldest logs not in use are deleted while free space on the card is below 2 GiB
(``RPANION_TERMINAL_LOG_MIN_FREE``, bytes). Logging is on by
default; "Terminal Logs" on the "Flight Logs and Media" page switches it off (creates
``logs/terminal/.disabled``), deletes inactive logs and downloads a log with escape sequences removed. Logs are
available only after login.

The directory belongs to ``rpanion`` with the group of user 1000 and mode ``2770``; ``deploy/configure_system.sh``
and the .deb postinst set that. tmux starts ``log-pane.py`` for each pane through ``pipe-pane -o`` hooks in
``/usr/local/lib/rpanion-terminal/log.conf``.

### Out of memory

There is no memory limit: programs of user ``pi`` (this terminal and SSH sessions, ``user-1000.slice``) can use
all RAM. When memory runs out, the kernel OOM killer stops the process with the highest score, normally the one
using the most memory (``main.py``). Rpanion-server and its child processes (mavlink-router, video) have
``OOMScoreAdjust=-900`` and are not chosen; the terminal session keeps running (``OOMPolicy=continue``). Each kill
is counted on the Terminal page and sent to the ground station as a STATUSTEXT message.

Processes of user ``pi`` do not use swap (``MemorySwapMax=0`` on ``user-1000.slice``), so a leak reaches the OOM
killer instead of first filling zram. Before the kill the kernel reclaims cache from all processes, which can slow
the whole system for some seconds; ``MemoryLow=512M`` on ``rpanion-server.service`` (and on ``system.slice``, which
it requires) keeps the memory of Rpanion-server in RAM during that phase. A leak spread over many small processes
is handled one process at a time.

These settings are systemd drop-ins installed by ``deploy/configure_system.sh``. ``MemorySwapMax``, ``MemoryLow``
and the memory display on the page need the kernel memory cgroup controller. Jetson and plain Debian enable it by
default. The Raspberry Pi firmware passes ``cgroup_disable=memory``; ``deploy/configure_system.sh`` appends
``cgroup_enable=memory`` to ``/boot/firmware/cmdline.txt`` (reboot required). Set ``RPANION_SKIP_CMDLINE=1`` to skip
that edit. Whether Jetson memory allocated through nvmap/CUDA is counted is not verified.

CPU is not limited. The software video encoder of Rpanion-server runs with ``nice -n 10``, so mavlink-router is served first.

The terminal files and units are installed by ``deploy/configure_system.sh`` (disk images); the .deb package
installs the sudoers rules and the helper only.

The sudoers rules let the ``rpanion`` user run ``tmux -N -S /run/rpanion-terminal/tmux.sock *`` as user 1000. The
tab list is read with ``list-windows`` every 3 s per browser; that one command has ``!log_allowed, !pam_session`` in
sudoers, so it adds nothing to the journal. All other tmux commands (new, close, rename and select tab) are logged
as usual. ``tmux.conf`` sources ``/usr/local/lib/rpanion-terminal/log.conf`` if it exists, for session logging
(``deploy/rpanion-terminal-log.conf``); the directory belongs to root because tmux runs that file as user 1000.

### Recommendations for programs run from the terminal

- Add a watchdog on the flight controller (for example a Lua script that checks a heartbeat of ``main.py``). The
  ``GUID_TIMEOUT`` parameter does not cover position targets.
- Log to a file as well: terminal logs are deleted oldest first when free space drops below 2 GiB and can be switched off.
- Handle SIGHUP like SIGTERM. Stopping the session sends SIGTERM to all processes of the session (including ``&``,
  ``nohup`` and ``setsid`` ones) and waits up to 13 s for them to exit before the rest is killed; use that time to
  clean up.

## Tests

Unit tests are split into separate commands for the frontend (ReactJS) and backend.

Unit tests can be run with the command:

```bash
npm run testback
npm run testfront
```

Code coverage statistics are automatically calculated for the backend tests.

Linting (via eslint) is available via:

```bash
npm run lint
```

## Releasing

Use ``npx npm-check-updates -u`` to update nodejs libraries.

Use ``npm version minor`` to create a new release commit.

Then update the changelog.md and amend this to the commit.

Then "git push --tags" to create the release PR.

Building the deb, updating the master device and making disk images: [docs/releasing.md](docs/releasing.md).

