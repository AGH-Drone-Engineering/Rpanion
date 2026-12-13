import React from 'react'
import PropTypes from 'prop-types'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Section from '../ui/Section.jsx'

function BundleSection ({ status, file, busy, onFile, onUpload }) {
  const { bundle } = status
  const radio = bundle ? bundle.radio : null
  const rows = bundle
    ? [
        ['Drone', bundle.drone],
        ['Link domain', bundle.link_domain],
        ['Channel', radio.channel],
        ['Bandwidth', `${radio.bandwidth} MHz`],
        ['Region', radio.region],
        ['MCS', radio.mcs],
        ['STBC', radio.stbc],
        ['LDPC', radio.ldpc],
        ['Short GI', radio.short_gi],
        ['Tunnel address', bundle.tunnel_ifaddr],
        ['Fingerprint', status.fingerprint],
        ['Key hash', status.keyHash]
      ]
    : []
  return (
    <Section title="Bundle">
      <Form onSubmit={(e) => { e.preventDefault(); onUpload() }}>
        <div className="d-flex flex-wrap gap-2 mb-3">
          <Form.Control
            type="file"
            aria-label="Bundle file"
            style={{ flex: '1 1 12rem', minWidth: 0, width: 'auto' }}
            onChange={(e) => onFile(e.target.files[0] || null)}
          />
          <Button type="submit" variant="primary" disabled={!file || busy}>Upload</Button>
        </div>
      </Form>
      {bundle && (
        <dl className="kv kv-rows mb-0">
          {rows.map(([label, value]) => (
            <React.Fragment key={label}>
              <dt>{label}</dt>
              <dd>{String(value)}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
    </Section>
  )
}

BundleSection.propTypes = {
  status: PropTypes.object.isRequired,
  file: PropTypes.object,
  busy: PropTypes.bool,
  onFile: PropTypes.func.isRequired,
  onUpload: PropTypes.func.isRequired
}

export default BundleSection
