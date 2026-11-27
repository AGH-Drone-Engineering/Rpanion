import { Component} from 'react';
import io from 'socket.io-client';
import Modal from 'react-bootstrap/Modal';
import Button from 'react-bootstrap/Button';
import Spinner from 'react-bootstrap/Spinner';
import React from 'react'
import { PageTitle } from './components/DeviceName.jsx'

class basePage extends Component {
  constructor(props, useSocketIO = false) {
    super(props);
    this.state = {
      loading: true,
      waiting: false,
      socketioStatus: false,
      usedSocketIO: useSocketIO,
      token: null,
      error: null,
      infoMessage: null,
    }

    // check authentication
    const tokenString = localStorage.getItem('token')
    const userToken = JSON.parse(tokenString)
    this.state.token = userToken?.token

    //verify token, set to null if not valid
    if (this.state.token) {
      fetch('/api/auth', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.state.token}`, // Include token in the Authorization header
        },
      })
      .then((response) => {
        if (!response.ok) {
          this.setState({ token: null })
          return
        }
        return response.json();
      })
      .then(() => {
      })
      .catch((error) => {
        // Handle errors
        if (error) {
          console.error(error)
          this.setState({ token: null })
        }
      });
    }


    if (this.state.usedSocketIO) {
      this.socket = io({
        extraHeaders: {
          authorization: `Bearer ${this.state.token}`
        }
      })

      // Socket.io client
      this.socket.on('disconnect', function () {
        console.log('Disconnected');
        this.setState({ socketioStatus: false });
      }.bind(this));
      this.socket.on('connect', function () {
        console.log('Connected');
        this.setState({ socketioStatus: true });
      }.bind(this));
    }
  }

  loadDone() {
    this.setState({ loading: false });
  }

  componentWillUnmount() {
    if (this.state.usedSocketIO) {
      this.socket.disconnect();
    }
  }


  handleCloseError = () => {
    // user has closed the error window
    this.setState({ error: null });
  }

  handleCloseInformation = () => {
    // user has closed the information window
    this.setState({ infoMessage: null });
  }

  pageClassName() {
    return 'page';
  }

  render() {
    return (
      <div className={this.pageClassName()}>
        <PageTitle title={this.renderTitle()} />
        <h1 className="page-title">{this.renderTitle()}</h1>
        {this.state.loading && (
          <div className="page-loading">
            <Spinner animation="border" role="status">
              <span className="visually-hidden">Loading...</span>
            </Spinner>
          </div>
        )}

        {this.state.waiting && (
          <div className="waiting-overlay">
            <Spinner animation="border" role="status" />
            <div className="waiting-text">Submitting Changes</div>
          </div>
        )}

        <div className='pagedetails' style={{ display: (this.state.loading) ? "none" : "block" }}>
          {this.renderContent()}
        </div>
        <Modal show={this.state.error !== null} onHide={this.handleCloseError}>
          <Modal.Header closeButton>
            <Modal.Title>Error</Modal.Title>
          </Modal.Header>

          <Modal.Body>
            <p>{typeof this.state.error === 'string' ? this.state.error : (this.state.error ? (this.state.error.message || JSON.stringify(this.state.error)) : '')}</p>
          </Modal.Body>

          <Modal.Footer>
            <Button variant="primary" onClick={this.handleCloseError}>OK</Button>
          </Modal.Footer>
        </Modal>

        <Modal show={this.state.infoMessage !== null} onHide={this.handleCloseInformation}>
          <Modal.Header closeButton>
            <Modal.Title>Information</Modal.Title>
          </Modal.Header>

          <Modal.Body>
            <p>{this.state.infoMessage}</p>
          </Modal.Body>

          <Modal.Footer>
            <Button variant="primary" onClick={this.handleCloseInformation}>OK</Button>
          </Modal.Footer>
        </Modal>
      </div>
    );
  }

}

export default basePage;
