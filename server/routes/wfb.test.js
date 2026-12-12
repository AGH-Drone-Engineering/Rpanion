const assert = require('assert')
const http = require('http')
const express = require('express')
const createWfbRouter = require('./wfb')

function startApp (wfbManager) {
  const app = express()
  app.use(express.json())
  app.use(createWfbRouter({ wfbManager, authenticateToken: (req, res, next) => next() }))
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function request (server, method, path, { json, file } = {}) {
  let body = null
  const headers = {}
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json))
    headers['Content-Type'] = 'application/json'
  } else if (file !== undefined) {
    const boundary = '----rpaniontest'
    body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field || 'bundle'}"; filename="b.json"\r\nContent-Type: application/json\r\n\r\n`),
      Buffer.from(file.content),
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ])
    headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`
  }
  if (body) headers['Content-Length'] = body.length
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let raw = ''
      res.on('data', c => { raw += c })
      res.on('end', () => { let b = {}; try { b = JSON.parse(raw) } catch (_) {} resolve({ status: res.statusCode, body: b }) })
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('wfb router', function () {
  let server, installed, tunnel, mgr

  beforeEach(async function () {
    installed = []
    tunnel = '127.0.0.1'
    mgr = {
      getStatus: async () => ({ installed: true, enabled: false }),
      tunnelIp: () => tunnel,
      installBundle: async (text) => { if (text.includes('BAD')) throw new Error('Bundle is not valid JSON'); installed.push(text) },
      setPower: async (s, t) => { if (t > 3150) throw new Error('Invalid power'); mgr.power = [s, t] },
      setEnabled: async (e) => { if (e) throw new Error('No bundle installed') }
    }
    server = await startApp(mgr)
  })

  afterEach(function () { server.close() })

  it('GET /api/wfb reports viaTunnel true when served on the tunnel address', async function () {
    const res = await request(server, 'GET', '/api/wfb')
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.body.viaTunnel, true)
    assert.strictEqual(res.body.installed, true)
  })

  it('GET /api/wfb reports viaTunnel false otherwise or without a bundle', async function () {
    tunnel = '10.5.3.2'
    assert.strictEqual((await request(server, 'GET', '/api/wfb')).body.viaTunnel, false)
    tunnel = null
    assert.strictEqual((await request(server, 'GET', '/api/wfb')).body.viaTunnel, false)
  })

  it('POST /api/wfb/bundle installs an uploaded bundle', async function () {
    const res = await request(server, 'POST', '/api/wfb/bundle', { file: { content: '{"a":1}' } })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(installed, ['{"a":1}'])
    assert.strictEqual(res.body.viaTunnel, true)
  })

  it('rejects an oversized upload', async function () {
    const res = await request(server, 'POST', '/api/wfb/bundle', { file: { content: 'x'.repeat(16385) } })
    assert.ok([413, 422].includes(res.status))
    assert.strictEqual(installed.length, 0)
  })

  it('returns 422 for a missing file', async function () {
    const res = await request(server, 'POST', '/api/wfb/bundle', { json: {} })
    assert.strictEqual(res.status, 422)
    assert.ok(res.body.error)
  })

  it('returns 422 with the error for an invalid bundle', async function () {
    const res = await request(server, 'POST', '/api/wfb/bundle', { file: { content: 'BAD' } })
    assert.strictEqual(res.status, 422)
    assert.match(res.body.error, /JSON/)
  })

  it('POST /api/wfb/power sets power', async function () {
    const res = await request(server, 'POST', '/api/wfb/power', { json: { powerSource: 'usb', txpower: 900 } })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(mgr.power, ['usb', 900])
    assert.strictEqual((await request(server, 'POST', '/api/wfb/power', { json: { powerSource: 'usb', txpower: 4000 } })).status, 422)
  })

  it('POST /api/wfb/enabled returns 422 on failure', async function () {
    const res = await request(server, 'POST', '/api/wfb/enabled', { json: { enabled: true } })
    assert.strictEqual(res.status, 422)
    assert.strictEqual(res.body.error, 'No bundle installed')
    assert.strictEqual((await request(server, 'POST', '/api/wfb/enabled', { json: { enabled: false } })).status, 200)
  })
})
