import React, { useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'

import Login from '../../src/login.jsx'
import NetworkConfig from '../../src/networkconfig.jsx'
import AppShell from '../../src/components/shell/AppShell.jsx'
import LinkPage from './link.jsx'
import RadioPage from './radio.jsx'
import SystemPage from './system.jsx'
import { GS_NAV } from './nav.js'
import { readToken } from './gsApi.js'

function GsRouter () {
  const [isAuthenticated, setIsAuthenticated] = useState(null)
  const [isAuthEnabled, setIsAuthEnabled] = useState(true)
  const location = useLocation()

  useEffect(() => {
    const token = readToken()
    fetch('/api/auth', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    })
      .then(async (response) => {
        if (response.status === 401 || response.status === 403) {
          setIsAuthenticated(false)
          return
        }
        if (!response.ok) {
          setIsAuthenticated(prev => prev ?? false)
          return
        }
        const data = await response.json().catch(() => ({}))
        setIsAuthEnabled(data?.authEnabled !== false)
        setIsAuthenticated(true)
      })
      .catch(() => setIsAuthenticated(prev => prev ?? false))
  }, [location.pathname])

  if (isAuthenticated === null) return null

  if (!isAuthenticated) {
    if (location.pathname !== '/') return <Navigate to="/" replace />
    return (
      <div className="login-screen">
        <Login />
      </div>
    )
  }

  return (
    <AppShell
      authEnabled={isAuthEnabled}
      nav={GS_NAV}
      serverStatus={false}
    >
      <Routes>
        <Route path="/" element={<LinkPage />} />
        <Route path="/radio" element={<RadioPage />} />
        <Route path="/network" element={<NetworkConfig showWifiToggle={false} />} />
        <Route path="/system" element={<SystemPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  )
}

export default GsRouter
