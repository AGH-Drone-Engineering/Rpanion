# Network

Wi-Fi, Ethernet and the fallback access point are configured on the **Network** page. All profiles are NetworkManager connections; when no client network is available, the device falls back to its own access point on Wi-Fi and its DHCP server on Ethernet.

## Reaching the web UI

Port **3001**; the `PORT` environment variable overrides it. Login: see [system.md](system.md#image-defaults).

| Link | Address |
| --- | --- |
| Any network, mDNS | `http://rpanion.local:3001`, in general `<device name>.local` through avahi-daemon |
| Device access point | join SSID `rpanion`, password `rpanion123`, open `http://10.0.2.100:3001` |
| Direct Ethernet cable, Ethernet-Server profile | laptop on DHCP, open `http://10.0.3.1:3001` |
| Router / DHCP network | `http://<address from the router>:3001` |

The sidebar lists every interface with its network name and IPv4 addresses. Changing the [device name](system.md#device-name) also changes the mDNS name and optionally the AP SSID.

## Profiles created by the deploy scripts

| Profile | Interface | Mode | Address | Autoconnect priority |
| --- | --- | --- | --- | --- |
| `WiFiAP` | wlan0 | access point, WPA2 CCMP, WPS off, 2.4 GHz | `10.0.2.100/24`, DHCP server | 0, autoconnect off |
| `Ethernet-Client` | eth0 / end0 | DHCP client, 5 s DHCP timeout, 1 retry | from the network | 100 |
| `Ethernet-Server` | eth0 / end0 | DHCP server | `10.0.3.1/24` | 50 |

Scripts: `deploy/wifi_access_point.sh`, `deploy/configure_ethernet.sh`, `deploy/configure_wifi.sh`. Existing profiles are left unchanged when the scripts run again; delete a profile to have it recreated. `configure_ethernet.sh` removes the distribution profile `Wired connection 1` unless it is active.

The system profiles `WiFiAP`, `Ethernet-Client` and `Ethernet-Server` cannot be deleted. The fallback profiles `WiFiAP` and `Ethernet-Server` cannot be deactivated.

## Network page layout

| Section | Controls |
| --- | --- |
| Connections | **Adapter**, **IP address**, **Connection** with the groups Saved Wi-Fi Networks / System & Fallback Profiles, **Activate** / **Deactivate**, **+ Add Connection**, **Delete**, **Refresh**, edit form with **Save Changes** / **Discard Changes** |
| Ethernet, when an Ethernet adapter is selected | **Connection**: DHCP Server / DHCP Client / Static IP / Other profiles, **Activate**, **Refresh** |
| Wi-Fi options | **Wi-Fi interface enabled**, **Auto-reconnect to Wi-Fi networks while in AP fallback** |
| Access Point clients | AP SSID, table Name / IP, **Refresh** |

## Wi-Fi client

1. Adapter: `wlan0 (wifi)`, then **+ Add Connection**. The scan list shows SSID, Signal, Security; the device's own AP is hidden.
2. Click a network, or **Enter SSID Manually**. Hidden networks and SSIDs with non-ASCII characters are not in the list and must be entered manually.
3. Enter **Password**, 8–63 characters, and optionally **Priority**, default 100; the higher priority wins autoconnect. Press **Create Connection**.
4. Select the new profile and press **Activate**.

- Security options: None or WPA-PSK. WPA3-only SAE networks cannot be configured from the UI.
- Activating a client network while connected through the AP drops the browser session. Reconnect through the new network, for example at `rpanion.local`.
- If activation fails, for example with a wrong password or a DHCP timeout, the device brings `WiFiAP` back up immediately.
- **Deactivate** also turns autoconnect off for that profile; the AP fallback follows after 20 s.
- Edit form: IP Address Type with DHCP Client, Static IP or DHCP Server; SSID Name; Security; Password; Priority.

## Access point fallback (watchdog)

`rpanion-wifi-watchdog.service` runs `/usr/local/bin/rpanion-wifi-watchdog.sh`, which checks `wlan0` every 10 s.

| Condition | Action |
| --- | --- |
| wlan0 without a connection for 20 s | starts `WiFiAP` |
| AP up, no station connected, auto-reconnect on | scans at most every 60 s; if a saved client network with autoconnect is in range, connects to it, highest priority first, with a 30 s timeout |
| Connecting to a saved network failed | that network is skipped for 300 s |
| AP started by the user with **Activate** on `WiFiAP` | AP is held; no switch back to client networks until a client network is activated |
| Wi-Fi interface disabled | watchdog does nothing |

**Auto-reconnect to Wi-Fi networks while in AP fallback** writes `/etc/default/rpanion-wifi`:

```
AP_AUTO_RECONNECT=true    # default; false = AP stays up, no background scans
```

Runtime state for the disconnect timer, manual hold and back-off is in `/run/rpanion-wifi/`. Log: `journalctl -u rpanion-wifi-watchdog`.

## Access point settings

Select `WiFiAP` under System & Fallback Profiles. Fields: SSID Name; Band, 2.4 GHz or 5 GHz; Channel, auto or a channel the adapter supports; Security; Password; Starting IP Address, always a /24; Priority. Saving re-applies an active AP, which disconnects its clients.

- DHCP for AP clients: NetworkManager `shared` mode with dnsmasq in the AP's /24, default `10.0.2.0/24`.
- **Access Point clients** reads the DHCP leases in `/var/lib/NetworkManager/dnsmasq-wlan0.leases`. It lists leases, so a client that left can still appear.
- **Create Wi-Fi Hotspot** in the Add dialog creates another AP profile with the defaults name `WiFiAP`, SSID `rpanion`, `10.0.2.100`, priority 0. To change the fallback AP, edit the existing `WiFiAP` instead.

## Wi-Fi interface and power save

- **Wi-Fi interface enabled** switches the Wi-Fi radio with `nmcli radio wifi`. Off disconnects client networks and the AP.
- Wi-Fi power save is disabled by `wifi.powersave = 2` in `/etc/NetworkManager/conf.d/disable-wifi-powersave.conf`. There is no UI setting.

## Ethernet

Boot sequence: `Ethernet-Client` requests DHCP for 5 s. Without an answer, `Ethernet-Server` takes the port: the device is `10.0.3.1` and gives a directly connected laptop an address in `10.0.3.0/24`.

| Ethernet **Connection** | Use |
| --- | --- |
| DHCP Client | cable to a router or switch with DHCP. **Activate** to switch from DHCP Server; on failure the device returns to DHCP Server. |
| DHCP Server | cable directly to a laptop. Edit **Gateway IP** and **Subnet Mask**, default `10.0.3.1` / `255.255.255.0`, then **Save Changes**. IP mode cannot be changed. |
| Static IP | secondary addresses as aliases, see below |
| Other profiles | any further wired profile on this adapter: Activate / Deactivate / Delete and edit form |

The device does not switch from DHCP Server to DHCP Client on its own while running; use **Activate** or reboot with the router connected. The Ethernet-Server priority must stay lower than the Ethernet-Client priority; the edit form enforces this.

### Static IP aliases

Extra IPv4 addresses on the Ethernet port, for example for a camera or payload with a fixed address. They are added on top of DHCP Client or DHCP Server.

- **Add Static IP Alias**: IP Address, Subnet Mask with default `255.255.255.0`, **Add Static IP**. The table shows Status and **Delete**; Status is Active, or Standby when the address is not on the interface now.
- Rejected: prefix shorter than /8, an address already used by a profile, a subnet overlapping another interface such as wlan0, a subnet containing the PPP addresses.
- Stored as `ETH_ALIASES="a.b.c.d/nn ..."` in `/etc/default/rpanion-eth-alias` and applied by `/etc/NetworkManager/dispatcher.d/99-rpanion-eth-alias.sh` whenever `Ethernet-Client` or `Ethernet-Server` comes up.

## Ad-hoc Wi-Fi

Not tested in this fork.

Page **Adhoc Wi-Fi** in the More menu. Fields: Adapter; SSID, letters and digits only; Band, 2.4 GHz only; Channel; Security, None or WEP; Password; IP Address, default `192.168.1.1`, applied as /16; optional Gateway IP Address; **Enable** / **Disable**. While active, the adapter is taken out of NetworkManager, so the AP fallback and client networks are unavailable on it. The setting is re-applied at server start.

Known issue: in this version the server rejects **Enable** with a validation error, so ad-hoc mode cannot be started from the page.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| AP does not appear | Wi-Fi interface enabled? `systemctl status rpanion-wifi-watchdog`; `WiFiAP` listed by `nmcli connection show` |
| Device stays on AP although home network is in range | auto-reconnect off, AP was started manually, a station is connected to the AP, or the network is in its 300 s back-off |
| "DHCP timeout: No response from DHCP server" | no DHCP server on that network; use Static IP or DHCP Server |
| Laptop on direct cable gets no address | Ethernet must be on DHCP Server at `10.0.3.1`; re-plug or **Activate** DHCP Server |
| `rpanion.local` not found | client needs mDNS, Bonjour or avahi; use the IP address from the table above |
| Alias rejected with "overlaps" | choose a subnet not used by Wi-Fi, PPP or another profile |
