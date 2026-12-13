const assert = require('assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const createApp = require('./app')

const UUID = '7c39cc41-3f26-4be4-9173-44794f3c5447'

function request (server, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      method,
      path: p,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, (res) => {
      let raw = ''
      res.on('data', c => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw }))
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

describe('GS app', function () {
  let server, staticDir

  const status = { wirelessEnabled: true, links: [{ iface: 'wlan0', type: 'wifi', state: 'connected', connection: 'WiFiAP', mode: 'ap', ssid: 'rpanion', method: 'shared', addresses: ['10.0.2.100'] }] }
  const networkManager = {
    getLinkStatus: async () => status,
    getAdapters: async () => [{ value: 'eth0' }],
    getWifiScan: async () => [{ ssid: 'a' }],
    addConnection: async () => UUID,
    activateConnection: async () => {}
  }
  const auth = {
    router: require('express').Router(),
    authenticateToken: (req, res, next) => next(),
    users: { checkLoginDetails: async () => false }
  }

  beforeEach(async function () {
    staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsapp-'))
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>gs</html>')
    const app = createApp({
      auth,
      gsManager: { status: async () => ({}), links: async () => [] },
      networkManager,
      networkClients: { getClients: (cb) => cb(null, 'ap', []) },
      staticDir
    })
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  })

  afterEach(function (done) {
    fs.rmSync(staticDir, { recursive: true, force: true })
    server.close(done)
  })

  it('serves network status and adapters like Rpanion', async function () {
    const st = await request(server, 'GET', '/api/networkstatus')
    assert.deepStrictEqual([st.status, JSON.parse(st.raw)], [200, status])
    const ad = await request(server, 'GET', '/api/networkadapters')
    assert.deepStrictEqual([ad.status, JSON.parse(ad.raw)], [200, { netDevice: [{ value: 'eth0' }] }])
  })

  it('serves wifi scan, add and activate', async function () {
    const sc = await request(server, 'GET', '/api/wifiscan')
    assert.deepStrictEqual([sc.status, JSON.parse(sc.raw)], [200, { detWifi: [{ ssid: 'a' }] }])
    const add = await request(server, 'POST', '/api/networkadd', { conName: 'x', conType: 'ethernet', conAdapter: 'eth0', conSettings: { ipaddresstype: 'auto' } })
    assert.deepStrictEqual([add.status, JSON.parse(add.raw)], [200, { error: null, action: 'NetworkAddOK', uuid: UUID }])
    const act = await request(server, 'POST', '/api/networkactivate', { conName: UUID })
    assert.deepStrictEqual([act.status, JSON.parse(act.raw)], [200, { error: null, action: 'NetworkActivateOK' }])
  })

  it('serves networkclients', async function () {
    const res = await request(server, 'GET', '/api/networkclients')
    assert.deepStrictEqual(JSON.parse(res.raw), { error: null, apname: 'ap', apclients: [] })
  })

  it('serves devicename without a token', async function () {
    const res = await request(server, 'GET', '/api/devicename')
    assert.strictEqual(res.status, 200)
    assert.strictEqual(JSON.parse(res.raw).hostname, os.hostname())
  })

  it('serves index.html for unknown page paths', async function () {
    const res = await request(server, 'GET', '/drones')
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.raw, '<html>gs</html>')
  })

  it('does not serve index.html for unknown api paths', async function () {
    const res = await request(server, 'GET', '/api/nothing')
    assert.strictEqual(res.status, 404)
  })
})
