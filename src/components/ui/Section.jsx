// Imported by ground-station/
import React from 'react'
import PropTypes from 'prop-types'
import Card from 'react-bootstrap/Card'

function Section ({ title, actions, id, children }) {
  return (
    <Card id={id} className="section mb-3">
      <Card.Header>
        <h2 className="section-title">{title}</h2>
        {actions && <div className="section-actions">{actions}</div>}
      </Card.Header>
      <Card.Body>{children}</Card.Body>
    </Card>
  )
}

Section.propTypes = {
  title: PropTypes.node.isRequired,
  actions: PropTypes.node,
  id: PropTypes.string,
  children: PropTypes.node
}

export default Section
