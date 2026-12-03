const assert = require('assert')
const { createSettingsReset, RESTART_CMD } = require('./settingsReset')

function make (failing = [], current = '{"flightcontroller":{"active":true},"camera":{"active":true}}') {
  const calls = []
  const writes = []
  const execFile = (cmd, args, cb) => {
    calls.push([cmd, ...args])
    cb(failing.some((f) => args.includes(f)) ? new Error('not allowed') : null)
  }
  const writeFile = (file, data) => writes.push([file, data])
  const readFile = () => {
    if (current === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return current
  }
  return { calls, writes, reset: createSettingsReset({ settingsPath: '/c/settings.json', execFile, readFile, writeFile }) }
}

describe('settingsReset', function () {
  it('empties the settings file and checks the restart rule', async function () {
    const t = make()
    assert.strictEqual(await t.reset.reset(), true)
    assert.deepStrictEqual(t.writes, [['/c/settings.json', '{}']])
    assert.deepStrictEqual(t.calls, [['sudo', '-n', '-l', ...RESTART_CMD]])
  })

  it('keeps the Ethernet aliases', async function () {
    const aliases = [{ id: 'a1', ip: '192.168.5.2', subnet: '255.255.255.0' }]
    const t = make([], JSON.stringify({ flightcontroller: { active: true }, ethernet: { aliases } }))
    await t.reset.reset()
    assert.deepStrictEqual(JSON.parse(t.writes[0][1]), { ethernet: { aliases } })
  })

  it('writes empty settings when the file is missing or invalid', async function () {
    for (const current of [null, 'not json']) {
      const t = make([], current)
      await t.reset.reset()
      assert.deepStrictEqual(t.writes, [['/c/settings.json', '{}']])
    }
  })

  it('reports no restart without the sudoers rule', async function () {
    const t = make(['-l'])
    assert.strictEqual(await t.reset.reset(), false)
    assert.deepStrictEqual(t.writes, [['/c/settings.json', '{}']])
  })

  it('restarts the service with systemctl --no-block', async function () {
    const t = make()
    assert.strictEqual(await t.reset.restart(), true)
    assert.deepStrictEqual(t.calls, [['sudo', '-n', '/usr/bin/systemctl', 'restart', '--no-block', 'rpanion-server']])
  })
})
