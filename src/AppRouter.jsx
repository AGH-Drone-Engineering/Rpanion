import { Route, Routes, useLocation, Navigate } from 'react-router-dom'
import React, { Suspense, lazy, useState, useEffect } from 'react'

import SystemPage from './system.jsx'
import Home from './home.jsx'
import NetworkConfig from './networkconfig.jsx'
import VideoPage from './video.jsx'
import FCConfig from './flightcontroller.jsx'
import LogBrowser from './logBrowser.jsx'
import NTRIPPage from './ntripcontroller.jsx'
import AdhocConfig from './adhocwifi.jsx'
import CloudConfig from './cloud.jsx'
import VPN from './vpnconfig.jsx'
import PPPPage from './ppp.jsx'
import WfbPage from './wfb.jsx'
import MorePage from './more.jsx'
import Login from './login.jsx'
import AppShell from './components/shell/AppShell.jsx'

// xterm.js is only needed on the terminal page
const TerminalPage = lazy(() => import('./terminal.jsx'))

function AppRouter () {
  const [isAuthenticated, setIsAuthenticated] = useState(null)
  const [isAuthEnabled, setIsAuthEnabled] = useState(true)
  const location = useLocation()

  useEffect(() => {
    let token
    try {
      token = JSON.parse(localStorage.getItem('token'))?.token
    } catch {
      token = undefined
    }

    // always try /api/auth, even with no token: DISABLE_AUTH may be set
    fetch('/api/auth', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    .then(async (response) => {
      if (response.status === 401 || response.status === 403) {
        setIsAuthenticated(false)
        return
      }
      if (!response.ok) {
        // server error: keep the current state
        setIsAuthenticated(prev => prev ?? false)
        return
      }
      const data = await response.json().catch(() => ({}))
      setIsAuthEnabled(data?.authEnabled !== false)
      setIsAuthenticated(true)
    })
    .catch(() => {
      // server unreachable: keep the current state
      setIsAuthenticated(prev => prev ?? false)
    })
  }, [location.pathname])

  if (isAuthenticated === null) {
    return null
  }

  if (!isAuthenticated) {
    if (location.pathname !== '/') {
      return <Navigate to="/" replace />
    }
    return (
      <div className="login-screen">
        <Login />
      </div>
    )
  }

  return (
    <AppShell authEnabled={isAuthEnabled}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/controller" element={<FCConfig />} />
        <Route path="/video" element={<VideoPage />} />
        <Route path="/flightlogs" element={<LogBrowser />} />
        <Route path="/network" element={<NetworkConfig />} />
        <Route path="/wfb" element={<WfbPage />} />
        <Route path="/terminal" element={<Suspense fallback={null}><TerminalPage /></Suspense>} />
        <Route path="/system" element={<SystemPage />} />
        <Route path="/ntrip" element={<NTRIPPage />} />
        <Route path="/ppp" element={<PPPPage />} />
        <Route path="/vpn" element={<VPN />} />
        <Route path="/cloud" element={<CloudConfig />} />
        <Route path="/adhoc" element={<AdhocConfig />} />
        <Route path="/more" element={<MorePage authEnabled={isAuthEnabled} />} />
        <Route path="/logoutconfirm" element={<Navigate to="/" replace />} />
        <Route path="/about" element={<Navigate to="/system" replace />} />
        <Route path="/device" element={<Navigate to="/system" replace />} />
        <Route path="/users" element={<Navigate to="/system" replace />} />
        <Route path="/apclients" element={<Navigate to="/network" replace />} />
        <Route path="*" element={<NoMatch />} />
      </Routes>
    </AppShell>
  )
}

function NoMatch () {
  const location = useLocation();
  return (
    <div className="page">
      <h1>404 - Page Not Found</h1>
      <p>The URL <code>{location.pathname}</code> does not exist.</p>
    </div>
  )
}

export default AppRouter
