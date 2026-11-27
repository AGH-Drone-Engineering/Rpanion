// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, vi, beforeAll, afterEach } from 'vitest'
import LogoutButton from './LogoutButton.jsx'

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  localStorage.clear()
})

async function render () {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(<LogoutButton className="nav-item-link" />) })
  return { div, root }
}

const dialogButton = (text) => [...document.querySelectorAll('.modal button')].find(b => b.textContent === text)

describe('LogoutButton', () => {
  test('asks for confirmation and Cancel keeps the session', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const { div, root } = await render()
    await act(async () => { div.querySelector('button').click() })
    expect(document.querySelector('.modal-title').textContent).toBe('Log out?')
    await act(async () => { dialogButton('Cancel').click() })
    expect(fetch).not.toHaveBeenCalled()
    root.unmount()
  })

  test('Log out calls the server, clears the token and reloads', async () => {
    localStorage.setItem('token', JSON.stringify({ token: 'abc' }))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })))
    const reload = vi.fn()
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload })
    const { div, root } = await render()
    await act(async () => { div.querySelector('button').click() })
    await act(async () => { dialogButton('Log out').click() })
    expect(fetch).toHaveBeenCalledWith('/api/logout', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer abc' }) }))
    expect(localStorage.getItem('token')).toBeNull()
    expect(reload).toHaveBeenCalled()
    root.unmount()
  })

  test('shows the server error and keeps the token', async () => {
    localStorage.setItem('token', JSON.stringify({ token: 'abc' }))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) })))
    const { div, root } = await render()
    await act(async () => { div.querySelector('button').click() })
    await act(async () => { dialogButton('Log out').click() })
    expect(document.querySelector('.modal .alert').textContent).toBe('boom')
    expect(localStorage.getItem('token')).not.toBeNull()
    root.unmount()
  })
})
