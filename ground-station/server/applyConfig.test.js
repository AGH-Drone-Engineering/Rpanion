const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const GsManager = require('./gsManager')
const applyConfig = require('./applyConfig')

describe('applyConfig', function () {
  let dir, calls, keys

  const run = async (cmd, args) => {
    calls.push(args.slice(2).join(' ').split(' ').slice(0, 2).join(' '))
    const [sub, n] = args.slice(2)
    if (sub === 'dronekey' && !keys.has(n)) throw Object.assign(new Error('exit 3'), { code: 3 })
    if (sub === 'newkey') keys.add(n)
    return ''
  }

  beforeEach(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-apply-'))
    calls = []
    keys = new Set()
    const drones = [1, 2, 3].map(n => ({ n, codec: 'H264' }))
    const cfg = { radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false }, link_prefix: 'gs', power: { source: 'usb', txpower: 500 }, drones }
    fs.writeFileSync(path.join(dir, 'gs.json'), JSON.stringify(cfg))
  })
  afterEach(function () { fs.rmSync(dir, { recursive: true, force: true }) })

  const manager = (cards) => new GsManager({ configPath: path.join(dir, 'gs.json'), run, helper: '/h', detectCards: () => cards })

  it('creates keys only for drones without one, then applies once', async function () {
    keys.add('2')
    await applyConfig(manager(['wfb0']))
    assert.deepStrictEqual(calls.filter(c => c.startsWith('newkey')), ['newkey 1', 'newkey 3'])
    assert.strictEqual(calls.filter(c => c.startsWith('apply')).length, 1)
    assert.strictEqual(calls[calls.length - 1].split(' ')[0], 'apply')
  })

  it('stops the link after apply without a card', async function () {
    await applyConfig(manager([]))
    assert.deepStrictEqual(calls.slice(-2), ['apply 165', 'link stop'])
  })

  it('stops on a helper failure other than a missing key', async function () {
    const failing = async () => { throw Object.assign(new Error('boom'), { code: 1 }) }
    await assert.rejects(applyConfig(new GsManager({ configPath: path.join(dir, 'gs.json'), run: failing, helper: '/h' })), /boom/)
  })
})
