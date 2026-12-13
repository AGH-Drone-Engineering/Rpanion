import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'
import Alert from 'react-bootstrap/Alert'
import Button from 'react-bootstrap/Button'
import Section from '../../src/components/ui/Section.jsx'
import StatusDot from '../../src/components/ui/StatusDot.jsx'
import { PageTitle } from '../../src/components/DeviceName.jsx'
import { signalLines, lossText } from '../../src/components/wfb/wfbModel.js'
import { copyText as copyToClipboard } from '../../src/terminalKeys.js'
import { getJson } from './gsApi.js'
import BundleSection from './bundle.jsx'

const LINKS_MS = 2000
const STATUS_MS = 10000

export function sshCommand (host, n) {
  return `ssh -J pi@${host} pi@10.5.${n}.2`
}

// Forwarded to the tunnel address so the drone sees the session on wfb-ng
export function webUiCommand (host, n) {
  return `ssh -L 3001:10.5.${n}.2:3001 pi@${host}`
}

function CopyLine ({ label, text, copyText = text }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    if (copyToClipboard(copyText)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }
  return (
    <>
      <dt>{label}</dt>
      <dd className="d-flex align-items-start gap-2">
        <pre className="mb-0 flex-grow-1" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
        <Button size="sm" variant="outline-secondary" className="flex-shrink-0" onClick={copy} aria-label={`Copy ${label}`}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </dd>
    </>
  )
}

CopyLine.propTypes = { label: PropTypes.string.isRequired, text: PropTypes.string.isRequired, copyText: PropTypes.string }

function LinkPage () {
  const [link, setLink] = useState(null)
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const host = window.location.hostname

  useEffect(() => {
    let alive = true
    const poll = (url, set) => getJson(url)
      .then(data => { if (alive) { set(data); setError(null) } })
      .catch(err => { if (alive) setError(err.message) })
    const pollLinks = () => poll('/api/gs/links', data => setLink(data[0] || null))
    const pollStatus = () => poll('/api/gs', setStatus)
    pollLinks()
    pollStatus()
    const t1 = setInterval(pollLinks, LINKS_MS)
    const t2 = setInterval(pollStatus, STATUS_MS)
    return () => { alive = false; clearInterval(t1); clearInterval(t2) }
  }, [])

  const st = link && link.stats
  return (
    <div className="page">
      <PageTitle title="Link" />
      <h1 className="page-title">Link</h1>
      {error && <Alert variant="danger">{error}</Alert>}
      {status && status.cards.length === 0 && (
        <Alert variant="warning">No wfb-ng card</Alert>
      )}
      {link && (
        <>
          <Section title="Status">
            <dl className="kv kv-rows kv-single mb-0">
              <dt>Link</dt>
              <dd>
                <StatusDot state={link.active ? 'ok' : 'off'}>{link.active ? 'Active' : 'Inactive'}</StatusDot>
              </dd>
              <dt>Signal</dt>
              <dd>{signalLines(st && st.antennas).map(l => <div key={l}>{l}</div>)}</dd>
              <dt>Packets</dt>
              <dd>{st ? `${st.pps} /s` : '-'}</dd>
              <dt>Lost ({st ? st.rx.windowS : 60} s)</dt>
              <dd>{lossText(st && st.rx)}</dd>
              <dt>Card</dt>
              <dd>{st && st.tempC !== null ? `${st.tempC} °C` : '-'}</dd>
            </dl>
          </Section>
          <Section title="Connect">
            <dl className="kv kv-rows kv-single mb-0">
              <CopyLine label="GCS" text={`UDP ${host}:${14550 + link.n}`} copyText={`${host}:${14550 + link.n}`} />
              <CopyLine label="Video" text={`rtsp://${host}:8554/drone${link.n}`} />
              <CopyLine label="SSH" text={sshCommand(host, link.n)} />
              <CopyLine label="Web UI" text={`${webUiCommand(host, link.n)}, then http://localhost:3001`} copyText={webUiCommand(host, link.n)} />
            </dl>
          </Section>
        </>
      )}
      {status && <BundleSection status={status} onStatus={setStatus} />}
    </div>
  )
}

export default LinkPage
