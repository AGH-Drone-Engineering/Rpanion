import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import wireguardconfig


FULL = """[Interface]
PrivateKey = aGVsbG8gd29ybGQgaGVsbG8gd29ybGQgaGVsbG8gd28=
Address = 10.0.0.2/24

[Peer]
PublicKey = cGVlcmtleXBlZXJrZXlwZWVya2V5cGVlcmtleXBlZXI=
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
"""

NO_ADDRESS_NO_ENDPOINT = """[Interface]
PrivateKey = aGVsbG8gd29ybGQgaGVsbG8gd29ybGQgaGVsbG8gd28=

[Peer]
PublicKey = cGVlcmtleXBlZXJrZXlwZWVya2V5cGVlcmtleXBlZXI=
AllowedIPs = 10.0.0.0/24
"""


class ListProfilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, text):
        with open(os.path.join(self.tmp.name, name), 'w') as f:
            f.write(text)

    def test_reads_address_and_endpoint(self):
        self.write('wg0.conf', FULL)
        self.assertEqual(wireguardconfig.list_profiles(self.tmp.name, []), [
            {'profile': 'wg0.conf', 'peer': '10.0.0.2/24', 'server': 'vpn.example.com:51820',
             'status': 'disabled', 'interface': ''}])

    def test_missing_address_and_endpoint_give_empty_fields(self):
        self.write('wg1.conf', NO_ADDRESS_NO_ENDPOINT)
        profiles = wireguardconfig.list_profiles(self.tmp.name, [])
        self.assertEqual(len(profiles), 1)
        self.assertEqual(profiles[0]['peer'], '')
        self.assertEqual(profiles[0]['server'], '')

    def test_status_enabled_when_interface_exists(self):
        self.write('wg0.conf', FULL)
        self.write('wg1.conf', FULL)
        profiles = wireguardconfig.list_profiles(self.tmp.name, [{'ifname': 'wg1'}, {'ifname': 'eth0'}])
        status = {p['profile']: p['status'] for p in profiles}
        self.assertEqual(status, {'wg0.conf': 'disabled', 'wg1.conf': 'enabled'})

    def test_ignores_other_files(self):
        self.write('notes.txt', FULL)
        self.assertEqual(wireguardconfig.list_profiles(self.tmp.name, []), [])

    def test_missing_directory_gives_empty_list(self):
        self.assertEqual(wireguardconfig.list_profiles(os.path.join(self.tmp.name, 'none'), []), [])


if __name__ == '__main__':
    unittest.main()
