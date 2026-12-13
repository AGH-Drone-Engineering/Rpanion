import Button from 'react-bootstrap/Button';
import Table from 'react-bootstrap/Table';
import Section from './components/ui/Section.jsx';
import StatusDot from './components/ui/StatusDot.jsx';
import Form from 'react-bootstrap/Form';
import LockedHint from './components/ui/LockedHint.jsx';
import HelpTip from './components/ui/HelpTip.jsx';
import { fcState } from './components/ui/status.js';
import { formatByteRate, formatBattery } from './components/ui/format.js';

const LOCKED_TEXT = 'Stop telemetry first to change this';

import React from 'react'

import basePage from './basePage.jsx';


function ConsoleOutput({ value }) {
  const ref = React.useRef(null);
  const pinned = React.useRef(true);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [value]);
  const onScroll = () => {
    const el = ref.current;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  };
  return <Form.Control as="textarea" readOnly rows={5} className="console-output" ref={ref} onScroll={onScroll} value={value} />;
}

class FCPage extends basePage {
  constructor(props, useSocketIO = true) {
    super(props, useSocketIO);
    this.state = {
      ...this.state,
      telemetryStatus: this.props.telemetryStatus,
      selInputType: null,
      inputTypes: [],
      serialPorts: [],
      baudRates: [],
      mavVersions: [],
      serialPortSelected: null,
      baudRateSelected: null,
      mavVersionSelected: null,
      udpInputPort: 14551,
      enableHeartbeat: null,
      enableTCP: null,
      FCStatus: {},
      UDPoutputs: [],
      addrow: "",
      adddesc: "",
      enableUDPB: false,
      UDPBPort: 14550,
      enableTimesync: false,
      enableComputerStatus: false
    }

    // Socket.io client for reading in analog update values
    this.socket.on('FCStatus', function (msg) {
      this.setState({ FCStatus: msg });
    }.bind(this));
    this.socket.on('reconnect', function () {
      //refresh state
      this.componentDidMount();
    }.bind(this));
  }

  componentDidMount() {
    fetch(`/api/FCDetails`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state) });
    fetch(`/api/FCOutputs`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); this.loadDone() });
  }

  handleInputTypeChange = (event) => {
    this.setState({ selInputType: event.target.value });
  }

  handleUDPInputPortChange = (event) => {
    //user changed the UDP input port
    this.setState({ udpInputPort: parseInt(event.target.value) });
  }

  handleSerialPortChange = (event) => {
    this.setState({ serialPortSelected: event.target.value });
  }

  handleBaudRateChange = (event) => {
    this.setState({ baudRateSelected: parseInt(event.target.value) });
  }

  handleMavVersionChange = (event) => {
    this.setState({ mavVersionSelected: event.target.value });
  }

  handleUseHeartbeatChange = (event) => {
    this.setState({ enableHeartbeat: event.target.checked });
  }

  handleUseTCPChange = (event) => {
    this.setState({ enableTCP: event.target.checked });
  }

  handleTimesyncChange = (event) => {
    this.setState({ enableTimesync: event.target.checked });
  }

  handleComputerStatusChange = (event) => {
    this.setState({ enableComputerStatus: event.target.checked });
  }

  handleUseUDPBChange = (event) => {
    this.setState({ enableUDPB: event.target.checked });
  }

  changeUDPBPort = (event) => {
    this.setState({ UDPBPort: parseInt(event.target.value) });
  }

  handleSubmit = () => {
    //user clicked start/stop telemetry
    fetch('/api/FCModify', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        inputType: this.state.selInputType,
        device: this.state.serialPortSelected,
        baud: this.state.baudRateSelected,
        udpInputPort: this.state.udpInputPort,
        mavversion: this.state.mavVersionSelected,
        enableHeartbeat: this.state.enableHeartbeat,
        enableTCP: this.state.enableTCP,
        enableUDPB: this.state.enableUDPB,
        UDPBPort: this.state.UDPBPort,
        enableTimesync: this.state.enableTimesync,
        enableComputerStatus: this.state.enableComputerStatus
      })
    }).then(response => response.json()).then(state => { this.setState(state) });
  }

  handleFCReboot = () => {
    //user clicked to reboot flight controller
    fetch('/api/FCReboot', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      }
    }).then(response => response.json()).then(data => {
      if (data.error) this.setState({ error: data.error });
    }).catch(err => this.setState({ error: err.message }));
  }

  addUdpOutput = () => {
    //add a new udp output
    fetch('/api/addudpoutput', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        newoutputIP: this.state.addrow.split(":")[0],
        newoutputPort: this.state.addrow.split(":")[1],
        desc: this.state.adddesc
      })
    }).then(response => response.json()).then(state => {
      this.setState(state);
      if (state.UDPoutputs) {
        this.setState({ addrow: "", adddesc: "" });
      }
    })
  }

  removeUdpOutput = (val) => {
    //remove a udp output
    fetch('/api/removeudpoutput', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        removeoutputIP: val.IPPort.split(":")[0],
        removeoutputPort: val.IPPort.split(":")[1]
      })
    }).then(response => response.json()).then(state => { this.setState(state) })
  }

  changeaddrow = event => {
    const value = event.target.value;
    this.setState({ addrow: value });
  }

  changeadddesc = event => {
    this.setState({ adddesc: event.target.value });
  }

  renderTitle() {
    return "Flight Controller";
  }

  //create a html table from a list of udpoutputs
  renderUDPTableData(udplist) {
    return udplist.map((output, index) => {
      return (
        <tr key={index}>
          <td>{output.IPPort}</td>
          <td>{output.desc}</td>
          <td><Button size="sm" variant="outline-danger" id={index} onClick={() => this.removeUdpOutput(output)}>Delete</Button></td>
        </tr>
      )
    });
  }

  renderCheck(id, label, checked, onChange, help) {
    const locked = this.state.telemetryStatus;
    return (
      <Form.Check type="checkbox" id={id} className="mb-2">
        <LockedHint locked={locked} text={LOCKED_TEXT} as="span">
          <Form.Check.Input type="checkbox" checked={!!checked} disabled={locked} onChange={onChange} />
        </LockedHint>
        <Form.Check.Label>
          <LockedHint locked={locked} text={LOCKED_TEXT} as="span"><span>{label}</span></LockedHint>
          <HelpTip text={help} />
        </Form.Check.Label>
      </Form.Check>
    );
  }

  renderStatusDot() {
    const st = this.state.FCStatus.conStatus || 'Not connected';
    return <StatusDot state={fcState(st)}>{st}</StatusDot>;
  }

  renderContent() {
    const locked = this.state.telemetryStatus;
    const fc = this.state.FCStatus;
    const pos = fc.vehiclePosition && fcState(fc.conStatus) !== 'off' ? fc.vehiclePosition : null;
    const isUART = this.state.selInputType === null || this.state.selInputType === 'UART';
    return (
      <div>
        <Section title="Status" actions={
          <Button size="sm" disabled={fcState(fc.conStatus) !== 'ok'} onClick={this.handleFCReboot}>Reboot Flight Controller</Button>
        }>
          <p>{this.renderStatusDot()}</p>
          <dl className="kv kv-rows">
            {[
              ['Vehicle', fc.vehType || '-'],
              ['Firmware', [fc.FW, fc.fcVersion].filter(Boolean).join(' ') || '-'],
              ['Flight mode', fc.flightMode || '-'],
              ['Battery', formatBattery(fc.battery)],
              ['Packets', fc.numpackets ?? 0],
              ['Data rate', formatByteRate(fc.byteRate ?? 0)],
              ['Drone-facade', fc.facadeConnected ? 'Connected (1/192)' : 'Not connected'],
              ['Position', pos ? (pos.lat === 0 && pos.lon === 0 ? 'No fix' : `${pos.lat.toFixed(7)}, ${pos.lon.toFixed(7)}`) : '-'],
              ['Altitude', pos ? `${pos.relAlt.toFixed(2)}m (Rel) / ${pos.alt.toFixed(2)}m (MSL)` : '-'],
              ['Heading', pos ? `${pos.hdg.toFixed(0)}°` : '-']
            ].map(([label, value]) => (
              <React.Fragment key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </React.Fragment>
            ))}
          </dl>
          <Form.Group className="mt-3">
            <Form.Label>Console Output</Form.Label>
            <ConsoleOutput value={fc.statusText || ''} />
          </Form.Group>
        </Section>

        <Section title="Input" actions={
          <Button size="sm" disabled={this.state.selInputType === null || (this.state.serialPorts.length === 0 && this.state.selInputType === 'UART')} onClick={this.handleSubmit}>{locked ? "Stop Telemetry" : "Start Telemetry"}</Button>
        }>
          <div className="row g-3">
            <Form.Group className="col-12 col-md-6">
              <Form.Label>Input Type</Form.Label>
              <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Select value={this.state.selInputType ?? ''} onChange={this.handleInputTypeChange} disabled={locked}>
                {this.state.inputTypes.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Form.Select></LockedHint>
            </Form.Group>
            {isUART ? (
              <>
                <Form.Group className="col-12 col-md-6">
                  <Form.Label>Serial Device</Form.Label>
                  <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Select disabled={locked} onChange={this.handleSerialPortChange} value={this.state.serialPortSelected ?? ''}>
                    {this.state.serialPorts.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </Form.Select></LockedHint>
                </Form.Group>
                <Form.Group className="col-12 col-md-6">
                  <Form.Label>Baud Rate</Form.Label>
                  <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Select disabled={locked} onChange={this.handleBaudRateChange} value={this.state.baudRateSelected ?? ''}>
                    {this.state.baudRates.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </Form.Select></LockedHint>
                </Form.Group>
              </>
            ) : (
              <Form.Group className="col-12 col-md-6">
                <Form.Label>UDP Input Port (NET_Pn_PORT)</Form.Label>
                <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Control type="number" min="1000" max="65535" value={this.state.udpInputPort}
                  onChange={this.handleUDPInputPortChange} disabled={locked} /></LockedHint>
              </Form.Group>
            )}
            <Form.Group className="col-12 col-md-6">
              <Form.Label>MAVLink Version</Form.Label>
              <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Select disabled={locked} onChange={this.handleMavVersionChange} value={this.state.mavVersionSelected ?? ''}>
                {this.state.mavVersions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Form.Select></LockedHint>
            </Form.Group>
          </div>
        </Section>

        <Section title="Telemetry destinations">
          <h3 className="h6">UDP Client</h3>
          <div className="table-responsive">
            <Table id='UDPOut' className="dest-table" size="sm">
              <thead>
                <tr><th>Destination IP:Port</th><th>Description</th><th>Action</th></tr>
              </thead>
              <tbody>
                <tr key="rpanion"><td>127.0.0.1:14540</td><td>Rpanion-server</td><td className="text-muted">Built-in</td></tr>
                <tr key="dflogger"><td>127.0.0.1:14541</td><td>Telemetry logger</td><td className="text-muted">Built-in</td></tr>
                <tr key="facade"><td>127.0.0.1:14542</td><td>Drone-facade</td><td className="text-muted">Built-in</td></tr>
                <tr key="wfb"><td>127.0.0.1:14543</td><td>wfb-ng</td><td className="text-muted">Built-in</td></tr>
                <tr key="wfb-video"><td>127.0.0.1:5602</td><td>wfb-ng video</td><td className="text-muted">Built-in</td></tr>
                {this.renderUDPTableData(this.state.UDPoutputs)}
              </tbody>
            </Table>
          </div>
          <div className="row g-2 mb-4">
            <Form.Group className="col-12 col-md-4">
              <Form.Label>Add new destination</Form.Label>
              <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Control type="text" placeholder="IP:port" onChange={this.changeaddrow} disabled={locked} value={this.state.addrow} /></LockedHint>
            </Form.Group>
            <Form.Group className="col-12 col-md-5">
              <Form.Label>Description</Form.Label>
              <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Control type="text" placeholder="Description or tag" maxLength={64} onChange={this.changeadddesc} disabled={locked} value={this.state.adddesc} /></LockedHint>
            </Form.Group>
            <div className="col-12 col-md-3 d-flex align-items-end">
              <LockedHint locked={locked} text={LOCKED_TEXT}><Button disabled={locked} onClick={this.addUdpOutput}>Add</Button></LockedHint>
            </div>
          </div>

          <h3 className="h6">UDP Server</h3>
          <div className="row g-3 mb-4">
            <Form.Group className="col-12 col-md-6 d-flex align-items-end">
              {this.renderCheck("enableUDPB", "Enable UDP Server", this.state.enableUDPB, this.handleUseUDPBChange, "Listens on the UDP server port below so a ground station can connect to this device and receive MAVLink.")}
            </Form.Group>
            <Form.Group className="col-12 col-md-6">
              <Form.Label>UDP Server Port</Form.Label>
              <LockedHint locked={locked} text={LOCKED_TEXT}><Form.Control type="number" min="1000" max="20000" step="1" onChange={this.changeUDPBPort} value={this.state.UDPBPort} disabled={!this.state.enableUDPB || locked} /></LockedHint>
            </Form.Group>
          </div>

          <h3 className="h6">TCP Server</h3>
          {this.renderCheck("enableTCP", "Enable TCP Server at port 5760", this.state.enableTCP, this.handleUseTCPChange, "Accepts MAVLink connections over TCP on port 5760.")}
        </Section>

        <Section title="Options">
          {this.renderCheck("enableHeartbeat", "Enable MAVLink heartbeats", this.state.enableHeartbeat, this.handleUseHeartbeatChange, "Sends a heartbeat to the flight controller every second, identifying this device as an onboard computer.")}
          {this.renderCheck("enableTimesync", "Enable SYSTEM_TIME messages", this.state.enableTimesync, this.handleTimesyncChange, "Sends this device's clock to the flight controller every 10 seconds.")}
          {this.renderCheck("enableComputerStatus", "Enable companion health messages", this.state.enableComputerStatus, this.handleComputerStatusChange, "Sends ONBOARD_COMPUTER_STATUS every second with CPU load, RAM, temperature and disk use.")}
        </Section>
      </div>
    );
  }
}


export default FCPage;
