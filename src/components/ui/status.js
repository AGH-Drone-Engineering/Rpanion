// StatusDot state per backend status source.
// 'off' = inactive/disabled, 'ok' = running, 'warn' = transitional, 'error' = failure/lost

// server/mavManager.js conStatusStr
export function fcState (conStatus) {
  if (conStatus === 'Connected') return 'ok'
  if ((conStatus || '').startsWith('Connection lost')) return 'error'
  return 'off'
}

// server/videostream.js getStreamingStatus
export function cameraState (status) {
  const s = status || ''
  if (s === '' || s === 'Camera is inactive') return 'off'
  if (s.startsWith('Camera is restarting')) return 'warn'
  return 'ok'
}

const STREAM_LABELS = { RTSP: 'RTSP', RTP: 'RTP', wfb: 'wfb-ng' }

// transport from CameraPipelineStatus, shown while getStreamingStatus reports streaming
export function streamLabel (status, transport) {
  if (!(status || '').includes('streaming')) return ''
  return STREAM_LABELS[transport] || ''
}

// server/logConverter.js conStatusLogStr
export function logConversionState (status) {
  const s = status || ''
  if (s === '' || s === 'Disabled') return 'off'
  if (s === 'Running' || s.startsWith('Success')) return 'ok'
  if (s.startsWith('Error')) return 'error'
  return 'warn'
}

// server/ntrip.js conStatusStr: '<state> | <detail>'
function ntripMain (status) {
  return (status || '').split(' | ')[0]
}

export function ntripState (status) {
  const s = ntripMain(status)
  if (s === '' || s === 'Not active') return 'off'
  if (s.startsWith('Active')) return 'ok'
  if (s.startsWith('Error') || s === 'No RTCM server connection') return 'error'
  return 'warn'
}

export function ntripText (status) {
  const [main, detail] = (status || '').split(' | ')
  if (!main) return 'Not active'
  // detail repeats the state when inactive
  if (!detail || main === 'Not active') return main
  return `${main} (${detail})`
}

// server/pppConnection.js conStatusStr
export function pppState (status) {
  const s = status || ''
  if (s === '' || s === 'Disconnected') return 'off'
  if (s.startsWith('Connected')) return 'ok'
  return 'error'
}

// server/cloudUpload.js status
export function cloudState (status) {
  const s = status || ''
  if (s === '' || s === 'Disabled') return 'off'
  if (s === 'Running' || s === 'Success') return 'ok'
  if (s.startsWith('Error')) return 'error'
  return 'warn'
}

// Flight controller logging, per log type (/api/fclogging)
export function fcLoggingState (enabled, recording) {
  if (!enabled) return 'off'
  return recording ? 'ok' : 'warn'
}

export function fcLoggingText (enabled, recording) {
  return { off: 'Disabled', ok: 'Recording', warn: 'Waiting for telemetry' }[fcLoggingState(enabled, recording)]
}

// On/off flags: terminal logs, VPN, adhoc Wi-Fi
export function enabledState (enabled) {
  return enabled ? 'ok' : 'off'
}
