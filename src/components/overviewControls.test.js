import { describe, test, expect } from 'vitest'
import { canStartTelemetry, telemetryRequest } from './overviewControls.js'

const details = {
  telemetryStatus: false,
  serialPorts: [{ value: '/dev/ttyACM0', label: '/dev/ttyACM0' }],
  serialPortSelected: '/dev/ttyACM0',
  baudRateSelected: 115200,
  mavVersionSelected: 2,
  enableHeartbeat: true,
  enableTCP: false,
  enableUDPB: true,
  UDPBPort: 14550,
  enableTimesync: false,
  enableComputerStatus: true,
  udpInputPort: 9000,
  selInputType: 'UART'
}

describe('telemetryRequest', () => {
  test('maps the saved settings to the FCModify fields', () => {
    expect(telemetryRequest(details)).toEqual({
      inputType: 'UART',
      device: '/dev/ttyACM0',
      baud: 115200,
      udpInputPort: 9000,
      mavversion: 2,
      enableHeartbeat: true,
      enableTCP: false,
      enableUDPB: true,
      UDPBPort: 14550,
      enableTimesync: false,
      enableComputerStatus: true
    })
  })
})

describe('canStartTelemetry', () => {
  test('needs an input type', () => {
    expect(canStartTelemetry(null)).toBe(false)
    expect(canStartTelemetry({ ...details, selInputType: null })).toBe(false)
  })

  test('needs a serial port for UART input', () => {
    expect(canStartTelemetry(details)).toBe(true)
    expect(canStartTelemetry({ ...details, serialPorts: [] })).toBe(false)
    expect(canStartTelemetry({ ...details, selInputType: 'UDP', serialPorts: [] })).toBe(true)
  })
})
