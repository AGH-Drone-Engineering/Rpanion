// @vitest-environment happy-dom
import React, { act } from 'react'
import { describe, test, expect, vi, beforeAll, afterEach } from 'vitest'
import LinkPage from './link.jsx'
import { render, jsonResponse, button } from './testUtils.jsx'

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function stub (links, cards, drones = []) {
  vi.stubGlobal('fetch', vi.fn((url) => Promise.resolve(jsonResponse(
    url === '/api/gs/links' ? links : { cards, drones, downloaded: {} }
  ))))
}

const stats = {
  antennas: [{ ant: 0, rssi: -50, snr: 30 }],
  rx: { windowS: 60, lossPct: 0.5, lost: 3, fecRec: 2 },
  video: null,
  pps: 312,
  tempC: 48
}

describe('link page', () => {
  test('null stats show no packets and the card warning when no card', async () => {
    stub([{ n: 1, active: false, stats: null }], [])
    const { div } = await render(<LinkPage />)
    expect(div.textContent).not.toContain('Drone')
    expect(div.textContent).toContain('No packets')
    expect(div.textContent).toContain('No signal')
    expect(div.textContent).toContain('No wfb-ng card')
  })

  test('shows signal, loss, temperature and copyable endpoints', async () => {
    stub([{ n: 1, active: true, stats }], ['wlan1'])
    const { div } = await render(<LinkPage />)
    expect(div.textContent).not.toContain('No wfb-ng card')
    expect(div.textContent).toContain('ant0 -50 dBm, SNR 30 dB')
    expect(div.textContent).toContain('0.5% (3 packets)')
    expect(div.textContent).toContain('48 °C')
    expect(div.textContent).toContain('312 /s')
    expect(div.textContent).toContain('UDP localhost:14551')
    expect(div.textContent).toContain('rtsp://localhost:8554/drone1')
    expect(div.textContent).toContain('GCS')
    expect(div.textContent).not.toContain('QGC')
    expect(div.textContent).toContain('ssh -J pi@localhost pi@10.5.1.2')
    expect(div.textContent).toContain('ssh -L 3001:10.5.1.2:3001 pi@localhost, then http://localhost:3001')
  })

  test('groups status and connection details', async () => {
    stub([{ n: 1, active: true, stats }], ['wlan1'])
    const { div } = await render(<LinkPage />)
    const titles = [...div.querySelectorAll('.section-title')].map(h => h.textContent)
    expect(titles).toEqual(['Status', 'Connect'])
  })

  test('shows the bundle section below the connection details', async () => {
    stub([{ n: 1, active: true, stats }], ['wlan1'], [{ n: 1, linkDomain: 'gs1', fingerprint: 'aaaa', bundleHash: 'bbbb', keyHash: 'k1k1' }])
    const { div } = await render(<LinkPage />)
    const titles = [...div.querySelectorAll('.section-title')].map(h => h.textContent)
    expect(titles).toEqual(['Status', 'Connect', 'Bundle'])
    expect(div.textContent).toContain('Download bundle')
  })

  test('GCS copy has the address without the UDP prefix', async () => {
    stub([{ n: 1, active: true, stats }], ['wlan1'])
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const { div } = await render(<LinkPage />)
    await act(async () => { div.querySelector('[aria-label="Copy GCS"]').click() })
    expect(writeText).toHaveBeenCalledWith('localhost:14551')
  })

  test('copy works over plain http without navigator.clipboard', async () => {
    stub([{ n: 1, active: true, stats }], ['wlan1'])
    vi.stubGlobal('isSecureContext', false)
    vi.stubGlobal('navigator', {})
    document.execCommand = vi.fn(() => true)
    const { div } = await render(<LinkPage />)
    await act(async () => { div.querySelector('[aria-label="Copy GCS"]').click() })
    expect(document.execCommand).toHaveBeenCalledWith('copy')
    expect(button(div, 'Copied')).toBeTruthy()
    delete document.execCommand
  })
})
