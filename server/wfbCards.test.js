const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { detectCards, isWfbInterface, WFB_DRIVER } = require('./wfbCards')

describe('wfbCards', function () {
  let root

  beforeEach(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-sysnet-'))
    fs.mkdirSync(path.join(root, 'drivers', 'rtl88x2eu'), { recursive: true })
    fs.mkdirSync(path.join(root, 'drivers', 'brcmfmac'), { recursive: true })
    for (const [iface, driver] of [['wlan1', 'rtl88x2eu'], ['wlan0', 'brcmfmac']]) {
      fs.mkdirSync(path.join(root, 'net', iface, 'device'), { recursive: true })
      fs.symlinkSync(path.join(root, 'drivers', driver), path.join(root, 'net', iface, 'device', 'driver'))
    }
    fs.mkdirSync(path.join(root, 'net', 'eth0'), { recursive: true })
    fs.mkdirSync(path.join(root, 'net', 'wlan2', 'device'), { recursive: true })
  })

  afterEach(function () {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('exports the driver name', function () {
    assert.strictEqual(WFB_DRIVER, 'rtl88x2eu')
  })

  it('detectCards() returns interfaces bound to the driver', function () {
    assert.deepStrictEqual(detectCards(path.join(root, 'net')), ['wlan1'])
  })

  it('detectCards() returns [] for a missing directory', function () {
    assert.deepStrictEqual(detectCards(path.join(root, 'absent')), [])
  })

  it('isWfbInterface() matches cards and names containing wfb', function () {
    const net = path.join(root, 'net')
    assert.strictEqual(isWfbInterface('wlan1', net), true)
    assert.strictEqual(isWfbInterface('drone-wfb', net), true)
    assert.strictEqual(isWfbInterface('wfb-tun', net), true)
    assert.strictEqual(isWfbInterface('wlan0', net), false)
  })
})
