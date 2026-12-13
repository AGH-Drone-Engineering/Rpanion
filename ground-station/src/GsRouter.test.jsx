// @vitest-environment happy-dom
import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { describe, test, expect, vi, beforeAll, afterEach } from 'vitest'
import GsRouter from './GsRouter.jsx'
import { render, jsonResponse } from './testUtils.jsx'

vi.mock('socket.io-client', () => ({
  default: () => ({ on: vi.fn(), disconnect: vi.fn(), connected: false })
}))

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const routes = {
  '/api/networkadapters': { netDevice: [] },
  '/api/networkconnections': { netConnection: [] },
  '/api/wirelessstatus': { wirelessEnabled: true },
  '/api/wifisettings': { apAutoReconnect: true },
  '/api/ethernetaliases': [],
  '/api/networkclients': { apname: '', apclients: [] },
  '/api/networkstatus': { wirelessEnabled: true, links: [] },
  '/api/devicename': { hostname: 'gs' },
  '/api/gs': { cards: [], drones: [], config: {}, downloaded: {} },
  '/api/gs/links': []
}

function stub (authStatus) {
  vi.stubGlobal('fetch', vi.fn((url) => {
    if (url === '/api/auth') return Promise.resolve(jsonResponse({}, authStatus))
    return Promise.resolve(jsonResponse(routes[url] ?? {}))
  }))
}

const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><GsRouter /></MemoryRouter>)

describe('GsRouter', () => {
  test('401 from /api/auth shows the login form', async () => {
    stub(401)
    const { div } = await renderAt('/')
    expect(div.querySelector('form input[name="username"]')).not.toBeNull()
    expect(div.querySelector('.app-sidebar')).toBeNull()
  })

  test('authenticated shows the GS nav links', async () => {
    stub(200)
    const { div } = await renderAt('/')
    const links = [...div.querySelectorAll('.app-sidebar .nav-group a')].map(a => a.textContent)
    expect(links).toEqual(['Link', 'Radio', 'Network', 'System'])
  })

  test('/network renders the Rpanion network page', async () => {
    stub(200)
    const { div } = await renderAt('/network')
    expect(div.querySelector('h1.page-title').textContent).toBe('Network')
  })
})
