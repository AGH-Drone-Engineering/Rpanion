const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const GsManager = require('./gsManager')
const { DEFAULT_CONFIG } = require('./gsModel')

const KEY = Buffer.alloc(64, 7).toString('base64')

describe('GsManager', function () {
  let dir, configPath, calls, keys, store, cards

  const fakeRun = async (cmd, args) => {
    calls.push([cmd, ...args])
    const sub = args[0] === '-n' ? args[2] : null
    if (cmd === 'sudo' && sub === 'dronekey') {
      const n = args[3]
      if (!keys[n]) throw Object.assign(new Error('exit 3'), { code: 3 })
      return keys[n] + '\n'
    }
    if (cmd === 'sudo' && sub === 'newkey') {
      keys[args[3]] = KEY
      return ''
    }
    if (cmd === 'dpkg-query') return '26.8.27-1'
    if (cmd === 'systemctl') return 'active\n'
    return ''
  }

  const settings = {
    value: (k, d) => (k in store ? store[k] : d),
    setValue: (k, v) => { store[k] = v }
  }

  const make = (extra = {}) => new GsManager({
    configPath, run: fakeRun, settings, helper: '/helper', detectCards: () => cards, stats: {}, ...extra
  })
  const helperCalls = (sub) => calls.filter(c => c[0] === 'sudo' && c[3] === sub)

  let origError

  beforeEach(function () {
    origError = console.error
    console.error = () => {}
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-'))
    configPath = path.join(dir, 'gs.json')
    calls = []
    keys = {}
    store = {}
    cards = [{ iface: 'wlan1' }]
  })

  afterEach(function () {
    console.error = origError
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('creates a missing key and applies the config on first status', async function () {
    const m = make()
    const st = await m.status()
    const iNew = calls.findIndex(c => c[3] === 'newkey')
    const iApply = calls.findIndex(c => c[3] === 'apply')
    assert.ok(iNew >= 0 && iApply > iNew, JSON.stringify(calls))
    assert.deepStrictEqual(calls[iNew], ['sudo', '-n', '/helper', 'newkey', '1'])
    assert.strictEqual(st.drones[0].n, 1)
    assert.strictEqual(st.wfbVersion, '26.8.27-1')
    assert.strictEqual((await m.links())[0].active, true)
    assert.deepStrictEqual(st.downloaded, {})
  })

  it('does not create keys that exist', async function () {
    keys['1'] = KEY
    await make().status()
    assert.strictEqual(helperCalls('newkey').length, 0)
    assert.strictEqual(helperCalls('apply').length, 0)
  })

  it('survives a failing helper without creating keys', async function () {
    const m = make({ run: async (cmd, args) => { calls.push([cmd, ...args]); throw new Error('sudo failed') } })
    const st = await m.status()
    assert.deepStrictEqual(st.cards, [{ iface: 'wlan1' }])
    assert.strictEqual(st.drones[0].keyHash, null)
    assert.strictEqual((await m.links())[0].active, false)
    assert.strictEqual(helperCalls('newkey').length, 0)
  })

  it('does not create a key when dronekey exits 1 or times out', async function () {
    for (const code of [1, null]) {
      calls = []
      const m = make({ run: async (cmd, args) => { calls.push([cmd, ...args]); if (args[2] === 'dronekey') throw Object.assign(new Error('x'), { code }); return '' } })
      await m.status()
      assert.strictEqual(helperCalls('newkey').length, 0)
    }
  })

  it('bundle of an unknown drone is 404 without running anything', async function () {
    await assert.rejects(make().bundle(9), (e) => e.status === 404)
    assert.strictEqual(calls.length, 0)
  })

  it('a corrupt config does not break construction and status is an error', async function () {
    fs.writeFileSync(configPath, '{bad')
    const m = make({ stats: undefined })
    m.start()
    m.stop()
    await assert.rejects(m.status(), SyntaxError)
  })

  it('reports no cards as an empty list', async function () {
    keys['1'] = KEY
    cards = []
    const st = await make().status()
    assert.deepStrictEqual(st.cards, [])
  })

  it('saves the radio and applies it with the new mcs', async function () {
    keys['1'] = KEY
    const m = make()
    await m.setRadio({ ...DEFAULT_CONFIG.radio, mcs: 3 }, DEFAULT_CONFIG.power, 'H264')
    const apply = helperCalls('apply')
    assert.strictEqual(apply.length, 1)
    assert.strictEqual(apply[0][7], '3')
    assert.strictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).radio.mcs, 3)
  })

  it('rejects an invalid radio with 422 and does not apply', async function () {
    keys['1'] = KEY
    await assert.rejects(
      make().setRadio({ ...DEFAULT_CONFIG.radio, mcs: 99 }, DEFAULT_CONFIG.power, 'H264'),
      (e) => e.status === 422
    )
    assert.strictEqual(helperCalls('apply').length, 0)
    assert.strictEqual(fs.existsSync(configPath), false)
  })

  it('newKey runs newkey, apply and a link restart', async function () {
    keys['1'] = KEY
    await make().newKey(1)
    const sub = calls.filter(c => c[0] === 'sudo').map(c => c.slice(3).join(' '))
    const i = sub.indexOf('newkey 1')
    assert.ok(sub[i + 1].startsWith('apply '))
    assert.strictEqual(sub[i + 2], 'link restart gs1')
  })

  it('newKey without a card stops the link instead of restarting it', async function () {
    keys['1'] = KEY
    cards = []
    await make().newKey(1)
    const links = helperCalls('link').map(c => c.slice(3).join(' '))
    assert.ok(!links.includes('link restart gs1'))
    assert.ok(links.includes('link stop gs1'))
  })

  it('a key created on first status restarts the link', async function () {
    await make().status()
    const sub = calls.filter(c => c[0] === 'sudo').map(c => c.slice(3).join(' '))
    assert.ok(sub.indexOf('link restart gs1') > sub.indexOf('newkey 1'))
  })

  it('newKey for an unknown drone is 404', async function () {
    await assert.rejects(make().newKey(9), (e) => e.status === 404)
  })

  it('bundle reads the drone key and records the fingerprint', async function () {
    keys['1'] = KEY
    const m = make()
    const text = await m.bundle(1)
    assert.strictEqual(helperCalls('dronekey').length >= 1, true)
    const b = JSON.parse(text)
    assert.strictEqual(b.drone_key, KEY)
    assert.strictEqual(b.wfb_version, '26.8.27')
    const st = await m.status()
    assert.strictEqual(st.downloaded['1'], crypto.createHash('sha256').update(text).digest('hex'))
    assert.strictEqual(st.downloaded['1'], st.drones[0].bundleHash)
  })

  it('bundle fails and does not cache a null version when dpkg-query fails', async function () {
    keys['1'] = KEY
    let fail = true
    const m = make({
      run: async (cmd, args) => {
        if (cmd === 'dpkg-query' && fail) throw new Error('no package')
        return fakeRun(cmd, args)
      }
    })
    await assert.rejects(m.bundle(1), /wfb-ng version/)
    fail = false
    const b = JSON.parse(await m.bundle(1))
    assert.strictEqual(b.wfb_version, '26.8.27')
  })

  it('bundleHash is null while the key is unknown', async function () {
    const m = make({ run: async (cmd, args) => { if (cmd === 'sudo') throw new Error('x'); return fakeRun(cmd, args) } })
    assert.strictEqual((await m.status()).drones[0].bundleHash, null)
  })

  it('new key after download changes the bundle hash', async function () {
    keys['1'] = KEY
    const m = make()
    await m.bundle(1)
    const other = Buffer.alloc(64, 9).toString('base64')
    const st0 = await m.status()
    keys['1'] = other
    m.keys.clear()
    const st = await m.status()
    assert.notStrictEqual(st.downloaded['1'], st.drones[0].bundleHash)
    assert.strictEqual(st0.downloaded['1'], st0.drones[0].bundleHash)
  })

  it('codec change after download changes the bundle hash', async function () {
    keys['1'] = KEY
    const m = make()
    await m.bundle(1)
    const st = await m.setRadio(DEFAULT_CONFIG.radio, DEFAULT_CONFIG.power, 'H265')
    assert.notStrictEqual(st.downloaded['1'], st.drones[0].bundleHash)
  })

  it('setRadio saves the codec and applies the drone arg', async function () {
    keys['1'] = KEY
    fs.writeFileSync(configPath, JSON.stringify({ ...DEFAULT_CONFIG, drones: [{ n: 1, codec: 'H264' }] }))
    const st = await make().setRadio(DEFAULT_CONFIG.radio, DEFAULT_CONFIG.power, 'H265')
    const apply = helperCalls('apply')
    assert.strictEqual(apply.length, 1)
    assert.strictEqual(apply[0][apply[0].length - 1], '1:H265')
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).drones, [{ n: 1, codec: 'H265' }])
    assert.strictEqual(st.drones[0].codec, 'H265')
  })

  it('setRadio without a codec keeps the drone settings', async function () {
    keys['1'] = KEY
    await make().setRadio({ ...DEFAULT_CONFIG.radio, mcs: 2 }, DEFAULT_CONFIG.power, 'H264')
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).drones, DEFAULT_CONFIG.drones)
  })

  it('setRadio rejects codec VP8 with 422 and applies nothing', async function () {
    keys['1'] = KEY
    await assert.rejects(make().setRadio(DEFAULT_CONFIG.radio, DEFAULT_CONFIG.power, 'VP8'), (e) => e.status === 422)
    assert.strictEqual(helperCalls('apply').length, 0)
  })

  it('radio change after download differs from the downloaded bundle hash', async function () {
    keys['1'] = KEY
    const m = make()
    await m.bundle(1)
    const st = await m.setRadio({ ...DEFAULT_CONFIG.radio, channel: 149 }, DEFAULT_CONFIG.power, 'H264')
    assert.notStrictEqual(st.downloaded['1'], st.drones[0].bundleHash)
  })

  it('links reports active and stats per drone', async function () {
    keys['1'] = KEY
    const m = make({ stats: { 1: { summary: () => ({ rssi: -50 }) } } })
    assert.deepStrictEqual(await m.links(), [{ n: 1, active: true, stats: { rssi: -50 } }])
  })

  it('link is inactive when systemctl fails', async function () {
    keys['1'] = KEY
    const m = make({ run: async (cmd, args) => { if (cmd === 'systemctl') throw new Error('exit 3'); return fakeRun(cmd, args) } })
    assert.strictEqual((await m.links())[0].active, false)
  })

  it('apply without a card stops the link after applying', async function () {
    keys['1'] = KEY
    cards = []
    const m = make()
    await m.setRadio({ ...DEFAULT_CONFIG.radio, mcs: 2 }, DEFAULT_CONFIG.power, 'H264')
    const subs = calls.filter(c => c[0] === 'sudo').map(c => c.slice(3).join(' '))
    const i = subs.findIndex(x => x.startsWith('apply '))
    assert.ok(i >= 0)
    assert.strictEqual(subs[i + 1], 'link stop gs1')
  })

  it('card watch: first check with an active link and a card does nothing', async function () {
    const m = make()
    await m.checkCards()
    assert.deepStrictEqual(helperCalls('link'), [])
  })

  it('card watch: card removed stops the link, card back restarts it', async function () {
    const m = make()
    await m.checkCards()
    cards = []
    await m.checkCards()
    await m.checkCards()
    cards = [{ iface: 'wlan1' }]
    await m.checkCards()
    assert.deepStrictEqual(helperCalls('link').map(c => c.slice(3).join(' ')), ['link stop gs1', 'link restart gs1'])
  })

  it('card watch: no card at start stops the link', async function () {
    cards = []
    await make().checkCards()
    assert.deepStrictEqual(helperCalls('link').map(c => c.slice(3).join(' ')), ['link stop gs1'])
  })

  it('card watch: a failing helper is logged, not thrown', async function () {
    const m = make({ run: async (cmd, args) => { if (cmd === 'sudo') throw new Error('sudo failed'); return fakeRun(cmd, args) } })
    cards = []
    await m.checkCards()
  })

  it('reboot runs shutdown through sudo', async function () {
    await make().reboot()
    assert.deepStrictEqual(calls[0], ['sudo', '-n', '/usr/sbin/shutdown', '-r', 'now'])
  })
})
