const fs = require('fs')
const os = require('os')
const events = require('events')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const si = require('systeminformation')

const { standard } = require('node-mavlink')
const GLOBAL_POS_MSG_ID = standard.GlobalPositionInt.MSG_ID
const mavManager = require('./mavManager.js')
const logpaths = require('./paths.js')
const { detectSerialDevices, isModemManagerInstalled, isPi, getSerialPathFromValue } = require('./serialDetection.js')
const { buildRouterConfig, RPANION_ENDPOINT, DFLOGGER_ENDPOINT, FACADE_ENDPOINT } = require('./routerConfig.js')

// The drone facade identifies itself as 1/192 (MAV_COMP_ID_ONBOARD_COMPUTER2)
const FACADE_SYSID = 1
const FACADE_COMPID = 192
// Heartbeats are sent at 1 Hz
const FACADE_HEARTBEAT_TIMEOUT_MS = 3500
// UDP input ports that collide with the fixed loopback endpoints
const RESERVED_INPUT_PORTS = [RPANION_ENDPOINT.port, DFLOGGER_ENDPOINT.port, FACADE_ENDPOINT.port]
const DESC_MAX_LENGTH = 64

class FCDetails {
  constructor (settings) {
    // if the device was successfully opend and got packets
    this.previousConnection = false

    // all detected serial ports and baud rates
    this.serialDevices = []
    this.baudRates = [{ value: 9600, label: '9600' },
      { value: 19200, label: '19200' },
      { value: 38400, label: '38400' },
      { value: 57600, label: '57600' },
      { value: 111100, label: '111100' },
      { value: 115200, label: '115200' },
      { value: 230400, label: '230400' },
      { value: 256000, label: '256000' },
      { value: 460800, label: '460800' },
      { value: 500000, label: '500000' },
      { value: 921600, label: '921600' },
      { value: 1500000, label: '1500000' }]
    this.mavlinkVersions = [{ value: 1, label: '1.0' },
      { value: 2, label: '2.0' }]
    this.inputTypes = [{ value: 'UART', label: 'UART' },
      { value: 'UDP', label: 'UDP Server' }]
    // JSON of active device (input type, port and baud and mavversion). User selected
    // null if user selected no link (or no serial port of that name)
    this.activeDevice = null

    // mavlink-router process
    this.router = null

    // the mavlink manager object
    this.m = null

    // For sending events outside of object
    this.eventEmitter = new events.EventEmitter()

    // Interval to check connection status and re-connect
    // if required
    this.intervalObj = null

    // UDP Outputs
    this.UDPoutputs = []

    // Send out MAVLink heartbeat packets?
    this.enableHeartbeat = false
  
    // Use TCP output?
    this.enableTCP = false

    // Use UDP Broadcast?
    this.enableUDPB = true
    this.UDPBPort = 14550

    // Send TIMESYNC messages to flight controller?
    this.enableTimesync = false
    this.lastTimesyncSent = 0

    // Send ONBOARD_COMPUTER_STATUS messages to flight controller?
    this.enableComputerStatus = false
    this.readingComputerStatus = false

    // Files currently written by the DataFlash logger
    this.activeLogs = { tlog: null, bin: null }

    this.logTlog = false
    this.logBin = false

    // DataFlash logger process
    this.dflogger = null
    // Log types of the running logger
    this.dfloggerTypes = null
    // Logger sent SIGTERM and not yet exited
    this.dfloggerExiting = null
    // Start deferred until dfloggerExiting exits
    this.dfloggerPendingStart = false
    this.startGuard = null

    // Is the connection active?
    this.active = false

    // mavlink-routerd path
    this.mavlinkRouterPath = null
    
    // Store vehicle position received via mavlink
    this.vehiclePosition = {
            lat: 0,
            lon: 0,
            alt: 0,       // MSL in meters
            relAlt: 0,    // Relative to home/ground in meters
            hdg: 0        // Heading in degrees
    }

    // load settings
    this.settings = settings
    // Keys of removed options
    this.settings.delete('flightcontroller.enableDSRequest')
    this.settings.delete('flightcontroller.enableMavros')
    this.activeDevice = this.settings.value('flightcontroller.activeDevice', null)
    this.UDPoutputs = this.settings.value('flightcontroller.outputs', [])
    this.enableHeartbeat = this.settings.value('flightcontroller.enableHeartbeat', false)
    this.enableTCP = this.settings.value('flightcontroller.enableTCP', false)
    this.enableUDPB = this.settings.value('flightcontroller.enableUDPB', true)
    this.UDPBPort = this.settings.value('flightcontroller.UDPBPort', 14550)
    this.enableTimesync = this.settings.value('flightcontroller.enableTimesync', false)
    this.enableComputerStatus = this.settings.value('flightcontroller.enableComputerStatus', false)
    // Migration: both log types follow the former single setting
    const legacyLogging = this.settings.value('flightcontroller.doLogging', false) === true
    this.logTlog = this.settings.value('flightcontroller.logTlog', legacyLogging)
    this.logBin = this.settings.value('flightcontroller.logBin', legacyLogging)
    this.active = this.settings.value('flightcontroller.active', false)

    const savedOutputs = this.UDPoutputs.length
    this.UDPoutputs = this.UDPoutputs.filter((out) => !this.isFixedOutput(out.IP, out.port))
    if (this.UDPoutputs.length !== savedOutputs) {
      this.settings.setValue('flightcontroller.outputs', this.UDPoutputs)
    }

    if (this.active) {
      // restart link if saved serial device is found
      this.getDeviceSettings((err, devices) => {
        if (this.activeDevice.inputType === 'UART') {
          let found = false
          for (let i = 0, len = devices.length; i < len; i++) {
            if (this.activeDevice.serial === devices[i].value) {
              found = true
              this.startLink((err) => {
                if (err) {
                  console.log("Can't open found FC " + this.activeDevice.serial + ', resetting link')
                  this.activeDevice = null
                  this.active = false
                } else {
                  this.startInterval()
                }
              })
              break
            }
          }
          if (!found) {
            console.log("Can't open saved connection, resetting")
            this.activeDevice = null
            this.active = false
          }
        } else if (this.activeDevice.inputType === 'UDP') {
          this.startLink((err) => {
            if (err) {
              console.log("Can't open UDP port " + this.activeDevice.udpInputPort + ', resetting link')
              this.activeDevice = null
              this.active = false
            } else {
              this.startInterval()
            }
          })
        }
      })
    }
  }

  validMavlinkRouter () {
    // check mavlink-router is installed and updates folder
    const ls = spawnSync('which', ['mavlink-routerd'])
    console.log(ls.stdout.toString())
    if (ls.stdout.toString().trim() == '') {
      // also check the parent directory
      const parentDir = path.dirname(__dirname)
      const mavlinkRouterPath = path.join(parentDir, 'mavlink-routerd')
      if (fs.existsSync(mavlinkRouterPath)) {
        console.log('Found mavlink-routerd in ' + parentDir)
        this.mavlinkRouterPath = parentDir + "/mavlink-routerd"
        return true
      }
      this.mavlinkRouterPath = null
      return false
    } else {
      console.log('Found mavlink-routerd in ' + ls.stdout.toString().trim())
      this.mavlinkRouterPath = ls.stdout.toString().trim()
      return true
    }
  }



  getUDPOutputs () {
    // get list of current UDP outputs
    const ret = []
    for (let i = 0, len = this.UDPoutputs.length; i < len; i++) {
      ret.push({ IPPort: this.UDPoutputs[i].IP + ':' + this.UDPoutputs[i].port, desc: this.UDPoutputs[i].desc || '' })
    }
    return ret
  }

  isFixedOutput (ip, port) {
    return ip === RPANION_ENDPOINT.IP && (port === RPANION_ENDPOINT.port || port === FACADE_ENDPOINT.port)
  }

  addUDPOutput (newIP, newPort, desc) {
    // add a new udp output, if not already in
    // check if this ip:port is already in the list
    for (let i = 0, len = this.UDPoutputs.length; i < len; i++) {
      if (this.UDPoutputs[i].IP === newIP && this.UDPoutputs[i].port === newPort) {
        return this.getUDPOutputs()
      }
    }

    // check that it's not the internal 127.0.0.1:14540 or the facade 127.0.0.1:14542
    if (this.isFixedOutput(newIP, newPort)) {
      return this.getUDPOutputs()
    }

    // add it in
    const entry = { IP: newIP, port: newPort }
    const cleanDesc = typeof desc === 'string' ? desc.trim().slice(0, DESC_MAX_LENGTH) : ''
    if (cleanDesc !== '') {
      entry.desc = cleanDesc
    }
    this.UDPoutputs.push(entry)
    console.log('Added UDP Output ' + newIP + ':' + newPort)

    // restart mavlink-router, if link active
    if (this.m) {
      this.closeLink(() => {
        this.startLink((err) => {
          if (err) {
            console.log(err)
          }
        })
      })
    }

    // try to save. Will be invalid if running under test runner
    try {
      this.saveSerialSettings()
    } catch (e) {
      console.log(e)
    }

    return this.getUDPOutputs()
  }

  removeUDPOutput (remIP, remPort) {
    // remove new udp output

    // check that it's not the internal 127.0.0.1:14540 or the facade 127.0.0.1:14542
    if (this.isFixedOutput(remIP, remPort)) {
      return this.getUDPOutputs()
    }

    // check if this ip:port is already in the list
    for (let i = 0, len = this.UDPoutputs.length; i < len; i++) {
      if (this.UDPoutputs[i].IP === remIP && this.UDPoutputs[i].port === remPort) {
        // and remove
        this.UDPoutputs.splice(i, 1)
        console.log('Removed UDP Output ' + remIP + ':' + remPort)

        // restart mavlink-router, if link active
        if (this.m) {
          this.closeLink(() => {
            this.startLink((err) => {
              if (err) {
                console.log(err)
              }
            })
          })
        }

        // try to save. Will be invalid if running under test runner
        try {
          this.saveSerialSettings()
        } catch (e) {
          console.log(e)
        }

        return this.getUDPOutputs()
      }
    }

    return this.getUDPOutputs()
  }

  // True while facade (1/192) heartbeats arrive on the 14540 endpoint
  isFacadeConnected () {
    if (this.m === null) {
      return false
    }
    const age = this.m.heartbeatAgeMs(FACADE_SYSID, FACADE_COMPID)
    return age !== null && age < FACADE_HEARTBEAT_TIMEOUT_MS
  }

  getSystemStatus () {
    // get the system status
    if (this.m !== null) {
      return {
        facadeConnected: this.isFacadeConnected(),
        telemetryActive: !!this.active,
        numpackets: this.m.statusNumRxPackets,
        FW: this.m.autopilotFromID(),
        vehType: this.m.vehicleFromID(),
        conStatus: this.m.conStatusStr(),
        statusText: this.m.statusText,
        byteRate: this.m.statusBytesPerSec.avgBytesSec,
        fcVersion: this.m.fcVersion,
        vehiclePosition: this.vehiclePosition

      }
    } else {
      return {
        facadeConnected: false,
        numpackets: 0,
        telemetryActive: !!this.active,
        FW: '',
        vehType: '',
        conStatus: 'Not connected',
        statusText: '',
        byteRate: 0,
        fcVersion: '',
        vehiclePosition: { lat: 0, lon: 0, alt: 0, relAlt: 0, hdg: 0 }
      }
    }
  }

  rebootFC () {
    // command the flight controller to reboot
    if (this.m !== null) {
      console.log('Rebooting FC')
      this.m.sendReboot()
    }
  }

  sendStatusText (severity, text) {
    // message to the GCS; dropped when there is no telemetry link
    if (this.m !== null) {
      this.m.sendStatusText(severity, text)
    }
  }

  startBinLogging () {
    // command the flight controller to start streaming bin log
    if (this.m !== null) {
      console.log('Bin log start request')
      this.m.sendBinStreamRequest()
    }
  }

  stopBinLogging () {
    // command the flight controller to stop streaming bin log
    if (this.m !== null) {
      console.log('Bin log stop request')
      this.m.sendBinStreamRequestStop()
    }
  }

  startDFLogger () {
    // Start the dataflash logger Python process
    if (this.dflogger !== null) {
      console.log('DFLogger already running')
      return
    }
    if (!this.logTlog && !this.logBin) {
      return
    }
    if (this.dfloggerExiting !== null) {
      this.dfloggerPendingStart = true
      return
    }

    console.log('Starting DataFlash logger')
    const pythonPath = logpaths.getPythonPath()
    const dfloggerPath = path.join(__dirname, '..', 'python', 'dflogger.py')
    const args = [dfloggerPath, '--connection', 'udp:127.0.0.1:14541']
    if (this.logTlog) {
      args.push('--tlogdir', logpaths.tlogDir)
    }
    if (this.logBin) {
      args.push('--bindir', logpaths.binDir)
    }
    args.push('--rotate-on-disarm')

    const proc = spawn(pythonPath, args)
    this.dflogger = proc
    this.dfloggerTypes = { tlog: this.logTlog, bin: this.logBin }

    let stdoutBuf = ''
    proc.stdout.on('data', (data) => {
      console.log(`DFLogger: ${data}`)
      stdoutBuf += data.toString()
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop()
      lines.forEach((line) => {
        const match = /^(TLOG|BIN): (.+)$/.exec(line.trim())
        if (match && this.dflogger === proc) {
          this.activeLogs[match[1].toLowerCase()] = match[2]
          this.eventEmitter.emit('logschanged', match[1] === 'TLOG' ? 'telemetry' : 'bin')
        }
      })
    })

    proc.stderr.on('data', (data) => {
      console.error(`DFLogger stderr: ${data}`)
    })

    proc.on('close', (code) => {
      console.log(`DFLogger exited with code ${code}`)
      // On reconnect a new logger is spawned before the old one exits;
      // clearing unconditionally would orphan the new process.
      if (this.dflogger === proc) {
        this.dflogger = null
        this.dfloggerTypes = null
        this.activeLogs = { tlog: null, bin: null }
      }
      if (this.dfloggerExiting === proc) {
        this.dfloggerExiting = null
        if (this.dfloggerPendingStart) {
          this.dfloggerPendingStart = false
          this.startDFLogger()
        }
      }
    })
  }

  // enabled: boolean for both log types, or { tlog, bin } with optional fields
  setLogging (enabled) {
    const req = typeof enabled === 'boolean' ? { tlog: enabled, bin: enabled } : (enabled || {})
    if (typeof req.tlog === 'boolean') {
      this.logTlog = req.tlog
    }
    if (typeof req.bin === 'boolean') {
      this.logBin = req.bin
    }
    this.settings.setValue('flightcontroller.logTlog', this.logTlog)
    this.settings.setValue('flightcontroller.logBin', this.logBin)
    this.settings.delete('flightcontroller.doLogging')
    if (!this.active) {
      return
    }
    if (!this.logTlog && !this.logBin) {
      this.stopDFLogger()
    } else if (this.dflogger === null) {
      this.startDFLogger()
    } else if (this.dfloggerTypes === null || this.dfloggerTypes.tlog !== this.logTlog || this.dfloggerTypes.bin !== this.logBin) {
      // Restart with the new log types; the start waits for the old process to exit
      this.stopDFLogger()
      this.startDFLogger()
    }
  }

  getLoggingStatus () {
    const tlog = { enabled: this.logTlog, recording: this.activeLogs.tlog !== null }
    const bin = { enabled: this.logBin, recording: this.activeLogs.bin !== null }
    return {
      tlog,
      bin,
      doLogging: tlog.enabled || bin.enabled,
      recording: tlog.recording || bin.recording
    }
  }

  stopDFLogger () {
    // Stop the dataflash logger Python process
    this.dfloggerPendingStart = false
    if (this.dflogger === null) {
      console.log('DFLogger not running')
      return
    }

    console.log('Stopping DataFlash logger')
    const proc = this.dflogger
    proc.kill('SIGTERM')
    this.dfloggerExiting = proc
    // SIGKILL if the logger does not exit after SIGTERM
    const timer = setTimeout(() => {
      if (this.dfloggerExiting === proc) {
        proc.kill('SIGKILL')
      }
    }, 5000)
    timer.unref()
    proc.once('close', () => clearTimeout(timer))
    this.dflogger = null
    this.dfloggerTypes = null
    this.activeLogs = { tlog: null, bin: null }
  }

  // Serial port held by mavlink-router, or null when telemetry is stopped or uses UDP input
  getSerialPortClaim () {
    if (!this.active || !this.activeDevice || this.activeDevice.inputType !== 'UART' || !this.activeDevice.serial) {
      return null
    }
    return {
      device: this.activeDevice.serial,
      path: getSerialPathFromValue(this.activeDevice.serial, this.serialDevices)
    }
  }

  // guard: ({device, path}) => error message or null; checked before telemetry is started from the UI
  setStartGuard (guard) {
    this.startGuard = guard
  }

  getDFLoggerStatus () {
    // Get the current status of the dataflash logger
    return {
      running: this.dflogger !== null
    }
  }

  // Writes the router configuration to a per-user 0700 directory in the temp folder
  writeRouterConfig (config) {
    const dir = path.join(os.tmpdir(), 'rpanion-router-' + process.getuid())
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.uid !== process.getuid()) {
      throw new Error('Unsafe router configuration directory ' + dir)
    }
    const confPath = path.join(dir, 'mavlink-router.conf')
    fs.writeFileSync(confPath, config, { mode: 0o600 })
    return confPath
  }

  startLink (callback) {
    // start the serial link
    if (this.activeDevice.inputType === 'UDP') {
      console.log('Opening UDP Link ' + '0.0.0.0:' + this.activeDevice.udpInputPort + ', MAV v' + this.activeDevice.mavversion)
    } else {
      console.log('Opening UART Link ' + this.activeDevice.serial + ' @ ' + this.activeDevice.baud + ', MAV v' + this.activeDevice.mavversion)
    }
    // this.outputs.push({ IP: newIP, port: newPort })

    // check mavlink-router exists
    if (!this.validMavlinkRouter()) {
      console.log('Could not find mavlink-routerd')
      this.active = false
      return callback('Could not find mavlink-routerd', false)
    }

    // build up the configuration file for mavlink-router
    let confPath = null
    try {
      const config = buildRouterConfig({
        inputType: this.activeDevice.inputType,
        serialPath: this.activeDevice.inputType === 'UART' ? getSerialPathFromValue(this.activeDevice.serial, this.serialDevices) : null,
        baud: this.activeDevice.baud,
        udpInputPort: this.activeDevice.udpInputPort,
        outputs: this.UDPoutputs,
        enableTCP: this.enableTCP,
        enableUDPB: this.enableUDPB,
        UDPBPort: this.UDPBPort
      })
      console.log(config)
      confPath = this.writeRouterConfig(config)
    } catch (e) {
      console.log('Could not create mavlink-router configuration: ' + e.message)
      this.active = false
      return callback(e.message, false)
    }

    // start mavlink-router
    this.router = spawn(this.mavlinkRouterPath, ['-c', confPath])
    this.router.stdout.on('data', (data) => {
      console.log(`stdout: ${data}`)
    })

    this.router.stderr.on('data', (data) => {
      console.error(`stderr: ${data}`)
    })

    this.router.on('close', (code) => {
      console.log(`child process exited with code ${code}`)
      console.log('Closed Router')
      this.eventEmitter.emit('stopLink')
    })

    console.log('Opened Router')

    // only restart the mavlink processor if it's a new link,
    // not a reconnect attempt
    if (this.m === null) {
      this.m = new mavManager(this.activeDevice.mavversion, '127.0.0.1', 14540)
      this.m.eventEmitter.on('gotMessage', (packet, data) => {
        // got valid message - send on to attached classes
        this.previousConnection = true
        if (packet.header.msgid === GLOBAL_POS_MSG_ID) {
            // MAVLink sends lat/lon as int * 1E7, alt as mm, heading as cdeg
            if (this.vehiclePosition) {
                this.vehiclePosition.lat = data.lat / 10000000
                this.vehiclePosition.lon = data.lon / 10000000
                this.vehiclePosition.alt = data.alt / 1000
                this.vehiclePosition.relAlt = data.relativeAlt / 1000
                this.vehiclePosition.hdg = data.hdg / 100
            }
        }
        this.eventEmitter.emit('gotMessage', packet, data)
      })
    }

    // arming events - just pass them on
    this.m.eventEmitter.on('armed', () => {
      this.eventEmitter.emit('armed')
    })
    this.m.eventEmitter.on('disarmed', () => {
      this.eventEmitter.emit('disarmed')
    })
    this.eventEmitter.emit('newLink')

    // Start dataflash logger if logging enabled
    if (this.logTlog || this.logBin) {
      this.startDFLogger()
    }

    this.active = true
    return callback(null, true)
  }

  closeLink (callback) {
    // Stops mavlink-router only. The DataFlash logger reads UDP 14541 and
    // survives router restarts (reconnects, output changes); it is stopped
    // when telemetry is switched off.
    this.active = false

    if (this.router && this.router.exitCode === null) {
      this.router.kill('SIGINT')
      console.log('Trying to close router')
      return callback(null)
    } else {
      console.log('Already Closed Router')
      this.eventEmitter.emit('stopLink')
      return callback(null)
    }
  }

  checkSerialPortIssues () {
    // Check if ModemManager is installed
    if (isModemManagerInstalled()) {
      return new Error('The ModemManager package is installed. This must be uninstalled (via sudo apt remove modemmanager), due to conflicts with serial ports')
    }

    // Check if serial console is active on Raspberry Pi
    if (fs.existsSync('/boot/cmdline.txt') && isPi()) {
      const data = fs.readFileSync('/boot/cmdline.txt', { encoding: 'utf8', flag: 'r' })
      if (data.includes('console=serial0')) {
        return new Error('Serial console is active on /dev/serial0. Use raspi-config to deactivate it')
      }
    }

    return null
  }

  async getDeviceSettings (callback) {
    // get all serial devices
    this.serialDevices = []
    let retError = null

    // Detect all serial devices using hardwareDetection module
    this.serialDevices = await detectSerialDevices()

    // Check for configuration issues
    retError = this.checkSerialPortIssues()

    // set the active device as selected
    if (this.active && this.activeDevice && this.activeDevice.inputType === 'UART') {
      return callback(retError, this.serialDevices, this.baudRates, this.activeDevice.serial,
        this.activeDevice.baud, this.mavlinkVersions, this.activeDevice.mavversion,
        this.active, this.enableHeartbeat, this.enableTCP, this.enableUDPB, this.UDPBPort, this.enableTimesync, this.enableComputerStatus, this.activeDevice.udpInputPort,
        this.inputTypes[0].value, this.inputTypes)
    } else if (this.active && this.activeDevice && this.activeDevice.inputType === 'UDP') {
      return callback(retError, this.serialDevices, this.baudRates, this.serialDevices.length > 0 ? this.serialDevices[0].value : [], this.baudRates[3].value,
        this.mavlinkVersions, this.activeDevice.mavversion, this.active, this.enableHeartbeat,
        this.enableTCP, this.enableUDPB, this.UDPBPort, this.enableTimesync, this.enableComputerStatus, this.activeDevice.udpInputPort,
        this.inputTypes[1].value, this.inputTypes)
    } else {
      // no connection
      return callback(retError, this.serialDevices, this.baudRates, this.serialDevices.length > 0 ? this.serialDevices[0].value : [],
        this.baudRates[3].value, this.mavlinkVersions, this.mavlinkVersions[1].value, this.active, this.enableHeartbeat,
        this.enableTCP, this.enableUDPB, this.UDPBPort, this.enableTimesync, this.enableComputerStatus, 9000, this.inputTypes[0].value, this.inputTypes)
    }
  }

  async sendComputerStatus () {
    // Read CPU, RAM, temperature and disk use and send them to the flight controller.
    // Skip this second if the previous read hasn't finished yet
    if (this.readingComputerStatus) {
      return
    }
    this.readingComputerStatus = true
    try {
      const [load, mem, temp] = await Promise.all([si.currentLoad(), si.mem(), si.cpuTemperature()])
      // Read only the root disk. df checks every mount and can hang on a dead network
      // mount, statfs can't. It needs Node 18.15 or newer, otherwise the disk is left out
      const disk = fs.promises.statfs ? await fs.promises.statfs('/').catch(() => null) : null
      // Use per-core temperatures if the board has them, otherwise the single CPU reading
      const temps = temp.cores && temp.cores.length > 0 ? temp.cores : [temp.main]
      const MiB = 1024 * 1024

      if (this.m) {
        this.m.sendOnboardComputerStatus({
          uptimeMs: Math.round(os.uptime() * 1000),
          cpuCores: load.cpus.map(cpu => Math.round(cpu.load)),
          cpuTemps: temps.filter(Number.isFinite).map(t => Math.min(Math.round(t), 126)),
          ramUsedMiB: Math.round(mem.active / MiB),
          ramTotalMiB: Math.round(mem.total / MiB),
          diskUsedMiB: disk ? Math.round((disk.blocks - disk.bfree) * disk.bsize / MiB) : undefined,
          diskTotalMiB: disk ? Math.round(disk.blocks * disk.bsize / MiB) : undefined
        })
      }
    } catch (err) {
      console.log('Could not read computer status: ' + err)
    }
    this.readingComputerStatus = false
  }

  startInterval () {
    // start the 1-sec loop checking for disconnects
    this.intervalObj = setInterval(() => {
    
    // Send heartbeats, if they are enabled
    if(this.enableHeartbeat && this.m){
      this.m.sendHeartbeat()
    }

    // Send companion computer status every second, if enabled
    if(this.enableComputerStatus && this.m){
      this.sendComputerStatus()
    }

    // Send timesync messages every 10 seconds, if enabled
    if(this.enableTimesync && this.m){
      const now = Date.now();
      if (now - this.lastTimesyncSent >= 10000) {
        this.m.sendSystemTime();
        this.lastTimesyncSent = now;
      }
    }
      // check for timeouts in serial link (ie disconnected cable or reboot)
      if (this.m && this.m.conStatusInt() === -1) {
        console.log('Trying to reconnect FC...')
        this.closeLink(() => {
          this.startLink((err) => {
            if (err) {
              console.log(err)
            } else {
              // DS request is in this.m.restart()
              this.m.restart()
            }
          })
        })
      }
    }, 1000)
  }

  startStopTelemetry (device, baud, mavversion, enableHeartbeat, enableTCP, enableUDPB, UDPBPort,
                      enableTimesync, enableComputerStatus, inputType, udpInputPort, callback) {
    // user wants to start or stop telemetry
    // callback is (err, isSuccessful)

    if (!this.active && enableUDPB === true && RESERVED_INPUT_PORTS.includes(Number(UDPBPort))) {
      this.activeDevice = null
      return callback(new Error('UDP server ports 14540-14542 are reserved'), false)
    }

    this.enableHeartbeat = enableHeartbeat
    this.enableTCP = enableTCP
    this.enableUDPB = enableUDPB
    this.UDPBPort = UDPBPort
    this.enableTimesync = enableTimesync
    this.enableComputerStatus = enableComputerStatus

    // check port, mavversion and baud are valid (if starting telem)
    if (!this.active) {
      this.activeDevice = { serial: null, baud: null, inputType: 'UART', mavversion: null, udpInputPort: 9000 }
      this.activeDevice.mavversion = mavversion

      if (inputType === 'UART') {
        this.activeDevice.inputType = 'UART'
        for (let i = 0, len = this.serialDevices.length; i < len; i++) {
          if (this.serialDevices[i].value === device) {
            this.activeDevice.serial = this.serialDevices[i].value
            break
          }
        }
        for (let i = 0, len = this.baudRates.length; i < len; i++) {
          if (this.baudRates[i].value === baud) {
            this.activeDevice.baud = this.baudRates[i].value
            break
          }
        }
        console.log('Selected device: ' + device + ' @ ' + baud)
        console.log(this.activeDevice)

        if (this.activeDevice.serial === null || this.activeDevice.baud === null || this.activeDevice.serial.value === null || this.activeDevice.mavversion === null || this.enableTCP === null) {
          this.activeDevice = null
          this.active = false
          return callback(new Error('Bad serial device or baud'), false)
        }

        if (this.startGuard) {
          const conflict = this.startGuard({
            device: this.activeDevice.serial,
            path: getSerialPathFromValue(this.activeDevice.serial, this.serialDevices)
          })
          if (conflict) {
            this.activeDevice = null
            this.active = false
            return callback(new Error(conflict), false)
          }
        }
      } else if (inputType === 'UDP') {
        // UDP input
        this.activeDevice.inputType = 'UDP'
        this.activeDevice.serial = null
        this.activeDevice.baud = null
        this.activeDevice.mavversion = mavversion
        this.activeDevice.udpInputPort = udpInputPort
        if (RESERVED_INPUT_PORTS.includes(Number(udpInputPort))) {
          this.activeDevice = null
          return callback(new Error('UDP input ports 14540-14542 are reserved'), false)
        }
      } else {
        // unknown input type
        this.activeDevice = null
        return callback(new Error('Unknown input type'), false)
      }

      // this.activeDevice = {inputType, udpInputPort, serial: device, baud: baud};
      this.startLink((err) => {
        if (err) {
          console.log(err)
          this.activeDevice = null
        } else {
          // start timeout function for auto-reconnect
          this.startInterval()
          this.saveSerialSettings()
        }
        return callback(err, this.activeDevice !== null)
      })
    } else {
      // close link
      this.activeDevice = null
      this.stopDFLogger()
      this.closeLink(() => {
        this.saveSerialSettings()
        clearInterval(this.intervalObj)
        this.previousConnection = false
        this.m.close()
        this.m = null
        return callback(null, this.activeDevice !== null)
      })
    }
  }

  saveSerialSettings () {
    // Save the current settings to file
    try {
      this.settings.setValue('flightcontroller.activeDevice', this.activeDevice)
      this.settings.setValue('flightcontroller.outputs', this.UDPoutputs)
      this.settings.setValue('flightcontroller.enableHeartbeat', this.enableHeartbeat)
      this.settings.setValue('flightcontroller.enableTCP', this.enableTCP)
      this.settings.setValue('flightcontroller.enableUDPB', this.enableUDPB)
      this.settings.setValue('flightcontroller.UDPBPort', this.UDPBPort)
      this.settings.setValue('flightcontroller.enableTimesync', this.enableTimesync)
      this.settings.setValue('flightcontroller.enableComputerStatus', this.enableComputerStatus)
      this.settings.setValue('flightcontroller.active', this.active)
      console.log('Saved FC settings')
    } catch (e) {
      console.log(e)
    }
  }
}

module.exports = FCDetails
