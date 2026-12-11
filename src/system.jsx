import React from 'react'
import Modal from 'react-bootstrap/Modal'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Table from 'react-bootstrap/Table'

import basePage from './basePage.jsx'
import Section from './components/ui/Section.jsx'
import DeviceNameSection from './components/device/DeviceNameSection.jsx'
import SshPasswordSection from './components/device/SshPasswordSection.jsx'
import { waitForServerRestart } from './serverRestart.js'

class SystemPage extends basePage {
  constructor (props) {
    super(props)
    this.state = {
      ...this.state,
      OSVersion: '',
      Nodejsversion: '',
      rpanionversion: '',
      CPUName: '',
      RAMName: '',
      SYSName: '',
      HATName: {},
      diskSpaceStatus: '',
      powerAction: null,
      showResetModal: false,
      resetMessage: '',
      showModal: false,
      modalType: '',
      username: '',
      password: '',
      users: []
    }
  }

  componentDidMount () {
    const headers = { Authorization: `Bearer ${this.state.token}` }
    fetch('/api/softwareinfo', { headers }).then(response => response.json()).then(state => this.setState(state))
    fetch('/api/diskinfo', { headers }).then(response => response.json()).then(state => this.setState(state))
    fetch('/api/hardwareinfo', { headers }).then(response => response.json()).then(state => { this.setState(state); this.loadDone() })
    this.fetchUsers()
  }

  confirmPowerAction = (action) => {
    this.setState({ powerAction: action });
  }

  handleClosePowerModal = () => {
    this.setState({ powerAction: null });
  }

  handlePowerAction = () => {
    const action = this.state.powerAction;
    this.setState({ powerAction: null });
    fetch(action === 'reboot' ? '/api/rebootcc' : '/api/shutdowncc', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      }
    });
  }

  confirmResetSettings = () => {
    // user clicked the reset settings button
    this.setState({ showResetModal: true });
  }

  handleCloseResetModal = () => {
    // user does not want to reset settings
    this.setState({ showResetModal: false, resetMessage: "" });
  }

  handleResetSettings = () => {
    // user does want to reset settings
    fetch('/api/resetsettings', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      }
    })
    .then(response => response.json())
    .then(data => {
      if (data.success) {
        this.setState({ 
          resetMessage: data.message,
          showResetModal: false 
        });
        if (data.restarting) {
          waitForServerRestart(this.state.token).then((back) => {
            if (back) {
              window.location.assign('/');
            }
          });
        } else {
          setTimeout(() => {
            this.setState({ resetMessage: "" });
          }, 5000);
        }
      } else {
        this.setState({ 
          resetMessage: data.error || 'Failed to reset settings',
          showResetModal: false 
        });
      }
    })
    .catch(error => {
      this.setState({ 
        resetMessage: 'Error resetting settings: ' + error.message,
        showResetModal: false 
      });
    });
  }

  fetchUsers = async () => {
    try {
    const response = await fetch('/api/users', {
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.state.token}`
      },
    });
    if (!response.ok) {
      throw new Error('Network response was not ok');
    }
    const data = await response.json();
    this.setState(data);
    } catch (error) {
    console.error('Error fetching users:', error);
    }
  }

  handleShowModal = (type, username) => {
    this.setState({ showModal: true, modalType: type, username: username });
  }

  handleCloseModal = () => {
    this.setState({ showModal: false, modalType: '', username: '', password: '' });
  }

  handleInputChange = (event) => {
    const { name, value } = event.target;
    this.setState({ [name]: value });
  }

  handleSubmit = async () => {
    const { modalType, username, password } = this.state;
    if (modalType === 'changePassword') {
      try {
        const response = await fetch('/api/updateUserPassword', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.state.token}`
            },
          body: JSON.stringify({ username, password })
        });
        const data = await response.json();
        this.setState(data);
        if (!response.ok) {
          throw new Error('Network response was not ok');
        }
        console.log('Password updated successfully:', data);
      } catch (error) {
        console.error('Error updating password:', error);
      }
    } else if (modalType === 'addUser') {
      // Logic to add user
      try {
        const response = await fetch('/api/createUser', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.state.token}`
            },
          body: JSON.stringify({ username, password })
        });
        const data = await response.json();
        this.setState(data);
        if (!response.ok) {
          throw new Error('Network response was not ok');
        }
        console.log('New user added successfully:', data);
      } catch (error) {
        console.error('Error adding new user:', error);
      }
    } else if (modalType === 'deleteUser') {
      try {
        const response = await fetch('/api/deleteUser', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.state.token}`
            },
          body: JSON.stringify({ username })
        });
        const data = await response.json();
        this.setState(data);
        if (!response.ok) {
          throw new Error('Network response was not ok');
        }
        console.log('User deleted successfully:', data);
      } catch (error) {
        console.error('Error deleting user:', error);
      }
    }
    this.handleCloseModal();
    this.fetchUsers();
    this.setState({ password: '', confirmPassword: '' });
  }

  renderTitle () {
    return 'System'
  }

  renderContent () {
    const isFormValid = this.state.username && (this.state.modalType === 'deleteUser' || (this.state.password && this.state.password === this.state.confirmPassword))
    const hat = this.state.HATName || {}
    const modalTitle = this.state.modalType === 'changePassword' ? 'Change Password' : this.state.modalType === 'addUser' ? 'Add User' : 'Delete User'
    return (
      <div>
        <Section title="Device">
          <DeviceNameSection token={this.state.token} />
        </Section>

        <Section title="SSH">
          <SshPasswordSection token={this.state.token} />
        </Section>

        <Section title="Web UI users" actions={<Button size="sm" onClick={() => this.handleShowModal('addUser')}>Add User</Button>}>
          <div className="table-responsive">
            <Table id='users' size="sm">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {this.state.users.map(user => (
                  <tr key={user.username}>
                    <td>{user.username}</td>
                    <td>
                      <div className="d-flex gap-2">
                        <Button size="sm" variant="outline-secondary" onClick={() => this.handleShowModal('changePassword', user.username)}>Change Password</Button>
                        <Button size="sm" variant="outline-danger" onClick={() => this.handleShowModal('deleteUser', user.username)}>Delete</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </Section>

        <Section title="Hardware">
          <dl className="kv">
            <dt>System</dt><dd>{this.state.SYSName}</dd>
            <dt>CPU</dt><dd>{this.state.CPUName}</dd>
            <dt>RAM</dt><dd>{this.state.RAMName} GB</dd>
            <dt>Disk space</dt><dd>{this.state.diskSpaceStatus}</dd>
            {hat.product && (
              <>
                <dt>HAT</dt><dd>{hat.product}, {hat.vendor}, {hat.version}</dd>
              </>
            )}
          </dl>
        </Section>

        <Section title="Software">
          <dl className="kv">
            <dt>Hostname</dt><dd>{this.state.hostname}</dd>
            <dt>OS version</dt><dd>{this.state.OSVersion}</dd>
            <dt>Node.js</dt><dd>{this.state.Nodejsversion}</dd>
            <dt>Rpanion-server</dt><dd>{this.state.rpanionversion}</dd>
          </dl>
          <a href="https://github.com/AGH-Drone-Engineering/Rpanion#readme" target="_blank" rel="noreferrer">Documentation</a>
        </Section>

        <Section title="Power">
          <div className="d-flex flex-wrap gap-2">
            <Button size="sm" variant="danger" onClick={() => this.confirmPowerAction('reboot')}>Reboot</Button>
            <Button size="sm" variant="danger" onClick={() => this.confirmPowerAction('shutdown')}>Shutdown</Button>
          </div>
        </Section>

        <Section title="Reset settings">
          <Button size="sm" variant="danger" onClick={this.confirmResetSettings}>Reset Settings</Button>
          {this.state.resetMessage && (
            <div className="alert alert-info mt-3 mb-0" role="alert">
              {this.state.resetMessage}
            </div>
          )}
        </Section>

        <Modal show={this.state.powerAction !== null} onHide={this.handleClosePowerModal}>
          <Modal.Header closeButton>
            <Modal.Title>{this.state.powerAction === 'reboot' ? 'Confirm Reboot' : 'Confirm Shutdown'}</Modal.Title>
          </Modal.Header>

          <Modal.Body>
            <p>Are you sure you want to {this.state.powerAction === 'reboot' ? 'reboot' : 'shutdown'} the Companion Computer?</p>
          </Modal.Body>

          <Modal.Footer>
            <Button variant="danger" onClick={this.handlePowerAction}>Yes</Button>
            <Button variant="secondary" onClick={this.handleClosePowerModal}>No</Button>
          </Modal.Footer>
        </Modal>

        <Modal show={this.state.showResetModal} onHide={this.handleCloseResetModal}>
          <Modal.Header closeButton>
            <Modal.Title>Confirm Reset Settings</Modal.Title>
          </Modal.Header>

          <Modal.Body>
            <p>Reset the device to the image defaults?</p>
            <ul>
              <li>All Rpanion settings: flight controller, video, PPP, NTRIP, cloud upload, Ethernet aliases</li>
              <li>Web UI users: admin / admin</li>
              <li>Device name: rpanion</li>
              <li>SSH: password raspberry for pi, authorized keys removed</li>
              <li>Networks: saved Wi-Fi networks removed, access point rpanion / rpanion123, Ethernet profiles recreated</li>
              <li>VPN: ZeroTier networks left, WireGuard profiles removed</li>
              <li>Logs and media deleted</li>
            </ul>
            <p className="text-danger"><strong>The connection to this page drops. Rpanion-server restarts and you need to log in again.</strong></p>
          </Modal.Body>

          <Modal.Footer>
            <Button variant="danger" onClick={this.handleResetSettings}>Yes, Reset All Settings</Button>
            <Button variant="secondary" onClick={this.handleCloseResetModal}>Cancel</Button>
          </Modal.Footer>
        </Modal>


        <Modal show={this.state.showModal} onHide={this.handleCloseModal}>
    <Modal.Header closeButton>
      <Modal.Title>{modalTitle}</Modal.Title>
    </Modal.Header>
    <Modal.Body>
      <Form>
      {this.state.modalType === 'addUser' ? (
      <Form.Group controlId="formUsername">
      <Form.Label>Username</Form.Label>
      <Form.Control type="text" name="username" value={this.state.username} onChange={this.handleInputChange} />
      </Form.Group>
      ) : (
      <Form.Group controlId="formUsername">
      <Form.Label>Username</Form.Label>
      <Form.Control plaintext readOnly defaultValue={this.state.username} />
      </Form.Group>
      )}
      {this.state.modalType !== 'deleteUser' && (
      <Form.Group controlId="formPassword">
      <Form.Label>Password</Form.Label>
      <Form.Control type="password" name="password" value={this.state.password} onChange={this.handleInputChange} />
      <Form.Group controlId="formConfirmPassword">
      <Form.Label>Confirm Password</Form.Label>
      <Form.Control type="password" name="confirmPassword" value={this.state.confirmPassword} onChange={this.handleInputChange} />
      </Form.Group>
      </Form.Group>
      )}
      </Form>
    </Modal.Body>
    <Modal.Footer>
      <Button variant="secondary" onClick={this.handleCloseModal}>Cancel</Button>
      <Button variant="primary" onClick={this.handleSubmit} disabled={!isFormValid}>
      {this.state.modalType === 'changePassword' ? 'Change Password' : this.state.modalType === 'addUser' ? 'Add User' : 'Delete User'}</Button>
    </Modal.Footer>
    </Modal>
      </div>
    )
  }
}

export default SystemPage
