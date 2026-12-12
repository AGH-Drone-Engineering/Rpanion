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
    // getVideoDevices() must report whether the camera is recording right now, so the
    // "Stop Recording" button on page load/refresh reflects reality.
    settings.clear()
    const vManager = new VideoStream(settings)

    vManager.deviceStream = { kill: () => {} } // simulate an active process
    vManager.devices = [{ value: 'imx415', label: 'CSI imx415', caps: [] }]
    vManager.videoSettings = { device: 'imx415' }
    vManager.recording = true

    vManager.getVideoDevices(function (err, data) {
      assert.equal(data.selectedIsRecording, true)
      done()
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
    assert.equal(options.length, 3)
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
    vManager.cameraMode = 'image'
    vManager.videoSettings = { width: 1920, height: 1080 }

    // Test Save
    vManager.saveSettings()
    assert.equal(settings.value('camera.active'), true)
    assert.equal(settings.value('camera.mavMode'), 'image')
    assert.deepEqual(settings.value('camera.videoSettings'), { width: 1920, height: 1080 })

    // Test Reset
    vManager.resetCamera()
    assert.equal(vManager.active, false)
    assert.equal(vManager.videoSettings, null)
    assert.equal(vManager.cameraMode, 'video')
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
    procA.stdout.emit('data', Buffer.from('first output\n'))
    assert.equal(vManager.active, true, "Mode A should be marked active once ready")

    // ...then a restart happens: a NEW process ('Mode B') is spawned and
    // becomes ready, superseding procA (this.deviceStream reassigned).
    const procB = makeFakeProc()
    vManager.deviceStream = procB
    vManager.setupStreamEvents('Mode B', () => {})
    procB.stdout.emit('data', Buffer.from('first output\n'))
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
      vManager.setupStreamEvents('Streaming', () => {})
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
      proc.stdout.emit('data', Buffer.from('Recording started to /m/RPN2.mp4\n'))
      proc.stdout.emit('data', Buffer.from('Recording saved to /m/RPN2.mp4\n'))
      assert.deepEqual(saved, ['/m/RPN2.mp4', '/m/RPN2.mp4'])
      assert.deepEqual(changed, ['media', 'media'])
      assert.equal(vManager.lastSavedFile, '/m/RPN2.mp4')
    })

    it('takes the whole rest of the line as the path, also with spaces or split across chunks', function () {
      const { proc, saved } = setup()
      proc.stdout.emit('data', Buffer.from('Photo saved to /m/flight 01/RPN1.jpg\nRecording started to /m/a b/RP'))
      proc.stdout.emit('data', Buffer.from('N2.mp4\n'))
      assert.deepEqual(saved, ['/m/flight 01/RPN1.jpg', '/m/a b/RPN2.mp4'])
    })

    it('reports a recording stopped without a command once', function () {
      const { vManager, proc, saved, changed } = setup()
      vManager.recording = true
      proc.stdout.emit('data', Buffer.from('Recording stopped (disk space low) - live stream continues.\n'))
      assert.deepEqual(saved, [])
      assert.deepEqual(changed, ['media'])
      assert.equal(vManager.recording, false)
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

  it('#sendCameraInformation()', function (done) {
    settings.clear()
    const vManager = new VideoStream(settings)

    // Mock settings to ensure model name extraction works
    vManager.videoSettings = { device: 'imx219' }

    vManager.eventEmitter.on('camerainfo', (msg, sysId, compId) => {
      // Decode vendor name (plain byte array to string)
      const vendorText = String.fromCharCode(...msg.vendorName).replace(/\0/g, '')
      assert.equal(vendorText, 'Rpanion')
      assert.equal(msg.flags, common.CameraCapFlags.CAPTURE_IMAGE | common.CameraCapFlags.CAPTURE_VIDEO | common.CameraCapFlags.HAS_VIDEO_STREAM |
        common.CameraCapFlags.HAS_MODES | common.CameraCapFlags.CAN_CAPTURE_IMAGE_IN_VIDEO_MODE | common.CameraCapFlags.CAN_CAPTURE_VIDEO_IN_IMAGE_MODE)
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

    // Test image mode
    vManager.cameraMode = 'image'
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
        '--bitrate=1100', '--rotation=0', '--fps=30', '--transport=RTSP', '--udp=0', '--compression=H264',
        '--media-dir=' + logpaths.mediaDir
      ])
    })

    it('passes the media destination for recordings started through the control socket', function () {
      const args = manager({ ...base, mediaDestination: 'flight 01' }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(args.includes('--media-dir=' + path.join(logpaths.mediaDir, 'flight 01')))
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
      // Same arguments as master plus --media-dir; master listed --transport twice, here it is passed once
      const preBranch = [
        '-u', './python/video-server.py', '--video=/dev/video0', '--height=720', '--width=1280', '--format=image/jpeg',
        '--bitrate=1100', '--rotation=0', '--fps=30', '--transport=RTSP', '--udp=0', '--compression=H264',
        '--media-dir=' + logpaths.mediaDir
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
    it('labels H.265 without the encoder type and keeps it selectable', function () {
      const software = VideoStream.compressionOptions({ H264: 'software', H265: 'software' })
      assert.deepEqual(software.map(o => [o.value, o.label, o.disabled]), [['H264', 'H.264', false], ['H265', 'H.265', false]])
      const hardware = VideoStream.compressionOptions({ H264: 'hardware', H265: 'hardware' })
      assert.equal(hardware[1].label, 'H.265')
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

  describe('video device scan result', function () {
    const MESA = 'Failed to create /nonexistent for shader cache (Permission denied)---disabling.\n'
    const GSTCAPS_JSON = '{"devices": [{"label": "CSI imx708", "value": "/base/axi/imx708", "caps": [{"label": "1280x720", "value": "1280x720xx-raw", "width": 1280, "height": 720, "format": "video/x-raw", "fps": [{"label": "30", "value": 30}], "fpsmax": 30}]}], "encoders": {"H264": "hardware", "H265": "software"}}'

    // exec(command[, options], callback) replacement
    const fakeExec = (error, stdout, stderr) => (...args) => {
      const callback = args.pop()
      setImmediate(() => callback(error, stdout, stderr))
    }

    it('returns the devices when gstcaps.py exits 0 with only the Mesa line on stderr', function (done) {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.execCommand = fakeExec(null, GSTCAPS_JSON, MESA)
      vManager.getVideoDevices((err, data) => {
        assert.equal(err, null)
        assert.equal(data.devices[0].value, '/base/axi/imx708')
        assert.deepEqual(vManager.encoders, { H264: 'hardware', H265: 'software' })
        done()
      })
    })

    it('returns an error when gstcaps.py exits non-zero', function (done) {
      settings.clear()
      const vManager = new VideoStream(settings)
      const error = Object.assign(new Error('Command failed'), { code: 1 })
      vManager.execCommand = fakeExec(error, GSTCAPS_JSON, 'Traceback\n')
      vManager.getVideoDevices((err, data) => {
        assert.ok(err)
        assert.deepEqual(data.devices, [])
        done()
      })
    })

    it('returns an error when stdout is not the device JSON', function (done) {
      settings.clear()
      const vManager = new VideoStream(settings)
      vManager.execCommand = fakeExec(null, 'not json', '')
      vManager.getVideoDevices((err, data) => {
        assert.ok(err)
        assert.deepEqual(data.devices, [])
        vManager.execCommand = fakeExec(null, '{"encoders": {}}', '')
        vManager.getVideoDevices((err2) => {
          assert.ok(err2)
          done()
        })
      })
    })
  })

  describe('wfb transport', function () {
    const WFB = {
      device: '/dev/video0', width: 1280, height: 720, format: 'image/jpeg', bitrate: 1100, fps: 30, rotation: 0,
      transport: 'wfb', useUDPIP: '10.0.0.5', useUDPPort: 5600, compression: 'H264'
    }
    function manager (saved = WFB) {
      settings.clear()
      settings.setValue('camera.videoSettings', saved)
      const vManager = new VideoStream(settings)
      vManager.videoSettings = VideoStream.normalizeVideoSettings(saved)
      return vManager
    }

    it('keeps the wfb transport', function () {
      assert.equal(VideoStream.transportOf({ transport: 'wfb' }), 'wfb')
      assert.equal(VideoStream.transportFromBody({ transport: 'wfb' }), 'wfb')
    })

    it('lists wfb-ng as a transport option', function () {
      const vManager = manager()
      assert.ok(vManager.getTransportOptions().some(o => o.value === 'wfb' && o.label === 'wfb-ng'))
      assert.deepEqual(vManager.getTransportSelect('wfb'), { value: 'wfb', label: 'wfb-ng' })
    })

    it('pushes RTP to the wfb-ng video port with the wfb payloader', function () {
      const args = manager().buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(args.includes('--transport=RTP'))
      assert.ok(args.includes('--udp=127.0.0.1:5602'))
      assert.ok(args.includes('--wfb'))
      assert.equal(args.filter(a => a.startsWith('--udp=')).length, 1)
      const rtp = manager({ ...WFB, transport: 'RTP' }).buildStreamingArgs('/dev/video0', 'image/jpeg')
      assert.ok(!rtp.includes('--wfb'))
    })

    it('does not start while wfb-ng is disabled', function (done) {
      const vManager = manager()
      let spawned = 0
      vManager.spawnProcess = () => { spawned++ }
      assert.equal(vManager.wfbEnabled, false)
      vManager.startCamera((err) => {
        assert.equal(err, 'wfb-ng disabled')
        assert.equal(spawned, 0)
        done()
      })
    })

    it('advertises no stream information', function () {
      const vManager = manager()
      const received = []
      vManager.eventEmitter.on('videostreaminfo', (msg) => received.push(msg))
      vManager.sendVideoStreamInformation(1, 1, 1)
      assert.equal(received.length, 0)
    })

    it('starts the saved active camera when wfb-ng is enabled', function () {
      const vManager = manager()
      settings.setValue('camera.active', true)
      let starts = 0
      vManager.startCamera = () => { starts++ }
      vManager.setWfbEnabled(true)
      assert.equal(vManager.wfbEnabled, true)
      assert.equal(starts, 1)
    })

    it('start:false only sets the flag', function () {
      const vManager = manager()
      settings.setValue('camera.active', true)
      const calls = []
      vManager.startCamera = () => calls.push('start')
      vManager.stopCamera = () => calls.push('stop')
      vManager.setWfbEnabled(true, { start: false })
      assert.equal(vManager.wfbEnabled, true)
      vManager.setWfbEnabled(false, { start: false })
      assert.equal(vManager.wfbEnabled, false)
      assert.deepStrictEqual(calls, [])
    })

    it('does not start when the camera is not saved active, the transport is not wfb or a process runs', function () {
      let vManager = manager()
      let starts = 0
      vManager.startCamera = () => { starts++ }
      settings.setValue('camera.active', false)
      vManager.setWfbEnabled(true)
      vManager = manager({ ...WFB, transport: 'RTSP' })
      settings.setValue('camera.active', true)
      vManager.startCamera = () => { starts++ }
      vManager.setWfbEnabled(true)
      vManager = manager()
      settings.setValue('camera.active', true)
      vManager.startCamera = () => { starts++ }
      vManager.deviceStream = { killed: false, closed: false }
      vManager.setWfbEnabled(true)
      assert.equal(starts, 0)
    })

    it('stops the camera without changing the saved state when wfb-ng is disabled', function () {
      const vManager = manager()
      vManager.setWfbEnabled(true)
      settings.setValue('camera.active', true)
      const calls = []
      vManager.stopCamera = (...a) => { calls.push(a) }
      vManager.setWfbEnabled(false)
      assert.equal(vManager.wfbEnabled, false)
      assert.equal(calls.length, 1)
      assert.equal(calls[0][0], false)
      assert.equal(settings.value('camera.active'), true)
    })

    it('leaves a non-wfb camera running when wfb-ng is disabled', function () {
      const vManager = manager({ ...WFB, transport: 'RTP' })
      let stops = 0
      vManager.stopCamera = () => { stops++ }
      vManager.setWfbEnabled(false)
      assert.equal(stops, 0)
    })
  })

  describe('camera start at server start', function () {
    const SAVED = { device: '/dev/video0', width: 1280, height: 720, format: 'video/x-raw', fps: 30, bitrate: 1100, rotation: 0 }
    const VISION = { enabled: true, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' }

    // Saved configuration of a camera that was running at shutdown
    const savedManager = () => {
      settings.clear()
      settings.setValue('camera.active', false)
      settings.setValue('camera.useHeartbeat', true)
      settings.setValue('camera.videoSettings', SAVED)
      settings.setValue('camera.visionBuffer', VISION)
      const vManager = new VideoStream(settings)
      settings.setValue('camera.active', true)
      vManager.delays = []
      vManager.setTimer = (fn, ms) => { vManager.delays.push(ms); setImmediate(fn) }
      return vManager
    }

    const assertSettingsKept = () => {
      assert.equal(settings.value('camera.active'), true)
      assert.equal(settings.value('camera.useHeartbeat'), true)
      assert.deepEqual(settings.value('camera.videoSettings'), SAVED)
      assert.deepEqual(settings.value('camera.visionBuffer'), VISION)
    }

    it('retries after a failed device scan and starts the camera', async function () {
      const vManager = savedManager()
      let scans = 0
      vManager.getVideoDevices = (cb) => setImmediate(() => cb(++scans === 1 ? 'scan failed' : null, {}))
      let starts = 0
      vManager.startCamera = (cb) => { starts++; setImmediate(() => cb(null, { active: true })) }

      await vManager.initialize()

      assert.equal(scans, 2)
      assert.equal(starts, 1)
      assert.deepEqual(vManager.delays, [5000])
      assert.equal(vManager.active, true)
      assert.deepEqual(vManager.videoSettings, VideoStream.normalizeVideoSettings(SAVED))
      assertSettingsKept()
    })

    it('keeps the saved settings when every attempt fails', async function () {
      const vManager = savedManager()
      let scans = 0
      vManager.getVideoDevices = (cb) => setImmediate(() => { scans++; cb(null, {}) })
      vManager.startCamera = (cb) => setImmediate(() => cb(new Error('Streaming exited immediately (Code: 1)')))

      await vManager.initialize()

      assert.equal(scans, 3)
      assert.deepEqual(vManager.delays, [5000, 5000])
      assert.equal(vManager.active, false)
      assert.deepEqual(vManager.videoSettings, VideoStream.normalizeVideoSettings(SAVED))
      assert.deepEqual(vManager.visionBuffer, VISION)
      assertSettingsKept()
    })

    it('stops retrying after a stop during the wait', async function () {
      const vManager = savedManager()
      let scans = 0
      vManager.getVideoDevices = (cb) => setImmediate(() => { scans++; cb('scan failed', {}) })
      vManager.setTimer = (fn) => { vManager.startGeneration++; setImmediate(fn) }

      await vManager.initialize()

      assert.equal(scans, 1)
      assertSettingsKept()
    })
  })

})
