// @vitest-environment happy-dom
import React, { act } from 'react'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import BundleSection from './bundle.jsx'
import { render, jsonResponse, button } from './testUtils.jsx'

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })

const status = (over = {}) => ({
  config: {
    radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false },
    link_prefix: 'gs',
    power: { source: 'usb', txpower: 500 },
    drones: [{ n: 1, codec: 'H264' }]
  },
  drones: [{
    n: 1, linkDomain: 'gs1', fingerprint: 'aaaa', bundleHash: 'bbbb', keyHash: 'k1k1', codec: 'H264', videoMaxKbps: 5000
  }],
  cards: ['wlan1'],
  downloaded: {},
  ...over
})

let current
let calls
beforeEach(() => {
  calls = []
  current = status()
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    calls.push([url, opts])
    return Promise.resolve(jsonResponse(current))
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('bundle section', () => {
  test('shows link domain and key hash without a drone number or video settings', async () => {
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    expect(div.textContent).toContain('gs1')
    expect(div.textContent).toContain('k1k1')
    expect(div.textContent).not.toContain('Drone')
    expect(div.querySelector('#gs-codec')).toBeNull()
    expect(div.textContent).not.toContain('Changed since download')
  })

  test('marks a bundle whose fingerprint differs from the downloaded one', async () => {
    current = status({ downloaded: { 1: 'old0' } })
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    expect(div.textContent).toContain('Changed since download')
  })

  test('no badge when the downloaded fingerprint matches', async () => {
    current = status({ downloaded: { 1: 'bbbb' } })
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    expect(div.textContent).not.toContain('Changed since download')
  })

  test('same fingerprint but different bundle hash is flagged', async () => {
    current = status({ downloaded: { 1: 'old0' } })
    current.drones[0].fingerprint = 'old0'
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    expect(div.textContent).toContain('Changed since download')
  })

  test('Download bundle opens a password modal and posts the password', async () => {
    const blob = new Blob(['x'])
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      calls.push([url, opts])
      return Promise.resolve(url.endsWith('/bundle')
        ? { ok: true, status: 200, blob: () => Promise.resolve(blob) }
        : jsonResponse(current))
    }))
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    await act(async () => { button(div, 'Download bundle').click() })
    const input = document.body.querySelector('#gs-bundle-password')
    expect(input).not.toBeNull()
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    await act(async () => {
      set.call(input, 'pw')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button(div, 'Download').click() })
    const post = calls.find(([url]) => url === '/api/gs/drones/1/bundle')
    expect(post[1].method).toBe('POST')
    expect(JSON.parse(post[1].body)).toEqual({ password: 'pw' })
  })

  test('New key confirms first', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    const { div } = await render(<BundleSection status={current} onStatus={() => {}} />)
    await act(async () => { button(div, 'New key').click() })
    expect(confirm).toHaveBeenCalledWith('The drone stops linking until it gets the new bundle')
  })
})
