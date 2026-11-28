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
let mediaFiles = media

function stubFetch () {
  fcLogging = { tlog: { enabled: false, recording: false }, bin: { enabled: false, recording: false } }
  fetchMock = vi.fn((url, options) => {
    if (url === '/api/fclogging' && options && options.method === 'POST') {
      const body = JSON.parse(options.body)
      for (const type of ['tlog', 'bin']) {
        if (type in body) fcLogging = { ...fcLogging, [type]: { ...fcLogging[type], enabled: body[type] } }
      }
    }
    const bodies = {
      '/api/fclogging': fcLogging,
      '/api/logfiles': { TlogFiles: tlogs, BinlogFiles: [], KMZlogFiles: [], MediaFiles: mediaFiles },
      '/api/terminal/logs': { enabled: true, files: [] },
      '/api/diskinfo': { diskSpaceStatus: '1 GB' },
      '/api/logconversioninfo': { conversionLogStatus: 'N/A', doLogConversion: false }
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(bodies[url] || {}) })
  })
  vi.stubGlobal('fetch', fetchMock)
}

const count = (url) => fetchMock.mock.calls.filter(([u]) => u === url).length

async function renderPage (view) {
  if (view) localStorage.setItem('logsView', view)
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
  mediaFiles = media
  fakes.sockets.length = 0
  vi.useFakeTimers()
  stubFetch()
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  localStorage.clear()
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
})

describe('LoggerPage flight controller logging', () => {
  const status = (div) => div.querySelector('.status').textContent

  const posts = () => fetchMock.mock.calls
    .filter(([u, o]) => u === '/api/fclogging' && o && o.method === 'POST')
    .map(([, o]) => JSON.parse(o.body))

  test('the button toggles tlog logging and shows its status', async () => {
    const div = await renderPage()
    const button = div.querySelector('#fclogging')
    expect(button.textContent).toBe('Enable')
    expect(status(div)).toBe('Disabled')
    await act(async () => { button.click() })
    expect(posts()).toEqual([{ tlog: true }])
    expect(button.textContent).toBe('Disable')
    expect(status(div)).toBe('Waiting for telemetry')
  })

  test('disabling in the Bin view posts bin only and leaves tlog enabled', async () => {
    fcLogging = { tlog: { enabled: true, recording: true }, bin: { enabled: true, recording: true } }
    const div = await renderPage('bin')
    expect(status(div)).toBe('Recording')
    await act(async () => { div.querySelector('#fclogging').click() })
    expect(posts()).toEqual([{ bin: false }])
    expect(div.querySelector('#fclogging').textContent).toBe('Enable')
    expect(status(div)).toBe('Disabled')
    await act(async () => { div.querySelector('#view-tlog').click() })
    expect(div.querySelector('#fclogging').textContent).toBe('Disable')
    expect(status(div)).toBe('Recording')
  })

  test('a telemetry log event refetches the logging status', async () => {
    const div = await renderPage()
    fcLogging = { ...fcLogging, tlog: { enabled: true, recording: true } }
    act(() => fakes.sockets[0].fire('logs:changed', { type: 'telemetry' }))
    await advance(600)
    expect(status(div)).toBe('Recording')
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
    const div = await renderPage('media')
    const names = [...div.querySelectorAll('a[download]')].map(a => a.textContent)
    expect(names).toEqual(['RPN4.png', 'RPN3.jpg', 'RPN2.avi', 'RPN1.jpg'])
    expect(viewerImage()).toBeNull()
    await open(div, 'RPN3.jpg')
    expect(viewerImage().getAttribute('src')).toBe('/media/RPN3.jpg')
    expect(document.querySelectorAll('img').length).toBe(1)
    expect(document.getElementById('mediaViewerDownload').getAttribute('href')).toBe('/media/RPN3.jpg')
  })

  test('a video link is not opened in the viewer', async () => {
    const div = await renderPage('media')
    await open(div, 'RPN2.avi')
    expect(viewerImage()).toBeNull()
  })

  test('previous and next buttons follow the table order and skip videos', async () => {
    const div = await renderPage('media')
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
    const div = await renderPage('media')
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

describe('LoggerPage pagination', () => {
  // 25 images, RPN25 newest
  const manyImages = () => Array.from({ length: 25 }, (_, i) => ({
    key: `RPN${i + 1}.jpg`, name: `RPN${i + 1}.jpg`, size: 10, modified: String(i), mtime: Date.UTC(2026, 0, 1, 0, i)
  }))
  const mediaNames = (div) => [...div.querySelectorAll('#Mediafile a')].map(a => a.textContent)
  const pager = (div) => div.querySelector('#Mediafile').closest('.card-body').querySelector('.pager')

  test('shows 20 rows per page with a pager', async () => {
    mediaFiles = manyImages()
    const div = await renderPage('media')
    expect(mediaNames(div).length).toBe(20)
    expect(mediaNames(div)[0]).toBe('RPN25.jpg')
    expect(pager(div).textContent).toContain('1–20 of 25')
    const next = [...pager(div).querySelectorAll('button')].find(b => b.textContent.includes('Next'))
    await act(async () => { next.click() })
    expect(mediaNames(div)).toEqual(['RPN5.jpg', 'RPN4.jpg', 'RPN3.jpg', 'RPN2.jpg', 'RPN1.jpg'])
    expect(pager(div).textContent).toContain('21–25 of 25')
  })

  test('no pager for 20 rows or fewer', async () => {
    const div = await renderPage('media')
    expect(div.querySelector('.pager')).toBeNull()
  })

  test('viewer Next crosses a page boundary and the table follows', async () => {
    mediaFiles = manyImages()
    const div = await renderPage('media')
    const link = [...div.querySelectorAll('#Mediafile a')].find(a => a.textContent === 'RPN6.jpg')
    await act(async () => { link.click() })
    await act(async () => { document.getElementById('mediaViewerNext').click() })
    expect(document.getElementById('mediaViewerImage').getAttribute('src')).toBe('/media/RPN5.jpg')
    expect(mediaNames(div)).toContain('RPN5.jpg')
    expect(pager(div).textContent).toContain('21–25 of 25')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(document.getElementById('mediaViewerImage').getAttribute('src')).toBe('/media/RPN6.jpg')
    expect(pager(div).textContent).toContain('1–20 of 25')
  })
})

describe('LoggerPage view switcher', () => {
  const click = async (el) => { await act(async () => { el.click() }) }
  const tab = (div, text) => [...div.querySelectorAll('.view-switch button')].find(b => b.textContent.startsWith(text))

  test('switching to Media shows the media table, hides Tlog, and is restored', async () => {
    const div = await renderPage()
    expect(div.querySelector('#Tlogfile')).not.toBeNull()
    expect(div.querySelector('#Mediafile')).toBeNull()
    expect(tab(div, 'Media').textContent).toBe('Media (4)')
    await click(tab(div, 'Media'))
    expect(div.querySelector('#Mediafile')).not.toBeNull()
    expect(div.querySelector('#Tlogfile')).toBeNull()
    expect(localStorage.getItem('logsView')).toBe('media')
    act(() => root.unmount())
    document.body.innerHTML = ''
    const again = await renderPage()
    expect(again.querySelector('#Mediafile')).not.toBeNull()
    expect(again.querySelector('#Tlogfile')).toBeNull()
  })

  test('fclogging exists once in the Tlog and Bin views only', async () => {
    const div = await renderPage()
    expect(div.querySelectorAll('#fclogging').length).toBe(1)
    await click(tab(div, 'Bin'))
    expect(div.querySelectorAll('#fclogging').length).toBe(1)
    expect(div.querySelector('#binlog')).not.toBeNull()
    await click(tab(div, 'Server'))
    expect(div.querySelector('#fclogging')).toBeNull()
    expect(div.querySelector('#serverlog')).not.toBeNull()
  })
})

describe('LoggerPage KMZ converter status', () => {
  test('shows each converter state with its status colour', async () => {
    const div = await renderPage('kmz')
    const cases = [
      ['Waiting for run', 'status-warn'],
      ['Running', 'status-ok'],
      ['Success, last run 12:34:56', 'status-ok'],
      ['Error: exit code 1, gpsbabel failed', 'status-error']
    ]
    for (const [text, cls] of cases) {
      act(() => fakes.sockets[0].fire('LogConversionStatus', text))
      const el = div.querySelector('.status')
      expect(el.textContent).toBe(text)
      expect(el.classList.contains(cls)).toBe(true)
    }
  })
})
