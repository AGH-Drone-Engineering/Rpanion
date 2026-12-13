import React from 'react'
import PropTypes from 'prop-types'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import InputGroup from 'react-bootstrap/InputGroup'
import Section from '../ui/Section.jsx'
import { POWER_SOURCES, powerError, powerLabel, txpowerMax } from './wfbModel.js'

class PowerSection extends React.Component {
  constructor (props) {
    super(props)
    this.state = { powerSource: props.powerSource, txpower: String(props.txpower) }
  }

  render () {
    const { powerSource, txpower } = this.state
    const value = Number(txpower)
    const error = powerError(powerSource, txpower)
    return (
      <Section title="Power">
        <Form onSubmit={(e) => { e.preventDefault(); this.props.onSave(powerSource, value) }}>
          <div className="form-group row mb-2">
            <label className="col-sm-4 col-form-label" htmlFor="wfb-power-source">Source</label>
            <div className="col-sm-8">
              <Form.Select id="wfb-power-source" value={powerSource} onChange={(e) => this.setState({ powerSource: e.target.value })}>
                {POWER_SOURCES.map(s => <option key={s.value} value={s.value}>{powerLabel(s.value)}</option>)}
              </Form.Select>
            </div>
          </div>
          <div className="form-group row mb-3">
            <label className="col-sm-4 col-form-label" htmlFor="wfb-txpower">TX power</label>
            <div className="col-sm-8">
              <InputGroup style={{ maxWidth: '20rem' }}>
                <Form.Control
                  id="wfb-txpower"
                  type="number"
                  min="0"
                  max={txpowerMax(powerSource)}
                  step="1"
                  value={txpower}
                  onChange={(e) => this.setState({ txpower: e.target.value })}
                />
                <InputGroup.Text>mBm</InputGroup.Text>
              </InputGroup>
              {error && txpower !== '' && <div className="form-text text-danger">{error}</div>}
            </div>
          </div>
          <Button type="submit" variant="primary" disabled={error !== null || this.props.busy}>Save</Button>
        </Form>
      </Section>
    )
  }
}

PowerSection.propTypes = {
  powerSource: PropTypes.string.isRequired,
  txpower: PropTypes.number.isRequired,
  busy: PropTypes.bool,
  onSave: PropTypes.func.isRequired
}

export default PowerSection
