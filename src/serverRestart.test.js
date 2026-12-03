import { describe, test, expect } from 'vitest'
import { waitForServerRestart } from './serverRestart.js'

// Replies in order; an Error entry means the server is unreachable
function replies (...list) {
  const calls = []
  const fetchFn = async (url, opts) => {
    calls.push([url, opts.headers.Authorization])
    const next = list.length > 1 ? list.shift() : list[0]
    if (next instanceof Error) throw next
    return { status: next, ok: next >= 200 && next < 300 }
  }
  return { calls, fetchFn }
}

const opts = (fetchFn) => ({ fetchFn, intervalMs: 1, timeoutMs: 20, sleep: async () => {} })

describe('waitForServerRestart', () => {
  test('resolves when the restarted server rejects the old token', async () => {
    const r = replies(200, new Error('down'), 401)
    expect(await waitForServerRestart('t', opts(r.fetchFn))).toBe(true)
    expect(r.calls).toHaveLength(3)
    expect(r.calls[0]).toEqual(['/api/auth', 'Bearer t'])
  })

  test('resolves when the server is back and still accepts the token', async () => {
    const r = replies(200, new Error('down'), 200)
    expect(await waitForServerRestart('t', opts(r.fetchFn))).toBe(true)
    expect(r.calls).toHaveLength(3)
  })

  test('keeps waiting while the old server still answers', async () => {
    const r = replies(200)
    expect(await waitForServerRestart('t', opts(r.fetchFn))).toBe(false)
  })

  test('times out while the server stays down', async () => {
    const r = replies(new Error('down'))
    expect(await waitForServerRestart('t', opts(r.fetchFn))).toBe(false)
  })
})
