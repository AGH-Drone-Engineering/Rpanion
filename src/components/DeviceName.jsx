// Imported by ground-station/
import { useSyncExternalStore } from 'react'
import PropTypes from 'prop-types'

const FALLBACK = 'Rpanion'
const listeners = new Set()
let name = null
let requested = false

export function setDeviceName (value) {
  if (!value || value === name) return
  name = value
  listeners.forEach(listener => listener())
}

function load () {
  if (requested) return
  requested = true
  fetch('/api/devicename')
    .then(response => response.ok ? response.json() : null)
    .then(data => {
      if (data && typeof data.hostname === 'string') setDeviceName(data.hostname)
      else requested = false
    })
    .catch(() => { requested = false })
}

function subscribe (listener) {
  load()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const snapshot = () => name || FALLBACK

// hostname from /api/devicename, shared by all components
export function useDeviceName () {
  return useSyncExternalStore(subscribe, snapshot)
}

export function PageTitle ({ title }) {
  const device = useDeviceName()
  return <title>{title ? `${title} · ${device}` : device}</title>
}

PageTitle.propTypes = {
  title: PropTypes.string
}
