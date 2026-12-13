const assert = require('assert')
const mavManager = require('./mavManager')
const udp = require('dgram')
const { minimal, common, MavLinkProtocolV2 } = require('node-mavlink')
const sinon = require('sinon')

describe('MAVLink Functions', function () {
  it('#startup()', function () {
    const m = new mavManager(1, '127.0.0.1', 15000)

    assert.notEqual(m.mav, null)
    m.close()
  })

  it('#receivepacket()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15000)
    const packets = []

    m.eventEmitter.on('gotMessage', (packet,) => {
      packets.push(packet.buffer)
    })

    m.eventEmitter.on('armed', () => {
      assert.equal(m.statusArmed, 1)
      m.close()
      done()
    })

    assert.equal(m.conStatusStr(), 'Not connected')
    assert.equal(m.conStatusInt(), 0)
    assert.equal(m.statusArmed, 0)

    const hb = new Buffer.from([0xfd, 0x09, 0x00, 0x00, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd])
    m.inStream.write(hb)

    assert.equal(m.conStatusStr(), 'Connected')
    assert.equal(m.conStatusInt(), 1)
    assert.equal(m.autopilotFromID(), 'APM')
    assert.equal(m.vehicleFromID(), 'Antenna Tracker')
    assert.equal(m.statusArmed, 0)
    assert.equal(packets.length, 1)

    // check arming
    const hbb = new Buffer.from([0xfd, 0x09, 0x00, 0x01, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x8d, 0x0d, 0x02, 0x4c, 0x4f])
    m.inStream.write(hbb)
  })

  it('#versionSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 16000)
    const udpStream = udp.createSocket('udp4')

    assert.equal(m.statusBytesPerSec.avgBytesSec, 0)

    m.eventEmitter.on('linkready', () => {
      m.sendVersionRequest()
    })

    udpStream.on('message', (msg) => {
      assert.deepStrictEqual(msg, Buffer.from([0xfd, 0x21, 0x00, 0x00, 0x00, 0x00, 0xBF, 0x4c, 0x00, 0x00, 0x00, 0x00, 0x14, 0x43, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02,
        0x00, 0x00, 0x01, 0xbf, 0x5b]))
      assert.equal(m.statusBytesPerSec.bytes, 2)
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 16000, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#rebootSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15000)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendReboot()
    })

    udpStream.on('message', (msg) => {
      assert.deepStrictEqual(msg, Buffer.from([253, 33, 0, 0, 0, 0, 191, 76, 0, 0, 0, 0, 128, 63, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 246, 0, 0, 0, 1, 187, 227]))
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15000, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })
  
  it('#heartbeatSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15000)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendHeartbeat()
    })

    udpStream.on('message', (msg) => {
      assert.deepStrictEqual(msg, Buffer.from([253, 9, 0, 0, 0, 0, 191, 0, 0, 0, 0, 0, 0, 0, 18, 8, 0, 0, 2, 61, 244 ]))
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15000, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#systemTimeSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15100)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendSystemTime()
    })

    udpStream.on('message', (msg) => {
      // Verify MAVLink message structure
      assert.equal(msg[0], 0xfd) // MAVLink v2 header
      assert.equal(msg[7], 0x02) // Message ID for SYSTEM_TIME (low byte)
      assert.equal(msg[8], 0x00) // Message ID for SYSTEM_TIME (high byte)
      
      // Verify message has reasonable length
      assert.ok(msg.length > 10)
      
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15100, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#receiveStatusText() prefixes each line with the local time', function () {
    const clock = sinon.useFakeTimers({ now: new Date(2026, 10, 27, 9, 5, 7), toFake: ['Date'] })
    const m = new mavManager(2, '127.0.0.1', 15400)
    try {
      // heartbeat from 42/150 selects the vehicle
      m.inStream.write(Buffer.from([0xfd, 0x09, 0x00, 0x00, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd]))
      const protocol = new MavLinkProtocolV2(42, 150)
      const text = (value, seq) => {
        const msg = new common.StatusText()
        msg.severity = 6
        msg.text = value
        msg.id = 0
        msg.chunkSeq = 0
        return protocol.serialize(msg, seq)
      }
      m.inStream.write(text('  EKF3 IMU0 is using GPS  ', 1))
      clock.tick(61000)
      m.inStream.write(text('Arming checks \u00b0passed', 2))
      assert.equal(m.statusText, '09:05:07 EKF3 IMU0 is using GPS\n09:06:08 Arming checks passed\n')
    } finally {
      clock.restore()
      m.close()
    }
  })

  it('#receiveStatusText() keeps the last 50 lines', function () {
    const m = new mavManager(2, '127.0.0.1', 15450)
    try {
      m.inStream.write(Buffer.from([0xfd, 0x09, 0x00, 0x00, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd]))
      const protocol = new MavLinkProtocolV2(42, 150)
      for (let i = 0; i < 60; i++) {
        const msg = new common.StatusText()
        msg.severity = 6
        msg.text = 'line ' + i
        msg.id = 0
        msg.chunkSeq = 0
        m.inStream.write(protocol.serialize(msg, i + 1))
      }
      const lines = m.statusText.trimEnd().split('\n')
      assert.equal(lines.length, 50)
      assert.match(lines[0], / line 10$/)
      assert.match(lines[49], / line 59$/)
    } finally {
      m.close()
    }
  })

  it('#sendRTCMMessage() fragments up to 720 bytes and drops larger blocks', function () {
    const clock = sinon.useFakeTimers({ now: 100000, toFake: ['Date'] })
    const log = sinon.stub(console, 'log')
    const m = new mavManager(2, '127.0.0.1', 15500)
    try {
      const sent = []
      m.sendData = (msg) => sent.push(msg)

      assert.equal(m.sendRTCMMessage(Buffer.alloc(720), 1), true)
      assert.deepEqual(sent.map((msg) => msg.len), [180, 180, 180, 180])
      assert.deepEqual(sent.map((msg) => msg.flags), [9, 11, 13, 15])

      sent.length = 0
      assert.equal(m.sendRTCMMessage(Buffer.alloc(721), 2), false)
      assert.equal(m.sendRTCMMessage(Buffer.alloc(1000), 3), false)
      assert.equal(sent.length, 0)
      const warnings = () => log.args.filter((a) => String(a[0]).includes('RTCM')).length
      assert.equal(warnings(), 1)

      clock.tick(10000)
      m.sendRTCMMessage(Buffer.alloc(800), 4)
      assert.equal(warnings(), 2)
    } finally {
      log.restore()
      clock.restore()
      m.close()
    }
  })

  it('#statusTextSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15300)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendStatusText(4, 'OOM kill: main.py')
    })

    udpStream.on('message', (msg) => {
      assert.equal(msg[0], 0xfd) // MAVLink v2 header
      assert.equal(msg[7], 0xfd) // Message ID for STATUSTEXT
      assert.equal(msg[8], 0x00)
      assert.equal(msg[10], 4) // severity WARNING
      assert.equal(msg.subarray(11, 11 + 17).toString('ascii'), 'OOM kill: main.py')

      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15300, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#onboardComputerStatusSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15200)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendOnboardComputerStatus({ uptimeMs: 4320000000, cpuCores: [37], cpuTemps: [58],
        ramUsedMiB: 512, ramTotalMiB: 4096, diskUsedMiB: 2000, diskTotalMiB: 30000 })
    })

    udpStream.on('message', (msg) => {
      // Verify MAVLink message structure
      assert.equal(msg[0], 0xfd) // MAVLink v2 header
      assert.equal(msg[7], 0x86) // Message ID for ONBOARD_COMPUTER_STATUS (low byte)
      assert.equal(msg[8], 0x01) // Message ID for ONBOARD_COMPUTER_STATUS (high byte)

      // Payload starts at byte 10
      assert.equal(msg.readUInt32LE(18), 4320000000 % 0x100000000) // uptime wraps after 49.7 days
      assert.equal(msg.readUInt32LE(22), 512) // ram_usage
      assert.equal(msg[207], 37) // first CPU core
      assert.equal(msg[208], 255) // unused CPU core

      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15200, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#commandAckSend()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 15000)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      m.sendCommandAck()
    })

    udpStream.on('message', (msg) => {
      assert.deepStrictEqual(msg, Buffer.from([253, 9, 0, 0, 0, 0, 191, 77, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 197, 27]))
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 15000, '127.0.0.1', (error) => {
      if (error) {
        console.error(error)
      }
    })
  })

  it('#perfTest()', function () {
    // how fast can we process packets and send out over udp?
    const m = new mavManager(2, '127.0.0.1', 15000)

    // time how long 255 HB packets takes
    const starttime = Date.now().valueOf()
    for (let i = 0; i < 255; i++) {
      const hb = new Buffer.from([0xfd, 0x09, 0x00, 0x00, i, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd])
      m.inStream.write(hb)
    }
    const delta = Date.now().valueOf() - starttime
    const packetsPerSec = 1000 * (255 / delta)

    console.log('MAVLink performance is ' + parseInt(packetsPerSec) + ' packets/sec')
    m.close()
  })

  it('#decodeFlightSwVersion()', function () {
    const m = new mavManager(2, '127.0.0.1', 17000)

    // Test dev version: 4.5.3-dev (0x04050300)
    assert.equal(m.decodeFlightSwVersion(0x04050300), '4.5.3-dev')
    
    // Test alpha version: 4.5.3-alpha (0x04050340)
    assert.equal(m.decodeFlightSwVersion(0x04050340), '4.5.3-alpha')
    
    // Test beta version: 4.5.3-beta (0x04050380)
    assert.equal(m.decodeFlightSwVersion(0x04050380), '4.5.3-beta')
    
    // Test rc version: 4.5.3-rc (0x040503C0)
    assert.equal(m.decodeFlightSwVersion(0x040503C0), '4.5.3-rc')
    
    // Test official version: 4.5.3-official (0x040503FF)
    assert.equal(m.decodeFlightSwVersion(0x040503FF), '4.5.3-official')
    
    // Test unknown version type (0x04050332)
    assert.equal(m.decodeFlightSwVersion(0x04050332), '4.5.3-Unknown')

    m.close()
  })

  it('#flightModeName() for ArduPilot vehicle types and PX4', function () {
    const m = new mavManager(2, '127.0.0.1', 17150)
    try {
      assert.equal(m.flightModeName(), '')
      m.statusFWName = 3
      m.statusVehType = 2
      m.statusCustomMode = 5
      assert.equal(m.flightModeName(), 'LOITER')
      m.statusVehType = 1
      m.statusCustomMode = 10
      assert.equal(m.flightModeName(), 'AUTO')
      m.statusVehType = 10
      m.statusCustomMode = 4
      assert.equal(m.flightModeName(), 'HOLD')
      m.statusVehType = 2
      m.statusCustomMode = 250
      assert.equal(m.flightModeName(), 'Mode 250')
      m.statusFWName = 12
      m.statusCustomMode = (4 << 16) | (4 << 24)
      assert.equal(m.flightModeName(), 'MISSION')
      m.statusCustomMode = 3 << 16
      assert.equal(m.flightModeName(), 'POSCTL')
      m.statusFWName = 0
      assert.equal(m.flightModeName(), '')
    } finally {
      m.close()
    }
  })

  it('#receiveSysStatus() stores the battery, unreported values as null', function () {
    const m = new mavManager(2, '127.0.0.1', 15401)
    try {
      // heartbeat from 42/150 selects the vehicle
      m.inStream.write(Buffer.from([0xfd, 0x09, 0x00, 0x00, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd]))
      const protocol = new MavLinkProtocolV2(42, 150)
      const sys = (voltage, current, remaining, seq) => {
        const msg = new common.SysStatus()
        msg.voltageBattery = voltage
        msg.currentBattery = current
        msg.batteryRemaining = remaining
        return protocol.serialize(msg, seq)
      }
      m.inStream.write(sys(12420, 321, 76, 1))
      assert.deepStrictEqual(m.battery, { voltage: 12.42, current: 3.21, remaining: 76 })
      m.inStream.write(sys(0xffff, -1, -1, 2))
      assert.deepStrictEqual(m.battery, { voltage: null, current: null, remaining: null })
    } finally {
      m.close()
    }
  })

  it('#autopilotFromID()', function () {
    const m = new mavManager(2, '127.0.0.1', 17100)

    m.statusFWName = 0
    assert.equal(m.autopilotFromID(), 'Generic')
    
    m.statusFWName = 3
    assert.equal(m.autopilotFromID(), 'APM')
    
    m.statusFWName = 4
    assert.equal(m.autopilotFromID(), 'OpenPilot')
    
    m.statusFWName = 12
    assert.equal(m.autopilotFromID(), 'PX4')
    
    m.statusFWName = 99
    assert.equal(m.autopilotFromID(), 'Unknown')

    m.close()
  })

  it('#vehicleFromID()', function () {
    const m = new mavManager(2, '127.0.0.1', 17200)

    m.statusVehType = 0
    assert.equal(m.vehicleFromID(), 'Generic')
    
    m.statusVehType = 1
    assert.equal(m.vehicleFromID(), 'Fixed Wing')
    
    m.statusVehType = 2
    assert.equal(m.vehicleFromID(), 'Quadcopter')
    
    m.statusVehType = 4
    assert.equal(m.vehicleFromID(), 'Helicopter')
    
    m.statusVehType = 5
    assert.equal(m.vehicleFromID(), 'Antenna Tracker')
    
    m.statusVehType = 6
    assert.equal(m.vehicleFromID(), 'GCS')
    
    m.statusVehType = 10
    assert.equal(m.vehicleFromID(), 'Ground Rover')
    
    m.statusVehType = 11
    assert.equal(m.vehicleFromID(), 'Boat')
    
    m.statusVehType = 12
    assert.equal(m.vehicleFromID(), 'Submarine')
    
    m.statusVehType = 13
    assert.equal(m.vehicleFromID(), 'Hexacopter')
    
    m.statusVehType = 14
    assert.equal(m.vehicleFromID(), 'Octocopter')
    
    m.statusVehType = 15
    assert.equal(m.vehicleFromID(), 'Tricopter')
    
    m.statusVehType = 99
    assert.equal(m.vehicleFromID(), 'Unknown')

    m.close()
  })

  it('#conStatusStr()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 17300)

    // Initially not connected
    assert.equal(m.conStatusStr(), 'Not connected')
    assert.equal(m.conStatusInt(), 0)

    // Simulate receiving a packet
    m.eventEmitter.on('linkready', () => {
      const hb = new Buffer.from([0xfd, 0x09, 0x00, 0x00, 0x07, 0x2a, 0x96, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00, 0x05, 0x03, 0x2d, 0x0d, 0x02, 0x7e, 0xfd])
      m.inStream.write(hb)

      // Should be connected now
      setTimeout(() => {
        assert.equal(m.conStatusStr(), 'Connected')
        assert.equal(m.conStatusInt(), 1)

        // Simulate connection loss by setting old timestamp
        m.timeofLastPacket = Date.now().valueOf() - 10000
        assert.ok(m.conStatusStr().includes('Connection lost'))
        assert.equal(m.conStatusInt(), -1)

        m.close()
        done()
      }, 100)
    })

    const udpStream = udp.createSocket('udp4')
    udpStream.send(Buffer.from([0xfd, 0x06]), 17300, '127.0.0.1')
  })

  it('#restart()', function () {
    const m = new mavManager(2, '127.0.0.1', 16500)

    // Set some state
    m.RinudpPort = 12345
    m.RinudpIP = '192.168.1.1'
    m.targetSystem = 1
    m.targetComponent = 1

    // Restart the manager
    m.restart()

    // Target should be reset
    assert.equal(m.targetSystem, null)
    assert.equal(m.targetComponent, null)
    assert.equal(m.RinudpPort, null)
    assert.equal(m.RinudpIP, null)
    assert.equal(m.statusBytesPerSec.avgBytesSec, 0)

    m.close()
  })

  it('#isRebooting()', function () {
    const m = new mavManager(2, '127.0.0.1', 16100)
    
    assert.equal(m.isRebooting, false)
    m.sendReboot()
    assert.equal(m.isRebooting, true)

    m.close()
  })

  it('#sendHeartbeatWithParams()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 16200)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      // Send heartbeat with custom parameters
      m.sendHeartbeat(6, 8, 1) // GCS, Invalid, AUTOPILOT
    })

    udpStream.on('message', (msg) => {
      assert.ok(msg.length > 0)
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 16200, '127.0.0.1')
  })

  it('#sendCommandAckWithParams()', function (done) {
    const m = new mavManager(2, '127.0.0.1', 16300)
    const udpStream = udp.createSocket('udp4')

    m.eventEmitter.on('linkready', () => {
      // Send command ack with custom parameters
      m.sendCommandAck(400, 1, 1, 1, 1)
    })

    udpStream.on('message', (msg) => {
      assert.ok(msg.length > 0)
      m.close()
      udpStream.close()
      done()
    })

    udpStream.send(Buffer.from([0xfd, 0x06]), 16300, '127.0.0.1')
  })

  it('#heartbeatAgeMs()', function () {
    const m = new mavManager(2, '127.0.0.1', 15010)
    const heartbeat = (sysid, compid, type) => {
      const hb = new minimal.Heartbeat()
      hb.type = type
      hb.autopilot = 3
      hb.baseMode = 0
      hb.customMode = 0
      hb.systemStatus = 4
      hb.mavlinkVersion = 3
      m.inStream.write(new MavLinkProtocolV2(sysid, compid).serialize(hb, 0))
    }

    assert.strictEqual(m.heartbeatAgeMs(1, 192), null)

    // vehicle first, then an onboard computer: only the vehicle counts as a packet
    heartbeat(1, 1, minimal.MavType.QUADROTOR)
    heartbeat(1, 192, minimal.MavType.ONBOARD_CONTROLLER)

    assert.strictEqual(m.statusNumRxPackets, 1)
    assert.ok(m.heartbeatAgeMs(1, 192) >= 0 && m.heartbeatAgeMs(1, 192) < 1000)
    assert.ok(m.heartbeatAgeMs(1, 1) >= 0)
    assert.strictEqual(m.heartbeatAgeMs(1, 193), null)
    m.close()
  })
})
