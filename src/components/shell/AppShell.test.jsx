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
})

async function render (authEnabled) {
  const div = document.createElement('div')
  const root = createRoot(div)
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/controller']}>
        <AppShell authEnabled={authEnabled}><p>content</p></AppShell>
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
})
