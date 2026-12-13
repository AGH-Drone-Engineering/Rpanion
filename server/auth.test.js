const assert = require('assert')
const express = require('express')
const fs = require('fs')
const os = require('os')
const path = require('path')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const { createAuth } = require('./auth.js')

describe('auth module', function() {
  let server, base, dir, closed

  before(function(done) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'))
    const usersFile = path.join(dir, 'user.json')
    fs.writeFileSync(usersFile, JSON.stringify([{ username: 'admin', passwordhash: bcrypt.hashSync('pw', 4) }]))
    closed = []
    const auth = createAuth({ secret: 'test-secret', usersFile, disabled: () => false, onLogout: (t) => closed.push(t) })
    const app = express()
    app.use(express.json())
    app.use(auth.router)
    app.get('/guarded', auth.authenticateToken, (req, res) => res.json({ user: req.user.username }))
    app.get('/file', auth.authenticateFileRequest, (req, res) => res.json({ ok: true }))
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`
      done()
    })
  })

  after(function(done) {
    fs.rmSync(dir, { recursive: true, force: true })
    server.close(done)
  })

  const login = (password) => fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password })
  })

  it('login returns token and cookie', async function() {
    const res = await login('pw')
    assert.strictEqual(res.status, 200)
    assert.ok((await res.json()).token)
    assert.ok(res.headers.get('set-cookie').startsWith('rpanion_token='))
  })

  it('wrong password gives 401', async function() {
    const res = await login('wrong')
    assert.strictEqual(res.status, 401)
    assert.deepStrictEqual(await res.json(), { error: 'Invalid username or password' })
  })

  it('/api/auth needs a token and reports authEnabled', async function() {
    assert.strictEqual((await fetch(`${base}/api/auth`, { method: 'POST' })).status, 401)
    const { token } = await (await login('pw')).json()
    const res = await fetch(`${base}/api/auth`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    assert.strictEqual(res.status, 200)
    assert.deepStrictEqual(await res.json(), { authEnabled: true })
  })

  it('token signed with another secret gives 403', async function() {
    const bad = jwt.sign({ username: 'admin' }, 'other-secret')
    const res = await fetch(`${base}/guarded`, { headers: { Authorization: `Bearer ${bad}` } })
    assert.strictEqual(res.status, 403)
  })

  it('authenticateFileRequest accepts the cookie, authenticateToken does not', async function() {
    const { token } = await (await login('pw')).json()
    const headers = { Cookie: `rpanion_token=${token}` }
    assert.strictEqual((await fetch(`${base}/file`, { headers })).status, 200)
    assert.strictEqual((await fetch(`${base}/guarded`, { headers })).status, 401)
  })

  it('logout invalidates the token and calls onLogout', async function() {
    const { token } = await (await login('pw')).json()
    const headers = { Authorization: `Bearer ${token}` }
    assert.strictEqual((await fetch(`${base}/api/logout`, { method: 'POST', headers })).status, 200)
    assert.deepStrictEqual(closed, [token])
    assert.strictEqual((await fetch(`${base}/api/auth`, { method: 'POST', headers })).status, 401)
  })
})
