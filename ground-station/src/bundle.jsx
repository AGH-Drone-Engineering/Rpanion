import React, { useState } from 'react'
import PropTypes from 'prop-types'
import Alert from 'react-bootstrap/Alert'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Modal from 'react-bootstrap/Modal'
import Section from '../../src/components/ui/Section.jsx'
import { getJson, sendJson, postForBlob, saveBlob } from './gsApi.js'

export const NEW_KEY_CONFIRM_TEXT = 'The drone stops linking until it gets the new bundle'

function BundleModal ({ n, onClose, onDone }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const blob = await postForBlob(`/api/gs/drones/${n}/bundle`, { password })
      saveBlob(blob, `drone${n}.wfb`)
      onDone()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Modal show onHide={onClose}>
      <Form onSubmit={submit}>
        <Modal.Header closeButton>
          <Modal.Title>Download bundle</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {error && <Alert variant="danger">{error}</Alert>}
          <Form.Group controlId="gs-bundle-password">
            <Form.Label>Password</Form.Label>
            <Form.Control type="password" autoFocus autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} />
          </Form.Group>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || password === ''}>Download</Button>
        </Modal.Footer>
      </Form>
    </Modal>
  )
}

function BundleSection ({ status, onStatus }) {
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [bundleOpen, setBundleOpen] = useState(false)

  const reload = () => getJson('/api/gs').then(onStatus).catch(err => setError(err.message))

  const newKey = async (n) => {
    if (!window.confirm(NEW_KEY_CONFIRM_TEXT)) return
    setBusy(true)
    setError(null)
    try {
      onStatus(await sendJson(`/api/gs/drones/${n}/key`, 'POST'))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const drone = status.drones[0]
  if (!drone) return null
  const changed = status.downloaded[drone.n] !== undefined && status.downloaded[drone.n] !== drone.bundleHash
  return (
    <Section
      title="Bundle"
      actions={changed && <Badge bg="warning" text="dark">Changed since download</Badge>}
    >
      {error && <Alert variant="danger" dismissible onClose={() => setError(null)}>{error}</Alert>}
      <dl className="kv kv-rows kv-single mb-3">
        <dt>Link domain</dt>
        <dd>{drone.linkDomain}</dd>
        <dt>Fingerprint</dt>
        <dd>{drone.fingerprint}</dd>
        <dt>Key hash</dt>
        <dd>{drone.keyHash || 'Unavailable'}</dd>
      </dl>
      <div className="d-flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy} onClick={() => setBundleOpen(true)}>Download bundle</Button>
        <Button variant="outline-danger" disabled={busy} onClick={() => newKey(drone.n)}>New key</Button>
      </div>
      {bundleOpen && (
        <BundleModal n={drone.n} onClose={() => setBundleOpen(false)} onDone={() => { setBundleOpen(false); reload() }} />
      )}
    </Section>
  )
}

BundleSection.propTypes = { status: PropTypes.object.isRequired, onStatus: PropTypes.func.isRequired }

export default BundleSection
