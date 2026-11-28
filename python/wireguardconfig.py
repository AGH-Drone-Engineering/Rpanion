#!/usr/bin/env python3
"""
Output the curent wireguard config in json format
"""

import json
from pathlib import Path
import subprocess

WIREGUARD_DIR = '/etc/wireguard'


def read_field(text, key):
    """First value of `key = value` in a WireGuard config, '' if absent"""
    for line in text.splitlines():
        name, sep, value = line.partition('=')
        if sep and name.strip().lower() == key.lower():
            return value.strip()
    return ''


def list_profiles(directory, links):
    linknames = {link.get('ifname') for link in links}
    retDevices = []
    for file in sorted(Path(directory).glob('*.conf')):
        text = file.read_text(errors='replace')
        # Wireguard doesn't have an up/down state. So just tell the user that it's enabled
        status = "enabled" if file.stem in linknames else "disabled"
        retDevices.append({'profile': file.name, 'peer': read_field(text, 'Address'),
                           'server': read_field(text, 'Endpoint'), 'status': status, 'interface': ""})
    return retDevices


def main():
    links = subprocess.run(['ip', '-j', 'link', 'list'], stdout=subprocess.PIPE).stdout.decode('utf-8')
    print(json.dumps(list_profiles(WIREGUARD_DIR, json.loads(links))))


if __name__ == '__main__':
    main()
