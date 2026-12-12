// Mavlink Manager
const events = require('events')
const udp = require('dgram')
const { MavLinkPacketSplitter, MavLinkPacketParser, MavLinkProtocolV2, minimal, standard, common, ardupilotmega, MavLinkProtocolV1 } = require('node-mavlink')
const { PassThrough } = require('stream')

// create a registry of mappings between a message id and a data class
const REGISTRY = {
  ...minimal.REGISTRY,
  ...standard.REGISTRY,
  ...common.REGISTRY,
  ...ardupilotmega.REGISTRY
}

const STATUS_TEXT_LINES = 50

// ArduPilot custom_mode names by MAV_TYPE
const ARDU_MODES = [
  [[1, 16, 19, 20, 21, 22, 23, 24, 25], ardupilotmega.PlaneMode],
  [[2, 3, 4, 13, 14, 15, 29], ardupilotmega.CopterMode],
  [[10, 11], ardupilotmega.RoverMode],
  [[12], ardupilotmega.SubMode],
  [[5], ardupilotmega.TrackerMode]
]

// PX4 custom_mode: main_mode << 16 | sub_mode << 24
const PX4_MAIN = { 1: 'MANUAL', 2: 'ALTCTL', 3: 'POSCTL', 4: 'AUTO', 5: 'ACRO', 6: 'OFFBOARD', 7: 'STABILIZED', 8: 'RATTITUDE' }
const PX4_AUTO = { 1: 'READY', 2: 'TAKEOFF', 3: 'LOITER', 4: 'MISSION', 5: 'RTL', 6: 'LAND', 8: 'FOLLOW_TARGET', 9: 'PRECLAND', 10: 'VTOL_TAKEOFF' }

function px4ModeName (customMode) {
  const main = (customMode >> 16) & 0xff
  const sub = (customMode >> 24) & 0xff
  if (main === 4 && PX4_AUTO[sub]) return PX4_AUTO[sub]
  return PX4_MAIN[main] || 'Mode ' + customMode
}

class mavManager {
  constructor (version, inudpIP, inudpPort) {
    this.mav = null
    this.mavmsg = null
    this.version = version

    this.eventEmitter = new events.EventEmitter()

    // are we in a system reboot?
    this.isRebooting = false

    // System status
    this.statusNumRxPackets = 0
    this.statusBytesPerSec = { avgBytesSec: 0, bytes: 0, lastTime: Date.now().valueOf() }
    this.statusFWName = ''
    this.statusVehType = ''
    this.fcVersion = ''
    this.timeofLastPacket = 0
    // time of the last heartbeat from each system/component pair, keyed "sysid/compid"
    this.heartbeatTimes = new Map()
    this.statusTextLines = []
    this.statusArmed = 0
    this.statusCustomMode = null
    // SYS_STATUS: { voltage V, current A, remaining % }, null fields when not reported
    this.battery = null
    this.seq = 0
    this.rtcmDropped = 0
    this.rtcmDropWarnTime = 0

    // Track when this manager started for uptime calculation
    this.startTime = Date.now()

    // the vehicle
    this.targetSystem = null
    this.targetComponent = null

    // udp input
    this.udpStream = udp.createSocket('udp4')
    this.inudpPort = inudpPort
    this.inudpIP = inudpIP
    this.RinudpPort = null
    this.RinudpIP = null
    this.inStream = new PassThrough()

    this._bindUdp()

    this.mav = this.inStream.pipe(new MavLinkPacketSplitter()).pipe(new MavLinkPacketParser())

    // what to do when we get a message
    this.mav.on('data', packet => {
      const clazz = REGISTRY[packet.header.msgid]
      if (!clazz) {
        // bad message - can't process here any further
        // console.log("Generic: ", packet)
        this.eventEmitter.emit('gotMessage', packet, null)
        return
      }
      const data = packet.protocol.data(packet.payload, clazz)
      // console.log(packet)

      // recorded before the filter below, which drops other components
      if (packet.header.msgid === minimal.Heartbeat.MSG_ID) {
        this.heartbeatTimes.set(packet.header.sysid + '/' + packet.header.compid, Date.now())
      }

      // set the target system/comp ID if needed
      // ensure it's NOT a GCS, as mavlink-router will sometimes route
      // messages from connected GCS's
      if (this.targetSystem === null && packet.header.msgid === minimal.Heartbeat.MSG_ID && data.type !== 6
        && data.type !== 18 && data.type !== 27) {
        console.log('Vehicle is S/C: ' + packet.header.sysid + '/' + packet.header.compid)
        this.targetSystem = packet.header.sysid
        this.targetComponent = packet.header.compid

        // send off initial messages
        this.sendVersionRequest()

        // Respond to MavLink commands that are targeted to the companion computer
      } else if (data.targetSystem === this.targetSystem &&
        data.targetComponent === minimal.MavComponent.ONBOARD_COMPUTER &&
        packet.header.msgid === common.CommandLong.MSG_ID) {
        console.log('Received CommandLong addressed to onboard computer')

      // Or the attached camera
      } else if (data.targetSystem === this.targetSystem &&
        data.targetComponent === minimal.MavComponent.CAMERA &&
        packet.header.msgid === common.CommandLong.MSG_ID) {
        console.log('Received CommandLong addressed to attached camera')

      } else if (this.targetSystem !== packet.header.sysid || this.targetComponent !== packet.header.compid) {
        // don't use packets from other systems or components in Rpanion-server
        return
      }

      // raise event for external objects
      this.eventEmitter.emit('gotMessage', packet, data)

      this.statusNumRxPackets += 1
      this.timeofLastPacket = (Date.now().valueOf())
      if (packet.header.msgid === minimal.Heartbeat.MSG_ID) {
        // System status
        this.statusFWName = data.autopilot
        this.statusVehType = data.type
        this.statusCustomMode = data.customMode

        // arming status
        if ((data.baseMode & 128) !== 0 && this.statusArmed === 0) {
          console.log('Vehicle ARMED')
          this.statusArmed = 1
          this.eventEmitter.emit('armed')
        } else if ((data.baseMode & 128) === 0 && this.statusArmed === 1) {
          console.log('Vehicle DISARMED')
          this.statusArmed = 0
          this.eventEmitter.emit('disarmed')
        }
      } else if (packet.header.msgid === common.SysStatus.MSG_ID) {
        this.battery = {
          voltage: data.voltageBattery === 0xffff ? null : data.voltageBattery / 1000,
          current: data.currentBattery < 0 ? null : data.currentBattery / 100,
          remaining: data.batteryRemaining < 0 ? null : data.batteryRemaining
        }
      } else if (packet.header.msgid === common.StatusText.MSG_ID) {
        // Remove whitespace
        const t = new Date()
        const hms = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
        this.statusTextLines.push(hms + ' ' + data.text.trim().replace(/[^ -~]+/g, '') + '\n')
        if (this.statusTextLines.length > STATUS_TEXT_LINES) this.statusTextLines.shift()
      } else if (packet.header.msgid === 148) {
        // decode Ardupilot version (AUTOPILOT_VERSION message)
        this.fcVersion = this.decodeFlightSwVersion(data.flightSwVersion)
        console.log(this.fcVersion)
      }
    })
  }

  get statusText () {
    return this.statusTextLines.join('')
  }

  decodeFlightSwVersion (flightSwVersion) {
    // decode 32 bit flight_sw_version mavlink parameter - corresponds to encoding in ardupilot GCS_MAVLINK::send_autopilot_version
    const fwTypeId = (flightSwVersion >> 0) % 256
    const patch = (flightSwVersion >> 8) % 256
    const minor = (flightSwVersion >> 16) % 256
    const major = (flightSwVersion >> 24) % 256
    let fwStr = ''

    switch (fwTypeId) {
      case 0:
        fwStr = 'dev'
        break
      case 64:
        fwStr = 'alpha'
        break
      case 128:
        fwStr = 'beta'
        break
      case 192:
        fwStr = 'rc'
        break
      case 255:
        fwStr = 'official'
        break
      default:
        fwStr = 'Unknown'
        break
    }
    return `${major}.${minor}.${patch}-${fwStr}`
  }

  heartbeatAgeMs (sysid, compid) {
    // ms since the last heartbeat from sysid/compid, null if none was seen
    const last = this.heartbeatTimes.get(sysid + '/' + compid)
    return last === undefined ? null : Date.now() - last
  }

  close () {
    // close cleanly
    if (this.udpStream) {
      this.udpStream.close()
    }
  }

  _bindUdp () {
    this.udpStream.on('message', (msg, rinfo) => {
      // calculate bytes/sec rate (once per 2 sec)
      if ((this.statusBytesPerSec.lastTime + 2000) < Date.now().valueOf()) {
        this.statusBytesPerSec.avgBytesSec = Math.round(1000 * this.statusBytesPerSec.bytes / (Date.now().valueOf() - this.statusBytesPerSec.lastTime))
        this.statusBytesPerSec.bytes = 0
        this.statusBytesPerSec.lastTime = Date.now().valueOf()
      } else {
        this.statusBytesPerSec.bytes += msg.length
      }

      // lock onto server port
      if (this.RinudpPort === null || this.RinudpIP === null) {
        this.RinudpPort = rinfo.port
        this.RinudpIP = rinfo.address
        this.eventEmitter.emit('linkready', true)
      }

      this.inStream.write(msg)
    })

    this.udpStream.bind(this.inudpPort, this.inudpIP)
  }

  restart () {
    // reset remote UDP stream
    this.close()
    this.RinudpPort = null
    this.RinudpIP = null
    this.targetSystem = null
    this.targetComponent = null

    this.udpStream = udp.createSocket('udp4')
    this.statusBytesPerSec = { avgBytesSec: 0, bytes: 0, lastTime: Date.now().valueOf() }

    this._bindUdp()
  }

  sendData (msg, component) {
    // Set the default target component if it wasn't specified
    if (component === null || component === undefined) {
      component = minimal.MavComponent.ONBOARD_COMPUTER
    }

    // msgbuf outgoing data
    if (this.RinudpPort === null || this.RinudpIP === null) {
      return
    }

    // Get the Message ID
    const msgId = msg.constructor.MSG_ID

    let protocol = null
    // Switch to V2 for messages >255
    // Don't use strict equality ("===") because version might be stored as a string
    if (this.version == 2 || (msgId && msgId > 255)) {
      protocol = new MavLinkProtocolV2(this.targetSystem, component)
    } else {
      protocol = new MavLinkProtocolV1(this.targetSystem, component)
    }

    const buffer = protocol.serialize(msg, this.seq++)
    this.seq &= 255

    this.udpStream.send(buffer, this.RinudpPort, this.RinudpIP, function (error) {
      if (error) {
        console.error("MAVLink UDP Send Error:", error)
      } else {
        // console.log(msgbuf)
        // console.log(buf)
      }
    })
  }

  sendHeartbeat (mavType, autopilot, component) {

    // Set defaults if parameters are not provided
    if (mavType === null || mavType === undefined) {
      mavType = minimal.MavType.ONBOARD_CONTROLLER
    }

    if (autopilot === null || autopilot === undefined) {
      autopilot = minimal.MavAutopilot.INVALID
    }

    if (component === null || component === undefined) {
      component = minimal.MavComponent.ONBOARD_COMPUTER
    }

      // create a heartbeat packet
    const heartbeatMessage = new minimal.Heartbeat()

    heartbeatMessage.type = mavType
    heartbeatMessage.autopilot = autopilot
    heartbeatMessage.mavlinkVersion = this.version
    // Set these to zero since we aren't currently using them
    heartbeatMessage.baseMode = 0
    heartbeatMessage.customMode = 0
    heartbeatMessage.systemStatus = 0

    this.sendData(heartbeatMessage, component)
  }

  sendSystemTime () {
    // Send SYSTEM_TIME message for time synchronization with flight controller
    // Following MAVProxy pattern: send Unix time and system uptime
    const systemTimeMessage = new common.SystemTime()
    
    // timeUnixUsec: Unix time in microseconds since UNIX epoch
    systemTimeMessage.timeUnixUsec = BigInt(Math.floor(Date.now() * 1000))
    // timeBootMs: Time since system boot in milliseconds
    systemTimeMessage.timeBootMs = Date.now() - this.startTime

    console.log(`Sending SYSTEM_TIME message: timeUnixUsec=${systemTimeMessage.timeUnixUsec}, timeBootMs=${systemTimeMessage.timeBootMs}`)
    
    this.sendData(systemTimeMessage, minimal.MavComponent.ONBOARD_COMPUTER)
  }

  sendStatusText (severity, text) {
    // STATUSTEXT carries 50 characters; the GCS shows it as a message from the companion computer
    const message = new common.StatusText()
    message.severity = severity
    message.text = String(text).replace(/[^ -~]+/g, '').slice(0, 50)
    this.sendData(message, minimal.MavComponent.ONBOARD_COMPUTER)
  }

  sendOnboardComputerStatus (status) {
    // Send ONBOARD_COMPUTER_STATUS with the companion's CPU, RAM, temperature and disk use.
    // Array slots we have no value for must hold the MAVLink "unused" value, not 0
    const fill = (values, length, unused) => Array.from({ length }, (_, i) => values[i] ?? unused)
    const statusMessage = new common.OnboardComputerStatus()

    statusMessage.timeUsec = BigInt(Math.floor(Date.now() * 1000))
    // uptime is a 32 bit ms counter, so let it wrap after 49.7 days
    statusMessage.uptime = status.uptimeMs % 0x100000000
    statusMessage.type = 0
    statusMessage.cpuCores = fill(status.cpuCores, 8, 255)
    statusMessage.cpuCombined = fill([], 10, 255)
    statusMessage.gpuCores = fill([], 4, 255)
    statusMessage.gpuCombined = fill([], 10, 255)
    statusMessage.temperatureBoard = 127
    statusMessage.temperatureCore = fill(status.cpuTemps, 8, 127)
    statusMessage.fanSpeed = fill([], 4, 32767)
    statusMessage.ramUsage = status.ramUsedMiB
    statusMessage.ramTotal = status.ramTotalMiB
    statusMessage.storageType = fill([], 4, 0xFFFFFFFF)
    statusMessage.storageUsage = fill([status.diskUsedMiB], 4, 0xFFFFFFFF)
    statusMessage.storageTotal = fill([status.diskTotalMiB], 4, 0xFFFFFFFF)
    statusMessage.linkType = fill([], 6, 0xFFFFFFFF)
    statusMessage.linkTxRate = fill([], 6, 0xFFFFFFFF)
    statusMessage.linkRxRate = fill([], 6, 0xFFFFFFFF)
    statusMessage.linkTxMax = fill([], 6, 0xFFFFFFFF)
    statusMessage.linkRxMax = fill([], 6, 0xFFFFFFFF)
    statusMessage.statusFlags = 0

    this.sendData(statusMessage, minimal.MavComponent.ONBOARD_COMPUTER)
  }

  sendCommandAck (commandReceived, commandResult, senderSysId, senderCompId, targetComponent) {
    // Set defaults if parameters are not provided
    if (commandResult === null || commandResult === undefined) {
      commandResult = 0
    }

    if (senderSysId === null || senderSysId === undefined) {
      senderSysId = 255
    }

    if (senderCompId === null || senderCompId === undefined) {
      senderCompId = minimal.MavComponent.MISSION_PLANNER
    }

    // create a CommandAck packet
    const commandAck = new common.CommandAck()
    commandAck.command = commandReceived
    // result = 0 for "accepted and executed"
    commandAck.result = commandResult
    // resultParam2 is for optional additional result information. Not currently used by rpanion.
    commandAck.resultParam2 = 0
    commandAck.targetSystem = senderSysId
    commandAck.targetComponent = targetComponent

    this.sendData(commandAck, senderCompId)
  }

  sendReboot () {
    // create a reboot packet
    const command = new common.PreflightRebootShutdownCommand(this.targetSystem, this.targetComponent)
    command.confirmation = 1
    command.autopilot = 1
    this.isRebooting = true
    this.sendData(command)
  }

  sendVersionRequest () {
    // request ArduPilot version
    const command = new common.RequestMessageCommand(this.targetSystem, this.targetComponent)
    command.messageId = 148 // AUTOPILOT_VERSION message ID
    command.confirmation = 1
    this.sendData(command)
  }

  sendRTCMMessage (gpmessage, seq) {
    // create a rtcm message for the flight controller
    let flags = 0
    if (gpmessage.length > 180) {
      flags = 1
    }
    // add in the sequence number
    flags |= (seq & 0x1F) << 3

    if (gpmessage.length > 4 * 180) {
      // GPS_RTCM_DATA limit: 4 fragments of 180 bytes
      this.rtcmDropped++
      const now = Date.now()
      if (this.rtcmDropWarnTime === 0 || now - this.rtcmDropWarnTime >= 10000) {
        console.log('[NTRIP] RTCM block of ' + gpmessage.length + ' bytes dropped, over 720 bytes (' + this.rtcmDropped + ' dropped in total)')
        this.rtcmDropWarnTime = now
      }
      return false
    }
    // send data in 180 byte parts
    let buf = Buffer.from(gpmessage)
    const msgset = []
    const maxBytes = 180
    while (buf.length > maxBytes) {
      //if (buf.length > maxBytes) {
        // slice
        msgset.push(buf.slice(0, maxBytes))
        buf = buf.slice(maxBytes)
      //} else {
        // need to pad to 180 chars? No, message packing
        // will do this for us
      //  msgset.push(buf)
      //  break
      //}
    }
    msgset.push(buf)

    for (let i = 0, len = msgset.length; i < len; i++) {
      const msg = new common.GpsRtcmData()
      msg.flags = flags | (i << 1)
      msg.len = msgset[i].length
      msg.data = msgset[i]
      this.sendData(msg)
    }
    return true
  }

  flightModeName () {
    const m = this.statusCustomMode
    if (m === null) return ''
    if (this.statusFWName === 12) return px4ModeName(m)
    if (this.statusFWName !== 3) return ''
    const entry = ARDU_MODES.find(([types]) => types.includes(this.statusVehType))
    return (entry && entry[1][m]) || 'Mode ' + m
  }

  autopilotFromID () {
    switch (this.statusFWName) {
      case 0:
        return 'Generic'
      case 3:
        return 'APM'
      case 4:
        return 'OpenPilot'
      case 12:
        return 'PX4'
      default:
        return 'Unknown'
    }
  }

  vehicleFromID () {
    switch (this.statusVehType) {
      case 0:
        return 'Generic'
      case 1:
        return 'Fixed Wing'
      case 2:
        return 'Quadcopter'
      case 4:
        return 'Helicopter'
      case 5:
        return 'Antenna Tracker'
      case 6:
        return 'GCS'
      case 10:
        return 'Ground Rover'
      case 11:
        return 'Boat'
      case 12:
        return 'Submarine'
      case 13:
        return 'Hexacopter'
      case 14:
        return 'Octocopter'
      case 15:
        return 'Tricopter'
      default:
        return 'Unknown'
    }
  }

  conStatusStr () {
    // connection status - connected, not connected, no packets for x sec
    if ((Date.now().valueOf()) - this.timeofLastPacket < 5000) {
      return 'Connected'
    } else if (this.timeofLastPacket > 0) {
      return 'Connection lost for ' + (Date.now().valueOf() - this.timeofLastPacket) / 1000 + ' seconds'
    } else {
      return 'Not connected'
    }
  }

  conStatusInt () {
    // connection status - connected (1), not connected (0), no packets for x sec (-1)
    if ((Date.now().valueOf()) - this.timeofLastPacket < 5000) {
      return 1
    } else if (this.timeofLastPacket > 0) {
      return -1
    } else {
      return 0
    }
  }
}

module.exports = mavManager
