import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import React from 'react'

import Section from './components/ui/Section.jsx'
import StatusDot from './components/ui/StatusDot.jsx'
import { cloudState } from './components/ui/status.js'
import basePage from './basePage.jsx'


class CloudConfig extends basePage {
  constructor (props, useSocketIO = true) {
    super(props, useSocketIO)
    this.state = {
      ...this.state,
      uploadEnabled: false,
      uploadLogs: true,
      uploadMedia: true,
      binUploadLink: '',
      uploadStatus: 'N/A',
      syncDeletions: false,
      windowsDestination: false,
      onlyWhenDisarmed: false,
      vehicleArmedState: 'unknown',
      pubkey: []
    }

    //Socket.io client for reading in analog update values
    this.socket.on('CloudUploadStatus', function (msg) {
      this.setState({ uploadStatus: msg })
    }.bind(this))
    this.socket.on('CloudVehicleArmedState', function (msg) {
      this.setState({ vehicleArmedState: msg })
    }.bind(this))
    this.socket.on('reconnect', function () {
      //refresh state
      this.componentDidMount()
    }.bind(this))
  }

  componentDidMount () {
    fetch('/api/cloudinfo', {headers: {Authorization: `Bearer ${this.state.token}`}})
      .then(response => response.json())
      .then(state => { this.setState(state); this.loadDone() })
      .catch(err => {
        console.error('Failed to load cloud info:', err);
        this.setState({ error: err.message });
        this.loadDone();
      })
  }

  changeHandler = event => {
    // form change handler
    const name = event.target.name
    const value = event.target.value

    this.setState({
      [name]: value
    })
  }

  toggleSyncDelete = event => {
    this.setState({ syncDeletions: event.target.checked });
  }

  toggleWindowsDestination = event => {
    this.setState({ windowsDestination: event.target.checked });
  }

  toggleOnlyWhenDisarmed = event => {
    this.setState({ onlyWhenDisarmed: event.target.checked });
  }

  toggleUploadLogs = event => {
    this.setState({ uploadLogs: event.target.checked });
  }

  toggleUploadMedia = event => {
    this.setState({ uploadMedia: event.target.checked });
  }

  handleToggleUploadSubmit = () => {
    //user clicked enable/disable cloud upload
    fetch('/api/binlogupload', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({
            binUploadLink: this.state.binUploadLink,
            uploadEnabled: !this.state.uploadEnabled,
            uploadLogs: this.state.uploadLogs,
            uploadMedia: this.state.uploadMedia,
            syncDeletions: this.state.syncDeletions,
            windowsDestination: this.state.windowsDestination,
            onlyWhenDisarmed: this.state.onlyWhenDisarmed,
        })
      })
      .then(response => response.json())
      .then(state => { this.setState(state) })
      .catch(err => {
        console.error('Failed to update cloud upload settings:', err);
        this.setState({ error: err.message });
      });
  }

  handleUploadNowSubmit = () => {
    // Save the current form settings first (without toggling Enable/Disable) so
    // Upload Now reflects what's on screen, not just what was last saved -
    // then trigger a sync immediately, regardless of the Enable/disarmed settings.
    fetch('/api/binlogupload', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({
            binUploadLink: this.state.binUploadLink,
            uploadEnabled: this.state.uploadEnabled,
            uploadLogs: this.state.uploadLogs,
            uploadMedia: this.state.uploadMedia,
            syncDeletions: this.state.syncDeletions,
            windowsDestination: this.state.windowsDestination,
            onlyWhenDisarmed: this.state.onlyWhenDisarmed,
        })
      })
      .then(response => response.json())
      .then(state => {
        this.setState(state)
        return fetch('/api/cloudsyncnow', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Authorization': `Bearer ${this.state.token}`
          }
        })
      })
      .then(response => {
        if (!response.ok) {
          return response.json().then(body => { throw new Error(body.error || `Server returned ${response.status}`) });
        }
      })
      .catch(err => {
        console.error('Failed to trigger upload now:', err);
        this.setState({ error: `Could not start the upload: ${err.message}. Check the server log (journalctl -u rpanion-server) if this keeps happening.` });
      });
  }

  renderTitle () {
    return 'Cloud Upload'
  }

  renderContent () {
    const st = this.state.uploadStatus || ''
    return (
      <div>
        <Section title="Status">
          <StatusDot state={cloudState(st)}>{st || 'Disabled'}</StatusDot>
        </Section>
        <Section title="Configuration">
          <Form>
            <Form.Group className="mb-3">
              <Form.Label>Rsync Destination</Form.Label>
              <Form.Control type="text" name="binUploadLink" disabled={this.state.uploadEnabled === true} onChange={this.changeHandler} value={this.state.binUploadLink} />
            </Form.Group>
            <Form.Check type="checkbox" id="syncDeletions" className="mb-2" label="Sync file deletions" name="syncDeletions" disabled={this.state.uploadEnabled === true} checked={this.state.syncDeletions} onChange={this.toggleSyncDelete} />
            <Form.Check type="checkbox" id="windowsDestination" className="mb-2" label="Destination is Windows" name="windowsDestination" disabled={this.state.uploadEnabled === true} checked={this.state.windowsDestination} onChange={this.toggleWindowsDestination} />
            <Form.Check type="checkbox" id="onlyWhenDisarmed" className="mb-2" label={`Only upload while disarmed (vehicle: ${this.state.vehicleArmedState.charAt(0).toUpperCase() + this.state.vehicleArmedState.slice(1)})`} name="onlyWhenDisarmed" disabled={this.state.uploadEnabled === true} checked={this.state.onlyWhenDisarmed} onChange={this.toggleOnlyWhenDisarmed} />
            <div className="mb-3">
              <Form.Check inline type="checkbox" id="uploadLogs" label="Upload logs" name="uploadLogs" disabled={this.state.uploadEnabled === true} checked={this.state.uploadLogs} onChange={this.toggleUploadLogs} />
              <Form.Check inline type="checkbox" id="uploadMedia" label="Upload media" name="uploadMedia" disabled={this.state.uploadEnabled === true} checked={this.state.uploadMedia} onChange={this.toggleUploadMedia} />
            </div>
            <div className="d-flex flex-wrap gap-2">
              <Button onClick={this.handleToggleUploadSubmit} className="btn btn-primary">{this.state.uploadEnabled === true ? 'Disable' : 'Enable'}</Button>
              <Button onClick={this.handleUploadNowSubmit} variant="outline-primary" disabled={!this.state.binUploadLink}>Upload Now</Button>
            </div>
          </Form>
        </Section>
        <Section title="Public keys">
          {this.state.pubkey.map(item => (
            <p key={item} className="mb-2 font-monospace">{item}</p>
          ))}
        </Section>
      </div>
    )

  }
}

export default CloudConfig
