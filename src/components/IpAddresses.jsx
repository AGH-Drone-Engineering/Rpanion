import { useEffect, useState } from 'react'
import PropTypes from 'prop-types'

const REFRESH_MS = 10000

export function readToken () {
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
