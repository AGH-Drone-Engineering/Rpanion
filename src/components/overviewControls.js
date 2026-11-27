// /api/FCModify body from /api/FCDetails, same fields as the Flight Controller page sends
export function telemetryRequest (details) {
  return {
    inputType: details.selInputType,
    device: details.serialPortSelected,
    baud: details.baudRateSelected,
    udpInputPort: details.udpInputPort,
    mavversion: details.mavVersionSelected,
    enableHeartbeat: details.enableHeartbeat,
    enableTCP: details.enableTCP,
    enableUDPB: details.enableUDPB,
    UDPBPort: details.UDPBPort,
    enableTimesync: details.enableTimesync,
    enableComputerStatus: details.enableComputerStatus
  }
}

export function canStartTelemetry (details) {
  if (!details || details.selInputType == null) return false
  return details.selInputType !== 'UART' || (details.serialPorts || []).length > 0
}
