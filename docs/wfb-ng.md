# wfb-ng

The **wfb-ng** page runs the air side of a [wfb-ng](https://github.com/svpcom/wfb-ng) radio link on an RTL8812EU / RTL8822EU card in monitor mode. The link carries MAVLink, camera video and an IP tunnel for SSH to a ground station (GS).

The GS side will live in `ground-station/` of this repository and is not part of this release. Until then set up the GS separately; it must produce the bundle format described below and use the settings in [GS settings to match](#gs-settings-to-match).

## Installation

`deploy/install_wfb.sh` is called by `deploy/install_from_source.sh` and by the Raspberry Pi deploy script. Run it alone with `sudo deploy/install_wfb.sh`; `--force-driver` rebuilds an installed driver. Supported releases: Debian trixie and bookworm, Ubuntu noble, jammy and focal, on amd64, arm64 and armhf.

It installs:

- the headers of the running kernel: `linux-headers-<kernel release>`, on Jetson `nvidia-l4t-kernel-headers`;
- the kernel and headers meta-packages of the installed kernel, for example `linux-image-rpi-2712 linux-headers-rpi-2712` or `linux-image-amd64 linux-headers-amd64`; this upgrades the kernel when a newer one is available. Jetson L4T kernels have no meta-package and are not upgraded;
- the RTL88x2EU driver built with DKMS for every installed kernel of that flavour, so later kernel upgrades keep the driver;
- the wfb-ng package from `https://apt.wfb-ng.org/`, held with `apt-mark hold`, and `wfb_tun` built from the package's commit when the package lacks it;
- `/etc/NetworkManager/conf.d/99-wfb-unmanaged.conf` so NetworkManager ignores the card;
- `/etc/modprobe.d/10-wfb-rtl88x2eu.conf` with the driver options.

When a newer kernel than the running one is installed, the script writes `/run/reboot-required` and `install_from_source.sh` and `update.sh` end with a reboot notice. The card works after the reboot.

The driver repository, driver commit, wfb-ng version and apt component are pinned in `deploy/wfb/versions.env`. The wfb-ng service is disabled after the install; Rpanion enables it when a bundle is uploaded.

## Setup

1. GS, once: set the number of drones and the channel and `link_domain` of each drone, install, and generate one bundle per drone, `droneN.wfb`.
2. Drone, once: plug in the card with antennas fitted, open the **wfb-ng** page, choose `droneN.wfb` and press **Upload**. Uploading a bundle turns the link on.
3. Optional: set **Source** and **TX power** on the **wfb-ng** page.
4. Camera page: select **Stream Protocol** `wfb-ng`, codec H.264, and a bitrate at or below the shown `wfb-ng link max`.

Changed radio parameters or a new key need a new bundle from the GS, uploaded the same way. Upload it on the ground; over the tunnel the session drops. TX power can be changed at any time.

## Bundle format

`droneN.wfb` is a UTF-8 JSON file of at most 16384 bytes:

```json
{
  "format": "rpanion-wfb/1",
  "drone": 3,
  "link_domain": "imav3",
  "radio": {"channel": 165, "bandwidth": 20, "region": "BO", "mcs": 1,
            "stbc": 1, "ldpc": 0, "short_gi": false},
  "tunnel_ifaddr": "10.5.3.2/24",
  "wfb_version": "26.8.27.51673",
  "codec": "H264",
  "video_max_kbps": 3466,
  "drone_key": "<base64 of drone.key>"
}
```

| Field | Rule |
| --- | --- |
| `format` | exactly `rpanion-wfb/1` |
| `drone` | integer 1 to 254 |
| `link_domain` | 1 to 32 characters: letters, digits, `_`, `-` |
| `radio.channel` | integer 1 to 7125 |
| `radio.bandwidth` | 10 or 20; 5 and 40 are rejected |
| `radio.region` | two characters, uppercase letters or digits |
| `radio.mcs` | integer 0 to 7 |
| `radio.stbc` | integer 0 to 3 |
| `radio.ldpc` | 0 or 1 |
| `radio.short_gi` | `true` or `false` |
| `tunnel_ifaddr` | IPv4 address with prefix length 8 to 30, for example `10.5.3.2/24` |
| `wfb_version` | string of at most 64 characters |
| `codec` | `H264` or `H265` |
| `video_max_kbps` | integer 0 to 100000, or `null` when video is off for this drone |
| `drone_key` | base64 of the 64-byte `drone.key` |

A `wfb_version` that differs from the installed package is shown as a warning and the bundle is accepted. Any other violation rejects the whole bundle with an error message.

After an upload the page shows drone number, link domain, channel, bandwidth, region, MCS, STBC, LDPC, short GI, tunnel address, a fingerprint and a key hash. The fingerprint is the first 16 hex characters of the sha256 of the string `WIFI_CHANNEL=<channel>|BANDWIDTH=<bandwidth>|WIFI_REGION=<region>|MCS_INDEX=<mcs>|STBC=<stbc>|LDPC=<ldpc>|SHORT_GI=<True or False>|LINK_DOMAIN=<link_domain>|`, the same value the GS installer prints. Compare it with the GS to confirm both ends match. The key hash is the first 16 hex characters of the sha256 of the key.

## GS settings to match

| Setting | Value |
| --- | --- |
| Radio: channel, bandwidth, region, MCS, STBC, LDPC, short GI | as in the bundle |
| `link_domain` | one per drone, as in the bundle |
| Key pair | the GS holds `gs.key`; the drone's `drone.key` is in the bundle |
| Tunnel subnet | `10.5.N.0/24` for drone N; the drone is `10.5.N.2` |
| `VIDEO_CODEC` | `h264` |
| wfb-ng version | as in `deploy/wfb/versions.env` |

The drone renders these FEC settings into `/etc/wifibroadcast.cfg`; the GS must use the same:

| Stream | FEC k/n | Timeout |
| --- | --- | --- |
| mavlink | 1/2 | 30 |
| tunnel | 1/2 | 20 |
| video | 8/12 | none |

The mavlink stream uses `inject_rssi = True` and `mavlink_sys_id = 3`.

## Paths

| Path | Drone | Ground station |
| --- | --- | --- |
| MAVLink | mavlink-router endpoint `wfb`, UDP `127.0.0.1:14543`, added while the link is enabled | UDP 14550 |
| Video | RTP to `127.0.0.1:5602`, payload type 96 for H.264, 97 for H.265, MTU 1400 | UDP 5600, or RTSP on port 8554 |
| SSH, web UI | tunnel address `10.5.N.2` | through the GS |

Ports 14543 and 5602 are reserved and cannot be used for a UDP output, the UDP server or the UDP input. With transport `wfb-ng` the camera sends no `VIDEO_STREAM_INFORMATION`; open the video on the GS.

## Laptop on the GS hotspot

- QGroundControl: UDP connection to `<GS IP>:<MAVLink port of drone N>`.
- Video: `rtsp://<GS IP>:8554/<path of drone N>`.
- SSH: add to `~/.ssh/config` and run `ssh droneN`:

```
Host droneN
    HostName 10.5.N.2
    User pi
    ProxyJump gs@gs.local
```

- Web UI: `ssh -L 3001:10.5.N.2:3001 droneN`, then open `http://localhost:3001`.

## Page layout

| Control | Function |
| --- | --- |
| **Package** | `Installed <version>` or `Not installed` |
| **Radio** | detected cards (driver `rtl88x2eu`) or `No card` |
| **Link** | `Active` or `Inactive` |
| **Signal** | RSSI and SNR per antenna of packets from the GS, or `No signal` |
| **Lost (60 s)** | packets from the GS lost on air in the last 60 s, in percent of the packets due, and how many of them FEC recovered; the difference is lost for good |
| **Video** | camera rate, rate on air with FEC, packets dropped by the transmitter per second |
| **Card** | RF temperature of the card |
| Bundle values | read-only values of the uploaded bundle |
| **Upload** | choose a bundle and upload it |
| **Enable** | link on or off; unavailable until a bundle is installed |
| **Source** | `USB` or `External` |
| **TX power** | mBm (dBm x 100), 0 to 3150 |
| **Save** | apply source and TX power |

A card plugged in after boot starts the link without a reboot. All detected cards are used.

The statistics come from the wfb-server JSON API on `127.0.0.1:8102` and are shown while the link is active. Quality of the drone to GS direction is visible only on the GS (`wfb-cli gs`, RADIO_STATUS in the GCS). A rising `dropped` count means the video rate is above what the link carries.

## TX power

| Source | Default | Limit shown |
| --- | --- | --- |
| USB | 500 | 800 |
| External | 1500 | 2000 |

On first run the source is `USB` and TX power 500. Source and TX power are saved together with **Save**; changing the source does not change TX power. The limits are labels; any value up to 3150 can be saved. Select `External` only when the card is powered from a supply other than the CM5 USB port.

**Save** rewrites the configuration and restarts the link when it is enabled.

## Camera

The `wfb-ng` option appears under **Stream Protocol** while the link is enabled, or when it is the saved value. It sends the RTP stream to `127.0.0.1:5602` and has no address or port fields. Resolution, frame rate, stream size, codec and rotation work as for RTSP.

The **Max Bitrate** field shows `wfb-ng link max` from `video_max_kbps` in the bundle. A bitrate above it is highlighted, not blocked. With transport wfb-ng the compression follows `codec` from the bundle, and the other codec is not selectable. A bundle with `video_max_kbps` null disables the wfb-ng transport.

With the link disabled and transport `wfb-ng` the camera shows `wfb-ng disabled` and does not stream. It starts when the link is enabled.

## Permissions

`rpanion-system wfb apply|importkey|enable|disable|restart` run as root through sudoers rules from `deploy/configure_system.sh`. The helper validates every argument with the rules above and renders `/etc/wifibroadcast.cfg` itself. The key is installed as `/etc/drone.key`, mode 0600. **Enable** and **Disable** act on `wifibroadcast@drone` and `wifibroadcast.service`; the link starts at boot without Rpanion-server.

Reset settings on the System page disables the link and removes `/etc/wifibroadcast.cfg` and `/etc/drone.key`. Upload the bundle again afterwards.

The card and the tunnel interface are not listed on the Network page.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Not installed` | `sudo deploy/install_wfb.sh`; `dpkg -l wfb-ng` |
| `No card` | `lsmod \| grep 8812eu`; `dkms status`; replug the card |
| `Inactive` after upload | `systemctl status wifibroadcast@drone`; `journalctl -u wifibroadcast@drone` |
| No link to the GS | compare fingerprint and key hash with the GS |
| Camera shows `wfb-ng disabled` | press **Enable** on the **wfb-ng** page |
| Reboots or card drops at high TX power | lower TX power, or power the card externally and set **Source** to `External` |
