# VPN

The **VPN** page (More menu) joins ZeroTier networks and manages WireGuard tunnels. Both tools must be installed on the device; the page only controls them.

## Installation

Installed by `deploy/install_common_libraries.sh`. On other systems ([installing.md](installing.md)):

```
curl -s https://install.zerotier.com | sudo bash
sudo apt install wireguard wireguard-tools
```

The Raspberry Pi deploy script also installs `resolvconf` for WireGuard DNS settings.

## Page layout

| Control | Function |
| --- | --- |
| **Status** | `Not installed`, `Service not running`, `Connected: <networks>` or `Not connected` for the selected service |
| **VPN Service** | Zerotier / Wireguard |

## ZeroTier

Table **Zerotier Networks**: Network ID, Network Name, IP, Status, Type, **Delete**.

1. Select **Zerotier**. Status must not be `Service not running` (the service is running when `zerotier-cli info` reports ONLINE or TUNNELED).
2. Enter the network ID in **Add new network by key** (letters and digits only), press **Add** (`zerotier-cli join`).
3. On a private network, authorize the device in the network controller. A network counts as connected when its Status is `OK`; the assigned address appears in the IP column.
4. **Delete** leaves the network (`zerotier-cli leave`).

Joined networks persist across reboots (ZeroTier service state in `/var/lib/zerotier-one/`). Disk images are cleaned of the ZeroTier identity, so each device made from an image has its own.

## WireGuard

Table **Wireguard Profiles**: Network Conf File, Local IP, Server IP, Status, Action (**Activate** / **Deactivate**, **Delete**).

1. Select **Wireguard**.
2. **Add new Wireguard profile**: choose a WireGuard config file, **Upload**. It is saved as `/etc/wireguard/<name>.conf`.
3. **Activate** runs `wg-quick up <name>` and enables `wg-quick@<name>`, so the tunnel also starts at boot.
4. **Deactivate** disables `wg-quick@<name>` and runs `wg-quick down <name>`.
5. **Delete** removes the file; only possible while the profile is disabled.

Requirements for the file:

| Rule | Reason |
| --- | --- |
| Extension `.conf` | other extensions are rejected (`Bad extension`); `.config` is shortened during upload and also rejected |
| At most 1000 bytes | upload size limit |
| Name: letters, digits, `_`, `-` | other characters are removed from the file name during upload; the name without extension is the interface name |
| Contains an `Address` and an `Endpoint` line | shown as Local IP / Server IP; without them the profile list cannot be read and Status shows `Not installed` |

Status `enabled` means a network interface with the profile name exists.

## Permissions

The server runs as user `rpanion`. sudo rules in `/etc/sudoers.d/allow-vpn-control` (installed by the .deb) allow `zerotier-cli join|leave|listnetworks|info`, `wg-quick up|down`, `wg show` and `systemctl enable|disable wg-quick@*`. Copying, listing and deleting files in `/etc/wireguard` run without sudo, so that directory must be readable and writable by `rpanion`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Not installed` | `which zerotier-cli` / `which wg-quick`; for WireGuard also an unreadable `/etc/wireguard` or a profile without `Address`/`Endpoint` |
| ZeroTier `Service not running` | `sudo zerotier-cli info`; `systemctl status zerotier-one` |
| ZeroTier network stays in a status other than `OK` | device not yet authorized in the network controller |
| WireGuard upload fails or list stays empty | file rules above; ownership of `/etc/wireguard` (`ls -ld /etc/wireguard`) |
| Tunnel up but no traffic | check the peer config on the server side; `sudo wg show` |
