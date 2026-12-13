# wfb-ng

Digital radio link between the drone and one ground station (GS) with [wfb-ng](https://github.com/svpcom/wfb-ng) on RTL8812EU / RTL8822EU cards in monitor mode. The link carries MAVLink, camera video and an IP tunnel for SSH and the drone web UI.

- Drone: the **wfb-ng** page of Rpanion.
- GS: a Raspberry Pi with the app in [`ground-station/`](../ground-station/), web UI on port 80.
- Pairing: the GS generates a bundle file `drone1.wfb` with the radio settings and the drone key; the drone takes it on upload.

## Installation

### Ground station

Raspberry Pi 4 or 5, Raspberry Pi OS trixie or bookworm, one RTL8812EU card. Plug in the card with antennas fitted before running the script; the drone does not have to be on.

```
git clone <repository URL> Rpanion-server
cd Rpanion-server/ground-station
sudo ./install.sh
```

The script installs:

- the packages, the driver and wfb-ng, see [Supported systems](#supported-systems);
- Node.js 24 from NodeSource when the installed Node.js is older than 20.19, is 21.x or 22.x before 22.12, or has no npm;
- the network profiles `Ethernet-Client`, `Ethernet-Server` and the `WiFiAP` hotspot from [network.md](network.md#profiles-created-by-the-deploy-scripts), with Wi-Fi power save off; the default wired profile of the system is removed when it does not carry the current connection;
- the web app, its services and the files listed in [GS files](#gs-files);
- the key pair, on the first run.

It ends with `check.sh`, see [Troubleshooting](#troubleshooting).

Update: `git pull`, then `sudo ./install.sh` again. Keys, settings, users and network profiles are kept.

### Drone

Rpanion installs wfb-ng with `deploy/install_from_source.sh`, so `deploy/update.sh` on an installed drone and the Raspberry Pi deploy script include it. The `.deb` package does not include wfb-ng: run `sudo deploy/install_wfb.sh` from a clone of this repository. `--force-driver` rebuilds an installed driver.

### Supported systems

The drone and the GS install the driver and wfb-ng with `deploy/install_wfb.sh`. Supported: Debian trixie and bookworm, Ubuntu noble, jammy and focal; amd64, arm64 and armhf.

It installs the headers of the running kernel, the kernel and headers meta-packages, the RTL88x2EU driver with DKMS, wfb-ng from `https://apt.wfb-ng.org/` held at the version pinned in `deploy/wfb/versions.env`, and the NetworkManager and driver options files. The card is named `wfb0`, so the onboard Wi-Fi is always `wlan0`. The meta-packages can upgrade the kernel; after a kernel upgrade or changed driver options the GS installer, `install_from_source.sh` and `update.sh` end with `Reboot required: sudo reboot`.

## Setup

1. GS: open `http://<GS name>.local`, log in with `admin` / `admin` and change the password on the **System** page.
2. GS, **Radio** page: set the channel, modulation, codec and TX power, then **Save**.
3. GS, **Link** page: **Download bundle**, enter the password again, save `drone1.wfb`.
4. Drone: plug in the card with antennas fitted. **wfb-ng** page: choose `drone1.wfb`, **Upload**. The upload turns the link on.
5. Drone, **Camera** page: **Stream Protocol** `wfb-ng`, the codec set on the GS, bitrate at or below the `wfb-ng link max` shown on the GS **Radio** page.
6. Compare the fingerprint on the drone **wfb-ng** page with the GS **Link** page; equal values mean equal radio settings.

Upload a bundle on the ground: over the tunnel the session drops when the link restarts.

## Use

Laptop on the GS network: its Wi-Fi network, the `rpanion` hotspot or Ethernet.

| Item | Address |
| --- | --- |
| GCS | UDP `<GS>:14551` |
| Video | `rtsp://<GS>:8554/drone1` |
| SSH to the drone | `ssh -J pi@<GS> pi@10.5.1.2` |
| Drone web UI | `ssh -L 3001:10.5.1.2:3001 pi@<GS>`, then `http://localhost:3001` |

The GS **Link** page shows these addresses with **Copy** buttons.

GCS: add `<GS>:14551` as a UDP server address; in QGroundControl a UDP comm link, in Mission Planner `UDPCl`.

### GS pages

| Page | Content |
| --- | --- |
| Link | link state, signal, packets received per second including FEC packets, loss, card temperature; GCS, video, SSH and web UI addresses with **Copy**; link domain, fingerprint, key hash, **Download bundle**, **New key** |
| Radio | [radio parameters](#radio-parameters) |
| Network | Wi-Fi, hotspot and Ethernet profiles |
| System | admin password, wfb-ng version, reboot |

### Changing settings

| Change | Needed |
| --- | --- |
| Channel, bandwidth, region, MCS, STBC, LDPC, short GI | new bundle on the drone; the GS uses the new values on **Save**, the drone has no link until the upload |
| **New key** on the GS **Link** page | new bundle on the drone |
| Codec | new bundle and the same codec on the drone **Camera** page |
| TX power, power source | nothing; set on each side separately, same limits on the drone **wfb-ng** page |

**Changed since download** on the GS **Link** page marks a bundle that differs from the last download.

## Radio parameters

GS **Radio** page. All values except power source and TX power go into the bundle.

| Parameter | Values | Default | Effect |
| --- | --- | --- | --- |
| Channel | 1 to 7125 | 165 | Wi-Fi channel number, 165 = 5825 MHz; must be allowed by the region |
| Bandwidth | 10, 20 MHz | 20 | 10 MHz halves the rate |
| Region | two capital letters or digits, for example `BO`, `US`, `00` | `BO` | regulatory domain set on the card; selects the allowed channels |
| MCS | 0 to 7 | 1 | modulation and coding index of one stream; higher is faster with less range |
| STBC | 0 to 3 | 1 | space-time block coding streams; needs two antennas on the transmitter |
| LDPC | Off, On | Off | LDPC error correction instead of BCC |
| Short GI | off, on | off | 400 ns guard interval: rate × 10/9, less tolerance to reflections |
| Codec | H264, H265 | H264 | video codec the drone camera must use |
| Rate | read-only | | `wfb-ng link max`: highest video bitrate the link carries with these values |
| Power source | USB, External | USB | supply of the card |
| TX power | USB: 0 to 800 mBm; External: 0 to 3150 mBm | 500 | GS transmit power; 100 mBm = 1 dBm |

## Camera

With **Stream Protocol** `wfb-ng` the camera streams to the link instead of a network address. It then sends no `VIDEO_STREAM_INFORMATION`, so the GCS does not get the video address from the drone: open `rtsp://<GS>:8554/drone1`. **Max Bitrate** goes to the encoder; keep it at or below the `wfb-ng link max`.

## Troubleshooting

`sudo ./check.sh` in `ground-station/` checks the installed GS: one PASS or FAIL line per check and `SUMMARY: N passed, M failed`. The checks need the card plugged in, not a link to the drone.

| Check | Passes when |
| --- | --- |
| `net:wifi` | `wlan0` is connected to a Wi-Fi network or the `WiFiAP` hotspot is on |
| `service:rpanion-wifi-watchdog` | the Wi-Fi watchdog runs |
| `wfb-ng card` | a card with the RTL88x2EU driver is plugged in |
| `net:unmanaged:<card>`, `rfkill:<card>` | NetworkManager does not manage the card and the card is not blocked |
| `driver:8812eu` | the driver is built for the running kernel |
| `service:wifibroadcast@gs1`, `net:gs-wfb1` | the link service runs and the tunnel interface has `10.5.1.1` |
| `listen:udp14551`, `listen:tcp8554`, `web:80` | MAVLink, RTSP and the web app accept connections |

### Card removed

Without a card the drone and the GS stop the wfb-ng service; when the card is back, the service starts again. The GS check reports `FAIL wfb-ng card`.

### GS services

Status: `systemctl status <service>`; log: `journalctl -u <service>`.

| Service | Function |
| --- | --- |
| `wifibroadcast@gs1` | radio link and tunnel |
| `rpanion-gs-rtsp` | RTSP server on port 8554 |
| `rpanion-gs` | web app on port 80 |
| `rpanion-wifi-watchdog` | starts the `WiFiAP` hotspot when no Wi-Fi network is connected |

### GS files

`install.sh` keeps these files on update. `/etc/wifibroadcast.cfg` is rewritten on every **Save** on the **Radio** page; changes made by hand are lost.

| Path | Content |
| --- | --- |
| `/etc/rpanion-gs/app/` | `gs.json`, `user.json`, `settings.json` |
| `/etc/rpanion-gs/rtsp.json` | RTSP server settings |
| `/etc/rpanion-gs/keys/drone1/` | `gs.key`, `drone.key`; root only |
| `/etc/wifibroadcast.cfg` | wfb-ng configuration |
| `/usr/local/sbin/rpanion-gs-system`, `/etc/sudoers.d/rpanion-gs` | root helper of the web app and its sudo rule |

### GS Wi-Fi recovery

1. Switch the router off.
2. After 20 to 30 s the GS starts the `WiFiAP` hotspot, SSID `rpanion`, password `rpanion123`.
3. Connect and open `http://10.0.2.100`, or `ssh pi@10.0.2.100`.
4. Correct the Wi-Fi profile on the **Network** page.
5. Switch the router on. The GS rejoins the saved network when no client is connected to the hotspot.

## Addresses and ports

Endpoints of both sides, for other MAVLink, video and statistics tools.

| Item | Drone | GS |
| --- | --- | --- |
| MAVLink | mavlink-router endpoint `wfb`, UDP `127.0.0.1:14543`, while the link is enabled | UDP `<GS>:14551` |
| Video | RTP to `127.0.0.1:5602`, see [video.md](video.md) `--wfb` | UDP `127.0.0.1:5601`, RTSP `rtsp://<GS>:8554/drone1` |
| Tunnel | `10.5.1.2/24` | `gs-wfb1`, `10.5.1.1/24` |
| Link domain | from the bundle | `gs1` |
| Statistics, API | ports 8002, 8102 | ports 8001, 8101 |

On the drone, 127.0.0.1 ports 14540 to 14543 and port 5602 are reserved: they cannot be used for a UDP output, the UDP server or the UDP input.

## Bundle format

For a GS set up without `ground-station/`. `drone1.wfb` is a UTF-8 JSON file of at most 16384 bytes:

```json
{
  "format": "rpanion-wfb/1",
  "drone": 1,
  "link_domain": "gs1",
  "radio": {"channel": 165, "bandwidth": 20, "region": "BO", "mcs": 1,
            "stbc": 1, "ldpc": 0, "short_gi": false},
  "tunnel_ifaddr": "10.5.1.2/24",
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
| `radio` | values from [Radio parameters](#radio-parameters); bandwidth 5 and 40 are rejected |
| `tunnel_ifaddr` | IPv4 address with prefix length 8 to 30 |
| `wfb_version` | string of at most 64 characters; a different installed version gives a warning |
| `codec` | `H264` or `H265` |
| `video_max_kbps` | integer 0 to 100000: the `wfb-ng link max` shown on the drone **Camera** page, not enforced; `null`: the GS takes no video from this drone, **Stream Protocol** `wfb-ng` is then disabled on the drone |
| `drone_key` | base64 of the 64-byte `drone.key` |

Any other violation rejects the whole bundle. Fingerprint: first 16 hex characters of the sha256 of `WIFI_CHANNEL=<channel>|BANDWIDTH=<bandwidth>|WIFI_REGION=<region>|MCS_INDEX=<mcs>|STBC=<stbc>|LDPC=<ldpc>|SHORT_GI=<True or False>|LINK_DOMAIN=<link_domain>|`. Key hash: first 16 hex characters of the sha256 of the key.

The GS must use the same key pair (`gs.key` on the GS), the subnet of `tunnel_ifaddr` for the tunnel, wfb-ng version and these streams:

| Stream | FEC k/n | Timeout |
| --- | --- | --- |
| mavlink | 1/2 | 30 |
| tunnel | 1/2 | 20 |
| video | 8/12 | none |

The mavlink stream uses `inject_rssi = True` and `mavlink_sys_id = 3`.
