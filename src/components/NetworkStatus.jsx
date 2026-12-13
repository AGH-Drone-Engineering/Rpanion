import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'
import StatusDot from './ui/StatusDot.jsx'
import { readToken, useIpAddresses } from './IpAddresses.jsx'
import { formatByteRate } from './ui/format.js'

const REFRESH_MS = 10000
const ETH_METHOD = { auto: 'DHCP client', shared: 'DHCP server', manual: 'Static IP' }

// [state, text] for one Wi-Fi or Ethernet device from /api/networkstatus
export function linkSummary (link) {
  const name = link.ssid || link.connection
  if (link.state.startsWith('connecting')) return ['warn', name ? `Connecting to ${name}` : 'Connecting']
  if (link.state.startsWith('connected')) {
    if (link.type === 'wifi') return ['ok', link.mode === 'ap' ? `Access point ${name}` : `Connected to ${name}`]
    return ['ok', ETH_METHOD[link.method] || link.connection || 'Connected']
  }
  if (link.state === 'unavailable') return ['off', link.type === 'ethernet' ? 'No cable' : 'Unavailable']
  return ['off', 'Not connected']
}

// "↓ received ↑ sent" per second, empty until the first NetworkRates event
export function rateText (rate) {
  if (!rate) return ''
  return `↓ ${formatByteRate(rate.rx)} ↑ ${formatByteRate(rate.tx)}`
}

// the rate moves to the next line as a whole when it does not fit after the addresses
function IpLine ({ addresses, rate }) {
  const text = rateText(rate)
  return (
    <div className="ip-addr ip-line">
      {addresses.length > 0 && <span>IP: {addresses.join(', ')}</span>}
      {text && <span className="net-rate">{text}</span>}
    </div>
  )
}

// short network label for the sidebar: Wi-Fi name, "Ethernet", otherwise the interface
export function networkName (link) {
  if (!link || !link.state.startsWith('connected')) return link?.iface || ''
  if (link.type === 'wifi') {
    const name = link.ssid || link.connection
    return link.mode === 'ap' ? `${name} (AP)` : name
  }
  return 'Ethernet'
}

// Wi-Fi devices while the radio is on, otherwise "Off";
// Ethernet when Wi-Fi is off or it is connected
export function visibleLinks ({ wirelessEnabled, links }) {
  return links.filter(link => link.type === 'wifi'
    ? wirelessEnabled
    : !wirelessEnabled || link.state.startsWith('connected'))
}

export function useNetworkStatus () {
  const [status, setStatus] = useState(null)
  useEffect(() => {
    let active = true
    const load = () => {
      fetch('/api/networkstatus', { headers: { Authorization: `Bearer ${readToken()}` } })
        .then(response => response.ok ? response.json() : null)
        .then(data => { if (active && data && Array.isArray(data.links)) setStatus(data) })
        .catch(() => {})
    }
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  return status
}

// [{ iface, name, addresses }] in address order, one entry per interface
export function groupByNetwork (addresses, links = []) {
  const byIface = new Map(links.map(l => [l.iface, l]))
  const groups = new Map()
  for (const a of addresses) {
    if (!groups.has(a.iface)) {
      const link = byIface.get(a.iface)
      groups.set(a.iface, { iface: a.iface, name: link ? networkName(link) : a.iface, addresses: [] })
    }
    groups.get(a.iface).addresses.push(a.address)
  }
  return [...groups.values()]
}

// sidebar: network name with its addresses below
export function NetworkList () {
  const addresses = useIpAddresses()
  const status = useNetworkStatus()
  if (addresses.length === 0) return null
  return (
    <ul className="ip-list">
      {groupByNetwork(addresses, status?.links).map(g => (
        <li key={g.iface}>
          <div className="ip-net">{g.name}</div>
          {g.addresses.map(address => <div key={address} className="ip-addr">{address}</div>)}
        </li>
      ))}
    </ul>
  )
}

// rates: NetworkRates socket.io event, { interfaces: { iface: { rx, tx } }, wfb: { rx, tx } | null } in bytes per second
function NetworkStatus ({ rates }) {
  const status = useNetworkStatus()
  const addresses = useIpAddresses()

  const shown = status ? visibleLinks(status) : []
  const linkIfaces = new Set((status?.links || []).map(l => l.iface))
  // wfb-ng tunnel (drone-wfb, gs-wfb): its address with the total of the wfb-ng radio cards
  const isWfb = iface => iface.includes('wfb')
  const others = addresses.filter(a => !linkIfaces.has(a.iface) && !isWfb(a.iface))
  const wfbAddresses = addresses.filter(a => isWfb(a.iface)).map(a => a.address)
  const showWfb = wfbAddresses.length > 0 || Boolean(rates?.wfb)

  if (!status && others.length === 0 && !showWfb) return <p className="mb-0">No IP address</p>

  return (
    <dl className="kv net-status mb-0">
      {status && !status.wirelessEnabled && (
        <><dt><StatusDot state="off">Wi-Fi</StatusDot></dt><dd>Off</dd></>
      )}
      {shown.map(link => {
        const [state, text] = linkSummary(link)
        return (
          <React.Fragment key={link.iface}>
            <dt><StatusDot state={state}>{link.iface}</StatusDot></dt>
            <dd>
              {text}
              {link.addresses.length > 0 && <IpLine addresses={link.addresses} rate={rates?.interfaces?.[link.iface]} />}
            </dd>
          </React.Fragment>
        )
      })}
      {others.map(a => (
        <React.Fragment key={a.iface + a.address}>
          <dt><StatusDot state="ok">{a.iface}</StatusDot></dt><dd><IpLine addresses={[a.address]} rate={rates?.interfaces?.[a.iface]} /></dd>
        </React.Fragment>
      ))}
      {showWfb && (
        <><dt><StatusDot state="ok">wfb-ng</StatusDot></dt><dd><IpLine addresses={wfbAddresses} rate={rates?.wfb} /></dd></>
      )}
    </dl>
  )
}

NetworkStatus.propTypes = {
  rates: PropTypes.object
}

export default NetworkStatus
