const assert = require('assert')
const http = require('http')
const express = require('express')
const createGsRouter = require('./gs')

const bearer = 'Bearer good'

function startApp ({ manager, users, reqUser }) {
  const app = express()
  app.use(express.json())
  const authenticateToken = (req, res, next) => {
    if (req.headers.authorization !== bearer) return res.status(401).json({ error: 'no token' })
    if (reqUser) req.user = reqUser
    next()
  }
  app.use(createGsRouter({ gsManager: manager, auth: { authenticateToken, users } }))
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server))
  })
}

function request (server, method, path, { body, token = true } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const headers = {}
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) })
    if (token) headers.Authorization = bearer
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let raw = ''
      res.on('data', c => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw }))
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

describe('gs router', function () {
  let server, calls, manager, users

  beforeEach(async function () {
    calls = []
    manager = {
      status: async () => ({ config: { radio: {} }, drones: [{ n: 1 }], cards: [], wfbVersion: '26.8.27-1', downloaded: {} }),
      setRadio: async (radio, power, codec) => { calls.push(['setRadio', radio, power, codec]); return manager.status() },
      newKey: async (n) => { calls.push(['newKey', n]); return manager.status() },
      bundle: async (n) => { calls.push(['bundle', n]); return '{"drone":1}\n' },
      links: async () => [{ n: 1, active: true, stats: null }],
      reboot: async () => { calls.push(['reboot']) }
    }
    users = {
      checkLoginDetails: async (u, p) => u === 'admin' && (p === 'pw' || (p === 'admin' && !calls.some(c => c[0] === 'pwset'))),
      changePassword: async (u, p) => { calls.push(['pwset', u, p]); return true }
    }
    server = await startApp({ manager, users, reqUser: { username: 'admin' } })
  })

  afterEach(function (done) {
    server.close(done)
  })

  const routes = [
    ['GET', '/api/gs'],
    ['PUT', '/api/gs/radio'],
    ['POST', '/api/gs/drones/1/key'],
    ['POST', '/api/gs/drones/1/bundle'],
    ['GET', '/api/gs/links'],
    ['POST', '/api/gs/password'],
    ['POST', '/api/gs/reboot']
  ]
  routes.forEach(([method, path]) => {
    it(`${method} ${path} requires a token`, async function () {
      const res = await request(server, method, path, { token: false, body: method === 'GET' ? undefined : {} })
      assert.strictEqual(res.status, 401)
    })
  })

  it('GET /api/gs returns the manager status', async function () {
    const res = await request(server, 'GET', '/api/gs')
    const body = JSON.parse(res.raw)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(body.defaultPassword, undefined)
    assert.strictEqual(body.wfbVersion, '26.8.27-1')
  })

  it('PUT /api/gs/radio passes radio, power and codec', async function () {
    const res = await request(server, 'PUT', '/api/gs/radio', { body: { radio: { mcs: 3 }, power: { source: 'usb', txpower: 500 }, codec: 'H265' } })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(calls[0], ['setRadio', { mcs: 3 }, { source: 'usb', txpower: 500 }, 'H265'])
    assert.ok(JSON.parse(res.raw).drones)
  })

  it('PUT /api/gs/radio keeps the status of manager errors', async function () {
    manager.setRadio = async () => { const e = new Error('bad mcs'); e.status = 422; throw e }
    const log = console.error
    console.error = () => {}
    let res
    try {
      res = await request(server, 'PUT', '/api/gs/radio', { body: { radio: {}, power: {}, codec: 'H264' } })
    } finally {
      console.error = log
    }
    assert.strictEqual(res.status, 422)
    assert.strictEqual(JSON.parse(res.raw).error, 'bad mcs')
  })

  it('PUT /api/gs/radio rejects a missing or bad codec', async function () {
    for (const codec of [undefined, 'VP8']) {
      const res = await request(server, 'PUT', '/api/gs/radio', { body: { radio: {}, power: {}, codec } })
      assert.strictEqual(res.status, 422, String(codec))
    }
    assert.strictEqual(calls.length, 0)
  })

  it('POST key generates a key for the drone', async function () {
    const res = await request(server, 'POST', '/api/gs/drones/1/key', { body: {} })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(calls[0], ['newKey', 1])
  })

  it('bundle with the wrong password is 401', async function () {
    const res = await request(server, 'POST', '/api/gs/drones/1/bundle', { body: { password: 'nope' } })
    assert.strictEqual(res.status, 401)
    assert.strictEqual(calls.length, 0)
  })

  it('bundle with the right password is an attachment', async function () {
    const res = await request(server, 'POST', '/api/gs/drones/1/bundle', { body: { password: 'pw' } })
    assert.strictEqual(res.status, 200)
    assert.ok(res.headers['content-disposition'].includes('drone1.wfb'))
    assert.strictEqual(res.raw, '{"drone":1}\n')
  })

  it('bundle skips the password check when auth is disabled', async function () {
    server.close()
    server = await startApp({ manager, users, reqUser: undefined })
    const res = await request(server, 'POST', '/api/gs/drones/1/bundle', { body: {} })
    assert.strictEqual(res.status, 200)
  })

  it('GET links returns the per drone list', async function () {
    const res = await request(server, 'GET', '/api/gs/links')
    assert.deepStrictEqual(JSON.parse(res.raw), [{ n: 1, active: true, stats: null }])
  })

  it('password change checks the current password', async function () {
    const bad = await request(server, 'POST', '/api/gs/password', { body: { password: 'x', newPassword: 'newpass' } })
    assert.strictEqual(bad.status, 401)
    const ok = await request(server, 'POST', '/api/gs/password', { body: { password: 'pw', newPassword: 'newpass' } })
    assert.strictEqual(ok.status, 200)
    assert.deepStrictEqual(calls[0], ['pwset', 'admin', 'newpass'])
  })

  it('password change rejects a short new password', async function () {
    const res = await request(server, 'POST', '/api/gs/password', { body: { password: 'pw', newPassword: 'a' } })
    assert.strictEqual(res.status, 422)
  })

  it('password change failure is 500', async function () {
    users.changePassword = async () => false
    const res = await request(server, 'POST', '/api/gs/password', { body: { password: 'pw', newPassword: 'newpass' } })
    assert.strictEqual(res.status, 500)
  })

  it('a password with escaped characters works through set, login check and bundle', async function () {
    const validator = require('validator')
    let stored = 'pw'
    users = {
      checkLoginDetails: async (u, p) => u === 'admin' && p === stored,
      changePassword: async (u, p) => { stored = p; return true }
    }
    server.close()
    server = await startApp({ manager, users, reqUser: { username: 'admin' } })
    const raw = "a/b'c"
    const set = await request(server, 'POST', '/api/gs/password', { body: { password: 'pw', newPassword: raw } })
    assert.strictEqual(set.status, 200)
    assert.strictEqual(stored, validator.escape(raw))
    assert.ok(await users.checkLoginDetails('admin', validator.escape(raw)))
    const bundle = await request(server, 'POST', '/api/gs/drones/1/bundle', { body: { password: raw } })
    assert.strictEqual(bundle.status, 200)
  })

  it('reboot calls the manager', async function () {
    const res = await request(server, 'POST', '/api/gs/reboot', { body: {} })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(calls[0], ['reboot'])
  })
})
