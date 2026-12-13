// Imported by ground-station/
const BASE_TRANSPORTS = [{ label: 'RTSP', value: 'RTSP' }, { label: 'RTP', value: 'RTP' }]

export const TXPOWER_MAX = 3150

export const POWER_SOURCES = [
  { value: 'usb', label: 'USB', ceiling: 800 },
  { value: 'external', label: 'External', ceiling: TXPOWER_MAX }
]

// Same rule and text as powerError in server/wfbLink.js
export function powerError (source, txpower) {
  if (txpower === '' || !Number.isInteger(Number(txpower)) || Number(txpower) < 0 || Number(txpower) > TXPOWER_MAX) {
    return `TX power must be 0 to ${TXPOWER_MAX} mBm`
  }
  if (source === 'usb' && Number(txpower) > 800) {
    return 'USB power allows at most 800 mBm: higher TX power draws more current than a USB port supplies. Set Source to External for more.'
  }
  return null
}

export function txpowerMax (source) {
  return (POWER_SOURCES.find(s => s.value === source) || POWER_SOURCES[0]).ceiling
}

export function transportOptions (wfbEnabled, selected, videoOff) {
  if (videoOff) return [...BASE_TRANSPORTS, { label: 'wfb-ng (video off in bundle)', value: 'wfb', disabled: true }]
  if (wfbEnabled || selected === 'wfb') return [...BASE_TRANSPORTS, { label: 'wfb-ng', value: 'wfb' }]
  return BASE_TRANSPORTS
}

export function powerLabel (source) {
  const p = POWER_SOURCES.find(s => s.value === source) || POWER_SOURCES[0]
  return `${p.label}, limit ${p.ceiling} mBm`
}

export function signalLines (antennas) {
  if (!antennas || antennas.length === 0) return ['No signal']
  return antennas.map(a => `ant${a.ant} ${a.rssi} dBm, SNR ${a.snr} dB`)
}

export function needsTunnelConfirm (status) {
  return Boolean(status) && status.viaTunnel === true
}

export const TUNNEL_CONFIRM_TEXT = 'Connected over wfb-ng: this change drops the session.'

export function lossText (rx) {
  if (!rx || rx.lossPct === null) return 'No packets'
  return `${rx.lossPct}% (${rx.lost} packets), FEC recovered ${rx.fecRec}`
}
