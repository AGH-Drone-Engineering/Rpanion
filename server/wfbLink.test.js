const assert = require('assert')
const wfb = require('./wfbLink')

const VALID = {
  format: 'rpanion-wfb/1',
  drone: 3,
  link_domain: 'imav',
  radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false },
  tunnel_ifaddr: '10.5.3.2/24',
  wfb_version: '26.8.27.51673',
  codec: 'H265',
  video_max_kbps: 3466,
  drone_key: Buffer.alloc(64, 7).toString('base64')
}
const text = (o) => JSON.stringify(o)
const mod = (fn) => {
  const o = JSON.parse(text(VALID))
  fn(o)
  return text(o)
}

describe('wfbLink', function () {
  describe('parseBundle', function () {
    it('parses a valid bundle and strips the key', function () {
      const { bundle, key } = wfb.parseBundle(text(VALID))
      assert.strictEqual(bundle.drone_key, undefined)
      assert.strictEqual(key.length, 64)
      assert.strictEqual(bundle.radio.channel, 165)
      assert.strictEqual(bundle.tunnel_ifaddr, '10.5.3.2/24')
    })

    it('rejects non-JSON', function () {
      assert.throws(() => wfb.parseBundle('{nope'), /not valid JSON/)
    })

    it('rejects non-object JSON', function () {
      assert.throws(() => wfb.parseBundle('[1]'), /object/)
      assert.throws(() => wfb.parseBundle('null'), /object/)
      assert.throws(() => wfb.parseBundle('5'), /object/)
    })

    it('rejects unknown format', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.format = 'x' })), /format/)
    })

    it('rejects bandwidth 5 and 40', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.bandwidth = 5 })), /bandwidth/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.bandwidth = 40 })), /bandwidth/)
    })

    it('accepts bandwidth 10 and stbc 0-3', function () {
      wfb.parseBundle(mod(o => { o.radio.bandwidth = 10 }))
      wfb.parseBundle(mod(o => { o.radio.stbc = 3 }))
    })

    it('rejects mcs 8, stbc 4, ldpc 2, non-boolean short_gi', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.mcs = 8 })), /mcs/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.stbc = 4 })), /stbc/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.ldpc = 2 })), /ldpc/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.short_gi = 1 })), /short_gi/)
    })

    it('rejects region not two uppercase letters/digits', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.region = 'bo' })), /region/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.region = 'BOL' })), /region/)
    })

    it('rejects invalid channel and drone', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.channel = 0 })), /channel/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.radio.channel = 7126 })), /channel/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.drone = 255 })), /drone/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.drone = 0 })), /drone/)
    })

    it('rejects link_domain outside [A-Za-z0-9_-]{1,32}', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.link_domain = 'a b' })), /link_domain/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.link_domain = "x'y" })), /link_domain/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.link_domain = '' })), /link_domain/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.link_domain = 'a'.repeat(33) })), /link_domain/)
    })

    it('rejects tunnel_ifaddr that is not IPv4/prefix 8-30', function () {
      for (const a of ['10.5.3.2', '10.5.3.2/31', '10.5.3.2/7', '300.1.1.1/24']) {
        assert.throws(() => wfb.parseBundle(mod(o => { o.tunnel_ifaddr = a })), /tunnel_ifaddr/)
      }
    })

    it('rejects wfb_version over 64 chars', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.wfb_version = 'v'.repeat(65) })), /wfb_version/)
    })

    it('accepts codec and video_max_kbps', function () {
      const { bundle } = wfb.parseBundle(text(VALID))
      assert.strictEqual(bundle.codec, 'H265')
      assert.strictEqual(bundle.video_max_kbps, 3466)
      assert.strictEqual(wfb.parseBundle(mod(o => { o.video_max_kbps = null })).bundle.video_max_kbps, null)
    })

    it('rejects missing or invalid codec', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { delete o.codec })), /Invalid codec/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.codec = 'h264' })), /Invalid codec/)
    })

    it('rejects invalid video_max_kbps', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.video_max_kbps = -1 })), /Invalid video_max_kbps/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.video_max_kbps = '3466' })), /Invalid video_max_kbps/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.video_max_kbps = 100001 })), /Invalid video_max_kbps/)
      assert.throws(() => wfb.parseBundle(mod(o => { delete o.video_max_kbps })), /Invalid video_max_kbps/)
    })

    it('rejects key that is not 64 bytes or not base64', function () {
      assert.throws(() => wfb.parseBundle(mod(o => { o.drone_key = Buffer.alloc(32).toString('base64') })), /key/)
      assert.throws(() => wfb.parseBundle(mod(o => { o.drone_key = '!!!not base64!!!' })), /key/)
      assert.throws(() => wfb.parseBundle(mod(o => { delete o.drone_key })), /key/)
    })

    it('rejects text over BUNDLE_MAX_BYTES', function () {
      assert.throws(() => wfb.parseBundle(' '.repeat(wfb.BUNDLE_MAX_BYTES + 1) + text(VALID)), /too large/)
    })
  })

  describe('radioFingerprint', function () {
    it('matches the GS installer', function () {
      assert.strictEqual(wfb.radioFingerprint(VALID), 'f612aec5da4fa209')
    })
  })

  describe('keyHash', function () {
    it('returns 16 hex chars of sha256', function () {
      const h = wfb.keyHash(Buffer.alloc(64, 7))
      assert.match(h, /^[0-9a-f]{16}$/)
    })
  })

  describe('linkBudgetKbps', function () {
    it('budget for MCS1 20 MHz long GI is 3466 kbps', function () {
      assert.strictEqual(wfb.linkBudgetKbps(VALID.radio), 3466)
    })

    it('halves at 10 MHz and scales 10/9 with short GI', function () {
      assert.strictEqual(wfb.linkBudgetKbps({ ...VALID.radio, bandwidth: 10 }), 1733)
      assert.strictEqual(wfb.linkBudgetKbps({ ...VALID.radio, short_gi: true }), 3851)
    })
  })

  describe('power', function () {
    it('exposes sources and driver maximum', function () {
      assert.deepStrictEqual(wfb.POWER, {
        usb: { default: 500, ceiling: 800 },
        external: { default: 1500, ceiling: 3150 }
      })
      assert.strictEqual(wfb.TXPOWER_MAX, 3150)
    })

    it('powerError: USB up to 800, External up to 3150; rejects -1, 1.5, unknown source', function () {
      assert.strictEqual(wfb.powerError('usb', 800), null)
      assert.notStrictEqual(wfb.powerError('usb', 801), null)
      assert.strictEqual(wfb.powerError('external', 3150), null)
      assert.notStrictEqual(wfb.powerError('external', 3151), null)
      for (const s of ['usb', 'external']) {
        assert.notStrictEqual(wfb.powerError(s, -1), null)
        assert.notStrictEqual(wfb.powerError(s, 1.5), null)
      }
      assert.notStrictEqual(wfb.powerError('battery', 500), null)
    })

    it('powerError explains the USB limit', function () {
      assert.match(wfb.powerError('usb', 801), /^USB power allows at most 800 mBm.*External/)
      assert.strictEqual(wfb.powerError('usb', 800), null)
      assert.strictEqual(wfb.powerError('external', 2500), null)
    })
  })

  describe('applyArgs', function () {
    it('orders arguments for wfb apply', function () {
      assert.deepStrictEqual(wfb.applyArgs(VALID, 500),
        ['165', '20', 'BO', '1', '1', '0', 'False', 'imav', '10.5.3.2/24', '500'])
    })

    it('formats short_gi as True', function () {
      const b = { ...VALID, radio: { ...VALID.radio, short_gi: true } }
      assert.strictEqual(wfb.applyArgs(b, 500)[6], 'True')
    })
  })

  describe('tunnelAddress', function () {
    it('strips the prefix', function () {
      assert.strictEqual(wfb.tunnelAddress(VALID), '10.5.3.2')
    })
  })
})
