const assert = require('assert')
const fs = require('fs')
const sinon = require('sinon')
const si = require('systeminformation')
const settings = require('settings-store')
const FCManagerClass = require('./flightController')
const { act } = require('react')
const logpaths = require('./paths.js')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const serialDetection = require('./serialDetection.js')

describe('Flight Controller Functions', function () {
  it('#fcinit()', function () {
    settings.clear()
    const FC = new FCManagerClass(settings)

    // check initial status
    assert.equal(FC.getSystemStatus().conStatus, 'Not connected')
    assert.equal(FC.getSystemStatus().telemetryActive, false)
    FC.active = true
    assert.equal(FC.getSystemStatus().telemetryActive, true)
    FC.active = false
    assert.equal(FC.previousConnection, false)
  })

  it('#fcGetSerialDevices()', async function () {
    settings.clear()
    const FC = new FCManagerClass(settings)

    await FC.getDeviceSettings((err, devices, bauds, seldevice, selbaud, mavers, selmav,
    active, enableHeartbeat, enableTCP, enableUDPB, UDPBPort, enableTimesync, enableComputerStatus,
    udpInputPort, selInputType, inputTypes) => {
      assert.equal(err, null)
      assert.equal(devices.length, 0)
      assert.equal(bauds.length, 12)
      assert.equal(seldevice.length, 0)
      assert.equal(selbaud, 57600)
      assert.equal(mavers.length, 2)
      assert.equal(selmav, 2)
      assert.equal(active, false)
      assert.equal(enableHeartbeat, false)
      assert.equal(enableTCP, false)
      assert.equal(enableUDPB, true)
      assert.equal(UDPBPort, 14550)
      assert.equal(enableTimesync, false)
      assert.equal(enableComputerStatus, false)
      assert.equal(udpInputPort, 9000)
      assert.equal(selInputType, 'UART')
      assert.equal(inputTypes.length, 2)
    })
  })

  it('#fcUDPadderemove()', function () {
    settings.clear()
    const FC = new FCManagerClass(settings)

    // check initial status
    assert.equal(FC.getUDPOutputs().length, 0)

    // add udp
    FC.addUDPOutput('127.0.0.1', 15000)
    assert.equal(FC.getUDPOutputs().length, 1)

    // duplicate add
    FC.addUDPOutput('127.0.0.1', 15000)
    assert.equal(FC.getUDPOutputs().length, 1)

    // another add
    FC.addUDPOutput('127.0.0.1', 15001)
    assert.equal(FC.getUDPOutputs().length, 2)

    // remove
    FC.removeUDPOutput('127.0.0.1', 15001)
    assert.equal(FC.getUDPOutputs().length, 1)

    // remove non-valid
    FC.removeUDPOutput('127.0.0.1', 15003)
    assert.equal(FC.getUDPOutputs().length, 1)
  })

  it('#fcStartStop()', function (done) {
    settings.clear()
    const FC = new FCManagerClass(settings)
    FC.serialDevices.push({ value: '/dev/ttyS0', label: '/dev/ttyS0', path: '/dev/ttyS0', pnpId: '456' })

    FC.startStopTelemetry('/dev/ttyS0', 115200, 2, false, true, false, 0, false, false,
      'UART', 9000, (err, isSuccess) => {
      assert.equal(err, null)
      assert.equal(isSuccess, true)

      FC.startStopTelemetry('/dev/ttyS0', 115200, 2 , false, true, false, 0, false, false,
        'UART', 9000, (err, isSuccess) => {
        assert.equal(err, null)
        assert.equal(isSuccess, false)
        done()
      })
    })
  })

  it('#fcSendComputerStatus()', async function () {
    const MiB = 1024 * 1024
    sinon.stub(si, 'currentLoad').resolves({ cpus: [{ load: 12.4 }, { load: 80.6 }] })
    sinon.stub(si, 'mem').resolves({ active: 512 * MiB, total: 4096 * MiB })
    sinon.stub(si, 'cpuTemperature').resolves({ main: 55, cores: [] })
    sinon.stub(fs.promises, 'statfs').resolves({ blocks: 1000, bfree: 250, bsize: MiB })
    let sent = null
    const FC = { m: { sendOnboardComputerStatus: (status) => { sent = status } } }

    await FCManagerClass.prototype.sendComputerStatus.call(FC)
    sinon.restore()

    assert.deepEqual(sent.cpuCores, [12, 81])
    assert.deepEqual(sent.cpuTemps, [55])
    assert.equal(sent.ramUsedMiB, 512)
    assert.equal(sent.ramTotalMiB, 4096)
    assert.equal(sent.diskUsedMiB, 750)
    assert.equal(sent.diskTotalMiB, 1000)
    assert.equal(FC.readingComputerStatus, false)
  })

  it('#fcSendComputerStatusMissingSensors()', async function () {
    sinon.stub(si, 'currentLoad').resolves({ cpus: [{ load: 5 }] })
    sinon.stub(si, 'mem').resolves({ active: 0, total: 0 })
    sinon.stub(si, 'cpuTemperature').resolves({ main: null, cores: [] })
    sinon.stub(fs.promises, 'statfs').rejects(new Error('no disk'))
    let sent = null
    const FC = { m: { sendOnboardComputerStatus: (status) => { sent = status } } }

    await FCManagerClass.prototype.sendComputerStatus.call(FC)
    sinon.restore()

    // still sends, with no temperature and no disk
    assert.deepEqual(sent.cpuTemps, [])
    assert.equal(sent.diskUsedMiB, undefined)
    assert.equal(sent.diskTotalMiB, undefined)
  })

  describe('DataFlash logger process tracking', function () {
    let fakePython

    before(function () {
      try {
        settings.init({ appName: 'rpanion-server', publisherName: 'Rpanion', reverseDNS: 'com.rpanion.rpanion-server' })
      } catch (_) {}
      fakePython = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dflogger-')), 'python')
      fs.writeFileSync(fakePython, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 })
    })

    afterEach(function () {
      sinon.restore()
    })

    function newFC (tlog, bin) {
      sinon.stub(logpaths, 'getPythonPath').returns(fakePython)
      settings.clear()
      const FC = new FCManagerClass(settings)
      FC.logTlog = tlog
      FC.logBin = bin
      return FC
    }

    it('starts a new logger only after the previous one exits and keeps its reference', function (done) {
      const FC = newFC(true, true)

      FC.startDFLogger()
      const first = FC.dflogger
      FC.stopDFLogger()
      FC.startDFLogger()
      assert.strictEqual(FC.dflogger, null)

      first.on('close', () => {
        setImmediate(() => {
          const second = FC.dflogger
          assert.ok(second)
          assert.notStrictEqual(second, first)
          second.on('close', () => done())
          FC.stopDFLogger()
        })
      })
    })

    it('passes only the tlog directory when bin logging is disabled', function (done) {
      const FC = newFC(true, false)
      FC.startDFLogger()
      const args = FC.dflogger.spawnargs
      assert.strictEqual(args[args.indexOf('--tlogdir') + 1], logpaths.tlogDir)
      assert.ok(!args.includes('--bindir'))
      FC.dflogger.on('close', () => done())
      FC.stopDFLogger()
    })

    it('passes only the bin directory when tlog logging is disabled', function (done) {
      const FC = newFC(false, true)
      FC.startDFLogger()
      const args = FC.dflogger.spawnargs
      assert.strictEqual(args[args.indexOf('--bindir') + 1], logpaths.binDir)
      assert.ok(!args.includes('--tlogdir'))
      FC.dflogger.on('close', () => done())
      FC.stopDFLogger()
    })

    it('does not start a logger with both log types disabled', function () {
      const FC = newFC(false, false)
      FC.startDFLogger()
      assert.strictEqual(FC.dflogger, null)
    })

    it('restarts the logger with the new log types after the old one exits', function (done) {
      const FC = newFC(true, true)
      FC.active = true
      FC.startDFLogger()
      const first = FC.dflogger
      FC.setLogging({ bin: false })
      assert.strictEqual(FC.dflogger, null)
      assert.strictEqual(FC.dfloggerExiting, first)
      // Toggling again while the old process exits does not start a second one
      FC.setLogging({ bin: true })
      FC.setLogging({ bin: false })
      assert.strictEqual(FC.dflogger, null)

      first.on('close', () => {
        setImmediate(() => {
          assert.ok(first.signalCode !== null || first.exitCode !== null)
          const second = FC.dflogger
          assert.ok(second)
          assert.notStrictEqual(second, first)
          assert.ok(second.spawnargs.includes('--tlogdir'))
          assert.ok(!second.spawnargs.includes('--bindir'))
          assert.strictEqual(FC.dfloggerExiting, null)
          second.on('close', () => done())
          FC.stopDFLogger()
        })
      })
    })

    it('does not restart when the log types are unchanged', function (done) {
      const FC = newFC(true, false)
      FC.active = true
      FC.startDFLogger()
      const first = FC.dflogger
      FC.setLogging({ tlog: true })
      assert.strictEqual(FC.dflogger, first)
      assert.ok(first.killed === false)
      first.on('close', () => done())
      FC.stopDFLogger()
    })

    it('does not start a deferred logger when logging is disabled before the old one exits', function (done) {
      const FC = newFC(true, true)
      FC.active = true
      FC.startDFLogger()
      const first = FC.dflogger
      FC.setLogging({ tlog: false })
      FC.setLogging({ bin: false })
      first.on('close', () => {
        setImmediate(() => {
          assert.strictEqual(FC.dflogger, null)
          done()
        })
      })
    })
  })

  describe('DataFlash logger active files', function () {
    afterEach(function () {
      sinon.restore()
    })

    it('tracks TLOG/BIN lines from stdout and clears them on exit', function (done) {
      const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dflogger-')), 'python')
      fs.writeFileSync(script, '#!/bin/sh\nprintf "TLOG: /x/a.tlog\\nBIN: /x/a.bin\\nTLOG: /x/b.tlog\\n"\nsleep 0.3\n', { mode: 0o755 })
      sinon.stub(logpaths, 'getPythonPath').returns(script)
      settings.clear()
      const FC = new FCManagerClass(settings)
      FC.logTlog = FC.logBin = true
      FC.startDFLogger()
      const proc = FC.dflogger
      setTimeout(() => {
        assert.deepEqual(FC.activeLogs, { tlog: '/x/b.tlog', bin: '/x/a.bin' })
      }, 150)
      proc.on('close', () => {
        setImmediate(() => {
          assert.deepEqual(FC.activeLogs, { tlog: null, bin: null })
          done()
        })
      })
    })
  })

  describe('DataFlash logger log events', function () {
    afterEach(function () {
      sinon.restore()
    })

    it('emits logschanged for each new TLOG and BIN file', function (done) {
      const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dflogger-')), 'python')
      fs.writeFileSync(script, '#!/bin/sh\nprintf "TLOG: /x/a.tlog\\nBIN: /x/a.bin\\nnoise\\n"\nsleep 0.3\n', { mode: 0o755 })
      sinon.stub(logpaths, 'getPythonPath').returns(script)
      settings.clear()
      const FC = new FCManagerClass(settings)
      const types = []
      FC.eventEmitter.on('logschanged', (type) => types.push(type))
      FC.logTlog = FC.logBin = true
      FC.startDFLogger()
      FC.dflogger.on('close', () => {
        setImmediate(() => {
          assert.deepEqual(types, ['telemetry', 'bin'])
          done()
        })
      })
    })
  })

  describe('DataFlash logger lifecycle', function () {
    before(function () {
      try {
        settings.init({ appName: 'rpanion-server', publisherName: 'Rpanion', reverseDNS: 'com.rpanion.rpanion-server' })
      } catch (_) {}
    })

    afterEach(function () {
      sinon.restore()
    })

    function fakeLogger () {
      const logger = new EventEmitter()
      logger.kill = sinon.spy()
      return logger
    }

    it('keeps the logger running when the link is closed for a reconnect', function (done) {
      settings.clear()
      const FC = new FCManagerClass(settings)
      const logger = fakeLogger()
      FC.dflogger = logger
      FC.closeLink(() => {
        assert.strictEqual(FC.dflogger, logger)
        assert.ok(logger.kill.notCalled)
        done()
      })
    })

    it('starts and stops the logger when logging is toggled with telemetry active', function () {
      settings.clear()
      const FC = new FCManagerClass(settings)
      FC.active = true
      const start = sinon.stub(FC, 'startDFLogger')
      const stop = sinon.stub(FC, 'stopDFLogger')
      FC.setLogging(true)
      assert.ok(start.calledOnce)
      assert.strictEqual(settings.value('flightcontroller.logTlog'), true)
      assert.strictEqual(settings.value('flightcontroller.logBin'), true)
      FC.setLogging(false)
      assert.ok(stop.calledOnce)
      assert.strictEqual(settings.value('flightcontroller.logTlog'), false)
      assert.strictEqual(settings.value('flightcontroller.logBin'), false)
    })

    it('only saves the logging setting when telemetry is stopped', function () {
      settings.clear()
      const FC = new FCManagerClass(settings)
      const start = sinon.stub(FC, 'startDFLogger')
      FC.setLogging(true)
      assert.ok(start.notCalled)
      assert.deepStrictEqual(FC.getLoggingStatus(), {
        tlog: { enabled: true, recording: false },
        bin: { enabled: true, recording: false },
        doLogging: true,
        recording: false
      })
    })

    it('sets each log type separately and reports its status', function () {
      settings.clear()
      const FC = new FCManagerClass(settings)
      FC.setLogging({ tlog: true })
      assert.strictEqual(FC.logTlog, true)
      assert.strictEqual(FC.logBin, false)
      FC.activeLogs = { tlog: '/x/a.tlog', bin: null }
      assert.deepStrictEqual(FC.getLoggingStatus(), {
        tlog: { enabled: true, recording: true },
        bin: { enabled: false, recording: false },
        doLogging: true,
        recording: true
      })
      FC.setLogging({ bin: true, tlog: false })
      assert.strictEqual(settings.value('flightcontroller.logTlog'), false)
      assert.strictEqual(settings.value('flightcontroller.logBin'), true)
    })

    it('migrates the former single logging setting to both log types', function () {
      settings.clear()
      settings.setValue('flightcontroller.doLogging', true)
      const FC = new FCManagerClass(settings)
      assert.strictEqual(FC.logTlog, true)
      assert.strictEqual(FC.logBin, true)
      FC.setLogging({ bin: false })
      assert.strictEqual(settings.value('flightcontroller.doLogging'), undefined)
      const FC2 = new FCManagerClass(settings)
      assert.strictEqual(FC2.logTlog, true)
      assert.strictEqual(FC2.logBin, false)
    })

    it('prefers saved per-type settings over the former setting', function () {
      settings.clear()
      settings.setValue('flightcontroller.logTlog', false)
      settings.setValue('flightcontroller.logBin', true)
      settings.setValue('flightcontroller.doLogging', false)
      const FC = new FCManagerClass(settings)
      assert.strictEqual(FC.logBin, true)
      assert.strictEqual(FC.logTlog, false)
    })

    it('stops the logger when telemetry is stopped', function (done) {
      settings.clear()
      const FC = new FCManagerClass(settings)
      const logger = fakeLogger()
      FC.dflogger = logger
      FC.active = true
      FC.m = { close: () => {} }
      sinon.stub(FC, 'saveSerialSettings')
      FC.startStopTelemetry(null, 57600, 2, false, false, true, 14550, false, false, 'UART', 9000, (err) => {
        assert.strictEqual(err, null)
        assert.ok(logger.kill.calledOnce)
        assert.strictEqual(FC.dflogger, null)
        done()
      })
    })
  })

  describe('UDP output descriptions', function () {
    function fakeSettings (initial = {}) {
      const store = new Map(Object.entries(initial))
      return {
        store,
        value: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
        setValue: (key, value) => { store.set(key, value) },
        delete: (key) => { store.delete(key) }
      }
    }

    it('stores and returns a description, trimmed and limited to 64 characters', function () {
      const FC = new FCManagerClass(fakeSettings())
      FC.addUDPOutput('10.0.0.2', 15000, '  laptop  ')
      FC.addUDPOutput('10.0.0.3', 15000, 'x'.repeat(100))
      FC.addUDPOutput('10.0.0.4', 15000)
      const outputs = FC.getUDPOutputs()
      assert.deepStrictEqual(outputs[0], { IPPort: '10.0.0.2:15000', desc: 'laptop' })
      assert.strictEqual(outputs[1].desc.length, 64)
      assert.deepStrictEqual(outputs[2], { IPPort: '10.0.0.4:15000', desc: '' })
      assert.strictEqual(FC.UDPoutputs[2].desc, undefined)
    })

    it('ignores a description that is not a string', function () {
      const FC = new FCManagerClass(fakeSettings())
      FC.addUDPOutput('10.0.0.2', 15000, { a: 1 })
      assert.strictEqual(FC.getUDPOutputs()[0].desc, '')
    })

    it('loads old saved entries without a description', function () {
      const FC = new FCManagerClass(fakeSettings({ 'flightcontroller.outputs': [{ IP: '10.0.0.2', port: 15000 }] }))
      assert.deepStrictEqual(FC.getUDPOutputs(), [{ IPPort: '10.0.0.2:15000', desc: '' }])
      FC.addUDPOutput('10.0.0.3', 15001, 'tag')
      FC.removeUDPOutput('10.0.0.2', 15000)
      assert.deepStrictEqual(FC.getUDPOutputs(), [{ IPPort: '10.0.0.3:15001', desc: 'tag' }])
    })

    it('saves the description in the settings', function () {
      const fake = fakeSettings()
      const FC = new FCManagerClass(fake)
      FC.addUDPOutput('10.0.0.2', 15000, 'laptop')
      assert.deepStrictEqual(fake.store.get('flightcontroller.outputs'), [{ IP: '10.0.0.2', port: 15000, desc: 'laptop' }])
    })

    it('drops saved fixed outputs at start and saves the remaining ones', function () {
      const fake = fakeSettings({
        'flightcontroller.outputs': [
          { IP: '127.0.0.1', port: 14542, desc: 'old' },
          { IP: '10.0.0.2', port: 15000 },
          { IP: '127.0.0.1', port: 14540 }
        ]
      })
      const FC = new FCManagerClass(fake)
      assert.deepStrictEqual(FC.getUDPOutputs(), [{ IPPort: '10.0.0.2:15000', desc: '' }])
      assert.deepStrictEqual(fake.store.get('flightcontroller.outputs'), [{ IP: '10.0.0.2', port: 15000 }])
    })

    it('does not save the outputs at start when none is dropped', function () {
      const fake = fakeSettings({ 'flightcontroller.outputs': [{ IP: '10.0.0.2', port: 15000 }] })
      let saved = 0
      fake.setValue = () => { saved++ }
      const FC = new FCManagerClass(fake)
      assert.strictEqual(FC.getUDPOutputs().length, 1)
      assert.strictEqual(saved, 0)
    })

    it('setWfbEnabled restarts the router only when the value changes and the link is active', function () {
      const FC = new FCManagerClass(fakeSettings())
      const calls = []
      FC.closeLink = (cb) => { calls.push('close'); cb() }
      FC.startLink = (cb) => { calls.push('start'); cb(null, true) }
      FC.setWfbEnabled(true)
      assert.deepStrictEqual(calls, [])
      assert.strictEqual(FC.enableWfb, true)
      FC.m = {}
      FC.setWfbEnabled(true)
      assert.deepStrictEqual(calls, [])
      FC.setWfbEnabled(false)
      assert.deepStrictEqual(calls, ['close', 'start'])
      assert.strictEqual(FC.enableWfb, false)
    })

    it('treats 127.0.0.1:14541, 14543 and 5602 as fixed outputs', function () {
      const FC = new FCManagerClass(fakeSettings())
      assert.strictEqual(FC.isFixedOutput('127.0.0.1', 14541), true)
      assert.strictEqual(FC.isFixedOutput('127.0.0.1', 14543), true)
      assert.strictEqual(FC.isFixedOutput('127.0.0.1', 5602), true)
      assert.strictEqual(FC.isFixedOutput('127.0.0.1', 14544), false)
    })

    it('does not add or remove the fixed 14540 and 14542 outputs', function () {
      const FC = new FCManagerClass(fakeSettings())
      FC.addUDPOutput('127.0.0.1', 14540, 'a')
      FC.addUDPOutput('127.0.0.1', 14542, 'b')
      assert.strictEqual(FC.getUDPOutputs().length, 0)
      FC.UDPoutputs.push({ IP: '127.0.0.1', port: 14542 })
      FC.removeUDPOutput('127.0.0.1', 14542)
      assert.strictEqual(FC.getUDPOutputs().length, 1)
    })
  })

  describe('drone facade', function () {
    function fakeSettings (initial = {}) {
      const store = new Map(Object.entries(initial))
      return {
        store,
        value: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
        setValue: (key, value) => { store.set(key, value) },
        delete: (key) => { store.delete(key) }
      }
    }

    function fakeMav (ages) {
      return {
        heartbeatAgeMs: (sys, comp) => (sys + '/' + comp in ages ? ages[sys + '/' + comp] : null),
        statusNumRxPackets: 0,
        statusBytesPerSec: { avgBytesSec: 0 },
        autopilotFromID: () => '',
        vehicleFromID: () => '',
        conStatusStr: () => 'Connected',
        flightModeName: () => '',
        battery: null,
        statusText: '',
        fcVersion: ''
      }
    }

    it('deletes the settings of removed options at start', function () {
      const fake = fakeSettings({
        'flightcontroller.enableDSRequest': true,
        'flightcontroller.enableMavros': true,
        'flightcontroller.enableTCP': true
      })
      const FC = new FCManagerClass(fake)
      assert.strictEqual(fake.store.has('flightcontroller.enableDSRequest'), false)
      assert.strictEqual(fake.store.has('flightcontroller.enableMavros'), false)
      assert.strictEqual(fake.store.get('flightcontroller.enableTCP'), true)
      assert.strictEqual(FC.enableTCP, true)
    })

    it('does not save the removed settings when telemetry is saved', function () {
      const fake = fakeSettings()
      const FC = new FCManagerClass(fake)
      FC.saveSerialSettings()
      assert.strictEqual(fake.store.has('flightcontroller.enableDSRequest'), false)
      assert.strictEqual(fake.store.has('flightcontroller.enableMavros'), false)
    })

    it('is not connected without a link', function () {
      const FC = new FCManagerClass(fakeSettings())
      assert.strictEqual(FC.getSystemStatus().facadeConnected, false)
    })

    it('reports connected only for recent 1/192 heartbeats', function () {
      const FC = new FCManagerClass(fakeSettings())
      const ages = {}
      FC.m = fakeMav(ages)
      assert.strictEqual(FC.getSystemStatus().facadeConnected, false)
      ages['1/192'] = 900
      assert.strictEqual(FC.getSystemStatus().facadeConnected, true)
      ages['1/192'] = 5000
      assert.strictEqual(FC.getSystemStatus().facadeConnected, false)
      delete ages['1/192']
      ages['1/1'] = 100
      assert.strictEqual(FC.getSystemStatus().facadeConnected, false)
    })

    it('writes the facade endpoint into the router configuration', function (done) {
      const FC = new FCManagerClass(fakeSettings())
      FC.serialDevices.push({ value: '/dev/ttyS0', label: '/dev/ttyS0', path: '/dev/ttyS0', pnpId: '456' })
      // no real router or MAVLink input socket: /bin/true exits at once
      FC.validMavlinkRouter = () => { FC.mavlinkRouterPath = '/bin/true'; return true }
      FC.m = { close: () => {}, eventEmitter: new (require('events').EventEmitter)() }

      FC.startStopTelemetry('/dev/ttyS0', 115200, 2, false, false, true, 14550, false, false,
        'UART', 9000, (err, isSuccess) => {
        assert.equal(err, null)
        assert.equal(isSuccess, true)

        const conf = fs.readFileSync(path.join(os.tmpdir(), 'rpanion-router-' + process.getuid(), 'mavlink-router.conf'), 'utf8')
        assert.ok(conf.includes('[UdpEndpoint facade]\nMode = Server\nAddress = 127.0.0.1\nPort = 14542'))

        FC.startStopTelemetry('/dev/ttyS0', 115200, 2, false, false, true, 14550, false, false,
          'UART', 9000, (err, isSuccess) => {
          assert.equal(err, null)
          assert.equal(isSuccess, false)
          done()
        })
      })
    })

    it('rejects UDP input ports 14540 to 14542', function () {
      for (const port of [14540, 14541, 14542, '14541']) {
        const FC = new FCManagerClass(fakeSettings())
        let result = null
        FC.startStopTelemetry(null, 57600, 2, false, false, true, 14550, false, false, 'UDP', port, (err, ok) => { result = { err, ok } })
        assert.ok(result.err instanceof Error, 'port ' + port)
        assert.match(result.err.message, /14540-14543/)
        assert.strictEqual(result.ok, false)
        assert.strictEqual(FC.activeDevice, null)
      }
    })

    it('rejects a UDP server port on 14540 to 14542 when the server is enabled', function () {
      for (const port of [14540, 14541, 14542, '14541']) {
        const FC = new FCManagerClass(fakeSettings())
        let result = null
        FC.startStopTelemetry(null, 57600, 2, false, false, true, port, false, false, 'UDP', 9000, (err, ok) => { result = { err, ok } })
        assert.ok(result.err instanceof Error, 'port ' + port)
        assert.match(result.err.message, /UDP server ports 14540-14543/)
        assert.strictEqual(result.ok, false)
        assert.strictEqual(FC.activeDevice, null)
        assert.strictEqual(FC.UDPBPort, 14550)
      }
    })

    it('reports a saved reserved UDP input port as a link error on autostart', function (done) {
      const FC = new FCManagerClass(fakeSettings({
        'flightcontroller.active': true,
        'flightcontroller.activeDevice': { serial: null, baud: null, inputType: 'UDP', mavversion: 2, udpInputPort: 14541 }
      }))
      FC.validMavlinkRouter = () => { FC.mavlinkRouterPath = '/bin/true'; return true }
      FC.startLink((err, ok) => {
        assert.match(err, /14540-14543/)
        assert.strictEqual(ok, false)
        done()
      })
    })

    it('accepts UDP input ports next to the reserved range', function (done) {
      const FC = new FCManagerClass(fakeSettings())
      FC.validMavlinkRouter = () => { FC.mavlinkRouterPath = '/bin/true'; return true }
      FC.m = { close: () => {}, eventEmitter: new (require('events').EventEmitter)() }
      FC.startStopTelemetry(null, 57600, 2, false, false, true, 14550, false, false, 'UDP', 14544, (err, ok) => {
        assert.equal(err, null)
        assert.strictEqual(ok, true)
        FC.startStopTelemetry(null, 57600, 2, false, false, true, 14550, false, false, 'UDP', 14544, (err, ok) => {
          assert.equal(err, null)
          assert.strictEqual(ok, false)
          done()
        })
      })
    })

    it('writes the router configuration file readable by the owner only', function () {
      const FC = new FCManagerClass(fakeSettings())
      const confPath = FC.writeRouterConfig('[General]\nTcpServerPort = 0\n')
      assert.strictEqual(fs.readFileSync(confPath, 'utf8'), '[General]\nTcpServerPort = 0\n')
      assert.strictEqual(fs.statSync(confPath).mode & 0o777, 0o600)
      assert.strictEqual(fs.statSync(path.dirname(confPath)).mode & 0o777, 0o700)
    })
  })

  describe('settings retention', function () {
    const BYID = 'usb-ArduPilot_TestFC_0001-if00'
    const BYID_PATH = '/dev/serial/by-id/' + BYID
    const SAVED = { serial: BYID, baud: 115200, inputType: 'UART', mavversion: 1, udpInputPort: 9000 }
    let realExists
    let present
    let clock

    function fakeSettings (initial = {}) {
      const store = new Map(Object.entries(initial))
      return {
        store,
        value: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
        setValue: (key, value) => { store.set(key, value) },
        delete: (key) => { store.delete(key) }
      }
    }

    function fakeMav () {
      return {
        status: 1,
        eventEmitter: new EventEmitter(),
        conStatusInt () { return this.status },
        close () {},
        restart () {}
      }
    }

    // mavlink-router replaced by /bin/true, MAVLink manager by fakeMav(); counts startLink calls
    function stubLink (FC) {
      FC.validMavlinkRouter = () => { FC.mavlinkRouterPath = '/bin/true'; return true }
      const startLink = FC.startLink.bind(FC)
      FC.starts = 0
      FC.startLink = (cb) => {
        FC.starts++
        if (FC.m === null) FC.m = fakeMav()
        return startLink(cb)
      }
    }

    function routerConf () {
      return fs.readFileSync(path.join(os.tmpdir(), 'rpanion-router-' + process.getuid(), 'mavlink-router.conf'), 'utf8')
    }

    const flush = () => new Promise((resolve) => setImmediate(resolve))

    function getSettings (FC) {
      return new Promise((resolve) => {
        FC.getDeviceSettings((err, devices, bauds, seldevice, selbaud, mavers, selmav, active) => {
          resolve({ err, devices, seldevice, selbaud, selmav, active })
        })
      })
    }

    function start (FC, device) {
      return new Promise((resolve) => {
        FC.startStopTelemetry(device, 115200, 1, false, false, true, 14550, false, false, 'UART', 9000,
          (err, ok) => resolve({ err, ok }))
      })
    }

    beforeEach(function () {
      present = false
      realExists = fs.existsSync
      sinon.stub(fs, 'existsSync').callsFake((p) => {
        if (p === BYID_PATH) return present
        if (p === '/dev/serial/by-id') return true
        return realExists(p)
      })
      sinon.stub(serialDetection, 'detectSerialDevices').callsFake(async () => (
        present ? [{ value: BYID, label: 'TestFC (/dev/ttyACM1)', path: '/dev/ttyACM1' }] : []))
      clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    })

    afterEach(function () {
      clock.restore()
      sinon.restore()
    })

    it('keeps the device, baud and MAVLink version after Stop Telemetry', async function () {
      present = true
      const fake = fakeSettings()
      const FC = new FCManagerClass(fake)
      stubLink(FC)
      FC.serialDevices = [{ value: BYID, label: 'TestFC (/dev/ttyACM1)', path: '/dev/ttyACM1' }]

      assert.strictEqual((await start(FC, BYID)).ok, true)
      const stopped = await start(FC, BYID)
      assert.strictEqual(stopped.err, null)
      assert.strictEqual(stopped.ok, false)

      assert.deepStrictEqual(fake.store.get('flightcontroller.activeDevice'), SAVED)
      assert.strictEqual(fake.store.get('flightcontroller.active'), false)
      const shown = await getSettings(FC)
      assert.strictEqual(shown.active, false)
      assert.strictEqual(shown.seldevice, BYID)
      assert.strictEqual(shown.selbaud, 115200)
      assert.strictEqual(shown.selmav, 1)
    })

    it('shows the saved device when it is not connected', async function () {
      const FC = new FCManagerClass(fakeSettings({ 'flightcontroller.activeDevice': SAVED }))
      const shown = await getSettings(FC)
      assert.strictEqual(shown.seldevice, BYID)
      assert.strictEqual(shown.selbaud, 115200)
      assert.strictEqual(shown.selmav, 1)
      const entry = shown.devices.find((d) => d.value === BYID)
      assert.ok(entry)
      assert.match(entry.label, /not connected/)
      assert.strictEqual(FC.serialDevices.length, 0)
    })

    it('keeps the saved device when Start Telemetry fails', async function () {
      const fake = fakeSettings({ 'flightcontroller.activeDevice': SAVED })
      const FC = new FCManagerClass(fake)
      stubLink(FC)
      const result = await start(FC, BYID)
      assert.ok(result.err instanceof Error)
      assert.match(result.err.message, /not connected/)
      assert.strictEqual(result.ok, false)
      assert.deepStrictEqual(FC.activeDevice, SAVED)
      assert.deepStrictEqual(fake.store.get('flightcontroller.activeDevice'), SAVED)
      assert.strictEqual((await getSettings(FC)).seldevice, BYID)
    })

    it('starts with a by-id device that appeared after the last port scan', async function () {
      const FC = new FCManagerClass(fakeSettings({ 'flightcontroller.activeDevice': SAVED }))
      stubLink(FC)
      present = true
      const result = await start(FC, BYID)
      assert.strictEqual(result.err, null)
      assert.strictEqual(result.ok, true)
      assert.ok(routerConf().includes('Device = ' + BYID_PATH + '\n'))
      await start(FC, BYID)
    })

    it('waits for a saved device missing at server start and connects when it appears', async function () {
      const fake = fakeSettings({ 'flightcontroller.active': true, 'flightcontroller.activeDevice': SAVED })
      const FC = new FCManagerClass(fake)
      stubLink(FC)
      await flush()

      assert.deepStrictEqual(FC.activeDevice, SAVED)
      assert.strictEqual(FC.getSystemStatus().telemetryActive, true)
      assert.strictEqual((await getSettings(FC)).seldevice, BYID)
      clock.tick(3000)
      assert.strictEqual(FC.starts, 0)

      present = true
      clock.tick(1000)
      assert.strictEqual(FC.starts, 1)
      assert.ok(routerConf().includes('Device = ' + BYID_PATH + '\n'))
      assert.strictEqual(fake.store.get('flightcontroller.active'), true)
      await start(FC, BYID)
    })

    it('sends the FC reboot only while the FC is connected', function () {
      const FC = new FCManagerClass(fakeSettings())
      assert.strictEqual(FC.rebootFC(), 'Flight controller not connected')

      let sent = 0
      FC.m = { ...fakeMav(), status: 0, targetSystem: null, sendReboot: () => { sent++ } }
      assert.strictEqual(FC.rebootFC(), 'Flight controller not connected')
      FC.m.status = 1
      assert.strictEqual(FC.rebootFC(), 'Flight controller not connected')
      FC.m.targetSystem = 1
      assert.strictEqual(FC.rebootFC(), null)
      assert.strictEqual(sent, 1)
    })

    it('keeps the saved device when the link cannot be opened at server start', async function () {
      present = true
      const fake = fakeSettings({ 'flightcontroller.active': true, 'flightcontroller.activeDevice': SAVED })
      const FC = new FCManagerClass(fake)
      FC.validMavlinkRouter = () => false
      await flush()
      assert.strictEqual(FC.active, false)
      assert.deepStrictEqual(FC.activeDevice, SAVED)
      assert.deepStrictEqual(fake.store.get('flightcontroller.activeDevice'), SAVED)
      assert.strictEqual((await getSettings(FC)).seldevice, BYID)
    })

    it('reconnects through the by-id link after the FC comes back on another ttyACM', async function () {
      present = true
      const FC = new FCManagerClass(fakeSettings())
      stubLink(FC)
      // scan made while the FC was ttyACM0
      FC.serialDevices = [{ value: BYID, label: 'TestFC (/dev/ttyACM0)', path: '/dev/ttyACM0' }]
      assert.strictEqual((await start(FC, BYID)).ok, true)
      const armedListeners = FC.m.eventEmitter.listenerCount('armed')

      // unplugged: no packets, no by-id link
      present = false
      FC.m.status = -1
      clock.tick(3000)
      assert.strictEqual(FC.starts, 1)

      // back as ttyACM1
      present = true
      clock.tick(1000)
      assert.strictEqual(FC.starts, 2)
      const conf = routerConf()
      assert.ok(conf.includes('Device = ' + BYID_PATH + '\n'))
      assert.ok(!conf.includes('/dev/ttyACM0'))
      clock.tick(2000)
      assert.strictEqual(FC.m.eventEmitter.listenerCount('armed'), armedListeners)
      await start(FC, BYID)
    })
  })
})
