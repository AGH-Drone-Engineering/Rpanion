#!/bin/bash

set -e
set -x

git submodule update --init --recursive

# Increase swap size to 1024MB if it is currently less than 1000MB
# Allows the NPM build to complete successfully on systems with 500MB of RAM
if [ $(stat -c%s "/var/swap") -le 1000000000 ]; then
    echo "Swap file is less than 1000MB. Increasing to 1024MB."
    sudo dphys-swapfile swapoff
    sudo sed -i '/CONF_SWAPSIZE=.*/c\CONF_SWAPSIZE=1024' /etc/dphys-swapfile
    sudo dphys-swapfile setup
    sudo dphys-swapfile swapon
else
    echo "Swapfile is already >1000MB"
fi

## Pi5 uses a different UART for the 40-pin header (/dev/ttyAMA0)
# See https://forums.raspberrypi.com/viewtopic.php?t=359132
if [ -e "/proc/device-tree/compatible" ]; then
    if grep -q "5-model-bbrcm" "/proc/device-tree/compatible"; then
        echo "dtparam=uart0=on" | sudo tee -a /boot/firmware/config.txt >/dev/null
    else
        # Enable serial, disable console; newer raspi-config asks in a dialog for do_serial
        if grep -q '^do_serial_hw()' /usr/bin/raspi-config; then
            sudo raspi-config nonint do_serial_cons 1
            sudo raspi-config nonint do_serial_hw 0
        else
            sudo raspi-config nonint do_serial 2
        fi
    fi
fi

./install_common_libraries.sh

## wfb-ng driver and package
sudo ./install_wfb.sh || echo "install_wfb.sh failed; wfb-ng unavailable" >&2

# Also need gstreamer1.0-libcamera, as the libcamerasrc gst element has moved in bookworm
source /etc/os-release
if [[ "$ID" == "debian" || "$ID" == "raspbian" ]] && [ "$VERSION_CODENAME" == "bookworm" ]; then
    sudo apt install -y  gstreamer1.0-libcamera
fi

## Only install picamera2 on RaspiOS
sudo apt -y install python3-picamera2 python3-libcamera python3-kms++

sudo systemctl disable dnsmasq
sudo systemctl enable NetworkManager

## Configure nmcli to not need sudo
sudo sed -i.bak -e '/^\[main\]/aauth-polkit=false' /etc/NetworkManager/NetworkManager.conf

## Configure Ethernet dual-profile
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$SCRIPT_DIR/configure_ethernet.sh"

## Fallback access point WiFiAP, started by the watchdog
"$SCRIPT_DIR/wifi_access_point.sh" --no-up

## Configure WiFi power save and AP watchdog
"$SCRIPT_DIR/configure_wifi.sh"

## Install helper for hostname and SSH password changes from the web UI
"$SCRIPT_DIR/configure_system.sh"

## For wireguard. Must be installed last as it messes the DNS resolutions
sudo apt install -y resolvconf

sudo reboot
