// @vitest-environment happy-dom
import React from 'react'
import { describe, test, expect, vi, beforeAll, afterEach } from 'vitest'
import SystemPage from './system.jsx'
import { render, jsonResponse } from './testUtils.jsx'

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('system page', () => {
  test('shows the wfb-ng version and no default password warning', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ wfbVersion: '26.8.27' }))))
    const { div } = await render(<SystemPage />)
    expect(div.textContent).toContain('26.8.27')
    expect(div.textContent).not.toContain('Default password in use')
  })
})
