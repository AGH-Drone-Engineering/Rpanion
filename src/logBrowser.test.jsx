// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

const fakes = vi.hoisted(() => ({ sockets: [] }))

vi.mock('socket.io-client', () => ({
  default: () => {
    const handlers = {}
    const socket = {
      on: (event, fn) => { handlers[event] = fn },
      disconnect: vi.fn(),
      fire: (event, payload) => handlers[event](payload)
    }
    fakes.sockets.push(socket)
    return socket
  }
}))

import LoggerPage from './logBrowser.jsx'

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

const media = [
  { key: 'RPN1.jpg', name: 'RPN1.jpg', size: 10, modified: '1 January 2026 at 10:00', mtime: Date.UTC(2026, 0, 1, 10) },
  { key: 'RPN2.avi', name: 'RPN2.avi', size: 10, modified: '1 January 2026 at 11:00', mtime: Date.UTC(2026, 0, 1, 11) },
  { key: 'RPN3.jpg', name: 'RPN3.jpg', size: 10, modified: '1 January 2026 at 12:00', mtime: Date.UTC(2026, 0, 1, 12) },
  { key: 'RPN4.png', name: 'RPN4.png', size: 10, modified: '1 January 2026 at 13:00', mtime: Date.UTC(2026, 0, 1, 13) }
]

let fetchMock
let root
let fcLogging
let tlogs = []

function stubFetch () {
  fcLogging = { doLogging: false, recording: false }
  fetchMock = vi.fn((url, options) => {
    if (url === '/api/fclogging' && options && options.method === 'POST') {
      fcLogging = { ...fcLogging, doLogging: JSON.parse(options.body).doLogging }
    }
    const bodies = {
      '/api/fclogging': fcLogging,
      '/api/logfiles': { TlogFiles: tlogs, BinlogFiles: [], KMZlogFiles: [], MediaFiles: media },
      '/api/terminal/logs': { enabled: true, files: [] },
      '/api/diskinfo': { diskSpaceStatus: '1 GB' },
      '/api/logconversioninfo': { conversionLogStatus: 'N/A', doLogConversion: false }
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(bodies[url] || {}) })
  })
  vi.stubGlobal('fetch', fetchMock)
}

const count = (url) => fetchMock.mock.calls.filter(([u]) => u === url).length

async function renderPage () {
  const div = document.createElement('div')
  document.body.appendChild(div)
  root = createRoot(div)
  await act(async () => { root.render(<LoggerPage />) })
  await act(async () => {})
  return div
}

async function advance (ms) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

beforeEach(() => {
  tlogs = []
  fakes.sockets.length = 0
  vi.useFakeTimers()
  stubFetch()
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('LoggerPage live lists', () => {
  test('a media event refetches the file list once after the debounce', async () => {
    await renderPage()
    const socket = fakes.sockets[0]
    const before = count('/api/logfiles')
    const terminalBefore = count('/api/terminal/logs')
    act(() => {
      socket.fire('logs:changed', { type: 'media' })
      socket.fire('logs:changed', { type: 'media' })
    })
    await advance(300)
    expect(count('/api/logfiles')).toBe(before)
    await advance(300)
    expect(count('/api/logfiles')).toBe(before + 1)
    expect(count('/api/terminal/logs')).toBe(terminalBefore)
  })

  test('a terminal event refetches only the terminal logs', async () => {
    await renderPage()
    const before = count('/api/logfiles')
    const terminalBefore = count('/api/terminal/logs')
    act(() => fakes.sockets[0].fire('logs:changed', { type: 'terminal' }))
    await advance(600)
    expect(count('/api/logfiles')).toBe(before)
    expect(count('/api/terminal/logs')).toBe(terminalBefore + 1)
  })

  test('mixed events refetch each endpoint once', async () => {
    await renderPage()
    const before = count('/api/logfiles')
    const terminalBefore = count('/api/terminal/logs')
    act(() => {
      fakes.sockets[0].fire('logs:changed', { type: 'telemetry' })
      fakes.sockets[0].fire('logs:changed', { type: 'bin' })
      fakes.sockets[0].fire('logs:changed', { type: 'terminal' })
    })
    await advance(600)
    expect(count('/api/logfiles')).toBe(before + 1)
    expect(count('/api/terminal/logs')).toBe(terminalBefore + 1)
  })

  test('expanding a section refetches its list', async () => {
    const div = await renderPage()
    const headers = div.querySelectorAll('.accordion-button')
    const before = count('/api/logfiles')
    const terminalBefore = count('/api/terminal/logs')
    await act(async () => { headers[1].click() })
    expect(count('/api/logfiles')).toBe(before + 1)
    await act(async () => { headers[2].click() })
    expect(count('/api/terminal/logs')).toBe(terminalBefore + 1)
    expect(count('/api/logfiles')).toBe(before + 1)
  })
})

describe('LoggerPage flight controller logging', () => {
  const status = (div) => [...div.querySelectorAll('p')].find(p => p.textContent.startsWith('Status:')).textContent

  test('the button toggles logging and shows its status', async () => {
    const div = await renderPage()
    const button = div.querySelector('#fclogging')
    expect(button.textContent).toBe('Enable')
    expect(status(div)).toBe('Status: Disabled')
    await act(async () => { button.click() })
    expect(button.textContent).toBe('Disable')
    expect(status(div)).toBe('Status: Waiting for telemetry')
  })

  test('a telemetry log event refetches the logging status', async () => {
    const div = await renderPage()
    fcLogging = { doLogging: true, recording: true }
    act(() => fakes.sockets[0].fire('logs:changed', { type: 'telemetry' }))
    await advance(600)
    expect(status(div)).toBe('Status: Recording')
  })
})

describe('LoggerPage log tables', () => {
  test('lists telemetry logs newest first', async () => {
    tlogs = [
      { key: 'a/flight1.tlog', name: 'flight1.tlog', size: 1, modified: '1', mtime: Date.UTC(2026, 0, 1, 10) },
      { key: 'b/flight3.tlog', name: 'flight3.tlog', size: 1, modified: '3', mtime: Date.UTC(2026, 0, 3, 10) },
      { key: 'a/flight2.tlog', name: 'flight2.tlog', size: 1, modified: '2', mtime: Date.UTC(2026, 0, 2, 10) }
    ]
    const div = await renderPage()
    const names = [...div.querySelectorAll('a[href*="/logdownload/telemetry/"]')].map(a => a.textContent)
    expect(names).toEqual(['b/flight3.tlog', 'a/flight2.tlog', 'a/flight1.tlog'])
  })
})

describe('LoggerPage photo viewer', () => {
  const viewerImage = () => document.getElementById('mediaViewerImage')

  async function open (div, name) {
    const link = [...div.querySelectorAll('#Mediafile ~ div a, a')].find(a => a.textContent === name)
    await act(async () => { link.click() })
  }

  test('lists media newest first and opens an image without loading others', async () => {
    const div = await renderPage()
    const names = [...div.querySelectorAll('a[download]')].map(a => a.textContent)
    expect(names).toEqual(['RPN4.png', 'RPN3.jpg', 'RPN2.avi', 'RPN1.jpg'])
    expect(viewerImage()).toBeNull()
    await open(div, 'RPN3.jpg')
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN3.jpg')
    expect(document.querySelectorAll('img').length).toBe(1)
    expect(document.getElementById('mediaViewerDownload').getAttribute('href')).toBe('/media/RPN3.jpg')
  })

  test('a video link is not opened in the viewer', async () => {
    const div = await renderPage()
    await open(div, 'RPN2.avi')
    expect(viewerImage()).toBeNull()
  })

  test('previous and next buttons follow the table order and skip videos', async () => {
    const div = await renderPage()
    await open(div, 'RPN3.jpg')
    await act(async () => { document.getElementById('mediaViewerNext').click() })
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN1.jpg')
    expect(document.getElementById('mediaViewerNext').disabled).toBe(true)
    await act(async () => { document.getElementById('mediaViewerPrev').click() })
    await act(async () => { document.getElementById('mediaViewerPrev').click() })
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN4.png')
    expect(document.getElementById('mediaViewerPrev').disabled).toBe(true)
  })

  test('arrow keys navigate and Escape closes', async () => {
    const div = await renderPage()
    await open(div, 'RPN3.jpg')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN1.jpg')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN3.jpg')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await advance(500)
    expect(viewerImage()).toBeNull()
  })
})
