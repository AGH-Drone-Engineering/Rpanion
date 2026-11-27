import React, { useState } from 'react'
import PropTypes from 'prop-types'
import Modal from 'react-bootstrap/Modal'
import Button from 'react-bootstrap/Button'
import Alert from 'react-bootstrap/Alert'
import { readToken } from './IpAddresses.jsx'

// Logout link with a confirmation dialog
function LogoutButton ({ className }) {
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const close = () => {
    if (busy) return
    setShow(false)
    setError(null)
  }

  const logout = async () => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/api/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readToken()}` },
        body: '{}'
      })
      // 401/403: the token is already invalid on the server
      if (!response.ok && response.status !== 401 && response.status !== 403) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.message || data.error || `Logout failed (${response.status})`)
      }
      localStorage.removeItem('token')
      window.location.reload()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <>
      <button type="button" className={className} onClick={() => setShow(true)}>Logout</button>
      <Modal show={show} onHide={close} centered>
        <Modal.Header closeButton>
          <Modal.Title>Log out?</Modal.Title>
        </Modal.Header>
        {error && <Modal.Body><Alert variant="danger" className="mb-0">{error}</Alert></Modal.Body>}
        <Modal.Footer>
          <Button variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={logout} disabled={busy}>{busy ? 'Logging out...' : 'Log out'}</Button>
        </Modal.Footer>
      </Modal>
    </>
  )
}

LogoutButton.propTypes = {
  className: PropTypes.string
}

export default LogoutButton
