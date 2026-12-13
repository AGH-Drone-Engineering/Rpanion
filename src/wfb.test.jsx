// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

const Wfb = (await import('./wfb.jsx')).default

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })

const status = (over = {}) => ({
  installed: true, version: '26.8.27.51673-0~trixie', cards: ['wlan1'], active: true, enabled: true,
  bundle: {
    drone: 'drone1', link_domain: 'dom', tunnel_ifaddr: '10.5.0.10/24', wfb_version: '26.8.27',
    radio: { channel: 149, bandwidth: 20, region: 'DE', mcs: 1, stbc: 1, ldpc: 1, short_gi: false }
  },
  fingerprint: 'ab12', keyHash: 'cd34', versionMismatch: false, powerSource: 'usb', txpower: 500,
  budgetKbps: 6000, viaTunnel: false, ...over
})

let current
let calls
function stubFetch () {
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    calls.push([url, opts])
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(current) })
  }))
}

async function render () {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(<Wfb />) })
  await act(async () => {})
  return div
}

beforeEach(() => {
  calls = []
  current = status()
  localStorage.setItem('token', JSON.stringify({ token: 'abc' }))
  stubFetch()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const button = (div, text) => [...div.querySelectorAll('button')].find(b => b.textContent === text)

describe('wfb page', () => {
  test('shows status and bundle details', async () => {
    const div = await render()
    expect(div.textContent).not.toContain('Package')
    expect(div.textContent).toContain('wlan1')
    expect(div.textContent).toContain('drone1')
    expect(div.textContent).toContain('USB, limit 800 mBm')
  })

  test('shows a missing package', async () => {
    current = status({ installed: false })
    const div = await render()
    expect(div.textContent).toContain('PackageNot installed')
  })

  test('shows link statistics', async () => {
    current = status({ stats: { antennas: [{ ant: 0, rssi: -79, snr: 18 }], rx: { lossPct: 0.9, lost: 9, fecRec: 10, windowS: 60 }, video: { inKbps: 1050, airKbps: 1580, dropped: 0 }, tempC: 37 } })
    const div = await render()
    expect(div.textContent).toContain('ant0 -79 dBm, SNR 18 dB')
    expect(div.textContent).toContain('Lost (60 s)0.9% (9 packets), FEC recovered 10')
    expect(div.textContent).toContain('1050 kbps, on air 1580 kbps, dropped 0')
    expect(div.textContent).toContain('37 °C')
  })

  test('enable switch is disabled without a bundle', async () => {
    current = status({ bundle: null, enabled: false, fingerprint: null, keyHash: null })
    stubFetch()
    const div = await render()
    expect(div.querySelector('#wfb-enabled').disabled).toBe(true)
  })

  test('enable switch sits in the Status header and posts the state', async () => {
    const div = await render()
    const sw = div.querySelector('#wfb-enabled')
    expect(sw.closest('.card-header').textContent).toContain('Status')
    await act(async () => { sw.click() })
    const post = calls.find(([url]) => url === '/api/wfb/enabled')
    expect(JSON.parse(post[1].body)).toEqual({ enabled: false })
  })

  test('save posts the power settings', async () => {
    const div = await render()
    await act(async () => { button(div, 'Save').click() })
    const post = calls.find(([url]) => url === '/api/wfb/power')
    expect(JSON.parse(post[1].body)).toEqual({ powerSource: 'usb', txpower: 500 })
  })

  test('USB above 800 mBm: Save disabled with the reason; External allows it', async () => {
    current = status({ txpower: 900 })
    stubFetch()
    let div = await render()
    expect(div.textContent).toContain('USB power allows at most 800 mBm')
    expect(button(div, 'Save').disabled).toBe(true)
    current = status({ txpower: 900, powerSource: 'external' })
    stubFetch()
    div = await render()
    expect(div.textContent).not.toContain('USB power allows')
    expect(button(div, 'Save').disabled).toBe(false)
  })

  test('asks for confirmation over the tunnel and posts nothing when declined', async () => {
    current = status({ viaTunnel: true })
    stubFetch()
    const confirm = vi.fn(() => false)
    window.confirm = confirm
    const div = await render()
    await act(async () => { button(div, 'Save').click() })
    expect(confirm).toHaveBeenCalledWith('Connected over wfb-ng: this change drops the session.')
    expect(calls.some(([url]) => url === '/api/wfb/power')).toBe(false)
  })
})
