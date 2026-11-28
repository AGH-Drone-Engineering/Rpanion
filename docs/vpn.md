# VPN

The **VPN** page in the More menu joins ZeroTier networks and manages WireGuard tunnels. Both tools must be installed on the device; the page only controls them.

## Installation

Installed by `deploy/install_common_libraries.sh`. On [other systems](installing.md#deb-package):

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

1. Select **Zerotier**. Status must not be `Service not running`; the service counts as running when `zerotier-cli info` reports ONLINE or TUNNELED.
2. Enter the network ID, letters and digits only, in **Add new network by key** and press **Add** to run `zerotier-cli join`. Errors from `zerotier-cli` are shown in an error dialog.
3. On a private network, authorize the device in the network controller. A network counts as connected when its Status is `OK`; the assigned address appears in the IP column.
4. **Delete** leaves the network with `zerotier-cli leave`.

Joined networks are stored in `/var/lib/zerotier-one/` and persist across reboots. Disk images are cleaned of the ZeroTier identity, so each device made from an image has its own.

## WireGuard

Table **Wireguard Profiles**: Network Conf File, Local IP, Server IP, Status, Action with **Activate** / **Deactivate** and **Delete**.

1. Select **Wireguard**.
2. **Add new Wireguard profile**: choose a WireGuard config file, **Upload**. It is saved as `/etc/wireguard/<name>.conf` with mode 600; a file with the same name is replaced.
3. **Activate** runs `wg-quick up <name>` and enables `wg-quick@<name>`, so the tunnel also starts at boot.
4. **Deactivate** disables `wg-quick@<name>` and runs `wg-quick down <name>`.
5. **Delete** removes the file; only possible while the profile is disabled.

Requirements for the file:

| Rule | Reason |
| --- | --- |
| Extension `.conf` or `.config` | other extensions are rejected with `Bad extension`; `.config` is saved as `.conf` because `wg-quick` only reads `.conf` |
| At most 64 KiB | upload size limit |
| Name: 1 to 15 letters, digits, `_`, `-` | characters outside this set are removed from the file name during upload; a name longer than 15 characters is rejected with `Bad profile name`; the name without extension is the interface name, limited to 15 characters by Linux |

Local IP and Server IP show the first `Address` and `Endpoint` values of the file, empty if missing. Status `enabled` means a network interface with the profile name exists.

## Permissions

The server runs as user `rpanion`. sudo rules in `/etc/sudoers.d/allow-vpn-control`, installed by the .deb, allow `zerotier-cli join|leave|listnetworks|info`, `wg-quick up|down`, `wg show` and `systemctl enable|disable wg-quick@*`. Copying, listing and deleting files in `/etc/wireguard` run without sudo; the .deb creates that directory owned by `rpanion` with mode 700.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Not installed` | `which zerotier-cli` / `which wg-quick` |
| ZeroTier `Service not running` | `sudo zerotier-cli info`; `systemctl status zerotier-one` |
| ZeroTier network stays in a status other than `OK` | device not yet authorized in the network controller |
| WireGuard upload fails or list stays empty | file rules above; ownership of `/etc/wireguard`: `ls -ld /etc/wireguard` |
| Tunnel up but no traffic | check the peer config on the server side; `sudo wg show` |
