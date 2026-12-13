import React from 'react'
import Row from 'react-bootstrap/Row'
import Col from 'react-bootstrap/Col'
import Button from 'react-bootstrap/Button'

import basePage from './basePage.jsx'
import Section from './components/ui/Section.jsx'
import StatusDot from './components/ui/StatusDot.jsx'
import SystemMonitor from './components/SystemMonitor.jsx'
import NetworkStatus from './components/NetworkStatus.jsx'
import { cameraState, cloudState, fcState, ntripState, ntripText, pppState, streamLabel } from './components/ui/status.js'
import { formatByteRate, formatBattery } from './components/ui/format.js'
import { canStartTelemetry, telemetryRequest } from './components/overviewControls.js'

class Home extends basePage {
  constructor (props) {
    super(props, true)
    this.state = {
      ...this.state,
      FCStatus: {
        conStatus: 'Not connected',
        numpackets: 0,
        byteRate: 0
      },
      NTRIPStatus: '',
      PPPStatus: '',
      CloudUploadStatus: '',
      VideoStreamStatus: '',
      streamTransport: '',
      NetworkRates: null,
      fcDetails: null,
      telemetryActive: false,
      // state requested by a button until the status stream confirms it
      fcPending: null,
      cameraPending: null,
      fcBusy: false,
      cameraBusy: false
    }

    for (const event of ['NTRIPStatus', 'PPPStatus', 'CloudUploadStatus']) {
      this.socket.on(event, (msg) => this.setState({ [event]: msg }))
    }
    this.socket.on('FCStatus', (msg) => this.setState(state => {
      const known = typeof msg?.telemetryActive === 'boolean'
      return {
        FCStatus: msg,
        ...(known && { telemetryActive: msg.telemetryActive }),
        ...(known && msg.telemetryActive === state.fcPending && { fcPending: null })
      }
    }))
    this.socket.on('NetworkRates', (msg) => this.setState({ NetworkRates: msg }))
    this.socket.on('CameraPipelineStatus', (msg) => this.setState({ streamTransport: msg?.transport || '' }))
    this.socket.on('VideoStreamStatus', (msg) => this.setState(state => ({
      VideoStreamStatus: msg,
      ...(this.cameraActive(msg) === state.cameraPending && { cameraPending: null })
    })))
  }

  componentDidMount () {
    this.loadFCDetails().catch(() => {})
    this.loadDone()
  }

  authHeaders () {
    return { Authorization: `Bearer ${this.state.token}`, Accept: 'application/json', 'Content-Type': 'application/json' }
  }

  async loadFCDetails () {
    const details = await fetch('/api/FCDetails', { headers: this.authHeaders() }).then(r => r.json())
    if (details.error) throw new Error(details.error)
    this.setState(state => ({ fcDetails: details, ...(state.fcPending === null && { telemetryActive: !!details.telemetryStatus }) }))
    return details
  }

  async post (url, body) {
    const response = await fetch(url, { method: 'POST', headers: this.authHeaders(), body: JSON.stringify(body || {}) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || data.error) throw new Error(data.error || `Request failed (${response.status})`)
    return data
  }

  cameraActive (status) {
    return cameraState((status || '').toString()) !== 'off'
  }

  isTelemetryActive () {
    return this.state.fcPending ?? this.state.telemetryActive
  }

  isCameraOn () {
    return this.state.cameraPending ?? this.cameraActive(this.state.VideoStreamStatus)
  }

  // same request as Start/Stop Telemetry on the Flight Controller page, with its saved settings
  handleToggleTelemetry = async () => {
    this.setState({ fcBusy: true })
    try {
      const details = await this.loadFCDetails()
      const data = await this.post('/api/FCModify', telemetryRequest(details))
      this.setState({ telemetryActive: !!data.telemetryStatus, fcPending: !!data.telemetryStatus })
    } catch (err) {
      this.setState({ error: err.message })
    } finally {
      this.setState({ fcBusy: false })
    }
  }

  handleToggleCamera = async () => {
    const on = !this.isCameraOn()
    this.setState({ cameraBusy: true })
    try {
      await this.post(on ? '/api/camera/startsaved' : '/api/camera/stop')
      this.setState({ cameraPending: on })
    } catch (err) {
      this.setState({ error: err.message })
    } finally {
      this.setState({ cameraBusy: false })
    }
  }

  renderToggle (on, busy, disabled, onClick, startLabel, stopLabel) {
    return (
      <Button size="sm" variant={on ? 'outline-secondary' : 'primary'} disabled={busy || disabled} onClick={onClick}>
        {busy ? 'Processing...' : (on ? stopLabel : startLabel)}
      </Button>
    )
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
    const label = streamLabel(video, this.state.streamTransport)
    const telemetryOn = this.isTelemetryActive()
    const fcToggle = this.renderToggle(telemetryOn, this.state.fcBusy, !telemetryOn && !canStartTelemetry(this.state.fcDetails),
      this.handleToggleTelemetry, 'Start Telemetry', 'Stop Telemetry')
    const cameraToggle = this.renderToggle(this.isCameraOn(), this.state.cameraBusy, false,
      this.handleToggleCamera, 'Start Camera', 'Stop Camera')

    return (
      <div>
        <Row className="card-row">
          <Col md={6}>
            <Section title="Flight Controller" actions={fcToggle}>
              <p><StatusDot state={fcState(conStatus)}>{conStatus}</StatusDot></p>
              <dl className="kv mb-0">
                <dt>Flight mode</dt><dd>{fc.flightMode || '-'}</dd>
                <dt>Battery</dt><dd>{formatBattery(fc.battery)}</dd>
                <dt>Packets</dt><dd>{fc.numpackets ?? 0}</dd>
                <dt>Data rate</dt><dd>{formatByteRate(fc.byteRate ?? 0)}</dd>
              </dl>
            </Section>
          </Col>
          <Col md={6}>
            <Section title="Camera" actions={cameraToggle}>
              <StatusDot state={cameraState(video)}>{video || 'No status'}{label && `\u00a0·\u00a0${label}`}</StatusDot>
            </Section>
            <Section title="Network">
              <NetworkStatus rates={this.state.NetworkRates} />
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
