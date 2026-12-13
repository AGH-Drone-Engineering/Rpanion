// Imported by ground-station/
import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'
import { NavLink, useLocation } from 'react-router-dom'
import io from 'socket.io-client'

import StatusDot from '../ui/StatusDot.jsx'
import { NetworkList } from '../NetworkStatus.jsx'
import LogoutButton from '../LogoutButton.jsx'
import { useDeviceName } from '../DeviceName.jsx'
import { MAIN_NAV, MORE_NAV, PHONE_NAV, pageName } from './nav.js'

function readToken () {
  try {
    return JSON.parse(localStorage.getItem('token'))?.token
  } catch {
    return undefined
  }
}

// socket.io connection used only for the server status dot
function useServerConnected (enabled) {
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    if (!enabled) return undefined
    const socket = io({
      extraHeaders: { authorization: `Bearer ${readToken()}` }
    })
    socket.on('connect', () => setConnected(true))
    socket.on('disconnect', () => setConnected(false))
    return () => socket.disconnect()
  }, [enabled])
  return connected
}

function ServerStatus ({ connected }) {
  return (
    <StatusDot state={connected ? 'ok' : 'error'}>
      {connected ? 'Server connected' : 'Disconnected'}
    </StatusDot>
  )
}

ServerStatus.propTypes = {
  connected: PropTypes.bool.isRequired
}

const DEFAULT_NAV = { main: MAIN_NAV, more: MORE_NAV, phone: PHONE_NAV }

function AppShell ({ authEnabled, children, nav = DEFAULT_NAV, serverStatus = true }) {
  const connected = useServerConnected(serverStatus)
  const phoneDirect = nav.phone.filter(n => n.to !== '/more').map(n => n.to)
  const { pathname } = useLocation()
  const deviceName = useDeviceName()

  const link = (item) => (
    <NavLink key={item.to} to={item.to} end className="nav-item-link">{item.label}</NavLink>
  )

  return (
    <div className="app">
      <nav className="app-sidebar" aria-label="Main">
        <div className="app-brand">{deviceName}</div>
        <div className="nav-group">{nav.main.map(link)}</div>
        {nav.more.length > 0 && (
          <div className="nav-group nav-group-more">
            <div className="nav-group-title">More</div>
            {nav.more.map(link)}
          </div>
        )}
        <div className="app-sidebar-footer">
          {serverStatus && <ServerStatus connected={connected} />}
          <NetworkList />
          {authEnabled && (
            <LogoutButton className="nav-item-link" />
          )}
        </div>
      </nav>

      <header className="app-topbar">
        <span className="app-topbar-title">{pageName(pathname, [...nav.main, ...nav.more]) || deviceName}</span>
        {serverStatus && <ServerStatus connected={connected} />}
      </header>

      <main className="app-main">
        {children}
      </main>

      <nav className="app-bottombar" aria-label="Phone">
        {nav.phone.map(item => {
          const isMore = item.to === '/more'
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end
              className={({ isActive }) =>
                (isActive || (isMore && !phoneDirect.includes(pathname))) ? 'active' : ''}
            >
              {item.label}
            </NavLink>
          )
        })}
      </nav>
    </div>
  )
}

AppShell.propTypes = {
  authEnabled: PropTypes.bool,
  children: PropTypes.node,
  nav: PropTypes.shape({
    main: PropTypes.array.isRequired,
    more: PropTypes.array.isRequired,
    phone: PropTypes.array.isRequired
  }),
  serverStatus: PropTypes.bool
}

export default AppShell
