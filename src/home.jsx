import React from 'react'
import Row from 'react-bootstrap/Row'
import Col from 'react-bootstrap/Col'

import basePage from './basePage.jsx'
import Section from './components/ui/Section.jsx'
import StatusDot from './components/ui/StatusDot.jsx'
import SystemMonitor from './components/SystemMonitor.jsx'
import NetworkStatus from './components/NetworkStatus.jsx'
import { cameraState, cloudState, fcState, ntripState, ntripText, pppState } from './components/ui/status.js'
import { formatByteRate } from './components/ui/format.js'

class Home extends basePage {
  constructor (props) {
    super(props, true)
    this.state = {
      ...this.state,
      FCStatus: {
        conStatus: 'Not connected',
        numpackets: 0,
        byteRate: 0,
        vehType: '',
        FW: '',
        fcVersion: ''
      },
      NTRIPStatus: '',
      PPPStatus: '',
      CloudUploadStatus: '',
      VideoStreamStatus: ''
    }

    for (const event of ['FCStatus', 'NTRIPStatus', 'PPPStatus', 'CloudUploadStatus', 'VideoStreamStatus']) {
      this.socket.on(event, (msg) => this.setState({ [event]: msg }))
    }
  }

  componentDidMount () {
    this.loadDone()
  }

  renderTitle () {
    return 'Overview'
  }

  // cards only for services that are not idle
  renderService (title, status, toState, text = status) {
    if (typeof status !== 'string' || toState(status) === 'off') return null
    return (
      <Col md={6} lg={4}>
        <Section title={title}>
          <StatusDot state={toState(status)}>{text}</StatusDot>
        </Section>
      </Col>
    )
  }

  renderContent () {
    const fc = this.state.FCStatus || {}
    const conStatus = fc.conStatus || 'Not connected'
    const video = (this.state.VideoStreamStatus || '').toString()

    return (
      <div>
        <Row className="card-row">
          <Col md={6}>
            <Section title="Flight Controller">
              <p><StatusDot state={fcState(conStatus)}>{conStatus}</StatusDot></p>
              <dl className="kv mb-0">
                <dt>Vehicle</dt><dd>{fc.vehType || '-'}</dd>
                <dt>Firmware</dt><dd>{[fc.FW, fc.fcVersion].filter(Boolean).join(' ') || '-'}</dd>
                <dt>Packets</dt><dd>{fc.numpackets ?? 0}</dd>
                <dt>Data rate</dt><dd>{formatByteRate(fc.byteRate ?? 0)}</dd>
              </dl>
            </Section>
          </Col>
          <Col md={6}>
            <Section title="Camera">
              <StatusDot state={cameraState(video)}>{video || 'No status'}</StatusDot>
            </Section>
            <Section title="Network">
              <NetworkStatus />
            </Section>
          </Col>
        </Row>
        <Row className="card-row">
          {this.renderService('NTRIP', this.state.NTRIPStatus, ntripState, ntripText(this.state.NTRIPStatus))}
          {this.renderService('PPP', this.state.PPPStatus, pppState)}
          {this.renderService('Cloud Upload', this.state.CloudUploadStatus, cloudState)}
        </Row>
        <SystemMonitor socket={this.socket} token={this.state.token} />
      </div>
    )
  }
}

export default Home
