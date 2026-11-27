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
function useServerConnected () {
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    const socket = io({
      extraHeaders: { authorization: `Bearer ${readToken()}` }
    })
    socket.on('connect', () => setConnected(true))
    socket.on('disconnect', () => setConnected(false))
    return () => socket.disconnect()
  }, [])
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

const PHONE_DIRECT = PHONE_NAV.filter(n => n.to !== '/more').map(n => n.to)

function AppShell ({ authEnabled, children }) {
  const connected = useServerConnected()
  const { pathname } = useLocation()
  const deviceName = useDeviceName()

  const link = (item) => (
    <NavLink key={item.to} to={item.to} end className="nav-item-link">{item.label}</NavLink>
  )

  return (
    <div className="app">
      <nav className="app-sidebar" aria-label="Main">
        <div className="app-brand">{deviceName}</div>
        <div className="nav-group">{MAIN_NAV.map(link)}</div>
        <div className="nav-group nav-group-more">
          <div className="nav-group-title">More</div>
          {MORE_NAV.map(link)}
        </div>
        <div className="app-sidebar-footer">
          <ServerStatus connected={connected} />
          <NetworkList />
          {authEnabled && (
            <LogoutButton className="nav-item-link" />
          )}
        </div>
      </nav>

      <header className="app-topbar">
        <span className="app-topbar-title">{pageName(pathname) || deviceName}</span>
        <ServerStatus connected={connected} />
      </header>

      <main className="app-main">{children}</main>

      <nav className="app-bottombar" aria-label="Phone">
        {PHONE_NAV.map(item => {
          const isMore = item.to === '/more'
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end
              className={({ isActive }) =>
                (isActive || (isMore && !PHONE_DIRECT.includes(pathname))) ? 'active' : ''}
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
  children: PropTypes.node
}

export default AppShell
