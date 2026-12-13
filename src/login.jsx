// Imported by ground-station/
//import basePage from './basePage.js'
import { useState } from 'react'
import Modal from 'react-bootstrap/Modal';
import Button from 'react-bootstrap/Button';
import Card from 'react-bootstrap/Card';
import Form from 'react-bootstrap/Form';
import React from 'react'
import { PageTitle, useDeviceName } from './components/DeviceName.jsx'


export default function loginPage() {
  const [username, setUserName] = useState()
  const [password, setPassword] = useState()
  const [errorMessage, setErrorMessage] = useState('');
  const deviceName = useDeviceName()

  const handleCloseError = () => {
    // user has closed the error window
    setErrorMessage('')
  }

  const handleSubmit = async e => {
    e.preventDefault();
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username, password }),
      });

      const data = await response.json(); // Get the error response from the server

      console.log('Login:', data);

      // Check if login was successful
      if (!response.ok) {
        console.log('Login failed:', data);
        setErrorMessage(data.error)
      } else {
        // If login is successful, process the data (e.g., save token)
        localStorage.setItem('token', JSON.stringify(data));
        window.location.reload();
        
        // Clear any previous error message
        setErrorMessage('');
      }
    } catch (error) {
      // If an error occurred, set the error message
      setErrorMessage(error.message);
    }
  }

  return(
    <Card className="login-card">
      <Card.Body>
        <PageTitle title="Log in" />
        <h1 className="page-title">{deviceName}</h1>
        <Form onSubmit={handleSubmit}>
          <Form.Group className="mb-3" controlId="loginUsername">
            <Form.Label>Username</Form.Label>
            <Form.Control type="text" name="username" autoComplete="username" autoFocus onChange={e => setUserName(e.target.value)}/>
          </Form.Group>
          <Form.Group className="mb-3" controlId="loginPassword">
            <Form.Label>Password</Form.Label>
            <Form.Control type="password" name="password" autoComplete="current-password" onChange={e => setPassword(e.target.value)}/>
          </Form.Group>
          <Button type="submit" className="w-100">Log in</Button>
        </Form>
      </Card.Body>
      <Modal show={errorMessage !== ''} onHide={handleCloseError}>
          <Modal.Header closeButton>
            <Modal.Title>Error</Modal.Title>
          </Modal.Header>

          <Modal.Body>
            <p>{errorMessage}</p>
          </Modal.Body>

          <Modal.Footer>
            <Button variant="primary" onClick={handleCloseError}>OK</Button>
          </Modal.Footer>
        </Modal>
    </Card>
  )
}
