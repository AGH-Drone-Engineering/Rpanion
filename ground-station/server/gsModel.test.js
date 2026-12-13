const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const wfb = require('../../server/wfbLink')
const m = require('./gsModel')

const clone = (o) => JSON.parse(JSON.stringify(o))
const KEY = Buffer.alloc(64, 7)
const KEY_B64 = KEY.toString('base64')

const rejects = (mut) => {
  const c = clone(m.DEFAULT_CONFIG)
  mut(c)
  assert.throws(() => m.validateConfig(c), (e) => e.status === 422)
}

describe('gsModel', () => {
  it('validates the default config', () => {
    assert.deepStrictEqual(m.validateConfig(clone(m.DEFAULT_CONFIG)), m.DEFAULT_CONFIG)
  })

  it('builds helper args', () => {
    assert.deepStrictEqual(m.helperArgs(m.DEFAULT_CONFIG),
      ['165', '20', 'BO', '1', '1', '0', 'False', '500', 'gs', '1:H264'])
  })

  it('orders drone args by n', () => {
    const c = clone(m.DEFAULT_CONFIG)
    c.radio.short_gi = true
    c.drones = [{ n: 3, codec: 'H264' }, { n: 2, codec: 'H265' }]
    const a = m.helperArgs(m.validateConfig(c))
    assert.strictEqual(a[6], 'True')
    assert.deepStrictEqual(a.slice(9), ['2:H265', '3:H264'])
  })

  it('splits the link budget between drones', () => {
    assert.strictEqual(m.videoMaxKbps(m.DEFAULT_CONFIG, 1), 3466)
    const c = clone(m.DEFAULT_CONFIG)
    c.drones = [{ n: 1, codec: 'H264' }, { n: 2, codec: 'H264' }]
    assert.strictEqual(m.videoMaxKbps(c, 1), 1733)
    assert.strictEqual(m.videoMaxKbps(c, 2), 1733)
    assert.strictEqual(m.videoMaxKbps(c, 3), null)
  })

  it('makes a bundle the drone accepts', () => {
    const c = clone(m.DEFAULT_CONFIG)
    c.drones = [{ n: 2, codec: 'H265' }]
    const parsed = wfb.parseBundle(m.makeBundle(c, 2, KEY_B64, '26.8.27'))
    assert.strictEqual(parsed.bundle.drone, 2)
    assert.strictEqual(parsed.bundle.link_domain, 'gs2')
    assert.strictEqual(parsed.bundle.tunnel_ifaddr, '10.5.2.2/24')
    assert.strictEqual(parsed.bundle.wfb_version, '26.8.27')
    assert.strictEqual(parsed.bundle.codec, 'H265')
    assert.strictEqual(parsed.bundle.video_max_kbps, 3466)
    assert.ok(parsed.key.equals(KEY))
    const v = m.droneView(c, 2, KEY_B64)
    assert.strictEqual(wfb.radioFingerprint(parsed.bundle), v.fingerprint)
    assert.strictEqual(v.keyHash, wfb.keyHash(KEY))
  })

  it('builds the drone view', () => {
    assert.deepStrictEqual(m.droneView(m.DEFAULT_CONFIG, 1, KEY_B64), {
      n: 1,
      linkDomain: 'gs1',
      fingerprint: m.droneView(m.DEFAULT_CONFIG, 1, KEY_B64).fingerprint,
      keyHash: wfb.keyHash(KEY),
      codec: 'H264',
      videoMaxKbps: 3466
    })
  })

  it('throws 404 for an unknown drone', () => {
    const is404 = (e) => e.status === 404 && e.message === 'No drone 5'
    assert.throws(() => m.makeBundle(m.DEFAULT_CONFIG, 5, KEY_B64, '26.8.27'), is404)
    assert.throws(() => m.droneView(m.DEFAULT_CONFIG, 5, KEY_B64), is404)
  })

  it('rejects invalid configs with status 422', () => {
    rejects(c => { c.radio.channel = 0 })
    rejects(c => { c.radio.bandwidth = 40 })
    rejects(c => { c.radio.region = 'bo' })
    rejects(c => { c.radio.mcs = 8 })
    rejects(c => { c.radio.stbc = 4 })
    rejects(c => { c.radio.ldpc = 2 })
    rejects(c => { c.radio.short_gi = 'False' })
    rejects(c => { c.power.source = 'mains' })
    rejects(c => { c.power.txpower = 1.5 })
    rejects(c => { c.link_prefix = "gs'" })
    rejects(c => { c.link_prefix = 'a'.repeat(29) })
    rejects(c => { c.drones[0].codec = 'VP8' })
    rejects(c => { c.drones[0].codec = "H264'" })
    rejects(c => { c.drones[0].n = 255 })
    rejects(c => { c.drones[0].n = 0 })
    rejects(c => { c.drones.push({ n: 1, codec: 'H264' }) })
    rejects(c => { c.drones = [] })
    rejects(c => {
      c.drones = Array.from({ length: 9 }, (_, i) => ({ n: i + 1, codec: 'H264' }))
    })
    rejects(c => { delete c.radio })
  })

  it('txpower: USB up to 800 with the reason above it, External up to 3150', () => {
    const c = clone(m.DEFAULT_CONFIG)
    c.power.txpower = 800
    m.validateConfig(c)
    c.power.txpower = 801
    assert.throws(() => m.validateConfig(c), (e) => e.status === 422 && /USB power allows at most 800 mBm/.test(e.message))
    c.power = { source: 'external', txpower: 3150 }
    m.validateConfig(c)
    c.power.txpower = 3151
    assert.throws(() => m.validateConfig(c), (e) => e.status === 422)
  })

  it('rejects non-object input', () => {
    assert.throws(() => m.validateConfig(null), (e) => e.status === 422)
    assert.throws(() => m.validateConfig([]), (e) => e.status === 422)
  })

  describe('files', () => {
    let dir
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsmodel-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    it('returns the default when the file is missing', () => {
      assert.deepStrictEqual(m.loadConfig(path.join(dir, 'gs.json')), m.DEFAULT_CONFIG)
    })

    it('saves atomically and loads back', () => {
      const p = path.join(dir, 'gs.json')
      const c = clone(m.DEFAULT_CONFIG)
      c.radio.channel = 36
      m.saveConfig(p, c)
      assert.deepStrictEqual(m.loadConfig(p), c)
      assert.deepStrictEqual(fs.readdirSync(dir), ['gs.json'])
    })

    it('refuses to save an invalid config', () => {
      const p = path.join(dir, 'gs.json')
      const c = clone(m.DEFAULT_CONFIG)
      c.radio.channel = 0
      assert.throws(() => m.saveConfig(p, c), (e) => e.status === 422)
      assert.ok(!fs.existsSync(p))
    })

    it('throws on a corrupt file', () => {
      const p = path.join(dir, 'gs.json')
      fs.writeFileSync(p, '{')
      assert.throws(() => m.loadConfig(p))
    })
  })
})
