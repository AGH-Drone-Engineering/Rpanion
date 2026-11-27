import React, { useEffect, useState } from 'react'
import StatusDot from './ui/StatusDot.jsx'
import { readToken, useIpAddresses } from './IpAddresses.jsx'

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

// Wi-Fi devices while the radio is on, otherwise "Off";
// Ethernet when Wi-Fi is off or it is connected
export function visibleLinks ({ wirelessEnabled, links }) {
  return links.filter(link => link.type === 'wifi'
    ? wirelessEnabled
    : !wirelessEnabled || link.state.startsWith('connected'))
}

function useNetworkStatus () {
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

function NetworkStatus () {
  const status = useNetworkStatus()
  const addresses = useIpAddresses()

  const shown = status ? visibleLinks(status) : []
  const linkIfaces = new Set((status?.links || []).map(l => l.iface))
  const others = addresses.filter(a => !linkIfaces.has(a.iface))

  if (!status && others.length === 0) return <p className="mb-0">No IP address</p>

  return (
    <dl className="kv net-status mb-0">
      {status && !status.wirelessEnabled && (
        <><dt>Wi-Fi</dt><dd><StatusDot state="off">Off</StatusDot></dd></>
      )}
      {shown.map(link => {
        const [state, text] = linkSummary(link)
        return (
          <React.Fragment key={link.iface}>
            <dt>{link.iface}</dt>
            <dd>
              <StatusDot state={state}>{text}</StatusDot>
              {link.addresses.length > 0 && <div className="ip-addr">{link.addresses.join(', ')}</div>}
            </dd>
          </React.Fragment>
        )
      })}
      {others.map(a => (
        <React.Fragment key={a.iface + a.address}>
          <dt>{a.iface}</dt><dd className="ip-addr">{a.address}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

export default NetworkStatus
