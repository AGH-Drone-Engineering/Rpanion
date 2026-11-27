const assert = require('assert')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { minimal, common } = require('node-mavlink')
const settings = require('settings-store')
const logpaths = require('./paths')
const VideoStream = require('./videostream')

try {
  settings.clear()
} catch (_) {
  settings.init({ appName: 'rpanion-server-test', reverseDNS: 'com.rpanion.test', filename: path.join(os.tmpdir(), 'rpanion-videostream-test-settings.json') })
}

// A manager with a running fake pipeline process whose stdin records the written lines
function makeRig (over = {}) {
  settings.clear()
  const vManager = new VideoStream(settings)
  vManager.ensureMediaDirectoryWritable = () => true
  vManager.videoSettings = VideoStream.normalizeVideoSettings({
    device: '/base/soc/i2c@1/imx415@1a', width: 1920, height: 1080, format: 'video/x-raw', bitrate: 1100, fps: 30, rotation: 0,
    transport: 'RTSP', useUDPIP: '127.0.0.1', useUDPPort: 5600, compression: 'H264', mediaDestination: 'flight_01', ...over
  })
  const stdin = new EventEmitter()
  stdin.lines = []
  stdin.write = (line) => { stdin.lines.push(line) }
  const proc = new EventEmitter()
  proc.stdin = stdin
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.kill = () => {}
  vManager.deviceStream = proc
  vManager.active = true
  const acks = []
  vManager.eventEmitter.on('camera_command_ack', (commandId, sysId, compId, target, result) => acks.push({ commandId, result }))
  const calls = []
  vManager.stopCamera = (save, cb) => { calls.push('stopCamera'); if (cb) cb(null, false) }
  const failures = []
  vManager.eventEmitter.on('camerafailure', (line) => failures.push(line))
  const out = (text) => proc.stdout.emit('data', Buffer.from(text))
  return { vManager, proc, stdin, acks, calls, failures, out }
}

const packet = { header: { msgid: common.CommandLong.MSG_ID, sysid: 1, compid: 1 } }
const command = (cmd, over = {}) => ({ targetComponent: minimal.MavComponent.CAMERA, command: cmd, _param1: 0, ...over })
const mediaDir = (sub) => (sub ? path.join(logpaths.mediaDir, sub) : logpaths.mediaDir)
const position = { lat: 50.1, lon: 19.9, alt: 250.5, relAlt: 10.2 }

describe('Photos and recording through the camera pipeline', function () {
  describe('stdin commands', function () {
    it('captureStillPhoto() sends photo <lat> <lon> <alt> <dir>', function () {
      const { vManager, stdin } = makeRig()
      assert.equal(vManager.captureStillPhoto(null, null, null, position), true)
      assert.deepEqual(stdin.lines, [`photo 50.1 19.9 250.5 ${mediaDir('flight_01')}\n`])
    })

    it('sends nan without a position, without a fix and for an unknown altitude', function () {
      const { vManager, stdin } = makeRig()
      vManager.captureStillPhoto(null, null, null, null)
      vManager.captureStillPhoto(null, null, null, { lat: 0, lon: 0, alt: 0, relAlt: 0 })
      vManager.captureStillPhoto(null, null, null, { lat: -33.5, lon: 151, alt: null, relAlt: null })
      assert.deepEqual(stdin.lines, [
        `photo nan nan nan ${mediaDir('flight_01')}\n`,
        `photo nan nan nan ${mediaDir('flight_01')}\n`,
        `photo -33.5 151 nan ${mediaDir('flight_01')}\n`
      ])
    })

    it('keeps the directory with spaces at the end of the line', function () {
      const { vManager, stdin } = makeRig({ mediaDestination: 'flight 01' })
      vManager.captureStillPhoto(null, null, null, null)
      vManager.startVideoRecording()
      assert.deepEqual(stdin.lines, [`photo nan nan nan ${mediaDir('flight 01')}\n`, `record start ${mediaDir('flight 01')}\n`])
    })

    it('photos go to the media root when no destination is set', function () {
      const { vManager, stdin } = makeRig({ mediaDestination: null })
      vManager.captureStillPhoto(null, null, null, null)
      assert.deepEqual(stdin.lines, [`photo nan nan nan ${logpaths.mediaDir}\n`])
    })

    it('sends one photo command per request and counts only saved photos', function () {
      const { vManager, stdin } = makeRig()
      vManager.captureStillPhoto(null, null, null, null)
      vManager.captureStillPhoto(null, null, null, null)
      vManager.captureStillPhoto(null, null, null, null)
      assert.equal(stdin.lines.length, 3)
      assert.equal(vManager.photoSeq, 0)
    })

    it('toggleVideoRecording() sends record start <dir>, then record stop once recording', function () {
      const { vManager, stdin, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      assert.equal(vManager.toggleVideoRecording(), true)
      out('Recording started to /m/RPN1.mp4\n')
      assert.equal(vManager.recording, true)
      assert.equal(vManager.toggleVideoRecording(), true)
      assert.deepEqual(stdin.lines, [`record start ${mediaDir('flight_01')}\n`, 'record stop\n'])
    })

    it('toggles from the command sent, not from the state reported before its reply', function () {
      const { vManager, stdin, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      vManager.toggleVideoRecording()
      // second click before "Recording started to"
      vManager.toggleVideoRecording()
      out('STREAM {"clients": 0, "recording": false}\n')
      vManager.toggleVideoRecording()
      assert.deepEqual(stdin.lines.map(l => l.split(' /')[0].trim()), ['record start', 'record stop', 'record start'])
      out('Recording start failed: previous recording is being finalized\n')
      assert.equal(vManager.recordingIntent(), false)
      vManager.toggleVideoRecording()
      assert.equal(stdin.lines.length, 4)
      assert.ok(stdin.lines[3].startsWith('record start '))
    })

    it('refuses a media destination with a line break', function () {
      const { vManager, stdin, acks } = makeRig({ mediaDestination: 'a\nrecord stop' })
      assert.equal(vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE), false)
      assert.equal(vManager.startVideoRecording(), false)
      assert.deepEqual(stdin.lines, [])
      assert.equal(acks[0].result, 4)
    })

    it('refuses a media directory that is not writable', function () {
      const { vManager, stdin } = makeRig()
      vManager.ensureMediaDirectoryWritable = () => false
      assert.equal(vManager.captureStillPhoto(null, null, null, null), false)
      assert.equal(vManager.startVideoRecording(), false)
      assert.deepEqual(stdin.lines, [])
    })

    it('sends nothing and NACKs a MAVLink capture when the camera is inactive', function () {
      const { vManager, stdin, acks } = makeRig()
      vManager.active = false
      assert.equal(vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE), false)
      assert.equal(vManager.toggleVideoRecording(), false)
      assert.deepEqual(stdin.lines, [])
      assert.deepEqual(acks, [{ commandId: common.MavCmd.IMAGE_START_CAPTURE, result: 4 }])
    })

    it('does not send to a process that has exited', function () {
      const { vManager, proc, stdin } = makeRig()
      proc.exitCode = 1
      assert.equal(vManager.captureStillPhoto(null, null, null, null), false)
      assert.deepEqual(stdin.lines, [])
    })

    it('reports a failed stdin write as a failed capture', function () {
      const { vManager, stdin, acks } = makeRig()
      stdin.write = () => { throw new Error('write after end') }
      assert.equal(vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE), false)
      assert.equal(acks[0].result, 4)
      assert.equal(vManager.photoSeq, 0)
    })
  })

  describe('producer replies', function () {
    function rig () {
      const r = makeRig()
      r.vManager.setupStreamEvents('Streaming', () => {})
      r.captured = []
      r.triggers = []
      r.storage = []
      r.vManager.eventEmitter.on('cameraimagecaptured', (msg) => r.captured.push(msg))
      r.vManager.eventEmitter.on('cameratrigger', (msg) => r.triggers.push(msg.seq))
      r.vManager.eventEmitter.on('storageinfo', () => r.storage.push(1))
      return r
    }

    it('sends CAMERA_TRIGGER and CAMERA_IMAGE_CAPTURED when the photo is saved, in request order', async function () {
      const { vManager, out, captured, triggers, storage, acks, failures } = rig()
      vManager.captureStillPhoto(1, 1, 1, position, common.MavCmd.IMAGE_START_CAPTURE)
      vManager.captureStillPhoto(1, 1, 1, { lat: 50.2, lon: 20.0, alt: 251, relAlt: 11 }, common.MavCmd.IMAGE_START_CAPTURE)
      assert.deepEqual(acks.map(a => a.result), [undefined, undefined])
      assert.deepEqual(captured, [])
      assert.deepEqual(triggers, [])

      out('Photo failed: no frame within 5 s\n')
      assert.equal(captured.length, 1)
      assert.equal(captured[0].captureResult, 0)
      assert.equal(captured[0].imageIndex, -1)
      assert.equal(captured[0].lat, 501000000)
      assert.deepEqual(triggers, [])
      assert.deepEqual(failures, ['Photo failed: no frame within 5 s'])

      out('Photo saved to /m/flight 01/RPN1.jpg\n')
      assert.equal(captured[1].captureResult, 1)
      assert.equal(captured[1].imageIndex, 1)
      assert.equal(captured[1].lat, 502000000)
      assert.equal(captured[1].lon, 200000000)
      assert.equal(captured[1].alt, 251000)
      assert.equal(captured[1].relativeAlt, 11000)
      assert.deepEqual(triggers, [1])
      assert.equal(vManager.photoSeq, 1)
      for (let i = 0; i < 100 && storage.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(storage.length, 1)
    })

    it('reports zero position without a fix', function () {
      const { vManager, out, captured } = rig()
      vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE)
      out('Photo saved to /m/RPN1.jpg\n')
      assert.equal(captured[0].lat, 0)
      assert.equal(captured[0].lon, 0)
      assert.equal(captured[0].imageIndex, 1)
    })

    it('fails the photos still pending when the process exits', function () {
      const { vManager, proc, captured, failures } = rig()
      vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE)
      proc.stopRequested = true
      proc.emit('close', 0)
      assert.deepEqual(captured.map(m => m.captureResult), [0])
      assert.deepEqual(failures, [])
    })

    it('answers the photos of a stopped process from its own replies', function () {
      const { vManager, proc, out, captured, failures } = rig()
      vManager.captureStillPhoto(1, 1, 1, null, common.MavCmd.IMAGE_START_CAPTURE)
      vManager.deviceStream = null
      out('Photo failed: shutting down\n')
      proc.emit('close', 0)
      assert.deepEqual(captured.map(m => m.captureResult), [0])
      assert.deepEqual(failures, [])
    })

    it('shows recording failures, but not a stop when nothing records', function () {
      const { vManager, out, failures } = rig()
      vManager.startVideoRecording()
      out('Recording start failed: free disk space below the minimum\nRecording stop failed: not recording\n')
      out('Recording stop failed: no frames recorded\nCommand failed: unknown command \'x\'\n')
      assert.deepEqual(failures, ['Recording start failed: free disk space below the minimum',
        'Recording stop failed: no frames recorded', 'Command failed: unknown command \'x\''])
      assert.equal(vManager.recordingIntent(), false)
    })

    it('does not keep a command reply as the process error', function () {
      const { proc, out } = rig()
      out('Photo failed: cannot write\nRecording start failed: shutting down\n')
      assert.equal(proc.lastError, undefined)
      out('GStreamer error (src): Could not read\n')
      assert.equal(proc.lastError, 'GStreamer error (src): Could not read')
    })

    it('follows recordings started through the control socket', function () {
      const { vManager, out } = rig()
      const changed = []
      vManager.eventEmitter.on('logschanged', (t) => changed.push(t))
      out('Recording started to /m/RPN3.mp4\n')
      assert.equal(vManager.recording, true)
      out('Recording saved to /m/RPN3.mp4\n')
      assert.equal(vManager.recording, false)
      assert.deepEqual(changed, ['media', 'media'])
    })
  })

  describe('recording state', function () {
    it('follows the recording lines and the STREAM status', function () {
      const { vManager, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      assert.equal(vManager.recording, false)
      out('Recording started to /m/RPN1.mp4\n')
      assert.equal(vManager.recording, true)
      out('Recording saved to /m/RPN1.mp4\n')
      assert.equal(vManager.recording, false)
      out('STREAM {"clients": 0, "encoder": "x264enc", "fallback": false, "recording": true, "streaming": true}\n')
      assert.equal(vManager.recording, true)
      assert.equal(vManager.getPipelineStatus().recording, true)
      out('STREAM {"clients": 0, "encoder": "x264enc", "fallback": false, "recording": false, "streaming": false}\n')
      assert.equal(vManager.recording, false)
      assert.equal(vManager.getPipelineStatus().streaming, false)
    })

    it('clears when the process exits', function () {
      const { vManager, proc, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      out('Recording started to /m/RPN1.mp4\n')
      proc.stopRequested = true
      proc.emit('close', 0)
      assert.equal(vManager.recording, false)
    })

    it('passes the kind of file to the filesaved event', function () {
      const { vManager, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      const events = []
      vManager.eventEmitter.on('filesaved', (file, kind) => events.push([file, kind]))
      out('Photo saved to /m/RPN1.jpg\n')
      out('Recording started to /m/RPN2.mp4\n')
      out('Recording saved to /m/RPN2.mp4\n')
      assert.deepEqual(events, [['/m/RPN1.jpg', 'photo'], ['/m/RPN2.mp4', 'recording_started'], ['/m/RPN2.mp4', 'recording_saved']])
    })

    it('reports the recording state in CAMERA_CAPTURE_STATUS and the status text', function () {
      const { vManager } = makeRig()
      const statuses = []
      vManager.eventEmitter.on('camera_capture_status', (msg) => statuses.push(msg.videoStatus))
      vManager.sendCaptureStatus(1, 1, 1)
      vManager.recording = true
      vManager.sendCaptureStatus(1, 1, 1)
      assert.deepEqual(statuses, [0, 1])
      assert.equal(vManager.getStreamingStatus(), 'Camera is streaming and recording video locally')
      vManager.recording = false
      assert.equal(vManager.getStreamingStatus(), 'Camera is streaming video')
    })
  })

  describe('MAVLink commands with a running pipeline', function () {
    it('IMAGE_START_CAPTURE sends photo without stopping the pipeline', function () {
      const { vManager, stdin, acks, calls } = makeRig()
      vManager.startCamera = () => calls.push('startCamera')
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(calls, [])
      assert.deepEqual(stdin.lines, [`photo nan nan nan ${mediaDir('flight_01')}\n`])
      assert.deepEqual(acks, [{ commandId: common.MavCmd.IMAGE_START_CAPTURE, result: undefined }])
    })

    it('a UI photo emits no digicamcontrol event and no ack', function () {
      const { vManager, acks } = makeRig()
      const events = []
      vManager.eventEmitter.on('digicamcontrol', () => events.push('digicamcontrol'))
      assert.equal(vManager.captureStillPhoto(null, null, null, null), true)
      assert.deepEqual(events, [])
      assert.deepEqual(acks, [])
    })

    it('DO_DIGICAM_CONTROL acks with its command id', function () {
      const { vManager, acks } = makeRig()
      vManager.onMavPacket(packet, command(common.MavCmd.DO_DIGICAM_CONTROL))
      assert.deepEqual(acks, [{ commandId: common.MavCmd.DO_DIGICAM_CONTROL, result: undefined }])
    })

    it('requestStreaming() sends stream off and stream on', function () {
      const { vManager, stdin } = makeRig()
      assert.deepEqual(vManager.requestStreaming(false), { status: 200, error: null })
      assert.deepEqual(vManager.requestStreaming(true), { status: 200, error: null })
      assert.deepEqual(stdin.lines, ['stream off\n', 'stream on\n'])
      assert.equal(vManager.streamEnabled, true)
    })

    it('requestStreaming() returns 400 for an inactive camera', function () {
      const { vManager, stdin } = makeRig()
      vManager.active = false
      assert.equal(vManager.requestStreaming(false).status, 400)
      assert.deepEqual(stdin.lines, [])
    })

    it('requestStreaming() returns 400 with the transport off', function () {
      const { vManager, stdin } = makeRig({ transport: 'off' })
      assert.equal(vManager.requestStreaming(false).status, 400)
      assert.deepEqual(stdin.lines, [])
    })

    it('requestStreaming() returns 500 when the command cannot be written', function () {
      const { vManager, stdin } = makeRig()
      stdin.write = () => { throw new Error('EPIPE') }
      assert.equal(vManager.requestStreaming(false).status, 500)
      assert.equal(vManager.streamEnabled, true)
    })

    it('DO_DIGICAM_CONTROL sends photo without stopping the pipeline', function () {
      const { vManager, stdin, calls } = makeRig()
      vManager.onMavPacket(packet, command(common.MavCmd.DO_DIGICAM_CONTROL))
      assert.deepEqual(calls, [])
      assert.equal(stdin.lines.length, 1)
    })

    it('VIDEO_START_CAPTURE sends record start without stopping the pipeline', function () {
      const { vManager, stdin, acks, calls } = makeRig()
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_CAPTURE))
      assert.deepEqual(calls, [])
      assert.deepEqual(stdin.lines, [`record start ${mediaDir('flight_01')}\n`])
      assert.deepEqual(acks, [{ commandId: common.MavCmd.VIDEO_START_CAPTURE, result: 0 }])
    })

    it('VIDEO_START_CAPTURE while recording sends nothing and is accepted', function () {
      const { vManager, stdin, acks } = makeRig()
      vManager.recording = true
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_CAPTURE))
      assert.deepEqual(stdin.lines, [])
      assert.deepEqual(acks, [{ commandId: common.MavCmd.VIDEO_START_CAPTURE, result: 0 }])
    })

    it('VIDEO_STOP_CAPTURE always sends record stop', function () {
      const { vManager, stdin, acks } = makeRig()
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_CAPTURE))
      vManager.recording = true
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_CAPTURE))
      assert.deepEqual(stdin.lines, ['record stop\n', 'record stop\n'])
      assert.deepEqual(acks.map(a => a.result), [undefined, undefined])
    })

    it('VIDEO_STOP_CAPTURE without a camera is accepted', function () {
      const { vManager, stdin, acks } = makeRig()
      vManager.active = false
      vManager.deviceStream = null
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_CAPTURE))
      assert.deepEqual(stdin.lines, [])
      assert.equal(acks.length, 1)
    })

    it('sends the vehicle position of the flight controller with the photo', function () {
      const { vManager, stdin } = makeRig()
      vManager.setFlightControllerManager({ getSystemStatus: () => ({ vehiclePosition: position }) })
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(stdin.lines, [`photo 50.1 19.9 250.5 ${mediaDir('flight_01')}\n`])
    })

    it('VIDEO_STOP_STREAMING stops sending the stream only, VIDEO_START_STREAMING resumes it', function () {
      const { vManager, stdin, acks, calls } = makeRig()
      const flags = []
      vManager.eventEmitter.on('videostreaminfo', (msg) => flags.push(msg.flags))
      vManager.deviceAddresses = ['rtsp://10.0.0.2:8554/x']
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_STREAMING))
      assert.deepEqual(stdin.lines, ['stream off\n'])
      assert.deepEqual(calls, [])
      assert.equal(vManager.active, true)
      assert.equal(vManager.getStreamingStatus(), 'Camera is active, stream is off')
      vManager.sendVideoStreamInformation(1, 1, 1)
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_STREAMING))
      assert.deepEqual(stdin.lines, ['stream off\n', 'stream on\n'])
      vManager.sendVideoStreamInformation(1, 1, 1)
      assert.deepEqual(flags, [0, 1])
      assert.deepEqual(acks.map(a => [a.commandId, a.result]), [
        [common.MavCmd.VIDEO_STOP_STREAMING, 0], [common.MavCmd.VIDEO_START_STREAMING, 0]])
    })

    it('VIDEO_STOP_STREAMING without a camera is accepted', function () {
      const { vManager, stdin, acks } = makeRig()
      vManager.active = false
      vManager.deviceStream = null
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_STREAMING))
      assert.deepEqual(stdin.lines, [])
      assert.deepEqual(acks.map(a => a.result), [0])
    })

    it('sends stream off again to a restarted process', function () {
      const { vManager, stdin, out } = makeRig()
      vManager.setupStreamEvents('Streaming', () => {})
      vManager.setStreaming(false)
      out('Streaming ready\n')
      assert.deepEqual(stdin.lines, ['stream off\n', 'stream off\n'])
    })
  })

  describe('MAVLink commands with the pipeline stopped', function () {
    // startVideoStreaming() is replaced; startCamera() and its start tracking are the real ones
    function stoppedRig ({ hold = false } = {}) {
      const rig = makeRig()
      rig.vManager.active = false
      rig.vManager.deviceStream = null
      rig.pending = []
      rig.vManager.startVideoStreaming = async (cb) => {
        rig.calls.push('startCamera')
        const ready = (err) => {
          if (!err) {
            rig.vManager.active = true
            rig.vManager.deviceStream = rig.proc
          }
          cb(err || null)
        }
        if (hold) rig.pending.push(ready)
        else ready()
      }
      return rig
    }

    it('starts the pipeline, then sends the photo command', function () {
      const { vManager, stdin, acks, calls } = stoppedRig()
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(calls, ['startCamera'])
      assert.deepEqual(stdin.lines, [`photo nan nan nan ${mediaDir('flight_01')}\n`])
      assert.deepEqual(acks.map(a => a.result), [5, undefined])
    })

    it('starts the pipeline, then sends record start', function () {
      const { vManager, stdin, acks, calls } = stoppedRig()
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_CAPTURE))
      assert.deepEqual(calls, ['startCamera'])
      assert.deepEqual(stdin.lines, [`record start ${mediaDir('flight_01')}\n`])
      assert.deepEqual(acks.map(a => a.result), [5, 0])
    })

    it('VIDEO_START_STREAMING starts the pipeline and is accepted', function () {
      const { vManager, acks, calls, stdin } = stoppedRig()
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_STREAMING))
      assert.deepEqual(calls, ['startCamera'])
      assert.deepEqual(stdin.lines, ['stream on\n'])
      assert.deepEqual(acks.map(a => a.result), [5, 0])
    })

    it('NACKs with FAILED when the start fails and sends no command', function () {
      const { vManager, stdin, acks } = stoppedRig()
      vManager.startVideoStreaming = async (cb) => cb(new Error('no camera'))
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(acks.map(a => a.result), [5, 4])
      assert.deepEqual(stdin.lines, [])
      assert.equal(vManager.startInProgress, false)
    })

    it('queues a command during a start made elsewhere and runs it once the pipeline is up', async function () {
      const rig = stoppedRig({ hold: true })
      const { vManager, stdin, acks, calls } = rig
      let uiResult = null
      vManager.startCamera((err) => { uiResult = err })
      await Promise.resolve()
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_CAPTURE))
      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_STOP_STREAMING))
      assert.deepEqual(calls, ['startCamera'])
      assert.deepEqual(stdin.lines, [])
      assert.deepEqual(acks.map(a => a.result), [5, 5])
      rig.pending[0]()
      assert.equal(uiResult, null)
      assert.equal(vManager.startInProgress, false)
      assert.deepEqual(stdin.lines.map(l => l.split(' ')[0] + ' ' + l.split(' ')[1].trim()),
        ['photo nan', 'record start', 'stream off'])
      assert.deepEqual(acks.map(a => a.result), [5, 5, undefined, 0, 0])
    })

    it('answers a queued command with TEMPORARILY_REJECTED when that start fails, and its own start with FAILED', async function () {
      const rig = stoppedRig({ hold: true })
      const { vManager, stdin, acks, calls } = rig
      vManager.startCamera(() => {})
      await Promise.resolve()
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      rig.pending[0](new Error('no camera'))
      assert.deepEqual(acks.map(a => a.result), [5, 1])
      assert.deepEqual(stdin.lines, [])

      vManager.onMavPacket(packet, command(common.MavCmd.VIDEO_START_CAPTURE))
      assert.deepEqual(calls, ['startCamera', 'startCamera'])
      rig.pending[1](new Error('no camera'))
      assert.deepEqual(acks.map(a => a.result), [5, 1, 5, 4])
      assert.equal(vManager.startInProgress, false)
    })

    it('rejects a command while the pipeline is restarting', function () {
      const { vManager, acks, calls } = stoppedRig()
      vManager.restarting = true
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(acks.map(a => a.result), [1])
      assert.deepEqual(calls, [])
    })

    it('starts with default settings built from the first device when none are saved', function () {
      const { vManager, calls } = stoppedRig()
      vManager.videoSettings = null
      vManager.devices = [{ value: 'imx415', label: 'CSI imx415', caps: [{ value: '1920x1080xYUV420', width: 1920, height: 1080, format: 'YUV420', fpsmax: '30', fps: [] }] }]
      vManager.onMavPacket(packet, command(common.MavCmd.IMAGE_START_CAPTURE))
      assert.deepEqual(calls, ['startCamera'])
      assert.equal(vManager.videoSettings.device, 'imx415')
      assert.equal(vManager.videoSettings.fps, 30)
      assert.equal(vManager.videoSettings.transport, 'RTSP')
      assert.deepEqual(settings.value('camera.videoSettings'), vManager.videoSettings)
    })

    it('defaults to MJPEG 1280x720 at its highest rate when the device offers it', function () {
      const { vManager } = stoppedRig()
      vManager.videoSettings = null
      vManager.devices = [{
        value: '/dev/video0',
        label: 'USB cam',
        caps: [
          { value: '1920x1080xx-raw', width: 1920, height: 1080, format: 'video/x-raw', fpsmax: 5, fps: [] },
          { value: '1280x720ximage/jpeg', width: 1280, height: 720, format: 'image/jpeg', fpsmax: 0, fps: [{ value: '15', label: '15 fps' }, { value: '30', label: '30 fps' }, { value: '5', label: '5 fps' }] }
        ]
      }]
      vManager.ensureDefaultStreamingSettings()
      assert.equal(vManager.videoSettings.width, 1280)
      assert.equal(vManager.videoSettings.height, 720)
      assert.equal(vManager.videoSettings.format, 'image/jpeg')
      assert.equal(vManager.videoSettings.fps, 30)
    })

    it('startWithSavedSettings starts with the saved settings', function () {
      const { vManager } = stoppedRig()
      const saved = vManager.videoSettings = { device: '/dev/video9', width: 640, height: 480 }
      let started = 0
      vManager.startCamera = (cb) => { started++; cb(null, { active: true }) }
      vManager.startWithSavedSettings((err, result) => {
        assert.equal(err, null)
        assert.deepEqual(result, { active: true })
      })
      assert.equal(started, 1)
      assert.strictEqual(vManager.videoSettings, saved)
    })

    it('startWithSavedSettings fails without saved settings or a camera', function () {
      const { vManager } = stoppedRig()
      vManager.videoSettings = null
      vManager.devices = []
      vManager.startCamera = () => assert.fail('startCamera called')
      let error = null
      vManager.startWithSavedSettings((err) => { error = err })
      assert.equal(error.message, 'No camera found')
    })

    it('keeps the first mode when the device has no MJPEG 1280x720', function () {
      const { vManager } = stoppedRig()
      vManager.videoSettings = null
      vManager.devices = [{
        value: '/dev/video0',
        label: 'USB cam',
        caps: [
          { value: '640x480xx-raw', width: 640, height: 480, format: 'video/x-raw', fpsmax: 0, fps: [{ value: '30', label: '30 fps' }, { value: '15', label: '15 fps' }] },
          { value: '1280x720xx-raw', width: 1280, height: 720, format: 'video/x-raw', fpsmax: 10, fps: [] }
        ]
      }]
      vManager.ensureDefaultStreamingSettings()
      assert.equal(vManager.videoSettings.width, 640)
      assert.equal(vManager.videoSettings.format, 'video/x-raw')
      assert.equal(vManager.videoSettings.fps, 30)
    })
  })

  describe('SET_CAMERA_MODE and the reported mode', function () {
    it('stores the mode, acknowledges and does not touch the process', function () {
      const { vManager, acks, calls, stdin } = makeRig()
      vManager.startCamera = () => calls.push('startCamera')
      const reported = []
      vManager.eventEmitter.on('camerasettings', (msg) => reported.push(msg.modeId))

      vManager.onMavPacket(packet, command(common.MavCmd.SET_CAMERA_MODE, { _param2: common.CameraMode.IMAGE }))
      assert.equal(vManager.cameraMode, 'image')
      assert.equal(settings.value('camera.mavMode'), 'image')
      vManager.sendCameraSettings(1, 1, 1)

      vManager.onMavPacket(packet, command(common.MavCmd.SET_CAMERA_MODE, { _param2: common.CameraMode.VIDEO }))
      assert.equal(vManager.cameraMode, 'video')
      vManager.sendCameraSettings(1, 1, 1)

      assert.deepEqual(reported, [0, 1])
      assert.deepEqual(calls, [])
      assert.deepEqual(stdin.lines, [])
      assert.equal(acks.length, 2)
      assert.ok(acks.every(a => a.commandId === common.MavCmd.SET_CAMERA_MODE && a.result === undefined))
    })

    it('works while the pipeline is stopped', function () {
      const { vManager, acks, calls } = makeRig()
      vManager.active = false
      vManager.deviceStream = null
      vManager.startCamera = () => calls.push('startCamera')
      vManager.onMavPacket(packet, command(common.MavCmd.SET_CAMERA_MODE, { _param2: common.CameraMode.IMAGE }))
      assert.deepEqual(calls, [])
      assert.equal(vManager.cameraMode, 'image')
      assert.equal(acks.length, 1)
    })

    it('answers an unsupported mode with UNSUPPORTED and keeps the stored mode', function () {
      const { vManager, acks } = makeRig()
      vManager.onMavPacket(packet, command(common.MavCmd.SET_CAMERA_MODE, { _param2: common.CameraMode.IMAGE_SURVEY }))
      assert.equal(vManager.cameraMode, 'video')
      assert.deepEqual(acks.map(a => a.result), [3])
    })

    it('is not changed by recording or by photos', function () {
      const { vManager } = makeRig()
      vManager.cameraMode = 'image'
      vManager.recording = true
      const reported = []
      vManager.eventEmitter.on('camerasettings', (msg) => reported.push(msg.modeId))
      vManager.sendCameraSettings(1, 1, 1)
      assert.deepEqual(reported, [0])
    })
  })

  describe('CAMERA_INFORMATION', function () {
    it('advertises capture in both modes and the camera mode resolution', function () {
      const { vManager } = makeRig({ streamWidth: 640, streamHeight: 360 })
      const infos = []
      vManager.eventEmitter.on('camerainfo', (msg) => infos.push(msg))
      vManager.sendCameraInformation(1, 1, 1)
      const flags = infos[0].flags
      for (const flag of ['CAPTURE_IMAGE', 'CAPTURE_VIDEO', 'HAS_VIDEO_STREAM', 'HAS_MODES', 'CAN_CAPTURE_IMAGE_IN_VIDEO_MODE', 'CAN_CAPTURE_VIDEO_IN_IMAGE_MODE']) {
        assert.ok(flags & common.CameraCapFlags[flag], flag)
      }
      assert.equal(infos[0].resolutionH, 1920)
      assert.equal(infos[0].resolutionV, 1080)
    })

    it('reports the same resolution in image and video mode', function () {
      const { vManager } = makeRig()
      const infos = []
      vManager.eventEmitter.on('camerainfo', (msg) => infos.push([msg.resolutionH, msg.resolutionV]))
      vManager.cameraMode = 'image'
      vManager.sendCameraInformation(1, 1, 1)
      vManager.cameraMode = 'video'
      vManager.sendCameraInformation(1, 1, 1)
      assert.deepEqual(infos, [[1920, 1080], [1920, 1080]])
    })
  })

  describe('saved settings', function () {
    it('loads the reported mode and the streaming settings', function () {
      settings.clear()
      settings.setValue('camera.mavMode', 'image')
      settings.setValue('camera.videoSettings', { device: '/dev/video0', width: 1280, height: 720, format: 'image/jpeg', bitrate: 1100, fps: 30, rotation: 0, useUDP: true, useUDPIP: '10.0.0.2', useUDPPort: 5601 })
      const vManager = new VideoStream(settings)
      assert.equal(vManager.cameraMode, 'image')
      assert.equal(vManager.active, false)
      assert.equal(VideoStream.transportOf(vManager.videoSettings), 'RTP')
    })
  })

  it('has no photo or video mode starters left', function () {
    const vManager = new VideoStream(settings)
    for (const name of ['startPhotoMode', 'startVideoMode', 'getStillDevices', 'buildPhotoArgs', 'buildVideoArgs']) {
      assert.equal(vManager[name], undefined, name)
    }
  })
})
