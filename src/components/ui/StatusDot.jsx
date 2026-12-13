// Imported by ground-station/
import React from 'react'
import PropTypes from 'prop-types'

function StatusDot ({ state, children }) {
  return (
    <span className={`status status-${state}`}><span className="status-dot" />{children}</span>
  )
}

StatusDot.propTypes = {
  state: PropTypes.oneOf(['ok', 'warn', 'error', 'off']).isRequired,
  children: PropTypes.node
}

export default StatusDot
