// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

const sockets = []
vi.mock('socket.io-client', () => {
  const handlers = {}
  const socket = {
    handlers,
    on: (name, fn) => { handlers[name] = fn },
    off: (name) => { delete handlers[name] },
    disconnect: () => {}
  }
  sockets.push(socket)
  return { default: () => socket }
})

const Video = (await import('./video.jsx')).default

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

const caps = [
  { value: '1280x720ximage/jpeg', width: 1280, height: 720, format: 'image/jpeg', fpsmax: 0, fps: [{ value: '30', label: '30 fps' }, { value: '15', label: '15 fps' }] },
  { value: '640x480xx-raw', width: 640, height: 480, format: 'video/x-raw', fpsmax: 25, fps: [] }
]
const rtspCap = { value: '1x1xx-h264', width: 1, height: 1, format: 'video/x-h264', fpsmax: 0, fps: [{ label: 'N/A', value: 1 }] }

function videoData(over = {}) {
  const devices = [
    { value: '/dev/video0', label: 'USB cam', caps },
    { value: 'rtspsourceh264', label: 'RTSP Source (H.264)', caps: [rtspCap] }
  ]
  return {
    devices, networkInterfaces: ['10.0.0.5'], active: false, streamAddresses: [],
    selectedTransport: 'RTSP', selectedUseUDPIP: '127.0.0.1', selectedUseUDPPort: 5600,
    visionSettings: { enabled: true, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' },
    encoders: { H264: 'software', H265: 'software' },
    compressionOptions: [
      { value: 'H264', label: 'H.264', disabled: false },
      { value: 'H265', label: 'H.265 (software)', disabled: false }
    ],
    streamingSelection: {
      selectedDevice: devices[0], selectedCap: caps[0], selectedFps: 30, selectedBitrate: 1100, selectedRotation: { value: 0 },
      compression: 'H264', transport: 'RTSP', streamWidth: null, streamHeight: null, streamFps: null
    },
    ...over
  }
}

let startBody = null
let posts = []

let wfbStatus = { enabled: false, codec: null, videoMaxKbps: null }

function stubFetch(data, failing = {}) {
  vi.stubGlobal('fetch', vi.fn((url, opts) => {
    let body = {}
    if (url === '/api/videodevices') body = data
    else if (url === '/api/approot') body = { appRoot: '/app', mediaRoot: '/media' }
    else if (url === '/api/wfb') {
      if (failing[url]) return Promise.reject(new Error('offline'))
      body = wfbStatus
    } else if (url === '/api/camera/start') {
      startBody = JSON.parse(opts.body)
      body = { active: true, addresses: [], error: null }
    } else if (url === '/api/camera/stop') body = { active: false, error: null }
    else if (failing[url]) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: failing[url] }) })
    if (opts && opts.method === 'POST') posts.push(url)
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  }))
}

async function renderPage() {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(<MemoryRouter><Video /></MemoryRouter>) })
  await act(async () => {})
  await act(async () => {})
  return { div, root }
}

const labelIn = (root, text) => [...root.querySelectorAll('label')].find(l => l.textContent === text)?.parentElement.querySelector('select, input')
const labelled = (div, text) => labelIn(div, text)
const sectionField = (title) => (div, text) => labelIn([...div.querySelectorAll('.section')].find(s => s.querySelector('.section-title').textContent === title), text)
const streamField = sectionField('Stream, Recording and Photos')
const visionField = sectionField('Onboard Vision Output')
const options = (select) => [...select.querySelectorAll('option')].map(o => o.textContent)

function change(el, value) {
  const proto = el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}

beforeEach(() => {
  startBody = null
  posts = []
  wfbStatus = { enabled: false, codec: null, videoMaxKbps: null }
  localStorage.setItem('token', JSON.stringify({ token: 'abc' }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('video page', () => {
  test('shows the sections in order', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    const headers = [...div.querySelectorAll('.section-title')].map(h => h.textContent)
    expect(headers).toEqual(['Status', 'Camera', 'Stream, Recording and Photos', 'Onboard Vision Output', 'MAVLink Video Streaming Service'])
  })

  test('lists camera modes, camera rates and stream options of the selected mode', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    expect(options(labelled(div, 'Camera Mode'))).toEqual(['1280x720 MJPEG (max 30 fps)', '640x480 raw (max 25 fps)'])
    const rateLabels = [...div.querySelectorAll('.section label')].filter(l => l.textContent === 'Framerate')
    expect(options(rateLabels[0].parentElement.querySelector('select'))).toEqual(['30 fps', '15 fps'])
    expect(options(streamField(div, 'Framerate'))).toEqual(['30 fps', '15 fps', '10 fps', '6 fps', '5 fps', '3 fps', '2 fps', '1 fps'])
    expect(options(streamField(div, 'Resolution'))[0]).toBe('Same as camera (1280x720)')
    expect(options(streamField(div, 'Resolution'))).not.toContain('640x480')
    expect(options(visionField(div, 'Resolution'))).toEqual(['1280x720', '960x540', '854x480', '640x360', '480x270', '320x180', '160x90'])
    expect(options(labelled(div, 'Stream Protocol'))).toEqual(['RTSP', 'RTP'])
    expect(options(labelled(div, 'Compression'))).toEqual(['H.264', 'H.265'])
    expect(labelled(div, 'Record on Start')).not.toBeNull()
  })

  test('selects MJPEG 1280x720 at 30 fps when nothing is saved', async () => {
    const data = videoData()
    data.devices[0].caps = [caps[1], caps[0]]
    data.streamingSelection = { selectedDevice: null, selectedCap: null, selectedFps: null, selectedBitrate: 1100, selectedRotation: { value: 0 } }
    stubFetch(data)
    const { div } = await renderPage()
    expect(labelled(div, 'Camera Mode').value).toBe('1280x720ximage/jpeg')
    const start = [...div.querySelectorAll('button')].find(b => b.textContent === 'Start Camera')
    await act(async () => { start.click() })
    expect(startBody).toMatchObject({ width: 1280, height: 720, fps: 30 })
  })

  test('selects the first mode when nothing is saved and there is no MJPEG 1280x720', async () => {
    const data = videoData()
    data.devices[0].caps = [caps[1]]
    data.streamingSelection = { selectedDevice: null, selectedCap: null, selectedFps: null, selectedBitrate: 1100, selectedRotation: { value: 0 } }
    stubFetch(data)
    const { div } = await renderPage()
    expect(labelled(div, 'Camera Mode').value).toBe('640x480xx-raw')
  })

  test('hides the vision options while the output is disabled', async () => {
    stubFetch(videoData({ visionSettings: { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' } }))
    const { div } = await renderPage()
    expect(labelled(div, 'Pixel Format')).toBeUndefined()
    expect(div.textContent).not.toContain('/dev/shm/rpanion-vision')
  })

  test('shows the source codec for an RTSP source', async () => {
    const data = videoData()
    data.streamingSelection.selectedDevice = data.devices[1]
    data.streamingSelection.selectedCap = rtspCap
    stubFetch(data)
    const { div } = await renderPage()
    expect(labelled(div, 'RTSP Source URL')).not.toBeNull()
    expect(labelled(div, 'Camera Mode')).toBeUndefined()
    expect(options(labelled(div, 'Compression'))).toEqual(['H.264 (source, not re-encoded)'])
    expect(streamField(div, 'Resolution')).toBeUndefined()
    expect(options(visionField(div, 'Resolution'))).toEqual(['1280x720', '960x540', '640x360', '320x180'])
  })

  test('swaps the vision sizes for a 90 degree rotation', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    await act(async () => { change(labelled(div, 'Rotation'), '90') })
    expect(options(visionField(div, 'Resolution'))[0]).toBe('720x1280')
  })

  test('sends the stream and vision settings on start', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    await act(async () => { change(streamField(div, 'Framerate'), '10') })
    await act(async () => { change(visionField(div, 'Resolution'), '320x180') })
    const start = [...div.querySelectorAll('button')].find(b => b.textContent === 'Start Camera')
    await act(async () => { start.click() })
    expect(startBody).toMatchObject({
      transport: 'RTSP', width: 1280, height: 720, fps: 30,
      streamWidth: null, streamHeight: null, streamFps: 10,
      visionEnabled: true, visionWidth: 320, visionHeight: 180, visionFps: 15, visionFormat: 'NV12'
    })
  })

  test('unchecking Stream sends transport off and rechecking restores the previous protocol', async () => {
    stubFetch(videoData({ selectedTransport: 'RTP' }))
    const { div } = await renderPage()
    const start = () => [...div.querySelectorAll('button')].find(b => b.textContent === 'Start Camera')
    const streamBox = () => labelled(div, 'Stream')
    expect(labelled(div, 'Stream Protocol').value).toBe('RTP')
    await act(async () => { streamBox().click() })
    expect(labelled(div, 'Stream Protocol')).toBeUndefined()
    expect(labelled(div, 'Destination IP')).toBeUndefined()
    expect(labelled(div, 'Record on Start')).not.toBeNull()
    await act(async () => { streamBox().click() })
    expect(labelled(div, 'Stream Protocol').value).toBe('RTP')
    await act(async () => { start().click() })
    expect(startBody.transport).toBe('RTP')

    stubFetch(videoData({ selectedTransport: 'RTP' }))
    const second = (await renderPage()).div
    await act(async () => { labelled(second, 'Stream').click() })
    await act(async () => { [...second.querySelectorAll('button')].find(b => b.textContent === 'Start Camera').click() })
    expect(startBody.transport).toBe('off')
  })

  test('sends no stream size or rate when they equal the camera mode', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    await act(async () => { change(streamField(div, 'Framerate'), '15') })
    await act(async () => { change(streamField(div, 'Framerate'), '30') })
    const start = [...div.querySelectorAll('button')].find(b => b.textContent === 'Start Camera')
    await act(async () => { start.click() })
    expect(startBody.fps).toBe(30)
    expect(startBody.streamFps).toBeNull()
    expect(startBody.streamWidth).toBeNull()
    expect(startBody.streamHeight).toBeNull()
  })

  test('shows the vision status and the pipeline restart alert from socket events', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => {
      socket.handlers.VisionBufferStatus({ active: true, readers: 2, fps: 14.9, error: null, enabled: true })
      socket.handlers.CameraPipelineStatus({ clients: 1, encoder: 'x264enc', fallback: true, recording: false, restarts: 0, lastError: null, restarting: false })
    })
    expect(div.textContent).toContain('14.9 fps')
    expect(div.textContent).toContain('Stream: RTSP, 1 client')
    expect(div.textContent).not.toContain('software encoder')

    await act(async () => {
      socket.handlers.CameraPipelineStatus({ clients: 0, restarts: 3, lastError: 'Could not read from resource /dev/video0', restarting: true, restartInMs: 3200 })
    })
    expect(div.textContent).toContain('Pipeline restarting (attempt 3, next in 4 s)')
    expect(div.textContent).toContain('Could not read from resource /dev/video0')
  })

  test('shows Record on Start as recording until the producer reports it', async () => {
    const data = videoData({ active: true })
    data.streamingSelection.recordLocally = true
    stubFetch(data)
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, encoder: null, recording: null, restarts: 0, lastError: null, restarting: false })
    })
    expect(div.textContent).toContain('Recording')
    expect(div.textContent).not.toContain('Not recording')
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, encoder: null, recording: false, restarts: 0, lastError: null, restarting: false })
    })
    expect(div.textContent).toContain('Not recording')
  })

  test('learns active from the pipeline status and shows the abandoned restart error', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    expect(div.textContent).not.toContain('Camera is inactive')
    await act(async () => {
      socket.handlers.CameraPipelineStatus({
        active: false, abandoned: true, clients: 0, recording: null, restarts: 4, lastError: 'No video settings provided', restarting: false
      })
    })
    expect(div.textContent).toContain('Camera is inactive')
    expect(div.textContent).toContain('Camera stopped after the pipeline could not be restarted')
    expect(div.textContent).toContain('No video settings provided')
    expect([...div.querySelectorAll('button')].some(b => b.textContent === 'Start Camera')).toBe(true)
  })

  test('shows the last error of a pipeline that recovered', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, recording: false, restarts: 2, lastError: 'Could not read from resource', restarting: false })
    })
    expect(div.textContent).toContain('Restarted 2 times, last error: Could not read from resource')
  })

  test('disables H.265 only when the device has no encoder', async () => {
    stubFetch(videoData({
      compressionOptions: [
        { value: 'H264', label: 'H.264', disabled: false },
        { value: 'H265', label: 'H.265 (not available)', disabled: true }
      ]
    }))
    const { div } = await renderPage()
    const h265 = [...labelled(div, 'Compression').querySelectorAll('option')].find(o => o.value === 'H265')
    expect(h265.disabled).toBe(true)
  })
})

const button = (div, text) => [...div.querySelectorAll('button')].find(b => b.textContent === text)

describe('video page, photos and recording', () => {
  test('has no camera mode radio, photo settings or OpenCV warning', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    expect(div.querySelectorAll('input[type=radio]').length).toBe(0)
    expect(div.textContent).not.toContain('Photo Device')
    expect(div.textContent).not.toContain('OpenCV')
    expect(div.textContent).not.toContain('Video Recording')
    expect(fetch.mock.calls.some(([url]) => url === '/api/camera/still_devices')).toBe(false)
  })

  test('lists the RTSP sources as camera devices', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    expect(options(labelled(div, 'Video Device'))).toEqual(['USB cam', 'RTSP Source (H.264)'])
  })

  test('a running camera puts every disabled setting under the stop-first hint', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    expect(div.querySelectorAll('.locked-hint')).toHaveLength(0)

    await act(async () => { button(div, 'Start Camera').click() })
    const disabled = [...div.querySelectorAll('.section select:disabled, .section input:disabled')]
      .filter(el => !el.closest('.section').querySelector('.section-title').textContent.startsWith('Status'))
    expect(disabled.length).toBeGreaterThan(10)
    expect(disabled.filter(el => !el.closest('.locked-hint'))).toEqual([])
    expect(streamField(div, 'Stream').closest('.locked-hint').classList.contains('locked-hint-inline')).toBe(true)
  })

  test('shows Take Photo and Start Recording only while the camera is active', async () => {
    stubFetch(videoData())
    const { div } = await renderPage()
    expect(button(div, 'Take Photo')).toBeUndefined()
    expect(button(div, 'Start Recording')).toBeUndefined()
    expect(button(div, 'Start Camera')).toBeDefined()

    await act(async () => { button(div, 'Start Camera').click() })
    expect(button(div, 'Take Photo')).toBeDefined()
    expect(button(div, 'Start Recording')).toBeDefined()
    expect(button(div, 'Stop Camera')).toBeDefined()
  })

  test('shows both buttons for a camera that is already running, with the transport off', async () => {
    stubFetch(videoData({ active: true, selectedTransport: 'off' }))
    const { div } = await renderPage()
    expect(button(div, 'Take Photo')).toBeDefined()
    expect(button(div, 'Start Recording')).toBeDefined()
  })

  test('shows the stream button only for an active camera with an RTSP or RTP transport', async () => {
    stubFetch(videoData())
    let { div } = await renderPage()
    expect(button(div, 'Stop Stream')).toBeUndefined()
    await act(async () => { button(div, 'Start Camera').click() })
    expect(button(div, 'Stop Stream')).toBeDefined()

    stubFetch(videoData({ active: true, selectedTransport: 'RTP' }))
    ;({ div } = await renderPage())
    expect(button(div, 'Stop Stream')).toBeDefined()

    stubFetch(videoData({ active: true, selectedTransport: 'off' }))
    ;({ div } = await renderPage())
    expect(button(div, 'Stop Stream')).toBeUndefined()
    expect(button(div, 'Start Stream')).toBeUndefined()
  })

  test('the stream button label follows the reported streaming state', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    const status = (streaming) => ({ active: true, clients: 0, recording: false, streaming, restarts: 0, lastError: null, restarting: false })
    await act(async () => { socket.handlers.CameraPipelineStatus(status(false)) })
    expect(button(div, 'Start Stream')).toBeDefined()
    await act(async () => { socket.handlers.CameraPipelineStatus(status(true)) })
    expect(button(div, 'Stop Stream')).toBeDefined()
  })

  test('the stream button posts the requested state', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => { button(div, 'Stop Stream').click() })
    await act(async () => {})
    let call = fetch.mock.calls.find(([url]) => url === '/api/camera/stream')
    expect(JSON.parse(call[1].body)).toEqual({ on: false })
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, recording: false, streaming: false, restarts: 0, lastError: null, restarting: false })
    })
    fetch.mockClear()
    await act(async () => { button(div, 'Start Stream').click() })
    call = fetch.mock.calls.find(([url]) => url === '/api/camera/stream')
    expect(JSON.parse(call[1].body)).toEqual({ on: true })
  })

  test('posts the photo and recording commands', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    await act(async () => { button(div, 'Take Photo').click() })
    await act(async () => { button(div, 'Start Recording').click() })
    expect(posts.filter(u => u !== '/api/auth')).toEqual(['/api/capturestillphoto', '/api/togglevideorecording'])
  })

  test('shows the server error of a failed command', async () => {
    stubFetch(videoData({ active: true }), { '/api/capturestillphoto': 'Media directory is not writable' })
    const { div } = await renderPage()
    await act(async () => { button(div, 'Take Photo').click() })
    await act(async () => {})
    expect(document.body.textContent).toContain('Media directory is not writable')
  })

  test('shows a failed photo or recording reported by the camera process', async () => {
    stubFetch(videoData({ active: true }))
    await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => { socket.handlers['camera:failure']({ message: 'Photo failed: free disk space below the minimum' }) })
    expect(document.body.textContent).toContain('Photo failed: free disk space below the minimum')
  })

  test('shows a stream stopped over MAVLink', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 1, recording: true, streaming: false, restarts: 0, lastError: null, restarting: false })
    })
    expect(div.textContent).toContain('Stream: RTSP, stopped')
    expect(div.textContent).toContain('Recording')
  })

  test('the recording button follows the producer status', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    expect(button(div, 'Start Recording')).toBeDefined()
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, recording: true, restarts: 0, lastError: null, restarting: false })
    })
    expect(button(div, 'Stop Recording')).toBeDefined()
    expect(button(div, 'Start Recording')).toBeUndefined()
    await act(async () => {
      socket.handlers.CameraPipelineStatus({ active: true, clients: 0, recording: false, restarts: 0, lastError: null, restarting: false })
    })
    expect(button(div, 'Start Recording')).toBeDefined()
  })

  test('shows a notification for each saved file', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]

    await act(async () => { socket.handlers['camera:filesaved']({ filename: '/m/RPN1.jpg', kind: 'photo' }) })
    expect(div.querySelector('.alert').textContent).toContain('Photo saved to /m/RPN1.jpg')
    expect(div.querySelector('.alert-info')).not.toBeNull()

    await act(async () => { socket.handlers['camera:filesaved']({ filename: '/m/RPN2.mp4', kind: 'recording_started' }) })
    expect(div.querySelector('.alert').textContent).toContain('Recording started to /m/RPN2.mp4')
    expect(div.querySelector('.alert-warning')).not.toBeNull()
    expect(button(div, 'Stop Recording')).toBeDefined()

    await act(async () => { socket.handlers['camera:filesaved']({ filename: '/m/RPN2.mp4', kind: 'recording_saved' }) })
    expect(div.querySelector('.alert').textContent).toContain('Recording saved to /m/RPN2.mp4')
    expect(button(div, 'Start Recording')).toBeDefined()
  })

  test('clears the notification when the camera stops', async () => {
    stubFetch(videoData({ active: true }))
    const { div } = await renderPage()
    const socket = sockets[sockets.length - 1]
    await act(async () => { socket.handlers['camera:filesaved']({ filename: '/m/RPN1.jpg', kind: 'photo' }) })
    expect(div.querySelector('.alert')).not.toBeNull()
    await act(async () => { button(div, 'Stop Camera').click() })
    expect(div.querySelector('.alert')).toBeNull()
    expect(button(div, 'Take Photo')).toBeUndefined()
  })

  test('shows the saved Record on Start setting and the media destination', async () => {
    const data = videoData()
    data.streamingSelection.mediaDestination = 'flight_01'
    data.streamingSelection.recordLocally = true
    stubFetch(data)
    const { div } = await renderPage()
    expect(labelled(div, 'Media Destination').value).toBe('flight_01')
    expect(labelled(div, 'Record on Start').checked).toBe(true)
    await act(async () => { button(div, 'Start Camera').click() })
    expect(startBody).toMatchObject({ mediaDestination: 'flight_01', recordLocally: true })
    expect(startBody.cameraMode).toBeUndefined()
  })

  test('shows the connection strings and status for a running camera in every transport', async () => {
    stubFetch(videoData({ active: true, streamAddresses: ['rtsp://10.0.0.5:8554/devvideo0'] }))
    const { div } = await renderPage()
    expect(div.textContent).toContain('rtsp://10.0.0.5:8554/devvideo0')
    expect(div.textContent).toContain('Not recording')
  })

  test('offers wfb-ng only while it is enabled', async () => {
    stubFetch(videoData())
    let { div } = await renderPage()
    expect(options(streamField(div, 'Stream Protocol'))).toEqual(['RTSP', 'RTP'])
    document.body.innerHTML = ''
    wfbStatus = { enabled: true, codec: 'H264', videoMaxKbps: 6000 }
    stubFetch(videoData())
    ;({ div } = await renderPage())
    expect(options(streamField(div, 'Stream Protocol'))).toEqual(['RTSP', 'RTP', 'wfb-ng'])
  })

  test('treats a failed wfb request as disabled', async () => {
    stubFetch(videoData(), { '/api/wfb': true })
    const { div } = await renderPage()
    expect(options(streamField(div, 'Stream Protocol'))).toEqual(['RTSP', 'RTP'])
  })

  test('wfb transport hides the destination fields and shows the budget', async () => {
    wfbStatus = { enabled: true, codec: 'H264', videoMaxKbps: 6000 }
    stubFetch(videoData({ selectedTransport: 'wfb' }))
    const { div } = await renderPage()
    expect(streamField(div, 'Destination IP')).toBeUndefined()
    expect(streamField(div, 'Destination Port')).toBeUndefined()
    expect(div.textContent).toContain('wfb-ng link max ~6000 kbps')
  })

  test('wfb link max is highlighted when the bitrate is above it', async () => {
    wfbStatus = { enabled: true, codec: 'H264', videoMaxKbps: 1000 }
    stubFetch(videoData({ selectedTransport: 'wfb' }))
    const { div } = await renderPage()
    const hint = [...div.querySelectorAll('.form-text')].find(e => e.textContent.includes('wfb-ng link max'))
    expect(hint.className).toContain('text-warning')
  })

  test('wfb transport follows the bundle codec', async () => {
    wfbStatus = { enabled: true, codec: 'H265', videoMaxKbps: 6000 }
    stubFetch(videoData({ selectedTransport: 'wfb' }))
    const { div } = await renderPage()
    expect(streamField(div, 'Compression').value).toBe('H265')
    const h264 = [...streamField(div, 'Compression').options].find(o => o.value === 'H264')
    expect(h264.disabled).toBe(true)
    expect(h264.textContent).toBe('H.264 (GS expects H.265)')
  })

  test('wfb link max above the limit is highlighted at 1000 kbps with bitrate 2000', async () => {
    wfbStatus = { enabled: true, codec: 'H264', videoMaxKbps: 1000 }
    stubFetch(videoData({ selectedTransport: 'wfb', streamingSelection: { ...videoData().streamingSelection, selectedBitrate: 2000, transport: 'wfb' } }))
    const { div } = await renderPage()
    const hint = [...div.querySelectorAll('.form-text')].find(e => e.textContent === 'wfb-ng link max ~1000 kbps')
    expect(hint.className).toContain('text-warning')
  })

  test('wfb-ng option is disabled when the bundle has video off', async () => {
    wfbStatus = { enabled: true, codec: 'H264', videoMaxKbps: null }
    stubFetch(videoData())
    const { div } = await renderPage()
    const opt = [...streamField(div, 'Stream Protocol').options].find(o => o.value === 'wfb')
    expect(opt.disabled).toBe(true)
    expect(opt.textContent).toBe('wfb-ng (video off in bundle)')
  })

  test('wfb-ng stays selectable for a bundle without codec and limit', async () => {
    wfbStatus = { enabled: true, codec: null, videoMaxKbps: null }
    stubFetch(videoData())
    const { div } = await renderPage()
    const opt = [...streamField(div, 'Stream Protocol').options].find(o => o.value === 'wfb')
    expect(opt.disabled).toBe(false)
    expect(opt.textContent).toBe('wfb-ng')
  })

  test('passthrough source codec differing from the bundle is warned', async () => {
    wfbStatus = { enabled: true, codec: 'H265', videoMaxKbps: 6000 }
    const data = videoData({ selectedTransport: 'wfb' })
    data.streamingSelection.selectedDevice = data.devices[1]
    data.streamingSelection.selectedCap = data.devices[1].caps[0]
    stubFetch(data)
    const { div } = await renderPage()
    const hint = [...div.querySelectorAll('.form-text')].find(e => e.textContent === 'GS expects H.265')
    expect(hint.className).toContain('text-warning')
  })

  test('wfb transport with wfb-ng off reports it in the status', async () => {
    stubFetch(videoData({ active: true, selectedTransport: 'wfb' }))
    const { div } = await renderPage()
    expect(div.textContent).toContain('wfb-ng disabled')
    expect(streamField(div, 'Stream Protocol').value).toBe('wfb')
  })
})
