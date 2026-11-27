import { describe, it, expect } from 'vitest'
import { linkSummary, visibleLinks } from './NetworkStatus.jsx'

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
