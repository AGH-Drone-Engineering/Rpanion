// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { describe, test, expect, vi, beforeAll } from 'vitest'
import AppShell from './AppShell.jsx'
import { MAIN_NAV, MORE_NAV } from './nav.js'

vi.mock('socket.io-client', () => ({
  default: () => ({ on: vi.fn(), disconnect: vi.fn(), connected: false })
}))

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })))
})

async function render (authEnabled, props = {}) {
  const div = document.createElement('div')
  const root = createRoot(div)
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/controller']}>
        <AppShell authEnabled={authEnabled} {...props}><p>content</p></AppShell>
      </MemoryRouter>
    )
  })
  return { div, root }
}

describe('AppShell', () => {
  test('renders all navigation labels and children', async () => {
    const { div, root } = await render(true)
    const sidebar = div.querySelector('.app-sidebar').textContent
    for (const item of [...MAIN_NAV, ...MORE_NAV]) {
      expect(sidebar).toContain(item.label)
    }
    expect(div.textContent).toContain('content')
    expect(div.textContent).toContain('Logout')
    expect(div.querySelector('.app-sidebar a.active').textContent).toBe('Flight Controller')
    root.unmount()
  })

  test('no Logout when auth is disabled', async () => {
    const { div, root } = await render(false)
    expect(div.textContent).not.toContain('Logout')
    root.unmount()
  })

  test('custom nav renders only its links', async () => {
    const nav = {
      main: [{ to: '/', label: 'Links' }, { to: '/drones', label: 'Drones' }],
      more: [],
      phone: [{ to: '/', label: 'Links' }, { to: '/drones', label: 'Drones' }]
    }
    const { div, root } = await render(true, { nav, serverStatus: false })
    const links = [...div.querySelectorAll('.app-sidebar .nav-item-link')].map(a => a.textContent)
    expect(links).toEqual(['Links', 'Drones', 'Logout'])
    expect(div.textContent).not.toContain('Overview')
    expect(div.textContent).not.toContain('More')
    expect(div.textContent).not.toContain('Disconnected')
    root.unmount()
  })
})
