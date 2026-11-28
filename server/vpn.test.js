const assert = require('assert')
const childProcess = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sinon = require('sinon')
const VPNManager = require('./vpn')

describe('VPN Functions', function () {
  it('#getVPNStatusZerotier()', function (done) {
    // Get zerotier status
    VPNManager.getVPNStatusZerotier(null, (stderr, statusJSON) => {
      assert.equal(stderr, null)
      assert.equal(statusJSON.installed, true)
      assert.equal(statusJSON.status, true)
      assert.notEqual(statusJSON.text, null)
      done()
    })
  })

  it('#getVPNStatusWireguard()', function (done) {
    // Get wireguard status
    VPNManager.getVPNStatusWireguard(null, (stderr, statusJSON) => {
      assert.equal(stderr, null)
      assert.equal(statusJSON.installed, true)
      assert.equal(statusJSON.status, true)
      assert.notEqual(statusJSON.text, null)
      done()
    })
  })

  describe('with mocked commands', function () {
    let vpn, execFile, calls

    // fresh copy so vpn.js binds the stubbed execFile
    function loadVpn () {
      delete require.cache[require.resolve('./vpn')]
      const mod = require('./vpn')
      delete require.cache[require.resolve('./vpn')]
      return mod
    }

    function respond (responses) {
      execFile.callsFake((file, args, opts, cb) => {
        if (typeof opts === 'function') cb = opts
        const cmd = [file, ...args].join(' ')
        calls.push(cmd)
        const match = responses.find(([prefix]) => cmd.startsWith(prefix))
        const [, error, stdout, stderr] = match || ['', null, '[]', '']
        setImmediate(() => cb(error, stdout, stderr))
      })
    }

    beforeEach(function () {
      calls = []
      execFile = sinon.stub(childProcess, 'execFile')
      sinon.stub(childProcess, 'exec').callsFake((cmd, cb) => {
        calls.push(cmd)
        setImmediate(() => cb(null, '200 info x 1.0 ONLINE\n[]', ''))
      })
      vpn = loadVpn()
    })

    afterEach(function () {
      sinon.restore()
    })

    it('#addZerotier() calls back with the error on stderr output', function (done) {
      respond([
        ['which zerotier-cli', null, '/usr/sbin/zerotier-cli\n', ''],
        ['sudo zerotier-cli join', new Error('exit 1'), '', 'invalid network id']
      ])
      vpn.addZerotier('abc', (err, status) => {
        assert.strictEqual(err, 'invalid network id')
        assert.strictEqual(status.installed, true)
        assert.ok(calls.includes('sudo zerotier-cli join abc'))
        done()
      })
    })

    it('#removeZerotier() calls back with the error on stderr output', function (done) {
      respond([
        ['which zerotier-cli', null, '/usr/sbin/zerotier-cli\n', ''],
        ['sudo zerotier-cli leave', new Error('exit 1'), '', 'not a member']
      ])
      vpn.removeZerotier('abc', (err, status) => {
        assert.strictEqual(err, 'not a member')
        assert.strictEqual(status.installed, true)
        assert.ok(calls.includes('sudo zerotier-cli leave abc'))
        done()
      })
    })

    it('#addZerotier() passes a failed join through', function (done) {
      respond([
        ['which zerotier-cli', null, '/usr/sbin/zerotier-cli\n', ''],
        ['sudo zerotier-cli join', null, '400 join invalid network id\n', '']
      ])
      vpn.addZerotier('abc', (err, status) => {
        assert.strictEqual(err, '400 join invalid network id')
        assert.strictEqual(status.installed, true)
        assert.strictEqual(status.status, true)
        done()
      })
    })

    it('#activateWireguardProfile() reports a missing profile', function (done) {
      respond([
        ['which wg-quick', null, '/usr/bin/wg-quick\n', ''],
        ['sudo wg-quick up', new Error('exit 1'), '', '']
      ])
      vpn.activateWireguardProfile('xxxxx.conf', (err) => {
        assert.notStrictEqual(err, null)
        assert.ok(calls.includes('sudo wg-quick up xxxxx'))
        assert.ok(calls.includes('sudo systemctl enable wg-quick@xxxxx'))
        done()
      })
    })

    it('#deactivateWireguardProfile() reports a missing profile', function (done) {
      respond([
        ['which wg-quick', null, '/usr/bin/wg-quick\n', ''],
        ['sudo wg-quick down', new Error('exit 1'), '', '']
      ])
      vpn.deactivateWireguardProfile('xxxxx.conf', (err) => {
        assert.notStrictEqual(err, null)
        assert.ok(calls.includes('sudo systemctl disable wg-quick@xxxxx'))
        assert.ok(calls.includes('sudo wg-quick down xxxxx'))
        done()
      })
    })

    describe('WireGuard profile files', function () {
      let dir

      beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-wg-'))
        vpn.config.wireguardDir = dir
        respond([['which wg-quick', null, '', '']])
      })

      afterEach(function () {
        fs.rmSync(dir, { recursive: true, force: true })
      })

      function tmpUpload (content) {
        const file = path.join(os.tmpdir(), 'rpanion-wg-upload-' + Math.random().toString(16).slice(2))
        fs.writeFileSync(file, content)
        return file
      }

      it('#addWireguardProfile() copies without a shell and removes the temp file', function (done) {
        const tmp = tmpUpload('[Interface]\n')
        vpn.addWireguardProfile('wg0.config', tmp, (err) => {
          assert.strictEqual(err, null)
          assert.strictEqual(fs.existsSync(tmp), false)
          assert.strictEqual(fs.readFileSync(path.join(dir, 'wg0.conf'), 'utf8'), '[Interface]\n')
          assert.strictEqual(fs.statSync(path.join(dir, 'wg0.conf')).mode & 0o777, 0o600)
          assert.deepStrictEqual(calls, [])
          done()
        })
      })

      it('#addWireguardProfile() rejects a bad extension and removes the temp file', function (done) {
        const tmp = tmpUpload('x')
        vpn.addWireguardProfile('wg0.sh', tmp, (err) => {
          assert.strictEqual(err, 'Bad extension')
          assert.strictEqual(fs.existsSync(tmp), false)
          assert.deepStrictEqual(fs.readdirSync(dir), [])
          done()
        })
      })

      it('#addWireguardProfile() rejects names longer than 15 characters', function (done) {
        const tmp = tmpUpload('x')
        vpn.addWireguardProfile('averyveryverylongname.conf', tmp, (err) => {
          assert.ok(err)
          assert.strictEqual(fs.existsSync(tmp), false)
          assert.deepStrictEqual(fs.readdirSync(dir), [])
          done()
        })
      })

      it('#deleteWireguardProfile() calls back once on a bad extension', function (done) {
        fs.writeFileSync(path.join(dir, 'wg0.sh'), 'x')
        let count = 0
        vpn.deleteWireguardProfile('wg0.sh', (err) => {
          count++
          assert.strictEqual(err, 'Bad extension')
          setTimeout(() => {
            assert.strictEqual(count, 1)
            assert.ok(fs.existsSync(path.join(dir, 'wg0.sh')))
            done()
          }, 50)
        })
      })

      it('#deleteWireguardProfile() removes only the named profile', function (done) {
        fs.writeFileSync(path.join(dir, 'wg0.conf'), 'x')
        vpn.deleteWireguardProfile('../elsewhere/wg0.conf', (err) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(fs.readdirSync(dir), [])
          assert.ok(!calls.some(c => c.startsWith('rm')))
          done()
        })
      })
    })
  })
})
