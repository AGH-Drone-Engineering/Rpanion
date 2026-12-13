const assert = require('assert')
const fs = require('fs')
const settings = require('settings-store')
const os = require('os')
const path = require('path')
const sinon = require('sinon')
const nmcli = require('./nmcli')
try {
  settings.init({
    appName: 'rpanion-server',
    publisherName: 'Rpanion',
    reverseDNS: 'com.rpanion.rpanion-server'
  })
} catch (_) {}
const networkManager = require('./networkManager')

describe('Network Functions', function () {
  it('#networkmanagergetAdapters()', async function () {
    const adapters = await networkManager.getAdapters()
    assert.ok(Array.isArray(adapters))
  })

  it('#getAdapters() hides wfb-ng card and tunnel', async function () {
    const net = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-sysnet-'))
    fs.mkdirSync(path.join(net, 'drivers', 'rtl88x2eu'), { recursive: true })
    fs.mkdirSync(path.join(net, 'wlan1', 'device'), { recursive: true })
    fs.symlinkSync(path.join(net, 'drivers', 'rtl88x2eu'), path.join(net, 'wlan1', 'device', 'driver'))
    const stub = sinon.stub(nmcli, 'run').callsFake(async (args) => {
      if (args.includes('DEVICE,TYPE,STATE')) return 'wlan0:wifi:connected\nwlan1:wifi:unmanaged\ndrone-wfb:tun:unmanaged\n'
      return ''
    })
    try {
      const adapters = await networkManager.getAdapters(net)
      assert.deepStrictEqual(adapters.map(a => a.value), ['wlan0'])
    } finally {
      stub.restore()
      fs.rmSync(net, { recursive: true, force: true })
    }
  })

  it('#getLinkStatus() hides wfb-ng card', async function () {
    const net = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-sysnet-'))
    fs.mkdirSync(path.join(net, 'drivers', 'rtl88x2eu'), { recursive: true })
    fs.mkdirSync(path.join(net, 'wlan1', 'device'), { recursive: true })
    fs.symlinkSync(path.join(net, 'drivers', 'rtl88x2eu'), path.join(net, 'wlan1', 'device', 'driver'))
    const stub = sinon.stub(nmcli, 'run').callsFake(async (args) => {
      if (args.includes('DEVICE,TYPE,STATE,CONNECTION')) return 'wlan0:wifi:disconnected:\nwlan1:wifi:unmanaged:\n'
      if (args.includes('radio')) return 'enabled\n'
      return ''
    })
    try {
      const status = await networkManager.getLinkStatus(net)
      assert.deepStrictEqual(status.links.map(l => l.iface), ['wlan0'])
    } finally {
      stub.restore()
      fs.rmSync(net, { recursive: true, force: true })
    }
  })

  it('#interfaceRates() averages byte counters between calls', function () {
    const net = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-sysnet-'))
    const counters = (iface, rx, tx) => {
      fs.mkdirSync(path.join(net, iface, 'statistics'), { recursive: true })
      fs.writeFileSync(path.join(net, iface, 'statistics', 'rx_bytes'), `${rx}\n`)
      fs.writeFileSync(path.join(net, iface, 'statistics', 'tx_bytes'), `${tx}\n`)
    }
    try {
      counters('wlan0', 1000, 500)
      counters('lo', 0, 0)
      assert.deepStrictEqual(networkManager.interfaceRates(net, 10000), {})
      counters('wlan0', 21000, 1500)
      assert.deepStrictEqual(networkManager.interfaceRates(net, 20000), { wlan0: { rx: 2000, tx: 100 } })
      // recreated interface: counters back at 0
      counters('wlan0', 10, 10)
      assert.deepStrictEqual(networkManager.interfaceRates(net, 30000), {})
    } finally {
      fs.rmSync(net, { recursive: true, force: true })
    }
  })

  it('#networkRates() sums the wfb-ng radio cards, not the tunnel', function () {
    const net = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-sysnet-'))
    const counters = (iface, rx, tx) => {
      fs.mkdirSync(path.join(net, iface, 'statistics'), { recursive: true })
      fs.writeFileSync(path.join(net, iface, 'statistics', 'rx_bytes'), `${rx}\n`)
      fs.writeFileSync(path.join(net, iface, 'statistics', 'tx_bytes'), `${tx}\n`)
    }
    const card = (iface, driver) => {
      fs.mkdirSync(path.join(net, 'drivers', driver), { recursive: true })
      fs.mkdirSync(path.join(net, iface, 'device'), { recursive: true })
      fs.symlinkSync(path.join(net, 'drivers', driver), path.join(net, iface, 'device', 'driver'))
    }
    try {
      card('wlan1', 'rtl88x2eu')
      card('wfb0', 'rtl88xxau')
      card('wlan0', 'brcmfmac')
      counters('wlan1', 0, 0)
      counters('wfb0', 0, 0)
      counters('wlan0', 0, 0)
      counters('drone-wfb', 0, 0)
      assert.deepStrictEqual(networkManager.networkRates(net, 10000), { interfaces: {}, wfb: null })
      counters('wlan1', 100, 20000)
      counters('wfb0', 50, 10000)
      counters('wlan0', 5000, 5000)
      counters('drone-wfb', 300, 300)
      assert.deepStrictEqual(networkManager.networkRates(net, 20000), {
        interfaces: {
          wlan1: { rx: 10, tx: 2000 },
          wfb0: { rx: 5, tx: 1000 },
          wlan0: { rx: 500, tx: 500 },
          'drone-wfb': { rx: 30, tx: 30 }
        },
        wfb: { rx: 15, tx: 3000 }
      })
    } finally {
      fs.rmSync(net, { recursive: true, force: true })
    }
  })

  it('#getIPv4Addresses() skips loopback and IPv6', function () {
    const addresses = networkManager.getIPv4Addresses({
      lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      wlan0: [
        { family: 'IPv4', address: '192.168.1.76', internal: false },
        { family: 'IPv6', address: 'fe80::1', internal: false }
      ],
      eth0: [
        { family: 'IPv4', address: '10.0.0.1', internal: false },
        { family: 4, address: '192.168.144.10', internal: false }
      ]
    })
    assert.deepStrictEqual(addresses, [
      { iface: 'wlan0', address: '192.168.1.76' },
      { iface: 'eth0', address: '10.0.0.1' },
      { iface: 'eth0', address: '192.168.144.10' }
    ])
  })

  it('#networkmanagergetConnections()', async function () {
    const connections = await networkManager.getConnections()
    assert.ok(Array.isArray(connections))
  })

  it('#getWifiScan()', async function () {
    this.timeout(10000)
    const networks = await networkManager.getWifiScan()
    assert.equal(Array.isArray(networks), true)
  })

  describe('watchdog files', function () {
    let dir

    beforeEach(function () {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-wifi-'))
      process.env.RPANION_WIFI_STATE_DIR = dir
      process.env.RPANION_WIFI_CONFIG = path.join(dir, 'rpanion-wifi.conf')
    })

    afterEach(function () {
      delete process.env.RPANION_WIFI_STATE_DIR
      delete process.env.RPANION_WIFI_CONFIG
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('#resetWifiWatchdogState()', function () {
      const testFile = path.join(dir, 'disconnect-time')
      fs.writeFileSync(testFile, '123')
      networkManager.resetWifiWatchdogState()
      assert.equal(fs.existsSync(testFile), false)
    })

    it('#getWifiSettings() and #setWifiSettings()', async function () {
      const result = await networkManager.setWifiSettings({ apAutoReconnect: false })
      assert.equal(result.apAutoReconnect, false)
      assert.equal((await networkManager.getWifiSettings()).apAutoReconnect, false)
    })
  })

  describe('parseStaticSubnets', function () {
    it('returns addresses of manual and shared profiles only', function () {
      const out = [
        'connection.id:Ethernet-Server', 'ipv4.method:shared', 'ipv4.addresses:10.0.3.1/24', '',
        'connection.id:bajer', 'ipv4.method:auto', 'ipv4.addresses:', '',
        'connection.id:lo', 'ipv4.method:manual', 'ipv4.addresses:127.0.0.1/8', '',
        'connection.id:Cam', 'ipv4.method:manual', 'ipv4.addresses:192.168.144.20/24,172.16.0.2/16'
      ].join('\n')
      assert.deepStrictEqual(networkManager.parseStaticSubnets(out), [
        { name: 'Ethernet-Server', ip: '10.0.3.1', prefix: 24 },
        { name: 'Cam', ip: '192.168.144.20', prefix: 24 },
        { name: 'Cam', ip: '172.16.0.2', prefix: 16 }
      ])
    })
  })

  describe('validateAliasList', function () {
    it('normalises valid aliases to CIDR entries', function () {
      const { aliases, entries } = networkManager.validateAliasList([{ id: 'a1', ip: ' 10.1.1.2 ', subnet: '255.255.255.0' }, { ip: '172.16.0.9', subnet: '32' }])
      assert.deepStrictEqual(entries, ['10.1.1.2/24', '172.16.0.9/32'])
      assert.strictEqual(aliases[0].id, 'a1')
      assert.strictEqual(aliases[0].ip, '10.1.1.2')
      assert.strictEqual(aliases[1].subnet, '32')
    })

    it('defaults the netmask to /24', function () {
      assert.deepStrictEqual(networkManager.validateAliasList([{ ip: '10.1.1.2' }]).entries, ['10.1.1.2/24'])
    })

    it('rejects shell metacharacters and malformed addresses', function () {
      for (const ip of ['$(id)', '1.2.3.4"; touch /tmp/x; "', '999.1.1.1', '10.0.0.1/24', '']) {
        assert.throws(() => networkManager.validateAliasList([{ ip, subnet: '255.255.255.0' }]), /Invalid alias/, ip)
      }
    })

    it('rejects a non-contiguous netmask', function () {
      assert.throws(() => networkManager.validateAliasList([{ ip: '10.1.1.2', subnet: '255.0.255.0' }]), /Invalid alias/)
    })

    it('rejects an alias equal to an address of a NetworkManager profile', function () {
      assert.throws(() => networkManager.validateAliasList([{ ip: '10.0.3.1', subnet: '255.255.255.0' }], ['10.0.3.1']), /already assigned/)
    })

    it('rejects a non-array input', function () {
      assert.throws(() => networkManager.validateAliasList('x'), /Invalid aliases list/)
    })
  })

  describe('static address guard', function () {
    let calls

    beforeEach(function () {
      calls = []
      sinon.stub(nmcli, 'run').callsFake(async (args, opts = {}) => {
        calls.push([opts.sudo ? 'sudo' : 'nmcli', ...args])
        return ''
      })
      networkManager.setStaticAddressGuard((subnet) => subnet.ip.startsWith('192.168.144.') ? 'overlaps PPP' : null)
    })

    afterEach(function () {
      sinon.restore()
      networkManager.setStaticAddressGuard(null)
    })

    const sudoCalls = () => calls.filter(c => c[0] === 'sudo')

    it('addConnection rejects a conflicting address before running nmcli', async function () {
      await assert.rejects(networkManager.addConnection('x', 'ethernet', 'eth0', { ipaddresstype: 'manual', ipaddress: '192.168.144.20', subnet: '255.255.255.0' }), /overlaps PPP/)
      assert.strictEqual(calls.length, 0)
    })

    it('editConnection rejects a conflicting address before modifying the profile', async function () {
      await assert.rejects(networkManager.editConnection('00000000-0000-0000-0000-000000000000', { ipaddresstype: 'manual', ipaddress: '192.168.144.20', subnet: '255.255.255.0' }), /overlaps PPP/)
      assert.deepStrictEqual(sudoCalls(), [])
    })

    it('setEthernetAliases rejects a conflicting alias before writing or applying', async function () {
      await assert.rejects(networkManager.setEthernetAliases([{ ip: '192.168.144.30', subnet: '255.255.255.0' }]), /overlaps PPP/)
      assert.deepStrictEqual(sudoCalls(), [])
    })
  })
})
