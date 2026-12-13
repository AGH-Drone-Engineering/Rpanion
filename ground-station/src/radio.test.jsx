// @vitest-environment happy-dom
import React, { act } from 'react'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import RadioPage from './radio.jsx'
import { render, jsonResponse, button } from './testUtils.jsx'

beforeAll(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true })

const status = (over = {}) => ({
  config: {
    radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false },
    link_prefix: 'gs',
    power: { source: 'usb', txpower: 500 },
    drones: [{ n: 1, codec: 'H264' }]
  },
  drones: [{
    n: 1, linkDomain: 'gs1', fingerprint: 'aaaa', bundleHash: 'bbbb', keyHash: 'k1k1', codec: 'H264', videoMaxKbps: 5000
  }],
  cards: ['wlan1'],
  downloaded: {},
  ...over
})

let current
let calls
beforeEach(() => {
  calls = []
  current = status()
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    calls.push([url, opts])
    return Promise.resolve(jsonResponse(current))
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('radio page', () => {
  test('Save radio asks for confirmation and sends nothing when declined', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    const { div } = await render(<RadioPage />)
    const channel = div.querySelector('#gs-channel')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(channel, '149')
      channel.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button(div, 'Save').click() })
    expect(confirm).toHaveBeenCalledWith('The drone needs the new bundle')
    expect(calls.some(([, o]) => o.method === 'PUT')).toBe(false)
  })

  test('TX power change saves without the bundle confirmation', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    const { div } = await render(<RadioPage />)
    const tx = div.querySelector('#gs-txpower')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(tx, '700')
      tx.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button(div, 'Save').click() })
    expect(confirm).not.toHaveBeenCalled()
    const put = calls.find(([, o]) => o.method === 'PUT')
    expect(JSON.parse(put[1].body).power).toEqual({ source: 'usb', txpower: 700 })
  })

  test('USB above 800 mBm: Save disabled with the reason', async () => {
    current = status()
    current.config.power = { source: 'usb', txpower: 900 }
    const { div } = await render(<RadioPage />)
    expect(div.textContent).toContain('USB power allows at most 800 mBm')
    expect(button(div, 'Save').disabled).toBe(true)
  })

  test('External allows 900 mBm', async () => {
    current = status()
    current.config.power = { source: 'external', txpower: 900 }
    const { div } = await render(<RadioPage />)
    expect(div.textContent).not.toContain('USB power allows')
    expect(button(div, 'Save').disabled).toBe(false)
  })

  test('Save radio puts radio, power and codec after confirmation', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true))
    const { div } = await render(<RadioPage />)
    const select = div.querySelector('#gs-codec')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'H265')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { button(div, 'Save').click() })
    const put = calls.find(([, o]) => o.method === 'PUT')
    expect(put[0]).toBe('/api/gs/radio')
    expect(JSON.parse(put[1].body)).toEqual({ radio: current.config.radio, power: current.config.power, codec: 'H265' })
  })

  test('shows the video rate hint', async () => {
    const { div } = await render(<RadioPage />)
    expect(div.textContent).toContain('wfb-ng link max ~5000 kbps')
  })

  test('groups channel, modulation, video and TX power', async () => {
    const { div } = await render(<RadioPage />)
    const titles = [...div.querySelectorAll('.section-title')].map(h => h.textContent)
    expect(titles).toEqual(['Channel', 'Modulation', 'Video', 'Ground station TX power'])
  })
})
