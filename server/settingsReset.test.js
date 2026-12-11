const assert = require('assert')
const { createSettingsReset, RESTART_CMD, SYSTEM_RESET_CMD } = require('./settingsReset')

const FACTORY_USERS = '[{"username":"admin"}]'

function make (failing = [], { usersPath = '/c/user.json' } = {}) {
  const calls = []
  const writes = []
  const removed = []
  const execFile = (cmd, args, cb) => {
    calls.push([cmd, ...args])
    const fail = failing.some((f) => args.includes(f))
    cb(fail ? new Error('Command failed') : null, '', fail ? 'sudo: a password is required' : '')
  }
  const writeFile = (file, data) => writes.push([file, data])
  const readFile = (file) => {
    assert.strictEqual(file, '/app/config/user.json')
    return FACTORY_USERS
  }
  const rm = (file, opts) => {
    assert.deepStrictEqual(opts, { force: true })
    removed.push(file)
  }
  const reset = createSettingsReset({
    settingsPath: '/c/settings.json', usersPath, factoryUsersPath: '/app/config/user.json', sshDir: '/c/ssh',
    execFile, readFile, writeFile, rm
  })
  return { calls, writes, removed, reset }
}

describe('settingsReset', function () {
  it('writes the image defaults and runs the system reset', async function () {
    const t = make()
    assert.deepStrictEqual(await t.reset.reset(), { restarting: true, systemError: null })
    assert.deepStrictEqual(t.writes, [['/c/settings.json', '{}'], ['/c/user.json', FACTORY_USERS]])
    assert.deepStrictEqual(t.removed, ['/c/ssh/id_rsa', '/c/ssh/id_rsa.pub', '/c/ssh/known_hosts', '/c/ssh/known_hosts.old'])
    assert.deepStrictEqual(t.calls, [['sudo', '-n', ...SYSTEM_RESET_CMD], ['sudo', '-n', '-l', ...RESTART_CMD]])
  })

  it('clears the Ethernet aliases with the other settings', async function () {
    const t = make()
    await t.reset.reset()
    assert.deepStrictEqual(t.writes[0], ['/c/settings.json', '{}'])
  })

  it('leaves the factory users file alone when it is the users file', async function () {
    const t = make([], { usersPath: '/app/config/user.json' })
    await t.reset.reset()
    assert.deepStrictEqual(t.writes, [['/c/settings.json', '{}']])
  })

  it('reports a failed system reset and still restarts', async function () {
    const t = make(['factoryreset'])
    assert.deepStrictEqual(await t.reset.reset(), { restarting: true, systemError: 'sudo: a password is required' })
  })

  it('reports no restart without the sudoers rule', async function () {
    const t = make(['-l'])
    assert.strictEqual((await t.reset.reset()).restarting, false)
  })

  it('restarts the service with systemctl --no-block', async function () {
    const t = make()
    assert.strictEqual(await t.reset.restart(), true)
    assert.deepStrictEqual(t.calls, [['sudo', '-n', '/usr/bin/systemctl', 'restart', '--no-block', 'rpanion-server']])
  })
})
