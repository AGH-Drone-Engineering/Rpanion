import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'

const REFRESH_MS = 10000

function readToken () {
  try {
    return JSON.parse(localStorage.getItem('token'))?.token
  } catch {
    return undefined
  }
}

// [{ iface, address }] from /api/ipaddresses, refreshed while mounted
export function useIpAddresses () {
  const [addresses, setAddresses] = useState([])
  useEffect(() => {
    let active = true
    const load = () => {
      fetch('/api/ipaddresses', { headers: { Authorization: `Bearer ${readToken()}` } })
        .then(response => response.ok ? response.json() : { addresses: [] })
        .then(data => { if (active) setAddresses(Array.isArray(data.addresses) ? data.addresses : []) })
        .catch(() => {})
    }
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  return addresses
}

// addresses of one interface, comma separated
export function AdapterAddresses ({ iface }) {
  const list = useIpAddresses().filter(a => a.iface === iface).map(a => a.address)
  return <span className="ip-addr">{list.length ? list.join(', ') : 'None'}</span>
}

AdapterAddresses.propTypes = {
  iface: PropTypes.string
}

function IpAddresses ({ compact = false }) {
  const addresses = useIpAddresses()

  if (compact) {
    if (addresses.length === 0) return null
    return (
      <ul className="ip-list">
        {addresses.map(a => (
          <li key={a.iface + a.address}><span className="ip-addr">{a.address}</span> <span className="ip-iface">{a.iface}</span></li>
        ))}
      </ul>
    )
  }

  if (addresses.length === 0) return <p className="mb-0">No IP address</p>
  return (
    <dl className="kv mb-0">
      {addresses.map(a => (
        <React.Fragment key={a.iface + a.address}>
          <dt>{a.iface}</dt><dd className="ip-addr">{a.address}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

IpAddresses.propTypes = {
  compact: PropTypes.bool
}

export default IpAddresses
