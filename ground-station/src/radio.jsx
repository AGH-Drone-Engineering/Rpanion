import React, { useEffect, useState } from 'react'
import Alert from 'react-bootstrap/Alert'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import InputGroup from 'react-bootstrap/InputGroup'
import Section from '../../src/components/ui/Section.jsx'
import { PageTitle } from '../../src/components/DeviceName.jsx'
import { POWER_SOURCES, powerError, powerLabel, txpowerMax } from '../../src/components/wfb/wfbModel.js'
import { getJson, sendJson } from './gsApi.js'

export const RADIO_CONFIRM_TEXT = 'The drone needs the new bundle'

const BANDWIDTHS = [10, 20]
const range = (n) => Array.from({ length: n }, (_, i) => i)

export function Field ({ id, label, children }) {
  return (
    <div className="form-group row mb-2">
      <label className="col-sm-4 col-form-label" htmlFor={id}>{label}</label>
      <div className="col-sm-8">{children}</div>
    </div>
  )
}

function RadioForm ({ config, drone, busy, onSave }) {
  const [radio, setRadio] = useState({ ...config.radio })
  const [codec, setCodec] = useState(drone.codec)
  const [power, setPower] = useState({ source: config.power.source, txpower: String(config.power.txpower) })
  const num = (k) => (e) => setRadio({ ...radio, [k]: Number(e.target.value) })
  const txpower = Number(power.txpower)
  const txpowerError = powerError(power.source, power.txpower)
  const valid = txpowerError === null &&
    Number.isInteger(radio.channel) && radio.channel > 0 && /^[A-Z0-9]{2}$/.test(radio.region)

  const submit = (e) => {
    e.preventDefault()
    // TX power is not in the bundle
    const bundleChanged = Object.keys(radio).some(k => radio[k] !== config.radio[k]) || codec !== drone.codec
    if (bundleChanged && !window.confirm(RADIO_CONFIRM_TEXT)) return
    onSave(radio, { source: power.source, txpower }, codec)
  }

  return (
    <Form onSubmit={submit}>
      <Section title="Channel">
        <Field id="gs-channel" label="Channel">
          <Form.Control id="gs-channel" type="number" min="1" max="7125" value={radio.channel}
            onChange={num('channel')} style={{ maxWidth: '12rem' }} />
        </Field>
        <Field id="gs-bandwidth" label="Bandwidth">
          <Form.Select id="gs-bandwidth" value={radio.bandwidth} onChange={num('bandwidth')} style={{ maxWidth: '12rem' }}>
            {BANDWIDTHS.map(b => <option key={b} value={b}>{b} MHz</option>)}
          </Form.Select>
        </Field>
        <Field id="gs-region" label="Region">
          <Form.Control id="gs-region" maxLength={2} value={radio.region}
            onChange={(e) => setRadio({ ...radio, region: e.target.value.toUpperCase() })} style={{ maxWidth: '12rem' }} />
        </Field>
      </Section>
      <Section title="Modulation">
        <Field id="gs-mcs" label="MCS">
          <Form.Select id="gs-mcs" value={radio.mcs} onChange={num('mcs')} style={{ maxWidth: '12rem' }}>
            {range(8).map(v => <option key={v} value={v}>{v}</option>)}
          </Form.Select>
        </Field>
        <Field id="gs-stbc" label="STBC">
          <Form.Select id="gs-stbc" value={radio.stbc} onChange={num('stbc')} style={{ maxWidth: '12rem' }}>
            {range(4).map(v => <option key={v} value={v}>{v}</option>)}
          </Form.Select>
        </Field>
        <Field id="gs-ldpc" label="LDPC">
          <Form.Select id="gs-ldpc" value={radio.ldpc} onChange={num('ldpc')} style={{ maxWidth: '12rem' }}>
            <option value={0}>Off</option>
            <option value={1}>On</option>
          </Form.Select>
        </Field>
        <Field id="gs-short-gi" label="Short GI">
          <Form.Check type="switch" id="gs-short-gi" checked={radio.short_gi}
            onChange={(e) => setRadio({ ...radio, short_gi: e.target.checked })} />
        </Field>
      </Section>
      <Section title="Video">
        <Field id="gs-codec" label="Codec">
          <Form.Select id="gs-codec" value={codec} onChange={(e) => setCodec(e.target.value)} style={{ maxWidth: '12rem' }}>
            <option value="H264">H264</option>
            <option value="H265">H265</option>
          </Form.Select>
        </Field>
        {drone.videoMaxKbps !== null && (
          <Field id="gs-rate" label="Rate">
            <div id="gs-rate" className="col-form-label">{`wfb-ng link max ~${drone.videoMaxKbps} kbps`}</div>
          </Field>
        )}
      </Section>
      <Section title="Ground station TX power">
        <Field id="gs-power-source" label="Power source">
          <Form.Select id="gs-power-source" value={power.source}
            onChange={(e) => setPower({ ...power, source: e.target.value })} style={{ maxWidth: '16rem' }}>
            {POWER_SOURCES.map(s => <option key={s.value} value={s.value}>{powerLabel(s.value)}</option>)}
          </Form.Select>
        </Field>
        <Field id="gs-txpower" label="TX power">
          <InputGroup style={{ maxWidth: '16rem' }}>
            <Form.Control id="gs-txpower" type="number" min="0" max={txpowerMax(power.source)} step="1" value={power.txpower}
              onChange={(e) => setPower({ ...power, txpower: e.target.value })} />
            <InputGroup.Text>mBm</InputGroup.Text>
          </InputGroup>
          {txpowerError && power.txpower !== '' && <div className="form-text text-danger">{txpowerError}</div>}
        </Field>
      </Section>
      <Button type="submit" variant="primary" disabled={!valid || busy}>Save</Button>
    </Form>
  )
}

function RadioPage () {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => { getJson('/api/gs').then(setStatus).catch(err => setError(err.message)) }, [])

  const save = async (radio, power, codec) => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await sendJson('/api/gs/radio', 'PUT', { radio, power, codec }))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <PageTitle title="Radio" />
      <h1 className="page-title">Radio</h1>
      {error && <Alert variant="danger" dismissible onClose={() => setError(null)}>{error}</Alert>}
      {status && status.drones[0] && <RadioForm config={status.config} drone={status.drones[0]} busy={busy} onSave={save} />}
    </div>
  )
}

export default RadioPage
