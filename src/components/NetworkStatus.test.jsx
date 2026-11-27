import { describe, it, expect } from 'vitest'
import { groupByNetwork, linkSummary, networkName, visibleLinks } from './NetworkStatus.jsx'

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
