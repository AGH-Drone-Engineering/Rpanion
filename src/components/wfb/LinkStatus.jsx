import React from 'react'
import PropTypes from 'prop-types'
import Alert from 'react-bootstrap/Alert'
import Form from 'react-bootstrap/Form'
import Section from '../ui/Section.jsx'
import StatusDot from '../ui/StatusDot.jsx'
import { signalLines, lossText } from './wfbModel.js'

function LinkStatus ({ status, busy, onEnabled }) {
  const cards = status.cards || []
  const st = status.stats
  const toggle = (
    <Form.Check
      type="switch"
      id="wfb-enabled"
      label="Enable"
      className="mb-0"
      checked={status.enabled === true}
      disabled={!status.bundle || busy}
      onChange={(e) => onEnabled(e.target.checked)}
    />
  )
  return (
    <Section title="Status" actions={toggle}>
      <dl className="kv kv-rows mb-0">
        {!status.installed && (
          <>
            <dt>Package</dt>
            <dd><StatusDot state="error">Not installed</StatusDot></dd>
          </>
        )}
        <dt>Radio</dt>
        <dd>
          <StatusDot state={cards.length > 0 ? 'ok' : 'off'}>
            {cards.length > 0 ? cards.join(', ') : 'No card'}
          </StatusDot>
        </dd>
        <dt>Link</dt>
        <dd>
          <StatusDot state={status.active ? 'ok' : 'off'}>{status.active ? 'Active' : 'Inactive'}</StatusDot>
        </dd>
        {st && (
          <>
            <dt>Signal</dt>
            <dd>{signalLines(st.antennas).map(l => <div key={l}>{l}</div>)}</dd>
            <dt>Lost ({st.rx.windowS} s)</dt>
            <dd>{lossText(st.rx)}</dd>
            {st.video && (
              <>
                <dt>Video</dt>
                <dd>{st.video.inKbps} kbps, on air {st.video.airKbps} kbps, dropped {st.video.dropped}</dd>
              </>
            )}
            {st.tempC !== null && (
              <>
                <dt>Card</dt>
                <dd>{st.tempC} °C</dd>
              </>
            )}
          </>
        )}
      </dl>
      {status.versionMismatch && (
        <Alert variant="warning" className="mt-3 mb-0">
          Installed wfb-ng {status.version} differs from bundle version {status.bundle && status.bundle.wfb_version}.
        </Alert>
      )}
    </Section>
  )
}

LinkStatus.propTypes = {
  status: PropTypes.object.isRequired,
  busy: PropTypes.bool,
  onEnabled: PropTypes.func.isRequired
}

export default LinkStatus
