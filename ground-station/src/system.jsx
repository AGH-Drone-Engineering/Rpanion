import React, { useEffect, useState } from 'react'
import Alert from 'react-bootstrap/Alert'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Section from '../../src/components/ui/Section.jsx'
import { PageTitle } from '../../src/components/DeviceName.jsx'
import { getJson, sendJson } from './gsApi.js'

function SystemPage () {
  const [status, setStatus] = useState(null)
  const [password, setPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [message, setMessage] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = () => getJson('/api/gs').then(setStatus).catch(err => setError(err.message))
  useEffect(() => { load() }, [])

  const changePassword = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await sendJson('/api/gs/password', 'POST', { password, newPassword })
      setMessage('Password changed')
      setPassword('')
      setNewPassword('')
      await load()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const reboot = async () => {
    if (!window.confirm('Reboot the ground station?')) return
    setError(null)
    try {
      await sendJson('/api/gs/reboot', 'POST')
      setMessage('Rebooting')
    } catch (err) {
      setError(err.message)
    }
  }

  return (
    <div className="page">
      <PageTitle title="System" />
      <h1 className="page-title">System</h1>
      {error && <Alert variant="danger">{error}</Alert>}
      {message && <Alert variant="success">{message}</Alert>}
      <Section title="Password">
        <Form onSubmit={changePassword}>
          <Form.Group className="mb-2" controlId="gs-password">
            <Form.Label>Current password</Form.Label>
            <Form.Control type="password" autoComplete="current-password" value={password}
              onChange={e => setPassword(e.target.value)} style={{ maxWidth: '20rem' }} />
          </Form.Group>
          <Form.Group className="mb-3" controlId="gs-new-password">
            <Form.Label>New password</Form.Label>
            <Form.Control type="password" autoComplete="new-password" minLength={2} maxLength={20}
              value={newPassword} onChange={e => setNewPassword(e.target.value)} style={{ maxWidth: '20rem' }} />
          </Form.Group>
          <Button type="submit" disabled={busy || password === '' || newPassword.length < 2}>Change password</Button>
        </Form>
      </Section>
      <Section title="Versions">
        <dl className="kv kv-rows kv-single mb-0">
          <dt>wfb-ng</dt>
          <dd>{status && status.wfbVersion ? status.wfbVersion : 'Not installed'}</dd>
        </dl>
      </Section>
      <Section title="Reboot">
        <Button variant="danger" onClick={reboot}>Reboot</Button>
      </Section>
    </div>
  )
}

export default SystemPage
