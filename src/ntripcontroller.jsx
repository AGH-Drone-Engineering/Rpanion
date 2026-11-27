import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';
import React from 'react'

import Section from './components/ui/Section.jsx';
import StatusDot from './components/ui/StatusDot.jsx';
import { ntripState, ntripText } from './components/ui/status.js';

import basePage from './basePage.jsx';


class NTRIPPage extends basePage {
  constructor(props, useSocketIO = true) {
    super(props, useSocketIO);
    this.state = {
      ...this.state,
      host: "",
      port: 0,
      mountpoint: "",
      username: "",
      password: "",
      active: false,
      showPW: false,
      useTLS: false,
      NTRIPStatus: this.props.NTRIPStatus
    }

    //Socket.io client for reading in analog update values
    this.socket.on('NTRIPStatus', function (msg) {
      this.setState({ NTRIPStatus: msg });
    }.bind(this));
    this.socket.on('reconnect', function () {
      //refresh state
      this.componentDidMount();
    }.bind(this));
  }

  componentDidMount() {
    fetch(`/api/ntripconfig`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); this.loadDone() });
  }

  changeHandler = event => {
    //form change handler
    const name = event.target.name;
    const value = event.target.value;

    this.setState({
      [name]: value
    });
  }

  togglePasswordVisible = (event) => {
    this.setState({ showPW: event.target.checked });
  }

  toggleuseTLS = (event) => {
    this.setState({ useTLS: event.target.checked });
  }

  handleNTRIPSubmit = () => {
    //user clicked start/stop NTRIP
    fetch('/api/ntripmodify', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
      body: JSON.stringify({
        host: JSON.stringify(this.state.host),
        port: JSON.stringify(Number(this.state.port)),
        mountpoint: JSON.stringify(this.state.mountpoint),
        username: JSON.stringify(this.state.username),
        password: JSON.stringify(this.state.password),
        useTLS: this.state.useTLS,
        active: !this.state.active
      })
    }).then(response => response.json()).then(state => { this.setState(state) });
  }

  renderTitle() {
    return "NTRIP";
  }

  renderContent() {
    const st = this.state.NTRIPStatus || ''
    return (
      <div>
        <Section title="Status">
          <StatusDot state={ntripState(st)}>{ntripText(st)}</StatusDot>
        </Section>
        <Section title="Configuration">
          <Form>
          <Form.Group className="mb-3">
            <Form.Label>Host</Form.Label>
            <Form.Control type="text" name="host" disabled={this.state.active === true} onChange={this.changeHandler} value={this.state.host} />
          </Form.Group>
          <Form.Group className="mb-3">
            <Form.Label>Port</Form.Label>
            <Form.Control type="number" min="100" max="60000" step="1" name="port" disabled={this.state.active === true} onChange={this.changeHandler} value={this.state.port} />
            <Form.Check type="checkbox" id="useTLS" label="Use TLS" name="useTLS" disabled={this.state.active === true} onChange={this.toggleuseTLS} checked={this.state.useTLS} />
          </Form.Group>
          <Form.Group className="mb-3">
            <Form.Label>Mountpoint</Form.Label>
            <Form.Control type="text" name="mountpoint" disabled={this.state.active === true} onChange={this.changeHandler} value={this.state.mountpoint} />
          </Form.Group>
          <Form.Group className="mb-3">
            <Form.Label>Username</Form.Label>
            <Form.Control type="text" name="username" disabled={this.state.active === true} onChange={this.changeHandler} value={this.state.username} />
          </Form.Group>
          <Form.Group className="mb-3">
            <Form.Label>Password</Form.Label>
            <Form.Control type={this.state.showPW === true ? "text" : "password"} name="password" disabled={this.state.active === true} onChange={this.changeHandler} value={this.state.password} />
            <Form.Check type="checkbox" id="showpassword" label="Show Password" name="showpassword" checked={this.state.showPW} onChange={this.togglePasswordVisible} />
          </Form.Group>
            <Button onClick={this.handleNTRIPSubmit} className="btn btn-primary">{this.state.active === true ? "Disable" : "Enable"}</Button>
          </Form>
        </Section>
      </div>
    );
  }
}


export default NTRIPPage;
