const assert = require('assert')
const { createSystemIdentity } = require('./systemIdentity')

// execFile stub recording calls; `failWith` makes the helper exit non-zero
function stubExec ({ failWith } = {}) {
  const calls = []
  const execFile = (cmd, args, callback) => {
    const call = { cmd, args, stdin: undefined }
    calls.push(call)
    setImmediate(() => {
      if (failWith) callback(new Error('exit 2'), '', failWith)
      else callback(null, '', '')
    })
    return { stdin: { end: (data) => { call.stdin = data } } }
  }
  return { execFile, calls }
}

const noOne = async () => []

describe('systemIdentity', function () {
  it('getIdentity returns the system hostname and the SSH user', function () {
    const { execFile } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne, getHostname: () => 'rpanion' })
    assert.deepStrictEqual(identity.getIdentity(), { hostname: 'rpanion', sshUser: 'pi' })
  })

  it('setHostname calls the helper through sudo with the name as argument', async function () {
    const { execFile, calls } = stubExec()
    await createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne }).setHostname('rpanion-07')
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].cmd, 'sudo')
    assert.deepStrictEqual(calls[0].args, ['-n', '/usr/local/sbin/rpanion-system', 'hostname', 'rpanion-07'])
  })

  it('setHostname passes --ap only when the AP SSID is to be changed', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne })
    await identity.setHostname('rpanion-07', { updateApSsid: true })
    await identity.setHostname('rpanion-08', { updateApSsid: false })
    assert.deepStrictEqual(calls[0].args, ['-n', '/usr/local/sbin/rpanion-system', 'hostname', 'rpanion-07', '--ap'])
    assert.deepStrictEqual(calls[1].args, ['-n', '/usr/local/sbin/rpanion-system', 'hostname', 'rpanion-08'])
  })

  it('setHostname rejects invalid names with status 422 and does not run the helper', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne })
    for (const name of ['', 'Rpanion', '-drone', 'drone-', 'dro ne', 'dro_ne', 'a.b', 'x'.repeat(33), 'drone; reboot', 'localhost', '1234', undefined, 5]) {
      await assert.rejects(identity.setHostname(name), (err) => err.status === 422, `name: ${String(name)}`)
    }
    assert.strictEqual(calls.length, 0)
  })

  it('setHostname accepts a 32 character name and digits mixed with letters', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne })
    await identity.setHostname('a'.repeat(32))
    await identity.setHostname('7drones')
    assert.strictEqual(calls.length, 2)
  })

  it('setHostname rejects a name another host answers for over mDNS, without running the helper', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({
      execFile,
      getHostname: () => 'rpanion',
      lookup: async (name) => name === 'drone-2' ? ['192.168.1.50'] : [],
      getOwnAddresses: () => ['127.0.0.1', '192.168.1.76']
    })
    await assert.rejects(identity.setHostname('drone-2'),
      (err) => err.status === 409 && /drone-2\.local is already used by 192\.168\.1\.50/.test(err.message))
    assert.strictEqual(calls.length, 0)
    await identity.setHostname('drone-3')
    assert.strictEqual(calls.length, 1)
  })

  it('setHostname accepts a name that resolves only to this host', async function () {
    const { execFile, calls } = stubExec()
    const lookups = []
    const identity = createSystemIdentity({
      execFile,
      getHostname: () => 'rpanion',
      lookup: async (name) => { lookups.push(name); return ['192.168.1.76'] },
      getOwnAddresses: () => ['192.168.1.76']
    })
    await identity.setHostname('drone-4')
    assert.strictEqual(calls.length, 1)
    // re-applying the current name (e.g. only to update the AP SSID) skips the lookup
    await identity.setHostname('rpanion', { updateApSsid: true })
    assert.deepStrictEqual(lookups, ['drone-4'])
    assert.strictEqual(calls.length, 2)
  })

  it('setHostname with updateApSsid rejects a name matching a saved Wi-Fi client SSID, ignoring case', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: async () => ['PLAY_Home', 'Bajer'] })
    await assert.rejects(identity.setHostname('bajer', { updateApSsid: true }),
      (err) => err.status === 409 && /would match the saved Wi-Fi network Bajer/.test(err.message))
    assert.strictEqual(calls.length, 0)
    // hostname only: the AP SSID stays, nothing to clash with
    await identity.setHostname('bajer', { updateApSsid: false })
    await identity.setHostname('drone-5', { updateApSsid: true })
    assert.strictEqual(calls.length, 2)
  })

  it('setHostname rejects with the helper stderr text on failure', async function () {
    const { execFile } = stubExec({ failWith: 'Failed to set hostname\n' })
    await assert.rejects(createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne }).setHostname('rpanion-07'), /Failed to set hostname/)
  })

  it('setSshPassword sends the password on stdin, not in argv', async function () {
    const { execFile, calls } = stubExec()
    await createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne }).setSshPassword('s3cret-pass')
    assert.deepStrictEqual(calls[0].args, ['-n', '/usr/local/sbin/rpanion-system', 'sshpassword'])
    assert.strictEqual(calls[0].stdin, 's3cret-pass\n')
  })

  it('setSshPassword rejects too short, too long and control characters', async function () {
    const { execFile, calls } = stubExec()
    const identity = createSystemIdentity({ execFile, lookup: noOne, listClientSsids: noOne })
    for (const pw of ['short', 'x'.repeat(65), 'valid-pass\nroot:x', 'tab\tpassword', '', undefined]) {
      await assert.rejects(identity.setSshPassword(pw), (err) => err.status === 422)
    }
    assert.strictEqual(calls.length, 0)
  })
})
