const assert = require('assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const express = require('express')
const createVpnRouter = require('./vpn')
const VPNManager = require('../vpn')

const STATUS = { installed: true, status: true, text: [] }

function startApp (vpnManager) {
  const app = express()
  app.use(express.json())
  app.use(createVpnRouter({ vpnManager, authenticateToken: (req, res, next) => next() }))
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server))
  })
}

function upload (server, filename, content) {
  const boundary = '----rpaniontest' + Date.now()
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="wgprofile"; filename="${filename}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n'),
    Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      method: 'POST',
      path: '/api/vpnwireguardprofileadd',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length }
    }, (res) => {
      let raw = ''
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

function profile (peers) {
  let text = '[Interface]\nPrivateKey = aGVsbG8gd29ybGQgaGVsbG8gd29ybGQgaGVsbG8gd28=\nAddress = 10.0.0.2/24\n'
  for (let i = 0; i < peers; i++) {
    text += `\n[Peer]\nPublicKey = cGVlcmtleXBlZXJrZXlwZWVya2V5cGVlcmtleXBlZXI${i}=\n` +
      `AllowedIPs = 10.0.${i}.0/24\nEndpoint = vpn${i}.example.com:51820\nPersistentKeepalive = 25\n`
  }
  return text
}

describe('vpn router: WireGuard profile upload', function () {
  let server, dir, savedDir

  beforeEach(async function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpanion-wg-'))
    savedDir = VPNManager.config.wireguardDir
    VPNManager.config.wireguardDir = dir
    server = await startApp({ ...VPNManager, getVPNStatusWireguard: (err, cb) => cb(err, STATUS) })
  })

  afterEach(function (done) {
    VPNManager.config.wireguardDir = savedDir
    fs.rmSync(dir, { recursive: true, force: true })
    server.close(done)
  })

  it('stores a .conf upload under its name', async function () {
    const res = await upload(server, 'wg0.conf', profile(1))
    assert.strictEqual(res.body.error, null)
    assert.deepStrictEqual(fs.readdirSync(dir), ['wg0.conf'])
    assert.strictEqual(fs.readFileSync(path.join(dir, 'wg0.conf'), 'utf8'), profile(1))
  })

  it('stores a .config upload as .conf', async function () {
    const res = await upload(server, 'wg1.config', profile(1))
    assert.strictEqual(res.body.error, null)
    assert.deepStrictEqual(fs.readdirSync(dir), ['wg1.conf'])
  })

  it('accepts a profile larger than 1000 bytes', async function () {
    const content = profile(12)
    assert.ok(content.length > 1000)
    const res = await upload(server, 'multi.conf', content)
    assert.strictEqual(res.body.error, null)
    assert.strictEqual(fs.readFileSync(path.join(dir, 'multi.conf'), 'utf8'), content)
  })

  it('rejects a profile larger than 64 KiB', async function () {
    const res = await upload(server, 'big.conf', 'x'.repeat(64 * 1024 + 1))
    assert.notStrictEqual(res.body.error, null)
    assert.deepStrictEqual(fs.readdirSync(dir), [])
  })

  it('rejects other extensions', async function () {
    const res = await upload(server, 'wg0.txt', profile(1))
    assert.strictEqual(res.body.error, 'Bad extension')
    assert.deepStrictEqual(fs.readdirSync(dir), [])
  })

  it('removes shell and path characters from the name', async function () {
    const res = await upload(server, '../w g;0$(x).conf', profile(1))
    assert.strictEqual(res.body.error, null)
    assert.deepStrictEqual(fs.readdirSync(dir), ['wg0x.conf'])
  })
})
