// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, beforeAll, afterEach } from 'vitest'
import EthernetConfigSection from './EthernetConfigSection.jsx'

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  document.body.innerHTML = ''
})

const noop = () => {}
const props = {
  ethServerSettings: { ipaddress: '192.168.144.1', subnet: '255.255.255.0' },
  ethServerSaving: false,
  onServerSettingsChange: noop,
  onSaveServer: noop,
  ethAliases: [],
  newAliasIp: '',
  newAliasSubnet: '255.255.255.0',
  ethAliasesSaving: false,
  onNewAliasIpChange: noop,
  onNewAliasSubnetChange: noop,
  onAddAlias: noop,
  onPromptDeleteAlias: noop
}

async function render (currentEthConn) {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(<EthernetConfigSection {...props} currentEthConn={currentEthConn} />) })
  return { div, root }
}

describe('EthernetConfigSection', () => {
  test('renders nothing for a DHCP client', async () => {
    const { div, root } = await render('client')
    expect(div.innerHTML).toBe('')
    act(() => root.unmount())
  })

  test('shows the DHCP server settings', async () => {
    const { div, root } = await render('server')
    expect(div.textContent).toContain('DHCP Server')
    expect(div.textContent).toContain('Gateway IP')
    act(() => root.unmount())
  })

  test('shows the static IP alias form', async () => {
    const { div, root } = await render('static')
    expect(div.textContent).toContain('Static IP')
    expect(div.textContent).toContain('Add Static IP Alias')
    act(() => root.unmount())
  })
})
