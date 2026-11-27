/*
Page for configuring Ad-hoc Wifi
This is seperate from the network config page due to conflicts
with nmcli used on network config
*/
import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';
import React from 'react'

import Section from './components/ui/Section.jsx';
import StatusDot from './components/ui/StatusDot.jsx';
import { enabledState } from './components/ui/status.js';
import basePage from './basePage.jsx';


class AdhocConfig extends basePage {
  constructor(props) {
    super(props);

    this.state = {
      ...this.state,
      showPW: false,
      netDevice: [],
      netDeviceSelected: null,
      wpaTypes: [{ value: 'none', label: 'None' }, { value: 'wep', label: 'WEP' }],
      bandTypes: [{ value: 'bg', label: '2.4 GHz' }],
      curSettings: {
        ipaddress: '192.168.1.1',
        wpaType: 'none',
        password: '',
        ssid: '',
        band: 'bg',
        channel: 0,
        isActive: false,
        gateway: ''
      }
    };

  }

  componentDidMount() {
    this.handleStart();
  }

  handleStart() {
    // Fetch the network information and send to controls
    this.setState({ loading: true });
    Promise.all([
      fetch(`/api/adhocadapters`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); return state; })
    ]).then(() => { this.loadDone() });
  }

  getValidChannels() {
    // filter valid wifi channels
    var opt = [];
    for (var i = 0, len = this.state.netDeviceSelected.channels.length; i < len; i++) {
      if (this.state.netDeviceSelected.channels[i].band === this.state.curSettings.band || this.state.netDeviceSelected.channels[i].band === 0) {
        opt.push(this.state.netDeviceSelected.channels[i]);
      }
    }
    return opt;
  }

  IPHandler = event => {
    let items = this.state.curSettings;
    items.ipaddress = event.target.value;
    this.setState({ curSettings: items });
  }

  GatewayHandler = event => {
    let items = this.state.curSettings;
    items.gateway = event.target.value;
    this.setState({ curSettings: items });
  }

  SSIDhandler = event => {
    let items = this.state.curSettings;
    items.ssid = event.target.value;
    this.setState({ curSettings: items });
  }

  passwordhandler = event => {
    let items = this.state.curSettings;
    items.password = event.target.value;
    this.setState({ curSettings: items });
  }

  bandhandler = event => {
    let items = this.state.curSettings;
    items.band = event.target.value;
    this.setState({ curSettings: items });
  }

  channelhandler = event => {
    let items = this.state.curSettings;
    items.channel = event.target.value;
    this.setState({ curSettings: items });
  }

  securityhandler = event => {
    let items = this.state.curSettings;
    items.wpaType = event.target.value;
    this.setState({ curSettings: items });
  }

  togglePasswordVisible = event => {
    this.setState({ showPW: event.target.checked });
  }

  handleadhocSubmit = () => {
    //user clicked enable/disable adhoc wifi
    this.setState({ waiting: true }, () => {
      fetch('/api/adhocadaptermodify', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({
          netDeviceSelected: this.state.netDeviceSelected,
          settings: this.state.curSettings,
          toState: !this.state.curSettings.isActive,
        })
      }).then(response => response.json())
        .then(data => {
          if (data.error == null) {
            this.setState({ waiting: false, infoMessage: this.state.curSettings.isActive ? "Network Deactivated" : "Network Activated" });
          }
          else {
            this.setState({ waiting: false, error: "Error: " + data.error });
          }
          //and refresh connections list
          this.handleStart()
        })
        .catch(error => {
          this.setState({ waiting: false, error: "Error: " + error });
        });
    });

  }


  renderTitle() {
    return 'Adhoc Wi-Fi'
  }

  renderContent() {
    const cs = this.state.curSettings
    return (
      <div>
        <div style={{ display: (this.state.netDeviceSelected !== null) ? "block" : "none" }}>
          <Section title="Status">
            <StatusDot state={enabledState(cs.isActive)}>{cs.isActive ? 'Active' : 'Inactive'}</StatusDot>
          </Section>
          <Section title="Configuration">
          <Form>
            <Form.Group className="mb-3">
              <Form.Label>Adapter</Form.Label>
              <Form.Select disabled={this.state.curSettings.isActive} onChange={this.handleAdapterChange} value={this.state.netDeviceSelected?.value ?? ''}>
                {this.state.netDevice.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Form.Select>
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>SSID</Form.Label>
              <Form.Control disabled={this.state.curSettings.isActive} name="ssid" onChange={this.SSIDhandler} value={cs.ssid} type="text" />
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Band</Form.Label>
              <Form.Select disabled={this.state.curSettings.isActive} name="band" onChange={this.bandhandler} value={cs.band}>
                {this.state.bandTypes.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Form.Select>
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Channel</Form.Label>
              <Form.Select disabled={this.state.curSettings.isActive} name="channel" onChange={this.channelhandler} value={cs.channel}>
                {this.state.netDeviceSelected !== null ? this.getValidChannels().map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                )) : <option></option>}
              </Form.Select>
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Security</Form.Label>
              <Form.Select disabled={this.state.curSettings.isActive} name="wpaType" value={cs.wpaType} onChange={this.securityhandler}>
                {this.state.wpaTypes.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Form.Select>
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Password</Form.Label>
              <Form.Control disabled={cs.isActive || cs.wpaType === "none"} name="password" type={this.state.showPW === true ? "text" : "password"} value={cs.wpaType === "none" ? '' : cs.password} onChange={this.passwordhandler} />
              <Form.Check type="checkbox" id="showpassword" label="Show Password" disabled={cs.wpaType === "none"} name="showpassword" checked={this.state.showPW} onChange={this.togglePasswordVisible} />
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>IP Address</Form.Label>
              <Form.Control disabled={this.state.curSettings.isActive} name="ipaddress" onChange={this.IPHandler} value={cs.ipaddress} type="text" />
            </Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Gateway IP Address (Optional)</Form.Label>
              <Form.Control disabled={this.state.curSettings.isActive} name="gateway" onChange={this.GatewayHandler} value={cs.gateway} type="text" />
            </Form.Group>
            <Button onClick={this.handleadhocSubmit} disabled={this.state.netDeviceSelected === null} className="btn btn-primary">{cs.isActive ? "Disable" : "Enable"}</Button>
          </Form>
          </Section>
        </div>
        <div style={{ display: (this.state.netDeviceSelected === null) ? "block" : "none" }}>
          <Section title="Status">
            <StatusDot state="off">No wireless adapters detected</StatusDot>
          </Section>
        </div>
      </div>
    );

  }
}

export default AdhocConfig;
