import React from 'react'
import PropTypes from 'prop-types'
import OverlayTrigger from 'react-bootstrap/OverlayTrigger'
import Tooltip from 'react-bootstrap/Tooltip'

// Tooltip over one control disabled while a service runs
function LockedHint ({ locked, text, as: Wrapper = 'div', className, children }) {
  if (!locked) return children
  return (
    <OverlayTrigger placement="top" trigger={['hover', 'focus']} delay={{ show: 400, hide: 0 }} overlay={<Tooltip className="light-tip">{text}</Tooltip>}>
      <Wrapper className={className ? `locked-hint ${className}` : 'locked-hint'}>{children}</Wrapper>
    </OverlayTrigger>
  )
}

LockedHint.propTypes = {
  locked: PropTypes.bool,
  text: PropTypes.string.isRequired,
  as: PropTypes.elementType,
  className: PropTypes.string,
  children: PropTypes.node
}

export default LockedHint
