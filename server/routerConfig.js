const net = require('net')

// Endpoints on loopback that Rpanion-server itself uses
const RPANION_ENDPOINT = { IP: '127.0.0.1', port: 14540 }
const DFLOGGER_ENDPOINT = { IP: '127.0.0.1', port: 14541 }
const FACADE_ENDPOINT = { IP: '127.0.0.1', port: 14542 }

const WFB_ENDPOINT = { IP: '127.0.0.1', port: 14543 }
// wfb-ng drone_video peer
const WFB_VIDEO_ENDPOINT = { IP: '127.0.0.1', port: 5602 }

const RESERVED_ENDPOINTS = [RPANION_ENDPOINT, DFLOGGER_ENDPOINT, FACADE_ENDPOINT, WFB_ENDPOINT, WFB_VIDEO_ENDPOINT]
const RESERVED_PORTS = RESERVED_ENDPOINTS.map((e) => e.port)
const RESERVED_TEXT = 'ports 14540-14543 and 5602 are reserved'

function reservedPort (value, what) {
  const port = validPort(value)
  if (RESERVED_PORTS.includes(port)) {
    throw new Error(what + ' ' + RESERVED_TEXT)
  }
  return port
}

function isReserved (output, reserved) {
  return output.IP === reserved.IP && output.port === reserved.port
}

function validPort (value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port ' + value)
  }
  return port
}

function validBaud (value) {
  const baud = Number(value)
  if (!Number.isInteger(baud) || baud < 1) {
    throw new Error('Invalid baud rate ' + value)
  }
  return baud
}

function udpSection (name, mode, address, port) {
  const lines = [
    '[UdpEndpoint ' + name + ']',
    'Mode = ' + mode,
    'Address = ' + address,
    'Port = ' + port
  ]
  return lines.join('\n')
}

// Builds the mavlink-router configuration file text.
// opts: { inputType, serialPath, baud, udpInputPort, outputs, enableTCP, enableUDPB, UDPBPort, enableWfb }
function buildRouterConfig (opts) {
  const sections = []

  sections.push('[General]\nTcpServerPort = ' + (opts.enableTCP === true ? 5760 : 0))

  sections.push(udpSection('rpanion', 'Normal', RPANION_ENDPOINT.IP, RPANION_ENDPOINT.port))
  sections.push(udpSection('dflogger', 'Normal', DFLOGGER_ENDPOINT.IP, DFLOGGER_ENDPOINT.port))
  // Server mode: the router learns the facade address from its first packet
  sections.push(udpSection('facade', 'Server', FACADE_ENDPOINT.IP, FACADE_ENDPOINT.port))

  if (opts.enableWfb === true) {
    sections.push(udpSection('wfb', 'Normal', WFB_ENDPOINT.IP, WFB_ENDPOINT.port))
  }

  const outputs = opts.outputs || []
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i]
    if (!net.isIP(String(out.IP))) {
      throw new Error('Invalid UDP output address ' + out.IP)
    }
    validPort(out.port)
    if (RESERVED_ENDPOINTS.some((r) => isReserved(out, r))) {
      continue
    }
    sections.push(udpSection('out' + i, 'Normal', out.IP, out.port))
  }

  if (opts.enableUDPB === true) {
    sections.push(udpSection('gcs', 'Server', '0.0.0.0', reservedPort(opts.UDPBPort, 'UDP server')))
  }

  if (opts.inputType === 'UART') {
    if (!opts.serialPath || /[\r\n]/.test(opts.serialPath)) {
      throw new Error('Invalid serial device')
    }
    sections.push('[UartEndpoint fc]\nDevice = ' + opts.serialPath + '\nBaud = ' + validBaud(opts.baud))
  } else if (opts.inputType === 'UDP') {
    sections.push(udpSection('fc', 'Server', '0.0.0.0', reservedPort(opts.udpInputPort, 'UDP input')))
  } else {
    throw new Error('Unknown input type')
  }

  return sections.join('\n\n') + '\n'
}

module.exports = {
  buildRouterConfig,
  RPANION_ENDPOINT,
  DFLOGGER_ENDPOINT,
  FACADE_ENDPOINT,
  WFB_VIDEO_ENDPOINT,
  RESERVED_PORTS,
  RESERVED_TEXT
}
