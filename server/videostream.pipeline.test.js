const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { EventEmitter } = require('events')
const settings = require('settings-store')
const VideoStream = require('./videostream')

// settings-store is initialised by index.js or by other test files; initialise it
// on a temporary file when this file is run on its own
try {
  settings.clear()
} catch (_) {
  settings.init({ appName: 'rpanion-server-test', reverseDNS: 'com.rpanion.test', filename: path.join(os.tmpdir(), 'rpanion-videostream-test-settings.json') })
}

function makeProc (pid) {
  const proc = new EventEmitter()
  proc.pid = pid
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.kills = []
  proc.kill = (signal) => { proc.kills.push(signal) }
  return proc
}

// A manager whose child processes and timers are fakes
function makeRig () {
  settings.clear()
  const vManager = new VideoStream(settings)
  vManager.cameraMode = 'streaming'
  vManager.videoSettings = VideoStream.normalizeVideoSettings({
    device: '/dev/video0', width: 1280, height: 720, format: 'image/jpeg', bitrate: 1100, fps: 30, rotation: 0,
    transport: 'RTSP', useUDPIP: '127.0.0.1', useUDPPort: 5600, compression: 'H264', useTimestamp: false, recordLocally: false
  })
  vManager.pidFile = path.join(os.tmpdir(), `rpanion-video-test-${process.pid}.pid`)
  vManager.isUbuntu = async () => false
  const rig = { vManager, spawned: [], timers: [], clock: 1000000 }
  vManager.spawnProcess = (command, args) => {
    const proc = makeProc(5000 + rig.spawned.length)
    proc.args = args
    rig.spawned.push(proc)
    return proc
  }
  vManager.setTimer = (fn, ms) => {
    const timer = { fn, ms, cleared: false }
    rig.timers.push(timer)
    return timer
  }
  vManager.clearTimer = (timer) => { if (timer) timer.cleared = true }
  vManager.now = () => rig.clock
  return rig
}

const tick = () => new Promise(resolve => setImmediate(resolve))

async function waitFor (condition) {
  for (let i = 0; i < 200 && !condition(); i++) await tick()
  assert.ok(condition(), 'condition not reached')
}

// Starts the camera and returns the new process and the start callback result
async function startCamera (rig, { ready = true } = {}) {
  const count = rig.spawned.length
  const result = new Promise((resolve) => rig.vManager.startCamera((err, res) => resolve({ err, res })))
  await waitFor(() => rig.spawned.length === count + 1)
  const proc = rig.spawned[count]
  if (ready) {
    proc.stdout.emit('data', Buffer.from('Streaming ready\n'))
    const { err } = await result
    assert.equal(err, null)
  }
  return { proc, result }
}

// Runs the pending restart timer and returns the process it starts
async function fireRestart (rig, timer) {
  const count = rig.spawned.length
  timer.fn()
  await waitFor(() => rig.spawned.length === count + 1)
  return rig.spawned[count]
}

function captureConsole (fn) {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(' '))
  try {
    fn()
  } finally {
    console.log = original
  }
  return lines
}

describe('Video pipeline', function () {
  describe('Video pipeline status lines', function () {
    function setup () {
      const rig = makeRig()
      const proc = makeProc(1)
      rig.vManager.deviceStream = proc
      rig.vManager.setupStreamEvents('Streaming', () => {})
      return { ...rig, proc }
    }

    it('stores VISION and STREAM lines and keeps them out of the log', function () {
      const { vManager, proc } = setup()
      const logged = captureConsole(() => {
        proc.stdout.emit('data', Buffer.from('VISION {"active": true, "readers": 2, "fps": 14.8, "width": 640, "height": 360, "format": "NV12", "decoder": null, "error": null, "note": "vision fps 20 does not divide camera 25 fps; using 25"}\n'))
        proc.stdout.emit('data', Buffer.from('STREAM {"clients": 1, "encoder": "x264enc", "fallback": false, "recording": true}\n'))
        proc.stdout.emit('data', Buffer.from('Recording started to /m/RPN1.mp4\n'))
      })
      assert.equal(logged.filter(l => /VISION|STREAM \{/.test(l)).length, 0)
      assert.ok(logged.some(l => l.includes('Recording started to /m/RPN1.mp4')))

      const vision = vManager.getVisionBufferStatus()
      assert.equal(vision.active, true)
      assert.equal(vision.readers, 2)
      assert.equal(vision.fps, 14.8)
      assert.equal(vision.error, null)
      assert.equal(vision.note, 'vision fps 20 does not divide camera 25 fps; using 25')
      assert.equal(vision.enabled, false)
      const pipeline = vManager.getPipelineStatus()
      assert.equal(pipeline.clients, 1)
      assert.equal(pipeline.encoder, 'x264enc')
      assert.equal(pipeline.recording, true)
      assert.equal(pipeline.fallback, false)
      assert.equal(pipeline.restarts, 0)
      assert.equal(pipeline.lastError, null)
    })

    it('parses a status line split across chunks and lines mixed with other output', function () {
      const { vManager, proc } = setup()
      const logged = captureConsole(() => {
        proc.stdout.emit('data', Buffer.from('hello\nVISION {"active": tr'))
        proc.stdout.emit('data', Buffer.from('ue, "readers": 3}\nSTREAM {"clients": 2}\nworld\n'))
      })
      assert.equal(vManager.getVisionBufferStatus().readers, 3)
      assert.equal(vManager.getPipelineStatus().clients, 2)
      assert.equal(logged.filter(l => /VISION|STREAM \{/.test(l)).length, 0)
      assert.ok(logged.some(l => l.includes('hello')))
      assert.ok(logged.some(l => l.includes('world')))
    })

    it('drops a malformed status line without stopping the parser', function () {
      const { vManager, proc } = setup()
      const errors = []
      const original = console.error
      console.error = (...args) => errors.push(args.join(' '))
      try {
        captureConsole(() => {
          proc.stdout.emit('data', Buffer.from('VISION {not json}\nVISION {"readers": 1}\n'))
        })
      } finally {
        console.error = original
      }
      assert.equal(errors.length, 1)
      assert.equal(vManager.getVisionBufferStatus().readers, 1)
    })

    it('does not hold back ordinary output that starts with V or S', function () {
      const { proc } = setup()
      const logged = captureConsole(() => {
        proc.stdout.emit('data', Buffer.from('Started pipeline'))
        proc.stdout.emit('data', Buffer.from('\nVideo is up\n'))
      })
      assert.ok(logged.some(l => l.includes('Started pipeline')))
      assert.ok(logged.some(l => l.includes('Video is up')))
    })

    it('treats a first status line as the start of the process', function () {
      const rig = makeRig()
      const proc = makeProc(1)
      rig.vManager.deviceStream = proc
      let result = null
      rig.vManager.setupStreamEvents('Streaming', (err) => { result = err })
      proc.stdout.emit('data', Buffer.from('STREAM {"clients": 0}\n'))
      assert.equal(result, null)
      assert.equal(rig.vManager.active, true)
    })

    it('reports the saved settings before any status line and clears them when the process ends', function () {
      const { vManager, proc } = setup()
      vManager.visionBuffer = VideoStream.normalizeVision({ enabled: true, width: 320, height: 180, fps: 5, pixelFormat: 'GRAY8' })
      assert.deepEqual(vManager.getVisionBufferStatus(), {
        active: false, readers: 0, fps: 0, width: 320, height: 180, format: 'GRAY8', decoder: null, error: null, note: null, enabled: true
      })
      proc.stdout.emit('data', Buffer.from('VISION {"active": true, "readers": 1, "fps": 5, "width": 320, "height": 180, "format": "GRAY8"}\n'))
      assert.equal(vManager.getVisionBufferStatus().readers, 1)
      proc.emit('close', 0)
      assert.equal(vManager.getVisionBufferStatus().readers, 0)
      assert.equal(vManager.getVisionBufferStatus().enabled, true)
    })

    it('ignores status lines from a superseded process', function () {
      const { vManager, proc } = setup()
      vManager.deviceStream = makeProc(2)
      proc.stdout.emit('data', Buffer.from('VISION {"readers": 9}\n'))
      assert.equal(vManager.getVisionBufferStatus().readers, 0)
    })
  })

  describe('Video pipeline restart', function () {
    it('uses delays of 1, 2, 4 ... seconds capped at 30', function () {
      const policy = { baseMs: 1000, maxMs: 30000, stableMs: 60000 }
      assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 20].map(n => VideoStream.restartDelayMs(n, policy)),
        [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000])
    })

    it('restarts with the same arguments after an exit following a successful start', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.stderr.emit('data', Buffer.from('Could not read from resource /dev/video0\n'))
      proc.emit('close', 1)

      assert.equal(rig.timers.length, 1)
      assert.equal(rig.timers[0].ms, 1000)
      assert.equal(vManager.active, true)
      assert.equal(vManager.restarting, true)
      let status = vManager.getPipelineStatus()
      assert.equal(status.restarts, 1)
      assert.equal(status.restarting, true)
      assert.equal(status.restartInMs, 1000)
      assert.equal(status.lastError, 'Could not read from resource /dev/video0')
      assert.equal(vManager.getStreamingStatus(), 'Camera is restarting (attempt 1)')

      const second = await fireRestart(rig, rig.timers[0])
      assert.deepEqual(second.args, proc.args)
      second.stdout.emit('data', Buffer.from('ready\n'))
      assert.equal(vManager.restarting, false)
      assert.equal(vManager.active, true)
      assert.equal(vManager.getPipelineStatus().restarts, 1)
      assert.equal(vManager.getStreamingStatus(), 'Camera is streaming video')
    })

    it('increases the delay while restarts keep failing and resets it after a stable run', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      assert.equal(rig.timers[0].ms, 1000)

      // A restart that exits before any output is retried with the next delay
      const second = await fireRestart(rig, rig.timers[0])
      second.emit('close', 1)
      assert.equal(rig.timers[1].ms, 2000)
      const third = await fireRestart(rig, rig.timers[1])
      third.emit('close', 1)
      assert.equal(rig.timers[2].ms, 4000)
      assert.equal(vManager.getPipelineStatus().restarts, 3)

      // The fourth process runs for 60 s before it fails
      const fourth = await fireRestart(rig, rig.timers[2])
      fourth.stdout.emit('data', Buffer.from('ready\n'))
      rig.clock += 60000
      fourth.emit('close', 1)
      assert.equal(rig.timers[3].ms, 1000)
      assert.equal(vManager.getPipelineStatus().restarts, 4)
    })

    it('does not reset the delay after a run shorter than 60 s', async function () {
      const rig = makeRig()
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      const second = await fireRestart(rig, rig.timers[0])
      second.stdout.emit('data', Buffer.from('ready\n'))
      rig.clock += 59000
      second.emit('close', 1)
      assert.equal(rig.timers[1].ms, 2000)
    })

    it('does not restart after stopCamera', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      let stopped = false
      vManager.stopCamera(true, () => { stopped = true })
      proc.emit('close', 0)
      assert.equal(stopped, true)
      assert.equal(vManager.restarting, false)
      assert.equal(vManager.active, false)
      assert.equal(vManager.getPipelineStatus().restarts, 0)
      // only the SIGKILL timer exists, and it is cleared
      assert.ok(rig.timers.every(t => t.cleared))
      assert.equal(rig.spawned.length, 1)
    })

    it('cancels a pending restart on stopCamera', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      const restartTimer = rig.timers[0]
      let stopped = false
      vManager.stopCamera(true, () => { stopped = true })
      assert.equal(stopped, true)
      assert.equal(restartTimer.cleared, true)
      assert.equal(vManager.restarting, false)
      restartTimer.fn()
      await tick()
      assert.equal(rig.spawned.length, 1)
    })

    it('returns an exit on the first start to the caller without restarting', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc, result } = await startCamera(rig, { ready: false })
      proc.emit('close', 1)
      const { err } = await result
      assert.match(err.message, /exited immediately \(Code: 1\)/)
      assert.equal(rig.timers.length, 0)
      assert.equal(vManager.restarting, false)
      assert.equal(vManager.active, false)
      assert.equal(vManager.getPipelineStatus().restarts, 0)
    })

    it('restarts with the software encoder after ENCODER_FAILED and exit code 3', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      assert.ok(!proc.args.includes('--encoder=software'))
      proc.stdout.emit('data', Buffer.from('ENCODER_FAILED v4l2h264enc: out of buffers\n'))
      proc.emit('close', 3)

      assert.equal(rig.timers.length, 1)
      assert.equal(rig.timers[0].ms, 0)
      assert.match(vManager.getPipelineStatus().lastError, /Hardware encoder failed: v4l2h264enc: out of buffers/)
      const second = await fireRestart(rig, rig.timers[0])
      assert.ok(second.args.includes('--encoder=software'))
      second.stdout.emit('data', Buffer.from('ready\n'))
      const status = vManager.getPipelineStatus()
      assert.equal(status.fallback, true)
      assert.equal(status.restarts, 1)
      assert.equal(vManager.restarting, false)
    })

    it('treats exit code 3 alone as an encoder failure', async function () {
      const rig = makeRig()
      const { proc } = await startCamera(rig)
      proc.emit('close', 3)
      assert.equal(rig.timers[0].ms, 0)
      const second = await fireRestart(rig, rig.timers[0])
      assert.ok(second.args.includes('--encoder=software'))
    })

    it('gives the caller of a first start the result of the software encoder start', async function () {
      const rig = makeRig()
      const first = await startCamera(rig, { ready: false })
      first.proc.emit('close', 3)
      assert.equal(rig.timers.length, 1)
      const second = await fireRestart(rig, rig.timers[0])
      assert.ok(second.args.includes('--encoder=software'))
      second.stdout.emit('data', Buffer.from('ready\n'))
      const { err, res } = await first.result
      assert.equal(err, null)
      assert.equal(res.active, true)
    })

    it('returns an error when the software encoder start also fails at once', async function () {
      const rig = makeRig()
      const first = await startCamera(rig, { ready: false })
      first.proc.emit('close', 3)
      const second = await fireRestart(rig, rig.timers[0])
      second.emit('close', 3)
      const { err } = await first.result
      assert.match(err.message, /exited immediately/)
      assert.equal(rig.timers.length, 1)
      assert.equal(rig.vManager.restarting, false)
      assert.equal(rig.vManager.active, false)
    })

    it('backs off normally when the software encoder also exits with code 3', async function () {
      const rig = makeRig()
      const { proc } = await startCamera(rig)
      proc.emit('close', 3)
      const second = await fireRestart(rig, rig.timers[0])
      second.stdout.emit('data', Buffer.from('ready\n'))
      second.emit('close', 3)
      assert.equal(rig.timers[1].ms, 1000)
    })

    it('gives up when a restart cannot be started at all', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      vManager.videoSettings = null
      rig.timers[0].fn()
      await tick()
      await tick()
      assert.equal(vManager.restarting, false)
      assert.equal(vManager.active, false)
      assert.match(vManager.getPipelineStatus().lastError, /No video settings/)
    })

    it('reports active, no recording state before a STREAM line, and the abandoned state', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      let status = vManager.getPipelineStatus()
      assert.equal(status.active, true)
      assert.equal(status.recording, null)
      assert.equal(status.abandoned, false)
      proc.stdout.emit('data', Buffer.from('STREAM {"clients": 0, "recording": false}\n'))
      assert.equal(vManager.getPipelineStatus().recording, false)
      proc.emit('close', 1)
      vManager.videoSettings = null
      rig.timers[0].fn()
      await tick()
      await tick()
      status = vManager.getPipelineStatus()
      assert.equal(status.active, false)
      assert.equal(status.abandoned, true)
      assert.match(status.lastError, /No video settings/)
      vManager.stopCamera(true)
      assert.equal(vManager.getPipelineStatus().abandoned, false)
    })

    it('clears the restart history on a start made by the user', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      assert.equal(vManager.getPipelineStatus().restarts, 1)
      vManager.stopCamera(true)
      await startCamera(rig)
      const status = vManager.getPipelineStatus()
      assert.equal(status.restarts, 0)
      assert.equal(status.lastError, null)
    })

    it('writes and removes the pid file with the process', async function () {
      const rig = makeRig()
      const { proc } = await startCamera(rig)
      assert.equal(fs.readFileSync(rig.vManager.pidFile, 'utf8'), String(proc.pid))
      proc.emit('close', 0)
      assert.equal(fs.existsSync(rig.vManager.pidFile), false)
    })
  })

  describe('Video pipeline start races', function () {
    function deferred () {
      const d = {}
      d.promise = new Promise((resolve) => { d.resolve = resolve })
      return d
    }
    const callbackResult = (vManager) => new Promise((resolve) => vManager.startCamera((err, res) => resolve({ err, res })))

    it('does not spawn when stopCamera runs while the start waits for isUbuntu', async function () {
      const rig = makeRig()
      const gate = deferred()
      rig.vManager.isUbuntu = () => gate.promise
      const result = callbackResult(rig.vManager)
      rig.vManager.stopCamera(true)
      gate.resolve(false)
      const { err } = await result
      assert.match(err.message, /Start cancelled/)
      assert.equal(rig.spawned.length, 0)
      assert.equal(rig.vManager.deviceStream, null)
    })

    it('does not spawn when stopCamera runs while the start waits for the stale process cleanup', async function () {
      const rig = makeRig()
      const gate = deferred()
      rig.vManager.cleanupStaleProcess = () => gate.promise
      const result = callbackResult(rig.vManager)
      await tick()
      rig.vManager.stopCamera(true)
      gate.resolve()
      const { err } = await result
      assert.match(err.message, /Start cancelled/)
      assert.equal(rig.spawned.length, 0)
    })

    it('spawns once when two starts overlap', async function () {
      const rig = makeRig()
      const gate = deferred()
      rig.vManager.isUbuntu = () => gate.promise
      const first = callbackResult(rig.vManager)
      const second = callbackResult(rig.vManager)
      gate.resolve(false)
      await waitFor(() => rig.spawned.length === 1)
      rig.spawned[0].stdout.emit('data', Buffer.from('Streaming ready\n'))
      assert.match((await first).err.message, /Start cancelled/)
      assert.equal((await second).err, null)
      await tick()
      assert.equal(rig.spawned.length, 1)
      assert.equal(rig.vManager.deviceStream, rig.spawned[0])
    })

    it('does not spawn while the previous process is alive and leaves it running', async function () {
      const rig = makeRig()
      const { proc } = await startCamera(rig)
      const { err } = await callbackResult(rig.vManager)
      assert.match(err.message, /already running/)
      assert.equal(rig.spawned.length, 1)
      assert.deepEqual(proc.kills, [])
      assert.equal(rig.vManager.deviceStream, proc)
    })

    it('does not spawn a restart that stopCamera overtook in its async phase', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      proc.emit('close', 1)
      const gate = deferred()
      vManager.cleanupStaleProcess = () => gate.promise
      rig.timers[0].fn()
      await tick()
      vManager.stopCamera(true)
      gate.resolve()
      await tick()
      await tick()
      assert.equal(rig.spawned.length, 1)
      assert.equal(vManager.restarting, false)
      assert.equal(vManager.lastError, 'video-server.py exited with code 1')
    })

    it('ends the first-start callback when stopCamera cancels the encoder fallback restart', async function () {
      const rig = makeRig()
      const first = await startCamera(rig, { ready: false })
      first.proc.emit('close', 3)
      assert.equal(rig.timers.length, 1)
      rig.vManager.stopCamera(true)
      const { err } = await first.result
      assert.match(err.message, /Camera stopped/)
      assert.equal(rig.timers[0].cleared, true)
      assert.equal(rig.vManager.restarting, false)
    })

    it('ends the first-start callback when a new start replaces the pending fallback restart', async function () {
      const rig = makeRig()
      const first = await startCamera(rig, { ready: false })
      first.proc.emit('close', 3)
      await startCamera(rig)
      const { err } = await first.result
      assert.match(err.message, /Superseded/)
      assert.equal(rig.spawned.length, 2)
    })

    it('settles the mode switch when stopCamera cancels the fallback restart', async function () {
      const rig = makeRig()
      const { vManager } = rig
      vManager.modeSwitchInProgress = true
      const started = new Promise((resolve) => vManager.startCamera((err) => { vManager.modeSwitchInProgress = false; resolve(err) }))
      await waitFor(() => rig.spawned.length === 1)
      rig.spawned[0].emit('close', 3)
      vManager.stopCamera(true)
      const err = await started
      assert.match(err.message, /Camera stopped/)
      assert.equal(vManager.modeSwitchInProgress, false)
    })
  })

  describe('Video pipeline stop', function () {
    it('calls back only after the process closed', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      let calls = 0
      let args = null
      vManager.stopCamera(true, (...a) => { calls++; args = a })
      assert.deepEqual(proc.kills, ['SIGTERM'])
      assert.equal(calls, 0)
      assert.equal(vManager.active, false)
      assert.equal(vManager.deviceStream, null)
      proc.emit('close', 0)
      assert.equal(calls, 1)
      assert.deepEqual(args, [null, false])
    })

    it('calls back at once when no process runs', function () {
      const rig = makeRig()
      let called = false
      rig.vManager.stopCamera(true, () => { called = true })
      assert.equal(called, true)
    })

    it('sends SIGKILL when the process has not closed after the timeout', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      let calls = 0
      vManager.stopCamera(true, () => { calls++ })
      assert.equal(rig.timers.length, 1)
      assert.equal(rig.timers[0].ms, 5000)

      rig.timers[0].fn()
      assert.deepEqual(proc.kills, ['SIGTERM', 'SIGKILL'])
      assert.equal(calls, 0)
      proc.emit('close', null)
      assert.equal(calls, 1)
      assert.ok(rig.timers.every(t => t.cleared))
    })

    it('calls back after a grace period when the process never closes', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      let calls = 0
      vManager.stopCamera(true, () => { calls++ })
      rig.timers[0].fn()
      assert.equal(rig.timers[1].ms, 2000)
      rig.timers[1].fn()
      assert.equal(calls, 1)
      proc.emit('close', null)
      assert.equal(calls, 1)
    })

    it('does not wait for a process that already closed', async function () {
      const rig = makeRig()
      const { vManager } = rig
      const { proc } = await startCamera(rig)
      // a restart is pending, so the closed process is no longer the current one
      proc.emit('close', 1)
      let called = false
      vManager.stopCamera(true, () => { called = true })
      assert.equal(called, true)
    })

    it('waits with real timers for the process to close', function (done) {
      const rig = makeRig()
      const { vManager } = rig
      vManager.setTimer = setTimeout
      vManager.clearTimer = clearTimeout
      vManager.stopTimeoutMs = 20
      vManager.killGraceMs = 20
      const proc = makeProc(77)
      vManager.deviceStream = proc
      const started = Date.now()
      vManager.stopCamera(true, () => {
        assert.deepEqual(proc.kills, ['SIGTERM', 'SIGKILL'])
        assert.ok(Date.now() - started >= 30)
        done()
      })
    })
  })

  describe('Video pipeline stale process', function () {
    function pidFileFor (rig) {
      return rig.vManager.pidFile
    }

    it('ends a running video process left in the pid file', async function () {
      const rig = makeRig()
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      const exited = new Promise(resolve => child.on('exit', resolve))
      rig.vManager.stopTimeoutMs = 2000
      rig.vManager.isVideoServerProcess = (pid) => pid === child.pid
      fs.writeFileSync(pidFileFor(rig), String(child.pid))

      await rig.vManager.cleanupStaleProcess()
      await exited
      assert.ok(child.signalCode === 'SIGTERM' || child.exitCode !== null)
      assert.equal(fs.existsSync(pidFileFor(rig)), false)
    })

    it('kills a stale process that ignores SIGTERM', async function () {
      const rig = makeRig()
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
      await new Promise(resolve => child.stdout.once('data', resolve))
      const exited = new Promise(resolve => child.on('exit', resolve))
      rig.vManager.stopTimeoutMs = 100
      rig.vManager.isVideoServerProcess = () => true
      fs.writeFileSync(pidFileFor(rig), String(child.pid))

      await rig.vManager.cleanupStaleProcess()
      await exited
      assert.equal(child.signalCode, 'SIGKILL')
    })

    it('leaves a process alone when the pid belongs to another program', async function () {
      const rig = makeRig()
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      rig.vManager.isVideoServerProcess = () => false
      fs.writeFileSync(pidFileFor(rig), String(child.pid))
      try {
        await rig.vManager.cleanupStaleProcess()
        assert.equal(child.exitCode, null)
        assert.equal(child.signalCode, null)
        assert.equal(fs.existsSync(pidFileFor(rig)), false)
      } finally {
        child.kill('SIGKILL')
      }
    })

    it('removes a pid file of a process that is gone and ignores garbage', async function () {
      const rig = makeRig()
      rig.vManager.isVideoServerProcess = () => true
      fs.writeFileSync(pidFileFor(rig), '2147483000')
      await rig.vManager.cleanupStaleProcess()
      assert.equal(fs.existsSync(pidFileFor(rig)), false)
      fs.writeFileSync(pidFileFor(rig), 'abc')
      await rig.vManager.cleanupStaleProcess()
      assert.equal(fs.existsSync(pidFileFor(rig)), false)
      await rig.vManager.cleanupStaleProcess()
    })

    it('checks the pid file before spawning the new process', async function () {
      const rig = makeRig()
      const order = []
      rig.vManager.cleanupStaleProcess = async () => { order.push('cleanup') }
      const spawnProcess = rig.vManager.spawnProcess
      rig.vManager.spawnProcess = (...args) => { order.push('spawn'); return spawnProcess(...args) }
      await startCamera(rig)
      assert.deepEqual(order, ['cleanup', 'spawn'])
    })
  })
})
