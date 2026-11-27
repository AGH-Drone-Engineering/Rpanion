// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function mount (fetchImpl) {
  vi.stubGlobal('fetch', vi.fn(fetchImpl))
  const mod = await import('./DeviceName.jsx')
  function Probe () {
    return <span>{mod.useDeviceName()}</span>
  }
  const div = document.createElement('div')
  const root = createRoot(div)
  await act(async () => { root.render(<Probe />) })
  return { mod, div, root }
}

describe('useDeviceName', () => {
  test('shows the hostname from /api/devicename', async () => {
    const { div, root } = await mount(async () => ({ ok: true, json: async () => ({ hostname: 'drone-7' }) }))
    expect(fetch).toHaveBeenCalledWith('/api/devicename')
    expect(div.textContent).toBe('drone-7')
    root.unmount()
  })

  test('falls back to Rpanion when the request fails', async () => {
    const { div, root } = await mount(async () => { throw new Error('offline') })
    expect(div.textContent).toBe('Rpanion')
    root.unmount()
  })

  test('setDeviceName updates mounted components', async () => {
    const { mod, div, root } = await mount(async () => ({ ok: false }))
    expect(div.textContent).toBe('Rpanion')
    await act(async () => { mod.setDeviceName('survey-2') })
    expect(div.textContent).toBe('survey-2')
    root.unmount()
  })
})
