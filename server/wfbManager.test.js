const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const WfbManager = require('./wfbManager')

const KEY = Buffer.alloc(64, 7)
const bundleText = (over = {}) => JSON.stringify({
  format: 'rpanion-wfb/1',
  drone: 1,
  link_domain: 'imav',
  radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false },
  tunnel_ifaddr: '10.5.3.2/24',
  wfb_version: '26.8.27',
  codec: 'H264',
  video_max_kbps: 3466,
  drone_key: KEY.toString('base64'),
  ...over
})

function fakeSettings () {
  const data = {}
  return {
    data,
    value: (k, d) => (k in data ? data[k] : d),
    setValue: (k, v) => { data[k] = v }
  }
}

describe('WfbManager', function () {
  let root, calls, settings, fail, outputs

  const execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {} }
    const call = { file, args, opts, stdin: null }
    calls.push(call)
    const key = [file, ...args].join(' ')
    const out = Object.keys(outputs).find(k => key.includes(k))
    setImmediate(() => {
      const f = Object.keys(fail).find(k => key.includes(k))
      if (f) return cb(Object.assign(new Error('exit 1'), { code: 1 }), '', fail[f])
      cb(null, out ? outputs[out] : '', '')
    })
    return { stdin: { end: (buf) => { call.stdin = buf } } }
  }
  const helperCalls = () => calls.filter(c => c.file === 'sudo').map(c => c.args.slice(3).join(' '))
  const make = (extra = {}) => new WfbManager({ settings, execFile, sysClassNet: path.join(root, 'net'), fileExists: () => true, ...extra })
  const addCard = () => {
    fs.mkdirSync(path.join(root, 'drivers', 'rtl88x2eu'), { recursive: true })
    fs.mkdirSync(path.join(root, 'net', 'wlan1', 'device'), { recursive: true })
    fs.symlinkSync(path.join(root, 'drivers', 'rtl88x2eu'), path.join(root, 'net', 'wlan1', 'device', 'driver'))
  }

  beforeEach(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-wfb-'))
    fs.mkdirSync(path.join(root, 'net'), { recursive: true })
    calls = []
    fail = {}
    outputs = {}
    settings = fakeSettings()
  })

  afterEach(function () {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('installBundle runs one helper install with the key on stdin and persists state', async function () {
    addCard()
    const m = make()
    const events = []
    m.on('enabled', v => events.push(v))
    await m.installBundle(bundleText())
    const h = calls.filter(c => c.file === 'sudo')
    assert.deepStrictEqual(h.map(c => c.args.slice(0, 3)), [
      ['-n', '/usr/local/sbin/rpanion-system', 'wfb']
    ])
    assert.deepStrictEqual(helperCalls(), ['install 165 20 BO 1 1 0 False imav 10.5.3.2/24 500'])
    assert.ok(h[0].stdin.equals(KEY))
    assert.strictEqual(settings.data['wfb.enabled'], true)
    assert.strictEqual(settings.data['wfb.bundle'].drone_key, undefined)
    assert.strictEqual(settings.data['wfb.bundle'].keyHash.length, 16)
    assert.deepStrictEqual(events, [true])
    assert.strictEqual(m.tunnelIp(), '10.5.3.2')
  })

  it('installBundle on an enabled link re-enables without a second restart or event', async function () {
    addCard()
    const m = make()
    await m.installBundle(bundleText())
    const events = []
    m.on('enabled', v => events.push(v))
    calls = []
    await m.installBundle(bundleText({ drone: 2 }))
    assert.deepStrictEqual(helperCalls().slice(-1), ['install 165 20 BO 1 1 0 False imav 10.5.3.2/24 500'])
    assert.deepStrictEqual(events, [])
  })

  it('installBundle rejects invalid JSON without running the helper', async function () {
    const m = make()
    await assert.rejects(m.installBundle('{'), /JSON/)
    assert.strictEqual(calls.length, 0)
  })

  it('helper failure rejects with stderr and leaves settings unchanged', async function () {
    fail.install = 'bad channel\n'
    const m = make()
    await assert.rejects(m.installBundle(bundleText()), (e) => e.message === 'bad channel')
    assert.deepStrictEqual(settings.data, {})
    assert.strictEqual(m.isEnabled(), false)
  })

  it('setEnabled(true) without a bundle rejects', async function () {
    await assert.rejects(make().setEnabled(true), /No bundle installed/)
  })

  it('setEnabled toggles the service and emits on change only', async function () {
    const m = make()
    await m.installBundle(bundleText())
    const events = []
    m.on('enabled', v => events.push(v))
    await m.setEnabled(true)
    await m.setEnabled(false)
    assert.deepStrictEqual(events, [false])
    assert.strictEqual(m.isEnabled(), false)
    assert.ok(helperCalls().includes('disable'))
  })

  it('setPower rejects USB above 800 with the reason, accepts External up to the driver max', async function () {
    const m = make()
    await assert.rejects(m.setPower('usb', 900), /USB power allows at most 800 mBm/)
    assert.strictEqual(settings.data['wfb.txpower'], undefined)
    await m.setPower('external', 900)
    assert.strictEqual(settings.data['wfb.txpower'], 900)
    await assert.rejects(m.setPower('external', 3151))
    await assert.rejects(m.setPower('battery', 100))
    assert.strictEqual(settings.data['wfb.txpower'], 900)
  })

  it('setPower applies and restarts when a bundle is installed and enabled', async function () {
    addCard()
    const m = make()
    await m.installBundle(bundleText())
    calls = []
    await m.setPower('external', 1500)
    assert.deepStrictEqual(helperCalls(), ['apply 165 20 BO 1 1 0 False imav 10.5.3.2/24 1500', 'restart'])
  })

  it('first-run status has defaults', async function () {
    const s = await make().getStatus()
    assert.strictEqual(s.powerSource, 'usb')
    assert.strictEqual(s.txpower, 500)
    assert.strictEqual(s.bundle, null)
    assert.strictEqual(s.codec, null)
    assert.strictEqual(s.videoMaxKbps, null)
    assert.strictEqual('budgetKbps' in s, false)
    assert.strictEqual(s.enabled, false)
    assert.strictEqual(s.versionMismatch, false)
  })

  it('status reports version, activity and mismatch', async function () {
    outputs['dpkg-query'] = '26.8.27.51673-0~trixie'
    outputs['is-active'] = 'active\n'
    const m = make()
    await m.installBundle(bundleText({ wfb_version: '25.1' }))
    const s = await m.getStatus()
    assert.strictEqual(s.installed, true)
    assert.strictEqual(s.version, '26.8.27.51673-0~trixie')
    assert.strictEqual(s.active, true)
    assert.strictEqual(s.versionMismatch, true)
    assert.strictEqual(s.bundle.keyHash, undefined)
    assert.strictEqual(s.keyHash, settings.data['wfb.bundle'].keyHash)
    assert.strictEqual(s.fingerprint.length, 16)
    assert.strictEqual(s.codec, 'H264')
    assert.strictEqual(s.videoMaxKbps, 3466)
    assert.strictEqual('budgetKbps' in s, false)
  })

  it('status has null codec and limit for a bundle stored without them', async function () {
    const m = make()
    await m.installBundle(bundleText())
    delete settings.data['wfb.bundle'].codec
    delete settings.data['wfb.bundle'].video_max_kbps
    const s = await m.getStatus()
    assert.strictEqual(s.codec, null)
    assert.strictEqual(s.videoMaxKbps, null)
  })

  it('status reports codec and limit from the stored bundle', async function () {
    const m = make()
    await m.installBundle(bundleText({ codec: 'H265', video_max_kbps: 1733 }))
    const s = await m.getStatus()
    assert.strictEqual(s.codec, 'H265')
    assert.strictEqual(s.videoMaxKbps, 1733)
  })

  it('status carries link statistics only while active', async function () {
    const stats = { summary: () => ({ antennas: [], rx: { lossPct: null, lost: 0, fecRec: 0, windowS: 60 }, video: null, tempC: 40 }) }
    outputs['is-active'] = 'active\n'
    assert.strictEqual((await make({ stats }).getStatus()).stats.tempC, 40)
    outputs['is-active'] = 'inactive\n'
    assert.strictEqual((await make({ stats }).getStatus()).stats, null)
  })

  it('status tolerates command failures', async function () {
    fail['dpkg-query'] = 'x'
    fail['is-active'] = 'inactive'
    const s = await make().getStatus()
    assert.strictEqual(s.version, null)
    assert.strictEqual(s.active, false)
  })

  it('card watch stops the service once when the card is missing and restarts it once when the card appears', async function () {
    const m = make()
    settings.data['wfb.enabled'] = true
    await m.startCardWatch(3600000)
    await m.checkCards()
    await m.checkCards()
    addCard()
    await m.checkCards()
    await m.checkCards()
    m.stopCardWatch()
    assert.deepStrictEqual(helperCalls(), ['stop', 'restart'])
  })

  it('card watch stops the service when the card disappears', async function () {
    addCard()
    outputs['is-active'] = 'active\n'
    const m = make()
    settings.data['wfb.enabled'] = true
    await m.startCardWatch(3600000)
    await m.checkCards()
    fs.rmSync(path.join(root, 'net', 'wlan1'), { recursive: true })
    await m.checkCards()
    m.stopCardWatch()
    assert.deepStrictEqual(helperCalls(), ['stop'])
  })

  it('first card check starts a stopped service when the card is present', async function () {
    addCard()
    outputs['is-active'] = 'inactive\n'
    const m = make()
    settings.data['wfb.enabled'] = true
    await m.startCardWatch(3600000)
    await m.checkCards()
    m.stopCardWatch()
    assert.deepStrictEqual(helperCalls(), ['restart'])
  })

  it('first card check leaves a running service alone', async function () {
    addCard()
    outputs['is-active'] = 'active\n'
    const m = make()
    settings.data['wfb.enabled'] = true
    await m.startCardWatch(3600000)
    await m.checkCards()
    m.stopCardWatch()
    assert.deepStrictEqual(helperCalls(), [])
  })

  it('card change queued behind an enable acts on the card state when it runs', async function () {
    const m = make()
    await m.installBundle(bundleText())
    calls = []
    m.hadCards = false
    const enabling = m.setEnabled(true)
    addCard()
    const card = m.checkCards()
    await Promise.all([enabling, card])
    assert.deepStrictEqual(helperCalls(), ['enable', 'restart'])
  })

  it('a failed card step does not block later service changes', async function () {
    const m = make()
    settings.data['wfb.enabled'] = true
    fail['wfb stop'] = 'sudo: a password is required'
    const log = console.error
    console.error = () => {}
    try {
      m.hadCards = true
      await m.checkCards()
    } finally {
      console.error = log
    }
    delete fail['wfb stop']
    await m.setEnabled(false)
    assert.deepStrictEqual(helperCalls(), ['stop', 'disable'])
  })

  it('helper calls carry a timeout', async function () {
    await make().setEnabled(false)
    assert.ok(calls.find(c => c.file === 'sudo').opts.timeout > 0)
  })

  it('enable without a card stops the service after enabling it', async function () {
    const m = make()
    await m.installBundle(bundleText())
    assert.deepStrictEqual(helperCalls().slice(-2), ['install 165 20 BO 1 1 0 False imav 10.5.3.2/24 500', 'stop'])
  })

  it('card watch does nothing while disabled', async function () {
    const m = make()
    await m.startCardWatch(3600000)
    addCard()
    await m.checkCards()
    m.stopCardWatch()
    assert.deepStrictEqual(helperCalls(), [])
  })
})
