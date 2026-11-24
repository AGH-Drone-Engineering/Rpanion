const assert = require('assert')
const path = require('path')
const settings = require('settings-store')
const logpaths = require('./paths')
const VideoStream = require('./videostream')
const { minimal, common } = require('node-mavlink')
const { EventEmitter } = require('events')
const os = require('os')

// settings-store is initialised by index.js or by other test files; initialise it
// on a temporary file when this file is run on its own
try {
  settings.clear()
} catch (_) {
  settings.init({ appName: 'rpanion-server-test', reverseDNS: 'com.rpanion.test', filename: path.join(os.tmpdir(), 'rpanion-videostream-test-settings.json') })
}

describe('Video Functions', function () {
  it('#videomanagerinit()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    // check initial status
    assert.equal(vManager.active, false)
  })

  it('#videomanagerpopulateaddresses()', function () {
    // Getting a list of valid IP addresses
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.populateAddresses("testfactory")

    // check initial status
    assert.notEqual(vManager.ifaces.length, 0)
    assert.notEqual(vManager.deviceAddresses.length, 0)
  })

  it('#videomanagerscan()', function (done) {
    // Scanning for video devices capable of streaming
    // in a CI environment, no devices will be returned
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.getVideoDevices(function (err, data) {
      // The code returns a data object, not individual arguments
      assert.notEqual(data, null)
      assert.equal(data.active, false)
      assert.notEqual(data.networkInterfaces, null)

      // Defaults defined in the class when scan fails or mock runs
      assert.equal(data.selectedUseUDPIP, '127.0.0.1')
      assert.equal(data.selectedUseUDPPort, 5600)
      assert.equal(data.selectedUseTimestamp, false)
      assert.deepEqual(data.selectedMavStreamURI, { label: '127.0.0.1', value: '127.0.0.1' })

      // Check structure of return object
      assert.ok(Array.isArray(data.devices))
      assert.ok(Array.isArray(data.fpsOptions))

      // Encoders per codec and the saved Onboard Vision Output settings
      assert.deepEqual(Object.keys(data.encoders).sort(), ['H264', 'H265'])
      for (const kind of Object.values(data.encoders)) assert.ok(['hardware', 'software', null].includes(kind))
      assert.equal(data.compressionOptions.length, 2)
      assert.deepEqual(data.visionSettings, { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' })
      assert.equal(data.selectedTransport, 'RTSP')
      done()
    })
  }).timeout(5000)

  it('#videomanagerscanReportsActiveRecordingState()', function (done) {
    // getVideoDevices() must report whether Video Recording is actually
    // recording right now, so the "Stop Recording" button on page load/
    // refresh reflects reality instead of always showing "Start Recording".
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.cameraMode = 'video'
    vManager.deviceStream = { kill: () => {} } // simulate an active process
    vManager.devices = [{ value: 'imx415', label: 'CSI imx415', caps: [] }]
    vManager.videoRecordSettings = { device: 'imx415', isRecording: true }

    vManager.getVideoDevices(function (err, data) {
      assert.equal(data.selectedIsRecording, true)
      done()
    })
  })

  it('#getStillDevices()', function (done) {
    // Scanning for still photo devices (CSI and UVC cameras)
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.getStillDevices(function (err, data) {
      // The function should return a data object with devices and capabilities
      assert.notEqual(data, null)
      assert.ok(Array.isArray(data.devices))
      assert.ok(data.capabilities !== null)
      assert.ok(typeof data.capabilities.cv2 === 'boolean')
      assert.ok(typeof data.capabilities.picamera2 === 'boolean')
      // err may be non-null if v4l2-ctl is not available in CI environment
      done()
    })
  }).timeout(5000)

  describe('selectStillDevice()', function () {
    const devices = [
      { id: 'imx708', device: '/dev/video10', caps: [] },
      { id: '/dev/video0', device: '/dev/video0', caps: [
        { format: 'YUYV', width: 2592, height: 1944 },
        { format: 'MJPG', width: 2592, height: 1944 },
        { format: 'MJPG', width: 1920, height: 1080 }
      ] },
      { id: '/dev/video2', device: '/dev/video2', caps: [{ format: 'YUYV', width: 640, height: 480 }] }
    ]

    it('returns the saved device and resolution', function () {
      const res = VideoStream.selectStillDevice(devices, { device: '/dev/video2', width: 640, height: 480, format: 'YUYV' })
      assert.strictEqual(res.selectedDevice, devices[2])
      assert.strictEqual(res.selectedCap, devices[2].caps[0])
      const mjpg = VideoStream.selectStillDevice(devices, { device: '/dev/video0', width: 1920, height: 1080, format: 'MJPG' })
      assert.strictEqual(mjpg.selectedCap, devices[1].caps[2])
    })

    it('falls back to the first device with caps', function () {
      for (const saved of [null, { device: '/dev/video9', width: 640, height: 480 }]) {
        const res = VideoStream.selectStillDevice(devices, saved)
        assert.strictEqual(res.selectedDevice, devices[1])
        assert.strictEqual(res.selectedCap, devices[1].caps[0])
      }
    })

    it('keeps the saved device when its resolution is gone', function () {
      const res = VideoStream.selectStillDevice(devices, { device: '/dev/video0', width: 320, height: 240, format: 'MJPG' })
      assert.strictEqual(res.selectedDevice, devices[1])
      assert.strictEqual(res.selectedCap, devices[1].caps[0])
    })
  })

  it('#videomanagerisUbuntu()', async function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    const res = await vManager.isUbuntu()
    assert.equal(res, true)
  })

  it('#helperOptions()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Compression Select
    let comp = vManager.getCompressionSelect('H265')
    assert.equal(comp.value, 'H265')
    comp = vManager.getCompressionSelect('INVALID') // Should default to H264 (index 0)
    assert.equal(comp.value, 'H264')

    // Transport Select
    let trans = vManager.getTransportSelect('RTP')
    assert.equal(trans.value, 'RTP')
    trans = vManager.getTransportSelect('INVALID') // Should default to RTSP
    assert.equal(trans.value, 'RTSP')

    // Transport Options
    const options = vManager.getTransportOptions()
    assert.equal(options.length, 2)
  })

  it('#pathHelpers()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    assert.equal(vManager.toRelativePath(''), '')
    assert.equal(vManager.toRelativePath('.'), '')
    assert.equal(vManager.toRelativePath('subdir'), 'subdir')

    const absoluteDest = path.join(logpaths.mediaDir, 'saved')
    assert.equal(vManager.toRelativePath(absoluteDest), 'saved')

    assert.equal(vManager.toAbsolutePath(''), logpaths.mediaDir)
    assert.equal(vManager.toAbsolutePath('saved'), path.join(logpaths.mediaDir, 'saved'))
  })

  it('#settingsManagement()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Setup fake settings
    vManager.active = true
    vManager.cameraMode = 'video'
    vManager.videoSettings = { width: 1920, height: 1080 }
    vManager.videoRecordSettings = { width: 3864, height: 2192 }

    // Test Save
    vManager.saveSettings()
    assert.equal(settings.value('camera.active'), true)
    assert.equal(settings.value('camera.mode'), 'video')
    // Streaming and Video Recording are independent settings objects
    assert.deepEqual(settings.value('camera.videoSettings'), { width: 1920, height: 1080 })
    assert.deepEqual(settings.value('camera.videoRecordSettings'), { width: 3864, height: 2192 })

    // Test Reset
    vManager.resetCamera()
    assert.equal(vManager.active, false)
    assert.equal(vManager.videoSettings, null)
    assert.equal(vManager.videoRecordSettings, null)
    assert.equal(settings.value('camera.active'), false)
  })

  it('#stopCamera()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Mock an active stream
    vManager.active = true
    vManager.intervalObj = setInterval(() => { }, 1000) // Dummy interval
    const proc = new EventEmitter()
    proc.kill = (signal) => {
      assert.equal(signal, 'SIGTERM')
      setImmediate(() => proc.emit('close', 0))
    }
    vManager.deviceStream = proc

    vManager.stopCamera(true, (err, status) => {
      assert.equal(err, null)
      assert.equal(status, false)
      assert.equal(vManager.active, false)
      assert.equal(vManager.deviceStream, null)
      assert.equal(vManager.intervalObj, null)
      done()
    })
  })


  it('#captureStillPhoto()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Simulate active camera in photo mode
    vManager.active = true
    vManager.cameraMode = 'photo'
    let signalSent = false

    vManager.deviceStream = {
      kill: (signal) => {
        if (signal === 'SIGUSR1') signalSent = true
      }
    }

    // Listen for the MAVLink events that should be emitted
    let triggerReceived = false
    vManager.eventEmitter.on('cameratrigger', (msg, compId) => {
      triggerReceived = true
      assert.ok(msg.timeUsec > 0)
      assert.equal(msg.seq, 1) // First photo (photoSeq is pre-incremented)
    })

    vManager.captureStillPhoto(1, 1, 1)

    // Allow event loop to process
    setTimeout(() => {
      assert.equal(signalSent, true, "Should send SIGUSR1 to python process")
      assert.equal(triggerReceived, true, "Should emit cameratrigger MAVLink message")
      assert.equal(vManager.photoSeq, 1, "Should increment photo sequence")
      done()
    }, 50)
  })

  it('#captureStillPhotoRejectsWrongMode()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Active, but in video mode rather than photo mode
    vManager.active = true
    vManager.cameraMode = 'video'
    let signalSent = false
    vManager.deviceStream = {
      kill: (signal) => {
        if (signal === 'SIGUSR1') signalSent = true
      }
    }

    const acks = []
    vManager.eventEmitter.on('camera_command_ack', (commandId, senderSysId, senderCompId, targetComponent, result) => {
      acks.push({ commandId, result })
    })

    // Simulate a MAVLink-triggered capture (commandId set) while in the wrong mode
    vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE)

    assert.equal(signalSent, false, "Should NOT send SIGUSR1 to whatever process is actually running")
    assert.equal(acks.length, 1, "Should ACK the command instead of silently ignoring it")
    assert.equal(acks[0].commandId, common.MavCmd.IMAGE_START_CAPTURE)
    assert.equal(acks[0].result, 1, "Should NACK with MAV_RESULT_TEMPORARILY_REJECTED, not silently claim success")
  })

  it('#onMavPacketAutoSwitchesModeForVideoCapture()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)
    vManager.cameraMode = 'streaming' // not 'video'
    vManager.videoRecordSettings = { isRecording: false }

    // Stub out actual process management - this test is about the dispatch/
    // switching logic, not really spawning photovideo.py
    const calls = []
    vManager.stopCamera = (save, cb) => { calls.push('stopCamera'); vManager.active = false; cb(null, false) }
    vManager.startCamera = (cb) => { calls.push(`startCamera(${vManager.cameraMode})`); vManager.active = true; cb(null) }
    vManager.toggleVideoRecording = () => { calls.push('toggleVideoRecording'); vManager.videoRecordSettings.isRecording = true }

    const acks = []
    vManager.eventEmitter.on('camera_command_ack', (commandId, senderSysId, senderCompId, targetComponent, result) => {
      acks.push({ commandId, result })
    })

    const packet = { header: { msgid: common.CommandLong.MSG_ID, sysid: 1, compid: 1 } }
    const data = { targetComponent: minimal.MavComponent.CAMERA, command: common.MavCmd.VIDEO_START_CAPTURE, _param1: 0 }

    vManager.onMavPacket(packet, data)

    // Should switch mode (stop, then start in the new mode) rather than reject...
    assert.deepEqual(calls, ['stopCamera', 'startCamera(video)', 'toggleVideoRecording'])
    assert.equal(vManager.cameraMode, 'video')
    // ...acking MAV_RESULT_IN_PROGRESS immediately (switching takes a while),
    // then a final ACCEPTED once actually switched and recording
    assert.equal(acks.length, 2)
    assert.equal(acks[0].commandId, common.MavCmd.VIDEO_START_CAPTURE)
    assert.equal(acks[0].result, 5, "Should ACK MAV_RESULT_IN_PROGRESS while switching modes")
    assert.equal(acks[1].result, undefined, "Should ACK accepted (default) once switched and recording")
  })

  it('#onMavPacketRejectsWhenSwitchAlreadyInProgress()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)
    vManager.cameraMode = 'photo'
    vManager.modeSwitchInProgress = true // simulate an in-flight switch

    let switched = false
    vManager.stopCamera = () => { switched = true }

    const acks = []
    vManager.eventEmitter.on('camera_command_ack', (commandId, senderSysId, senderCompId, targetComponent, result) => {
      acks.push({ commandId, result })
    })

    const packet = { header: { msgid: common.CommandLong.MSG_ID, sysid: 1, compid: 1 } }
    const data = { targetComponent: minimal.MavComponent.CAMERA, command: common.MavCmd.VIDEO_START_STREAMING, _param1: 0 }

    vManager.onMavPacket(packet, data)

    assert.equal(switched, false, "Should NOT attempt another switch while one is already in progress")
    assert.equal(acks.length, 1)
    assert.equal(acks[0].result, 1, "Should NACK with MAV_RESULT_TEMPORARILY_REJECTED")
  })

  it('#setupStreamEventsIgnoresStaleProcessAfterModeSwitch()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    const makeFakeProc = () => {
      const proc = new EventEmitter()
      proc.stdout = new EventEmitter()
      proc.stderr = new EventEmitter()
      proc.kill = () => {}
      return proc
    }

    // An old process ('Mode A') starts and becomes ready...
    const procA = makeFakeProc()
    vManager.deviceStream = procA
    vManager.setupStreamEvents('Mode A', () => {})
    procA.stdout.emit('data', Buffer.from('Camera is ready in Mode A\n'))
    assert.equal(vManager.active, true, "Mode A should be marked active once ready")

    // ...then a mode switch happens: a NEW process ('Mode B') is spawned and
    // becomes ready, superseding procA - mirroring what
    // switchCameraModeAndTakeAction's stopCamera()+startCamera() flow does
    // (this.deviceStream reassigned to the new process).
    const procB = makeFakeProc()
    vManager.deviceStream = procB
    vManager.setupStreamEvents('Mode B', () => {})
    procB.stdout.emit('data', Buffer.from('Camera is ready in Mode B\n'))
    assert.equal(vManager.active, true, "Mode B should be marked active once ready")

    // The OLD process (procA) finally exits from its earlier SIGTERM, well
    // after Mode B has taken over - its stale 'close' event must NOT clobber
    // the current (Mode B) active state.
    procA.emit('close', 0)

    assert.equal(vManager.active, true, "A stale process's close event must not clobber the current mode's active state")
    assert.equal(vManager.deviceStream, procB, "The current device stream must be unaffected")
  })

  describe('file saved reports', function () {
    function setup () {
      settings.clear()
      const vManager = new VideoStream(settings)
      const proc = new EventEmitter()
      proc.stdout = new EventEmitter()
      proc.stderr = new EventEmitter()
      proc.kill = () => {}
      vManager.deviceStream = proc
      vManager.setupStreamEvents('Photo Mode', () => {})
      const saved = []
      const changed = []
      vManager.eventEmitter.on('filesaved', (f) => saved.push(f))
      vManager.eventEmitter.on('logschanged', (t) => changed.push(t))
      return { vManager, proc, saved, changed }
    }

    it('does not report a photo when capture starts', function () {
      const { vManager, proc, saved, changed } = setup()
      proc.stdout.emit('data', Buffer.from('Capturing photo to /m/RPN1.jpg\n'))
      assert.deepEqual(saved, [])
      assert.deepEqual(changed, [])
      assert.equal(vManager.lastSavedFile, undefined)
    })

    it('reports a photo once it is written', function () {
      const { vManager, proc, saved, changed } = setup()
      proc.stdout.emit('data', Buffer.from('Capturing photo to /m/RPN1.jpg\nPhoto captured.\n'))
      proc.stdout.emit('data', Buffer.from('Photo saved to /m/RPN1.jpg\n'))
      assert.deepEqual(saved, ['/m/RPN1.jpg'])
      assert.deepEqual(changed, ['media'])
      assert.equal(vManager.lastSavedFile, '/m/RPN1.jpg')
    })

    it('reports a recording when it starts and when it stops', function () {
      const { vManager, proc, saved, changed } = setup()
      vManager.cameraMode = 'video'
      proc.stdout.emit('data', Buffer.from('V4L2 recording started to /m/RPN2.avi\n'))
      proc.stdout.emit('data', Buffer.from('V4L2 recording stopped.\nRecording saved to /m/RPN2.avi\n'))
      assert.deepEqual(saved, ['/m/RPN2.avi', '/m/RPN2.avi'])
      assert.deepEqual(changed, ['media', 'media'])
      assert.equal(vManager.lastSavedFile, '/m/RPN2.avi')
    })
  })

  describe('camera process arguments', function () {
    it('passes the saved still format to photovideo.py', function () {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.stillSettings = { device: '/dev/video0', width: 2592, height: 1944, format: 'MJPG' }
      const args = vManager.buildPhotoArgs()
      assert.ok(args.includes('--width=2592'))
      assert.ok(args.includes('--height=1944'))
      assert.ok(args.includes('--format=MJPG'))
    })

    it('omits the format when none is saved', function () {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.stillSettings = { device: '/dev/video0', width: 640, height: 480 }
      assert.ok(!vManager.buildPhotoArgs().some(a => a.startsWith('--format')))
    })

    it('passes the recording format to photovideo.py', function () {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.videoRecordSettings = { device: '/dev/video0', width: 1280, height: 720, fps: 30, rotation: 0, format: 'image/jpeg' }
      const args = vManager.buildVideoArgs(1100000)
      assert.ok(args.includes('--format=image/jpeg'))
      assert.ok(args.includes('--bitrate=1100000'))
    })
  })

  it('#setupStreamEventsClearsHeartbeatIntervalOnProcessClose()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}

    vManager.deviceStream = proc
    vManager.intervalObj = setInterval(() => {}, 1000)
    vManager.setupStreamEvents('Mode A', () => {})
    proc.emit('close', 1)

    assert.equal(vManager.intervalObj, null)
  })

  it('#ensureDefaultSettingsForModeUsesFirstDeviceCapWhenUnconfigured()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.devices = [
      {
        value: 'imx415', label: 'CSI imx415', caps: [
          { value: '1920x1080xYUV420', width: 1920, height: 1080, format: 'YUV420', fpsmax: '30', fps: [] }
        ]
      }
    ]
    vManager.stillDevices = [
      {
        id: 'CSI-imx415', label: 'CSI imx415', caps: [
          { value: '3864x2192xYUV420', width: 3864, height: 2192, format: 'YUV420' }
        ]
      }
    ]

    assert.equal(vManager.videoRecordSettings, null)
    vManager.ensureDefaultSettingsForMode('video')
    assert.deepEqual(vManager.videoRecordSettings, {
      device: 'imx415',
      isRecording: false,
      width: 1920,
      height: 1080,
      format: 'YUV420',
      bitrate: 1100,
      fps: 30, // coerced from the string '30' fpsmax
      rotation: 0,
      mediaDestination: ''
    })
    assert.deepEqual(settings.value('camera.videoRecordSettings'), vManager.videoRecordSettings, "Defaults should be persisted")

    assert.equal(vManager.stillSettings, null)
    vManager.ensureDefaultSettingsForMode('photo')
    assert.deepEqual(vManager.stillSettings, {
      device: 'CSI-imx415',
      width: 3864,
      height: 2192,
      format: 'YUV420',
      mediaDestination: ''
    })

    // Must not overwrite settings that already exist
    vManager.videoRecordSettings.width = 999
    vManager.ensureDefaultSettingsForMode('video')
    assert.equal(vManager.videoRecordSettings.width, 999, "Should not overwrite already-configured settings")
  })

  it('#toggleVideoRecording()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.active = true
    let signalSent = false
    vManager.deviceStream = {
      kill: (signal) => {
        if (signal === 'SIGUSR1') signalSent = true
      }
    }

    vManager.toggleVideoRecording()
    assert.equal(signalSent, true, "Should send SIGUSR1 to toggle recording")
  })

  it('#sendCameraInformation()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Mock settings to ensure model name extraction works
    vManager.videoSettings = { device: 'imx219' }

    vManager.eventEmitter.on('camerainfo', (msg, sysId, compId) => {
      // Decode vendor name (plain byte array to string)
      const vendorText = String.fromCharCode(...msg.vendorName).replace(/\0/g, '')
      assert.equal(vendorText, 'Rpanion')
      assert.equal(msg.flags, common.CameraCapFlags.CAPTURE_IMAGE | common.CameraCapFlags.CAPTURE_VIDEO | common.CameraCapFlags.HAS_VIDEO_STREAM) // Full capability set (mode auto-switching supports all)
      done()
    })

    vManager.sendCameraInformation(1, 1, 1)
  })

  it('#sendVideoStreamInformation()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.videoSettings = {
      width: 1280,
      height: 720,
      fps: 30,
      bitrate: 2000,
      rotation: 0,
      compression: 'H264',
      useUDP: false,
      mavStreamSelected: '127.0.0.1'
    }

    // Mock addresses so URI generation works
    vManager.deviceAddresses = ['rtsp://127.0.0.1:8554/test']

    vManager.eventEmitter.on('videostreaminfo', (msg) => {
      assert.equal(msg.streamId, 1)
      assert.equal(msg.resolutionH, 1280)
      assert.equal(msg.type, 0) // RTSP
      assert.equal(msg.encoding, 1) // H264
      assert.ok(msg.uri.includes('rtsp://'))
      done()
    })

    vManager.sendVideoStreamInformation(1, 1, 1)
  })

  it('#sendVideoStreamInformationMultipleAddresses()', function () {
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.videoSettings = {
      width: 1280,
      height: 720,
      fps: 30,
      bitrate: 2000,
      rotation: 0,
      compression: 'H264',
      useUDP: false,
      mavStreamSelected: '127.0.0.1', // deliberately select the loopback address
      device: 'CSI-imx415'
    }

    // A loopback address plus a real, reachable one
    vManager.deviceAddresses = ['rtsp://127.0.0.1:8554/test', 'rtsp://10.0.2.100:8554/test']

    const received = []
    vManager.eventEmitter.on('videostreaminfo', (msg) => received.push(msg))

    vManager.sendVideoStreamInformation(1, 1, 1)

    // One message per address, not just the (loopback) selected one
    assert.equal(received.length, 2)
    // count reflects the total number of streams being advertised
    assert.ok(received.every(msg => msg.count === 2))
    // the real, reachable address should be advertised first...
    assert.equal(received[0].streamId, 1)
    assert.ok(received[0].uri.includes('10.0.2.100'))
    // ...and each stream's name should be distinguishable (clean model name + its
    // own address), not identical entries a user can't tell apart in a GCS dropdown
    assert.equal(received[0].name, 'imx415 (10.0.2.100)')
    // ...and loopback last, as a fallback rather than the primary choice
    assert.equal(received[1].streamId, 2)
    assert.equal(received[1].name, 'imx415 (127.0.0.1)')
    assert.ok(received[1].uri.includes('127.0.0.1'))
  })

  describe('stream information with a stream size and transport off', function () {
    const vs = {
      device: '/dev/video0', width: 1280, height: 720, fps: 30, bitrate: 2000, rotation: 0, format: 'image/jpeg',
      compression: 'H264', transport: 'RTSP', useUDPPort: 5600, mavStreamSelected: '10.0.2.100'
    }
    function collect (videoSettings) {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.videoSettings = VideoStream.normalizeVideoSettings(videoSettings)
      vManager.deviceAddresses = ['rtsp://10.0.2.100:8554/devvideo0']
      const received = []
      vManager.eventEmitter.on('videostreaminfo', (msg) => received.push(msg))
      vManager.sendVideoStreamInformation(1, 1, 1)
      return received
    }

    it('reports the stream size and rate when they are set', function () {
      const [msg] = collect({ ...vs, streamWidth: 640, streamHeight: 360, streamFps: 15 })
      assert.equal(msg.resolutionH, 640)
      assert.equal(msg.resolutionV, 360)
      assert.equal(msg.framerate, 15)
    })

    it('reports the camera mode without a stream size', function () {
      const [msg] = collect(vs)
      assert.equal(msg.resolutionH, 1280)
      assert.equal(msg.resolutionV, 720)
      assert.equal(msg.framerate, 30)
    })

    it('reports the camera mode for an encoded source', function () {
      const [msg] = collect({ ...vs, format: 'video/x-h264', streamWidth: 640, streamHeight: 360, streamFps: 15 })
      assert.equal(msg.resolutionH, 1280)
      assert.equal(msg.framerate, 30)
    })

    it('advertises no stream and no RTSP address when the transport is off', function () {
      assert.equal(collect({ ...vs, transport: 'off' }).length, 0)
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.videoSettings = VideoStream.normalizeVideoSettings({ ...vs, transport: 'off' })
      vManager.populateAddresses('/dev/video0')
      assert.deepEqual(vManager.deviceAddresses, [])
      vManager.videoSettings.transport = 'RTSP'
      vManager.populateAddresses('/dev/video0')
      assert.notEqual(vManager.deviceAddresses.length, 0)
    })

    it('advertises the RTP destination when the transport is RTP', function () {
      const received = collect({ ...vs, transport: 'RTP' })
      assert.equal(received.length, 1)
      assert.equal(received[0].uri, '5600')
    })
  })

  it('#sendCameraSettings()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Test photo mode
    vManager.cameraMode = 'photo'
    let photoModeSettingsReceived = false
    vManager.eventEmitter.on('camerasettings', (msg) => {
      if (!photoModeSettingsReceived) {
        photoModeSettingsReceived = true
        assert.equal(msg.modeId, 0) // IMAGE mode
        // Test video mode
        vManager.cameraMode = 'video'
        vManager.sendCameraSettings(1, 1, 1)
      } else {
        assert.equal(msg.modeId, 1) // VIDEO mode
        done()
      }
    })

    vManager.sendCameraSettings(1, 1, 1)
  })

  describe('stream and vision validation', function () {
    const cap = { width: 1280, height: 720, fps: 30, rotation: 0 }
    const vision = (over = {}) => ({ enabled: true, width: 640, height: 360, fps: 15, pixelFormat: 'NV12', ...over })

    it('accepts a smaller size with the camera aspect ratio and a divisor rate', function () {
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision()), [])
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ width: 1280, height: 720, fps: 30 })), [])
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ width: 320, height: 180, fps: 1 })), [])
    })

    it('does not check a disabled vision output', function () {
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ enabled: false, width: 9999, fps: 7 })), [])
    })

    it('rejects a size larger than the camera mode', function () {
      const errors = VideoStream.validateVisionSettings(cap, vision({ width: 1920, height: 1080 }))
      assert.equal(errors.length, 1)
      assert.match(errors[0], /larger than the camera mode 1280x720/)
    })

    it('rejects a different aspect ratio', function () {
      const errors = VideoStream.validateVisionSettings(cap, vision({ width: 640, height: 480 }))
      assert.match(errors[0], /different aspect ratio/)
      const cap43 = { width: 640, height: 480, fps: 30, rotation: 0 }
      assert.match(VideoStream.validateVisionSettings(cap43, vision())[0], /different aspect ratio/)
      assert.deepEqual(VideoStream.validateVisionSettings(cap43, vision({ width: 320, height: 240 })), [])
    })

    it('requires even dimensions for NV12 only', function () {
      const odd = { width: 321, height: 181 }
      assert.match(VideoStream.validateVisionSettings(cap, vision(odd))[0], /even dimensions/)
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ ...odd, pixelFormat: 'GRAY8' })), [])
      assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ ...odd, pixelFormat: 'BGR' })), [])
    })

    it('requires a divisor of the camera framerate', function () {
      for (const fps of [30, 15, 10, 6, 5, 3, 2, 1]) {
        assert.deepEqual(VideoStream.validateVisionSettings(cap, vision({ fps })), [], `fps ${fps}`)
      }
      for (const fps of [20, 25, 7, 12]) {
        assert.match(VideoStream.validateVisionSettings(cap, vision({ fps }))[0], /must divide the camera framerate 30/, `fps ${fps}`)
      }
      assert.match(VideoStream.validateVisionSettings(cap, vision({ fps: 60 }))[0], /higher than the camera framerate/)
      assert.match(VideoStream.validateVisionSettings(cap, vision({ fps: 0 }))[0], /whole number/)
      assert.deepEqual(VideoStream.validateVisionSettings({ ...cap, fps: 25 }, vision({ fps: 5 })), [])
      assert.match(VideoStream.validateVisionSettings({ ...cap, fps: 25 }, vision({ fps: 15 }))[0], /must divide/)
    })

    it('swaps the camera dimensions for 90 and 270 degree rotation', function () {
      for (const rotation of [90, 270]) {
        const rotated = { ...cap, rotation }
        assert.deepEqual(VideoStream.validateVisionSettings(rotated, vision({ width: 360, height: 640 })), [])
        assert.match(VideoStream.validateVisionSettings(rotated, vision())[0], /larger than the camera mode 720x1280|different aspect/)
      }
      assert.deepEqual(VideoStream.validateVisionSettings({ ...cap, rotation: 180 }, vision()), [])
    })

    it('rejects an unknown pixel format', function () {
      assert.match(VideoStream.validateVisionSettings(cap, vision({ pixelFormat: 'RGB' }))[0], /pixel format/)
    })

    it('leaves IP camera geometry to the producer', function () {
      const ip = { width: 1, height: 1, fps: 1, rotation: 0 }
      assert.deepEqual(VideoStream.validateVisionSettings(ip, vision({ width: 1280, height: 720, fps: 15 })), [])
      assert.deepEqual(VideoStream.validateVisionSettings(ip, vision({ width: 640, height: 480 })), [])
      assert.match(VideoStream.validateVisionSettings(ip, vision({ width: 641, height: 361 }))[0], /even dimensions/)
    })

    it('validates the stream size and rate', function () {
      assert.deepEqual(VideoStream.validateStreamSettings(cap, { width: null, height: null, fps: null }), [])
      assert.deepEqual(VideoStream.validateStreamSettings(cap, { width: 640, height: 360, fps: 15 }), [])
      assert.match(VideoStream.validateStreamSettings(cap, { width: 640, height: 360, fps: 20 })[0], /Stream framerate 20 must divide/)
      assert.match(VideoStream.validateStreamSettings(cap, { width: 640, height: 480, fps: null })[0], /Stream resolution .* aspect ratio/)
      assert.match(VideoStream.validateStreamSettings(cap, { width: 1920, height: 1080, fps: null })[0], /larger than/)
      assert.match(VideoStream.validateStreamSettings(cap, { width: 641, height: 361, fps: null })[0], /even dimensions/)
      assert.match(VideoStream.validateStreamSettings(cap, { width: 640, height: null, fps: null })[0], /together/)
    })

    it('ignores stream size and rate for encoded sources', function () {
      const h264 = { ...cap, passthrough: true }
      assert.deepEqual(VideoStream.validateStreamSettings(h264, { width: 7, height: 9, fps: 7 }), [])
    })

    it('validates a /api/camera/start body', function () {
      const body = {
        videoDevice: '/dev/video0', width: 1280, height: 720, fps: 30, rotation: 0, format: 'image/jpeg',
        streamWidth: 640, streamHeight: 360, streamFps: 15,
        visionEnabled: true, visionWidth: 640, visionHeight: 360, visionFps: 10, visionFormat: 'NV12'
      }
      assert.deepEqual(VideoStream.validateStreamingRequest(body), [])
      assert.equal(VideoStream.validateStreamingRequest({ ...body, visionFps: 12 }).length, 1)
      assert.equal(VideoStream.validateStreamingRequest({ ...body, streamWidth: 640, streamHeight: 480 }).length, 1)
      assert.equal(VideoStream.validateStreamingRequest({ ...body, visionWidth: 1920, visionHeight: 1080 }).length, 1)
      assert.equal(VideoStream.validateStreamingRequest({ ...body, rotation: 90 }).length, 2)
      // Fields left out keep the previous vision settings, and null stream fields mean the camera mode
      const minimal = { videoDevice: '/dev/video0', width: 1280, height: 720, fps: 30, rotation: 0, format: 'image/jpeg' }
      assert.deepEqual(VideoStream.validateStreamingRequest(minimal), [])
      assert.equal(VideoStream.validateStreamingRequest(minimal, { enabled: true, width: 640, height: 480, fps: 15, pixelFormat: 'NV12' }).length, 1)
      assert.deepEqual(VideoStream.validateStreamingRequest({ ...minimal, streamWidth: null, streamHeight: null, streamFps: null }), [])
      // IP camera sources report 1x1
      assert.deepEqual(VideoStream.validateStreamingRequest({ ...body, videoDevice: 'rtspsourceh264', width: 1, height: 1, fps: 1, streamWidth: null, streamHeight: null, streamFps: null }), [])
    })
  })

  describe('streaming process arguments', function () {
    const base = {
      device: '/dev/video0', width: 1280, height: 720, format: 'image/jpeg', bitrate: 1100, fps: 30, rotation: 0,
      transport: 'RTSP', useUDPIP: '10.0.0.5', useUDPPort: 5600, compression: 'H264', useTimestamp: false
    }
    function manager (videoSettings, vision) {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.videoSettings = VideoStream.normalizeVideoSettings(videoSettings)
      if (vision) vManager.visionBuffer = VideoStream.normalizeVision(vision)
      return vManager
    }

    it('passes the camera settings and one transport argument', function () {
      const args = manager(base).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.deepEqual(args, [
        '-u', './python/video-server.py', '--video=/dev/video0', '--height=720', '--width=1280', '--format=image/jpeg',
        '--bitrate=1100', '--rotation=0', '--fps=30', '--transport=RTSP', '--udp=0', '--compression=H264'
      ])
    })

    it('passes the transport and the RTP destination', function () {
      const rtp = manager({ ...base, transport: 'RTP' }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(rtp.includes('--transport=RTP'))
      assert.ok(rtp.includes('--udp=10.0.0.5:5600'))
      const off = manager({ ...base, transport: 'off' }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(off.includes('--transport=off'))
      assert.ok(off.includes('--udp=0'))
    })

    it('reads the transport from a saved useUDP', function () {
      const legacy = { ...base, useUDP: true }
      delete legacy.transport
      assert.ok(manager(legacy).buildStreamingArgs('/dev/video0', 'image/jpeg').includes('--transport=RTP'))
      legacy.useUDP = false
      assert.ok(manager(legacy).buildStreamingArgs('/dev/video0', 'image/jpeg').includes('--transport=RTSP'))
    })

    it('gives the argument set of the code before the vision branch for a default configuration', function () {
      // Same arguments as master; master listed --transport twice, here it is passed once
      const preBranch = [
        '-u', './python/video-server.py', '--video=/dev/video0', '--height=720', '--width=1280', '--format=image/jpeg',
        '--bitrate=1100', '--rotation=0', '--fps=30', '--transport=RTSP', '--udp=0', '--compression=H264'
      ]
      const defaults = { ...base, streamWidth: null, streamHeight: null, streamFps: null }
      assert.deepEqual(manager(defaults).buildStreamingArgs('/dev/video0', 'image/jpeg'), preBranch)
      // stream size and rate equal to the camera mode
      const same = { ...base, streamWidth: 1280, streamHeight: 720, streamFps: 30 }
      assert.deepEqual(manager(same).buildStreamingArgs('/dev/video0', 'image/jpeg'), preBranch)
      // vision disabled
      const off = { enabled: false, width: 320, height: 180, fps: 5, pixelFormat: 'BGR' }
      assert.deepEqual(manager(defaults, off).buildStreamingArgs('/dev/video0', 'image/jpeg'), preBranch)
    })

    it('compares the stream size with the rotated camera size', function () {
      const rotated = { ...base, rotation: 90, streamWidth: 720, streamHeight: 1280 }
      assert.ok(!manager(rotated).buildStreamingArgs('/dev/video0', 'image/jpeg').some(a => a.startsWith('--stream-')))
      const unrotated = { ...base, rotation: 90, streamWidth: 1280, streamHeight: 720 }
      assert.ok(manager(unrotated).buildStreamingArgs('/dev/video0', 'image/jpeg').includes('--stream-width=1280'))
    })

    it('adds the stream size and rate only when they are set', function () {
      const args = manager({ ...base, streamWidth: 640, streamHeight: 360, streamFps: 15 }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(args.includes('--stream-width=640'))
      assert.ok(args.includes('--stream-height=360'))
      assert.ok(args.includes('--stream-fps=15'))
      const none = manager({ ...base, streamWidth: null, streamHeight: null, streamFps: null }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(!none.some(a => a.startsWith('--stream-')))
    })

    it('omits the stream size and rate for encoded sources', function () {
      const vs = { ...base, format: 'video/x-h264', streamWidth: 640, streamHeight: 360, streamFps: 15 }
      assert.ok(!manager(vs).buildStreamingArgs('/dev/video0', 'video/x-h264').some(a => a.startsWith('--stream-')))
      assert.ok(!manager(vs).buildStreamingArgs('rtsp://cam/1', 'video/x-raw', true).some(a => a.startsWith('--stream-')))
    })

    it('adds the vision arguments only when enabled', function () {
      assert.ok(!manager(base).buildStreamingArgs('/dev/video0', 'image/jpeg').some(a => a.includes('vision')))
      const off = manager(base, { enabled: false, width: 320, height: 180, fps: 5, pixelFormat: 'BGR' })
      assert.ok(!off.buildStreamingArgs('/dev/video0', 'image/jpeg').some(a => a.includes('vision')))
      const on = manager(base, { enabled: true, width: 320, height: 180, fps: 5, pixelFormat: 'BGR' }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(on.includes('--vision'))
      assert.ok(on.includes('--vision-width=320'))
      assert.ok(on.includes('--vision-height=180'))
      assert.ok(on.includes('--vision-fps=5'))
      assert.ok(on.includes('--vision-format=BGR'))
    })

    it('forces the software encoder after a hardware encoder failure', function () {
      const vManager = manager(base)
      assert.ok(!vManager.buildStreamingArgs('/dev/video0', 'image/jpeg').includes('--encoder=software'))
      vManager.softwareEncoder = true
      assert.ok(vManager.buildStreamingArgs('/dev/video0', 'image/jpeg').includes('--encoder=software'))
    })
  })

  describe('vision and stream settings storage', function () {
    it('starts with the default vision settings', function () {
      settings.clear()
      const vManager = new VideoStream(settings)
      assert.deepEqual(vManager.visionBuffer, { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' })
    })

    it('loads saved vision settings and fills missing fields', function () {
      settings.clear()
      settings.setValue('camera.visionBuffer', { enabled: true, width: 1280, height: 720, pixelFormat: 'BGR' })
      const vManager = new VideoStream(settings)
      assert.deepEqual(vManager.visionBuffer, { enabled: true, width: 1280, height: 720, fps: 15, pixelFormat: 'BGR' })
      settings.setValue('camera.visionBuffer', { enabled: true, pixelFormat: 'RGB' })
      assert.equal(new VideoStream(settings).visionBuffer.pixelFormat, 'NV12')
    })

    it('saves and resets the vision settings', function () {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.visionBuffer = { enabled: true, width: 320, height: 180, fps: 5, pixelFormat: 'GRAY8' }
      vManager.saveSettings()
      assert.deepEqual(settings.value('camera.visionBuffer'), { enabled: true, width: 320, height: 180, fps: 5, pixelFormat: 'GRAY8' })
      assert.deepEqual(new VideoStream(settings).visionBuffer, vManager.visionBuffer)

      vManager.resetCamera()
      assert.deepEqual(vManager.visionBuffer, { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' })
      assert.equal(settings.value('camera.visionBuffer'), null)
    })

    it('reads a saved useUDP as the transport', function () {
      settings.clear()
      settings.setValue('camera.videoSettings', { device: '/dev/video0', width: 640, height: 480, fps: 30, useUDP: true })
      let vManager = new VideoStream(settings)
      assert.equal(vManager.videoSettings.transport, 'RTP')
      assert.equal(vManager.videoSettings.useUDP, undefined)
      assert.equal(vManager.videoSettings.streamWidth, null)
      assert.equal(vManager.videoSettings.streamFps, null)

      settings.setValue('camera.videoSettings', { device: '/dev/video0', useUDP: false })
      vManager = new VideoStream(settings)
      assert.equal(vManager.videoSettings.transport, 'RTSP')

      settings.setValue('camera.videoSettings', { device: '/dev/video0' })
      assert.equal(new VideoStream(settings).videoSettings.transport, 'RTSP')
    })

    it('keeps a saved transport and stream fields, and saves them', function () {
      settings.clear()
      settings.setValue('camera.videoSettings', { device: '/dev/video0', transport: 'off', useUDP: true, streamWidth: 640, streamHeight: 360, streamFps: 10 })
      const vManager = new VideoStream(settings)
      assert.equal(vManager.videoSettings.transport, 'off')
      assert.equal(vManager.videoSettings.streamWidth, 640)
      vManager.saveSettings()
      const saved = settings.value('camera.videoSettings')
      assert.equal(saved.transport, 'off')
      assert.equal(saved.streamFps, 10)
      assert.equal(saved.useUDP, undefined)
    })

    it('reports the transport and stream selection to the UI', function (done) {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.videoSettings = VideoStream.normalizeVideoSettings({ device: 'imx415', transport: 'off', streamWidth: 640, streamHeight: 360, streamFps: 10, compression: 'H265' })
      vManager.visionBuffer = VideoStream.normalizeVision({ enabled: true })
      vManager.devices = [{ value: 'imx415', label: 'CSI imx415', caps: [] }]
      vManager.deviceStream = { kill: () => {} }
      vManager.getVideoDevices(function (err, data) {
        assert.equal(err, null)
        assert.equal(data.selectedTransport, 'off')
        assert.equal(data.selectedUseUDP, false)
        assert.equal(data.visionSettings.enabled, true)
        assert.equal(data.streamSelection, data.streamingSelection)
        assert.equal(data.streamSelection.streamWidth, 640)
        assert.equal(data.streamSelection.streamFps, 10)
        assert.equal(data.streamSelection.transport, 'off')
        assert.equal(data.streamSelection.compression, 'H265')
        done()
      })
    })
  })

  describe('compression options', function () {
    it('labels H.265 with its encoder type and keeps it selectable', function () {
      const software = VideoStream.compressionOptions({ H264: 'software', H265: 'software' })
      assert.deepEqual(software.map(o => [o.value, o.label, o.disabled]), [['H264', 'H.264', false], ['H265', 'H.265 (software)', false]])
      const hardware = VideoStream.compressionOptions({ H264: 'hardware', H265: 'hardware' })
      assert.equal(hardware[1].label, 'H.265 (hardware)')
      assert.equal(hardware[1].disabled, false)
      assert.equal(hardware[1].encoder, 'hardware')
    })

    it('disables H.265 only when no encoder exists', function () {
      const none = VideoStream.compressionOptions({ H264: 'software', H265: null })
      assert.equal(none[1].disabled, true)
      assert.match(none[1].label, /not available/)
    })

    it('does not label the codecs when the encoders are unknown', function () {
      const unknown = VideoStream.compressionOptions(null)
      assert.deepEqual(unknown.map(o => [o.label, o.disabled]), [['H.264', false], ['H.265', false]])
    })

    it('prefers the encoders reported for the selected device', function () {
      const vManager = new VideoStream(settings)
      vManager.encoders = { H264: 'hardware', H265: 'software' }
      vManager.devices = [
        { value: '/dev/video0', caps: [], encoders: { H264: 'software', H265: 'software' } },
        { value: '/base/soc/i2c0mux/i2c@1/imx219@10', caps: [] }
      ]
      vManager.videoSettings = { device: '/dev/video0' }
      assert.deepEqual(vManager.videoExtras().encoders, { H264: 'software', H265: 'software' })
      assert.equal(vManager.videoExtras().compressionOptions[0].encoder, 'software')
      vManager.videoSettings = { device: '/base/soc/i2c0mux/i2c@1/imx219@10' }
      assert.deepEqual(vManager.videoExtras().encoders, { H264: 'hardware', H265: 'software' })
    })
  })

})
