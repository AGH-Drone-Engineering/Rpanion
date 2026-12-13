// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

const handlers = {}
vi.mock('socket.io-client', () => {
  const socket = {
    on: (name, fn) => { handlers[name] = fn },
    off: (name) => { delete handlers[name] },
    emit: () => {},
    disconnect: () => {}
  }
  return { default: () => socket }
})

const Home = (await import('./home.jsx')).default

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

const fcDetails = (over = {}) => ({
  telemetryStatus: false,
  serialPorts: [{ value: '/dev/ttyACM0', label: '/dev/ttyACM0' }],
  serialPortSelected: '/dev/ttyACM0',
  baudRateSelected: 115200,
  mavVersionSelected: 2,
  enableHeartbeat: true,
  enableTCP: false,
  enableUDPB: true,
  UDPBPort: 14550,
  enableTimesync: false,
  enableComputerStatus: false,
  udpInputPort: 9000,
  selInputType: 'UART',
  ...over
})

let posts
let details
// responses: url -> { status, body } for POSTs
function stubFetch (responses = {}) {
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    // /api/auth is the token check every page makes on mount
    if (opts.method === 'POST' && url !== '/api/auth') posts.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined })
    const reply = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })
    if (responses[url]) return reply(responses[url].status, responses[url].body)
    if (url === '/api/FCDetails') return reply(200, details)
    if (url === '/api/networkstatus') return reply(200, { wirelessEnabled: true, links: [] })
    if (url === '/api/ipaddresses') return reply(200, { addresses: [] })
    if (url === '/api/systemstats') return reply(200, { capacity: 150, intervalMs: 2000, samples: [], latest: null })
    return reply(200, {})
  }))
}

async function renderPage () {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(<MemoryRouter><Home /></MemoryRouter>) })
  await act(async () => {})
  return { div, root }
}

const headerButton = (div, title) => [...div.querySelectorAll('.section')]
  .find(s => s.querySelector('.section-title').textContent === title)
  .querySelector('.section-actions .btn')

async function emit (event, msg) {
  await act(async () => { handlers[event](msg) })
}

beforeEach(() => {
  posts = []
  details = fcDetails()
  localStorage.setItem('token', JSON.stringify({ token: 'abc' }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Overview telemetry button', () => {
  test('Start Telemetry sends the saved Flight Controller settings to FCModify', async () => {
    stubFetch({ '/api/FCModify': { status: 200, body: { telemetryStatus: true, error: null } } })
    const { div } = await renderPage()
    const button = headerButton(div, 'Flight Controller')
    expect(button.textContent).toBe('Start Telemetry')
    expect(button.className).toContain('btn-primary')

    await act(async () => { button.click() })
    expect(posts).toEqual([{
      url: '/api/FCModify',
      body: {
        inputType: 'UART', device: '/dev/ttyACM0', baud: 115200, udpInputPort: 9000, mavversion: 2,
        enableHeartbeat: true, enableTCP: false, enableUDPB: true, UDPBPort: 14550, enableTimesync: false, enableComputerStatus: false
      }
    }])
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Stop Telemetry')
    expect(headerButton(div, 'Flight Controller').className).toContain('btn-outline-secondary')
  })

  test('flight controller tile shows flight mode and battery', async () => {
    stubFetch({})
    const { div } = await renderPage()
    await emit('FCStatus', { conStatus: 'Connected', telemetryActive: true, vehType: 'Copter', FW: 'ArduPilot', flightMode: 'LOITER', battery: { voltage: 12.42, current: 3.21, remaining: 76 } })
    expect(div.textContent).toContain('Flight modeLOITER')
    expect(div.textContent).not.toContain('Vehicle')
    expect(div.textContent).not.toContain('Firmware')
    expect(div.textContent).toContain('Battery12.4 V · 3.2 A · 76%')
  })

  test('keeps the new state over a stale status message until the status confirms it', async () => {
    stubFetch({ '/api/FCModify': { status: 200, body: { telemetryStatus: true, error: null } } })
    const { div } = await renderPage()
    await act(async () => { headerButton(div, 'Flight Controller').click() })

    await emit('FCStatus', { conStatus: 'Not connected', telemetryActive: false })
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Stop Telemetry')
    await emit('FCStatus', { conStatus: 'Connected', telemetryActive: true })
    await emit('FCStatus', { conStatus: 'Not connected', telemetryActive: false })
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Start Telemetry')
  })

  test('Stop Telemetry is shown for running telemetry and sends the same request', async () => {
    details = fcDetails({ telemetryStatus: true })
    stubFetch({ '/api/FCModify': { status: 200, body: { telemetryStatus: false, error: null } } })
    const { div } = await renderPage()
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Stop Telemetry')
    await act(async () => { headerButton(div, 'Flight Controller').click() })
    expect(posts.map(p => p.url)).toEqual(['/api/FCModify'])
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Start Telemetry')
  })

  test('Start Telemetry is disabled without a serial port for UART input', async () => {
    details = fcDetails({ serialPorts: [], serialPortSelected: null })
    stubFetch()
    const { div } = await renderPage()
    expect(headerButton(div, 'Flight Controller').disabled).toBe(true)
  })

  test('shows the server error and keeps the state', async () => {
    stubFetch({ '/api/FCModify': { status: 200, body: { telemetryStatus: false, error: 'UDP server ports 14540-14542 are reserved' } } })
    const { div } = await renderPage()
    await act(async () => { headerButton(div, 'Flight Controller').click() })
    expect(document.querySelector('.modal-body').textContent).toContain('UDP server ports 14540-14542 are reserved')
    expect(headerButton(div, 'Flight Controller').textContent).toBe('Start Telemetry')
  })
})

describe('Overview camera button', () => {
  test('Start Camera starts with the saved settings and Stop Camera stops it', async () => {
    stubFetch({
      '/api/camera/startsaved': { status: 200, body: { active: true, error: null } },
      '/api/camera/stop': { status: 200, body: { active: false } }
    })
    const { div } = await renderPage()
    await emit('VideoStreamStatus', 'Camera is inactive')
    expect(headerButton(div, 'Camera').textContent).toBe('Start Camera')

    await act(async () => { headerButton(div, 'Camera').click() })
    expect(posts.map(p => p.url)).toEqual(['/api/camera/startsaved'])
    // stale status from before the start
    await emit('VideoStreamStatus', 'Camera is inactive')
    expect(headerButton(div, 'Camera').textContent).toBe('Stop Camera')

    await emit('VideoStreamStatus', 'Camera is streaming video')
    await act(async () => { headerButton(div, 'Camera').click() })
    expect(posts.map(p => p.url)).toEqual(['/api/camera/startsaved', '/api/camera/stop'])
    expect(headerButton(div, 'Camera').textContent).toBe('Start Camera')
  })

  test('shows the stream protocol next to the status while streaming', async () => {
    stubFetch()
    const { div } = await renderPage()
    const camera = () => [...div.querySelectorAll('.section')].find(s => s.querySelector('.section-title').textContent === 'Camera')
    await emit('CameraPipelineStatus', { transport: 'wfb' })
    await emit('VideoStreamStatus', 'Camera is streaming video')
    expect(camera().textContent).toContain('Camera is streaming video\u00a0·\u00a0wfb-ng')
    await emit('VideoStreamStatus', 'Camera is active, stream is off')
    expect(camera().textContent).not.toContain('·')
  })

  test('shows the error when the camera cannot start', async () => {
    stubFetch({ '/api/camera/startsaved': { status: 500, body: { error: 'No camera found' } } })
    const { div } = await renderPage()
    await emit('VideoStreamStatus', 'Camera is inactive')
    await act(async () => { headerButton(div, 'Camera').click() })
    expect(document.querySelector('.modal-body').textContent).toContain('No camera found')
    expect(headerButton(div, 'Camera').textContent).toBe('Start Camera')
  })
})

describe('Overview network card', () => {
  test('shows the data rate from NetworkRates', async () => {
    stubFetch({
      '/api/networkstatus': { status: 200, body: { wirelessEnabled: true, links: [{ iface: 'wlan0', type: 'wifi', state: 'connected', connection: 'WiFiAP', mode: 'ap', ssid: 'rpanion', method: 'shared', addresses: ['10.0.2.100'] }] } },
      '/api/ipaddresses': { status: 200, body: { addresses: [{ iface: 'wlan0', address: '10.0.2.100' }] } }
    })
    const { div } = await renderPage()
    const network = () => [...div.querySelectorAll('.section')].find(s => s.querySelector('.section-title').textContent === 'Network')
    expect(network().textContent).not.toContain('↓')
    await emit('NetworkRates', { interfaces: { wlan0: { rx: 2048, tx: 100 } }, wfb: null })
    expect(network().textContent).toContain('↓ 2.0 KB/s ↑ 100 B/s')
  })
})
