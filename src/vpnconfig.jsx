import Button from 'react-bootstrap/Button'
import Table from 'react-bootstrap/Table';
import Form from 'react-bootstrap/Form';
import React from 'react'
import Section from './components/ui/Section.jsx'
import StatusDot from './components/ui/StatusDot.jsx'
import { enabledState } from './components/ui/status.js'
import basePage from './basePage.jsx'

class VPNPage extends basePage {
  constructor (props) {
    super(props)
    this.state = {
      ...this.state,
      statusZerotier: {installed: false, status: false, text: []},
      statusWireguard: {installed: false, status: false, text: []},
      selectedVPN: 'zerotier',
      vpnOptions: [{ label: 'Zerotier', value: 'zerotier' }, { label: 'Wireguard', value: 'wireguard' }],
      selVPNInstalled: false,
      selVPNActive: false,
      newZerotierKey: "",
      selectedWGFile: '',
      selectedWGFileContents: null
    }
  }

  componentDidMount () {
    // Fetch the vpn information and send to controls
    this.setState({ loading: true });
    Promise.all([
      fetch(`/api/vpnzerotier`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); this.setState({ selVPNInstalled: state.statusZerotier.installed }); this.setState({ selVPNActive: state.statusZerotier.status }) }),
      fetch(`/api/vpnwireguard`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); })
    ]).then(this.loadDone());
  }

  handleVPNChange = (event) => {
    let value = event.target.value;
    this.setState({ selectedVPN: value });
    if (value == 'zerotier') {
      this.setState({ selVPNInstalled: this.state.statusZerotier.installed });
      this.setState({ selVPNActive: this.state.statusZerotier.status });
    }
    else if (value == 'wireguard') {
      this.setState({ selVPNInstalled: this.state.statusWireguard.installed });
      this.setState({ selVPNActive: this.state.statusWireguard.status });
    } 
    else {
      this.setState({ selVPNInstalled: false });
    }    
  }

  handlenewZerotierKey = (event) => {
    this.setState({ newZerotierKey: event.target.value });
  }

  removeZerotierNetwork = (val) => {
    //remove a zerotier network
    fetch('/api/vpnzerotierdel', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        network: val
      })
    }).then(response => response.json()).then(state => { this.setState(state) }).catch(error => {
      this.setState({ waiting: false, error: "Error removing network: " + error }) });
  }

  addZerotierNetwork = () => {
    //add a zerotier network
    fetch('/api/vpnzerotieradd', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        network: this.state.newZerotierKey
      })
    }).then(response => response.json()).then(state => { this.setState(state) }).catch(error => {
      this.setState({ waiting: false, error: "Error removing network: " + error }) });
  }

  activateWireguardNetwork = (val) => {
    // activate wireguard network
    fetch('/api/vpnwireguardactivate', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        network: val
      })
    }).then(response => response.json()).then(state => { this.setState(state) }).catch(error => {
      this.setState({ waiting: false, error: "Error activating network: " + error }) });
  }

  deactivateWireguardNetwork = (val) => {
    // activate wireguard network
    fetch('/api/vpnwireguarddeactivate', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        network: val
      })
    }).then(response => response.json()).then(state => { this.setState(state) }).catch(error => {
      this.setState({ waiting: false, error: "Error deactivating network: " + error }) });
  }

  deleteWireguardNetwork = (val) => {
    //delete a wireguard profile
    fetch('/api/vpnwireguardelete', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        network: val
      })
    }).then(response => response.json()).then(state => { this.setState(state) }).catch(error => {
      this.setState({ waiting: false, error: "Error deleting network: " + error }) });
  }

  fileChangeHandler = (event) => {
    this.setState({ selectedWGFile: event.target.files[0] });
  };

  handleSubmit = (event) => {
    event.preventDefault();
    const formData = new FormData();
    formData.append('wgprofile', this.state.selectedWGFile);

    fetch('/api/vpnwireguardprofileadd', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.state.token}`
      },
      body: formData
    })
    .then(response => response.json())
    .then(state => { this.setState(state) })
    .catch(error => {
      this.setState({ waiting: false, error: "Error uploading profile: " + error })
    });
  };

  renderTitle () {
    return 'VPN'
  }

  renderContent () {
    const zt = this.state.selectedVPN == 'zerotier'
    const wg = this.state.selectedVPN == 'wireguard'
    const installed = this.state.selVPNInstalled == true
    const active = this.state.selVPNActive == true
    const connected = zt
      ? this.state.statusZerotier.text.filter(n => n.status === 'OK').map(n => n.name || n.nwid)
      : this.state.statusWireguard.text.filter(p => p.status !== 'disabled').map(p => p.profile)
    return (
      <div>
        <Section title="Status">
          <StatusDot state={enabledState(connected.length > 0)}>
            {!installed ? 'Not installed' : !active ? 'Service not running' : connected.length > 0 ? 'Connected: ' + connected.join(', ') : 'Not connected'}
          </StatusDot>
        </Section>
        <Section title="Service">
          <Form.Group>
            <Form.Label>VPN Service</Form.Label>
            <Form.Select onChange={this.handleVPNChange} value={this.state.selectedVPN}>
              {this.state.vpnOptions !== null ? this.state.vpnOptions.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              )) : <option></option>}
            </Form.Select>
          </Form.Group>
        </Section>
        <div style={{ display: zt ? "block" : "none" }}>
          <Section title="Zerotier Networks">
            <div className="table-responsive">
              <Table striped size="sm">
                <thead>
                  <tr>
                    <th>Network ID</th>
                    <th>Network Name</th>
                    <th>IP</th>
                    <th>Status</th>
                    <th>Type</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {this.state.statusZerotier.text.map((item) => (
                    <tr key={item.nwid}><td>{item.nwid}</td><td>{item.name}</td><td>{item.assignedAddresses}</td><td>{item.status}</td><td>{item.type}</td><td><Button size="sm" variant="outline-danger" id={item.nwid} onClick={() => this.removeZerotierNetwork(item.nwid)}>Delete</Button></td></tr>
                  ))}
                </tbody>
              </Table>
            </div>
            <Form.Group className="mb-3">
              <Form.Label>Add new network by key</Form.Label>
              <Form.Control type="text" name="ipaddress" disabled={!active} value={this.state.newZerotierKey} onChange={this.handlenewZerotierKey} />
            </Form.Group>
            <Button id="addzt" disabled={!active || this.state.newZerotierKey === ''} onClick={() => this.addZerotierNetwork()}>Add</Button>
          </Section>
        </div>
        <div style={{ display: wg ? "block" : "none" }}>
          <Section title="Wireguard Profiles">
            <div className="table-responsive">
              <Table striped size="sm">
                <thead>
                  <tr>
                    <th>Network Conf File</th>
                    <th>Local IP</th>
                    <th>Server IP</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {this.state.statusWireguard.text.map((item) => (
                    <tr key={item.profile}>
                      <td>{item.profile}</td>
                      <td>{item.peer}</td>
                      <td>{item.server}</td>
                      <td>{item.status}</td>
                      <td>
                        <div className="d-flex flex-wrap gap-1">
                          <div style={{ display: (item.status === 'disabled') ? "block" : "none" }}>
                            <Button size="sm" id={item.file} onClick={() => this.activateWireguardNetwork(item.profile)}>Activate</Button>
                          </div>
                          <div style={{ display: (item.status !== 'disabled') ? "block" : "none" }}>
                            <Button size="sm" id={item.file} onClick={() => this.deactivateWireguardNetwork(item.profile)}>Deactivate</Button>
                          </div>
                          <Button size="sm" variant="outline-danger" id={item.file} disabled={item.status !== 'disabled'} onClick={() => this.deleteWireguardNetwork(item.profile)}>Delete</Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
            <Form id='uploadForm' onSubmit={this.handleSubmit}>
              <Form.Group className="mb-3">
                <Form.Label>Add new Wireguard profile</Form.Label>
                <Form.Control type="file" name="wgprofile" disabled={!active} onChange={this.fileChangeHandler} accept=".conf, .config" />
              </Form.Group>
              <Button type='submit' value='Upload' disabled={this.state.selectedWGFile === ''}>Upload</Button>
            </Form>
          </Section>
        </div>
      </div>
    )

  }
}

export default VPNPage
