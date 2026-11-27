import React from 'react'
import PropTypes from 'prop-types'
import OverlayTrigger from 'react-bootstrap/OverlayTrigger'
import Tooltip from 'react-bootstrap/Tooltip'

// "?" icon with a one-sentence explanation on hover, focus and tap
function HelpTip ({ text }) {
  return (
    <OverlayTrigger placement="top" trigger={['hover', 'focus']} delay={{ show: 200, hide: 0 }} overlay={<Tooltip className="light-tip">{text}</Tooltip>}>
      <button type="button" className="help-tip" aria-label={text}>?</button>
    </OverlayTrigger>
  )
}

HelpTip.propTypes = {
  text: PropTypes.string.isRequired
}

export default HelpTip
