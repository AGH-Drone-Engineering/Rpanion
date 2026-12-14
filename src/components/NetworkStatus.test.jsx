// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import NetworkStatus, { groupByNetwork, linkSummary, networkName, rateText, visibleLinks } from './NetworkStatus.jsx'

const link = (over) => ({ iface: 'wlan0', type: 'wifi', state: 'connected', connection: '', mode: '', ssid: '', method: '', addresses: [], ...over })

describe('linkSummary', () => {
  it('names the hosted access point', () => {
    expect(linkSummary(link({ mode: 'ap', ssid: 'rpanion' }))).toEqual(['ok', 'Access point rpanion'])
  })

  it('names the network the client is connected to', () => {
    expect(linkSummary(link({ mode: 'infrastructure', ssid: 'Hangar 3' }))).toEqual(['ok', 'Connected to Hangar 3'])
  })

  it('shows the Ethernet addressing method', () => {
    expect(linkSummary(link({ type: 'ethernet', method: 'auto' }))[1]).toBe('DHCP client')
    expect(linkSummary(link({ type: 'ethernet', method: 'shared' }))[1]).toBe('DHCP server')
    expect(linkSummary(link({ type: 'ethernet', method: 'manual' }))[1]).toBe('Static IP')
  })

  it('reports a missing cable and a disconnected Wi-Fi device', () => {
    expect(linkSummary(link({ type: 'ethernet', state: 'unavailable' }))).toEqual(['off', 'No cable'])
    expect(linkSummary(link({ state: 'disconnected' }))).toEqual(['off', 'Not connected'])
  })

  it('marks a connection in progress', () => {
    expect(linkSummary(link({ state: 'connecting (getting IP configuration)', ssid: 'Hangar 3' }))).toEqual(['warn', 'Connecting to Hangar 3'])
  })
})

describe('visibleLinks', () => {
  const wifi = link({})
  const ethIdle = link({ iface: 'eth0', type: 'ethernet', state: 'unavailable' })
  const ethUp = link({ iface: 'eth0', type: 'ethernet', state: 'connected', method: 'auto' })

  it('shows Wi-Fi and hides an idle Ethernet port while Wi-Fi is on', () => {
    expect(visibleLinks({ wirelessEnabled: true, links: [wifi, ethIdle] })).toEqual([wifi])
  })

  it('keeps a connected Ethernet port while Wi-Fi is on', () => {
    expect(visibleLinks({ wirelessEnabled: true, links: [wifi, ethUp] })).toEqual([wifi, ethUp])
  })

  it('shows Ethernet state instead of Wi-Fi when Wi-Fi is off', () => {
    expect(visibleLinks({ wirelessEnabled: false, links: [wifi, ethIdle] })).toEqual([ethIdle])
  })
})

describe('rateText', () => {
  it('is empty without a rate', () => {
    expect(rateText(undefined)).toBe('')
  })
})

describe('networkName', () => {
  it('uses the Wi-Fi name and marks the hosted access point', () => {
    expect(networkName(link({ mode: 'infrastructure', ssid: 'Hangar 3' }))).toBe('Hangar 3')
    expect(networkName(link({ mode: 'ap', ssid: 'rpanion' }))).toBe('rpanion (AP)')
  })

  it('falls back to the connection name without an SSID', () => {
    expect(networkName(link({ connection: 'field-wifi' }))).toBe('field-wifi')
  })

  it('names a connected Ethernet link and keeps the interface otherwise', () => {
    expect(networkName(link({ iface: 'eth0', type: 'ethernet', method: 'auto' }))).toBe('Ethernet')
    expect(networkName(link({ iface: 'eth0', type: 'ethernet', state: 'unavailable' }))).toBe('eth0')
  })
})

describe('groupByNetwork', () => {
  it('lists the addresses of one interface under its network name', () => {
    const links = [link({ iface: 'wlan0', ssid: 'Hangar 3' }), link({ iface: 'eth0', type: 'ethernet', method: 'auto' })]
    const addresses = [
      { iface: 'wlan0', address: '172.16.40.118' },
      { iface: 'eth0', address: '192.168.144.10' },
      { iface: 'eth0', address: '10.0.0.1' },
      { iface: 'zt5u4h2k1x', address: '172.27.13.200' }
    ]
    expect(groupByNetwork(addresses, links)).toEqual([
      { iface: 'wlan0', name: 'Hangar 3', addresses: ['172.16.40.118'] },
      { iface: 'eth0', name: 'Ethernet', addresses: ['192.168.144.10', '10.0.0.1'] },
      { iface: 'zt5u4h2k1x', name: 'zt5u4h2k1x', addresses: ['172.27.13.200'] }
    ])
  })

  it('uses interface names before the network status loads', () => {
    expect(groupByNetwork([{ iface: 'wlan0', address: '192.168.1.76' }])).toEqual([{ iface: 'wlan0', name: 'wlan0', addresses: ['192.168.1.76'] }])
  })
})

describe('NetworkStatus card', () => {
  beforeAll(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  async function render (status, addresses, rates) {
    vi.stubGlobal('fetch', vi.fn((url) => Promise.resolve({
      ok: status !== null || url !== '/api/networkstatus',
      json: () => Promise.resolve(url === '/api/networkstatus' ? status : { addresses })
    })))
    const div = document.createElement('div')
    document.body.appendChild(div)
    const root = createRoot(div)
    await act(async () => { root.render(<NetworkStatus rates={rates} />) })
    await act(async () => {})
    const rows = [...div.querySelectorAll('dt')].map(dt => ({
      name: dt.textContent,
      dot: dt.querySelector('.status')?.className.replace('status status-', ''),
      value: dt.nextElementSibling.textContent
    }))
    return { div, root, rows }
  }

  it('puts the status dot by the interface and prefixes addresses with IP', async () => {
    const { root, rows } = await render({
      wirelessEnabled: true,
      links: [
        link({ iface: 'wlan0', mode: 'ap', ssid: 'rpanion', addresses: ['10.0.2.100'] }),
        link({ iface: 'eth0', type: 'ethernet', state: 'unavailable' })
      ]
    }, [{ iface: 'wlan0', address: '10.0.2.100' }, { iface: 'zt0', address: '172.27.13.200' }])
    expect(rows).toEqual([
      { name: 'wlan0', dot: 'ok', value: 'Access point rpanionIP: 10.0.2.100' },
      { name: 'zt0', dot: 'ok', value: 'IP: 172.27.13.200' }
    ])
    act(() => root.unmount())
  })

  it('adds the data rate after the addresses once the server has it', async () => {
    const { root, rows } = await render({
      wirelessEnabled: true,
      links: [link({ iface: 'wlan0', mode: 'ap', ssid: 'rpanion', addresses: ['10.0.2.100'] })]
    }, [{ iface: 'wlan0', address: '10.0.2.100' }, { iface: 'zt0', address: '172.27.13.200' }],
    { interfaces: { wlan0: { rx: 2048, tx: 100 }, zt0: { rx: 0, tx: 0 } }, wfb: null })
    expect(rows).toEqual([
      { name: 'wlan0', dot: 'ok', value: 'Access point rpanionIP: 10.0.2.100↓ 2.0 KB/s ↑ 100 B/s' },
      { name: 'zt0', dot: 'ok', value: 'IP: 172.27.13.200↓ 0 B/s ↑ 0 B/s' }
    ])
    act(() => root.unmount())
  })

  it('shows one wfb-ng row with the tunnel address and the radio cards total', async () => {
    const { root, rows } = await render({ wirelessEnabled: true, links: [] },
      [{ iface: 'drone-wfb', address: '10.5.1.2' }],
      { interfaces: { 'drone-wfb': { rx: 0, tx: 0 }, wlan1: { rx: 0, tx: 24576 } }, wfb: { rx: 0, tx: 24576 } })
    expect(rows).toEqual([
      { name: 'wfb-ng', dot: 'ok', value: 'IP: 10.5.1.2↓ 0 B/s ↑ 24.0 KB/s' }
    ])
    act(() => root.unmount())
  })

  it('shows the wfb-ng row without a tunnel', async () => {
    const { root, rows } = await render({ wirelessEnabled: true, links: [] }, [],
      { interfaces: { wlan1: { rx: 0, tx: 1024 } }, wfb: { rx: 0, tx: 1024 } })
    expect(rows).toEqual([
      { name: 'wfb-ng', dot: 'ok', value: '↓ 0 B/s ↑ 1.0 KB/s' }
    ])
    act(() => root.unmount())
  })

  it('shows Wi-Fi Off and the Ethernet state while the radio is off', async () => {
    const { root, rows } = await render({
      wirelessEnabled: false,
      links: [
        link({ iface: 'wlan0', state: 'unavailable' }),
        link({ iface: 'eth0', type: 'ethernet', state: 'unavailable' })
      ]
    }, [])
    expect(rows).toEqual([
      { name: 'Wi-Fi', dot: 'off', value: 'Off' },
      { name: 'eth0', dot: 'off', value: 'No cable' }
    ])
    act(() => root.unmount())
  })

  it('says No IP address without a status or addresses', async () => {
    const { div, root } = await render(null, [])
    expect(div.textContent).toBe('No IP address')
    act(() => root.unmount())
  })
})
