const { exec, execSync, spawn } = require('child_process')
const os = require('os')
const path = require('path')
const si = require('systeminformation')
const events = require('events')
const { minimal, common } = require('node-mavlink')
const logpaths = require('./paths.js')
const fs = require('fs')
const rpanionVersion = require('../package.json').version

// The service user has no home directory for the Mesa shader cache
const CHILD_ENV = { ...process.env, MESA_SHADER_CACHE_DISABLE: 'true' }

// The software H.264 encoder runs behind mavlink-router, which shares the CPU with it.
// nice replaces itself with the command, so the pid and signals are those of the Python process.
function spawnLowPriority (command, args) {
  return spawn('nice', ['-n', '10', command, ...args], { env: CHILD_ENV })
}

const PID_FILE = '/dev/shm/rpanion-video.pid'
const PIXEL_FORMATS = ['NV12', 'GRAY8', 'BGR']
const TRANSPORTS = ['off', 'RTSP', 'RTP', 'wfb']
const { WFB_VIDEO_ENDPOINT } = require('./routerConfig.js')
const WFB_VIDEO_TARGET = WFB_VIDEO_ENDPOINT.IP + ':' + WFB_VIDEO_ENDPOINT.port
const VISION_DEFAULTS = { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' }
// Exit code of video-server.py when the hardware encoder fails
const ENCODER_FAILED_CODE = 3
// Relative difference allowed between aspect ratios (1640x922 is not exactly 16:9)
const ASPECT_TOLERANCE = 0.01
// Replies of video-server.py to stdin commands (docs/video.md, Replies)
const SAVED_LINE = /^(Photo saved|Recording started|Recording saved) to (.+)$/
const FAILED_LINE = /^(Photo failed|Recording start failed|Recording stop failed|Command failed): (.*)$/

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

class videoStream {
  constructor (settings) {
    this.settings = settings

    // Properties used in all modes
    this.active = false
    this.deviceStream = null
    this.deviceAddresses = []
    this.cameraMode = 'video'; // mode reported over MAVLink: 'image' or 'video'
    this.photoSeq = 0;             // photos saved, CAMERA_IMAGE_CAPTURED.image_index
    this.recording = false;        // from the "Recording ..." lines and the STREAM status
    this.streamEnabled = true;     // VIDEO_STOP_STREAMING / VIDEO_START_STREAMING
    this.startsInProgress = 0;     // startCamera() calls that have not called back
    this.startWaiters = [];        // MAVLink actions waiting for a start: {action, reject}

    // Pipeline state reported by video-server.py and by the restart logic
    this.visionStatus = null;
    this.streamStatus = null;
    this.encoders = null;          // {H264, H265}: 'hardware' | 'software' | null
    this.restarts = 0;
    this.lastError = null;
    this.restarting = false;
    this.restartTimer = null;
    this.restartAttempts = 0;      // consecutive failures, drives the backoff
    this.restartDueAt = 0;
    this.restartCallback = null;   // first-start callback carried by a pending restart
    this.restartAbandoned = false; // a restart could not start a process and the restarts ended
    this.startGeneration = 0;      // incremented by every start and by stopCamera
    this.softwareEncoder = false;  // set after the hardware encoder failed
    this.wfbEnabled = false;       // wfb-ng service state, set by setWfbEnabled()

    // Replaceable in tests
    this.spawnProcess = spawnLowPriority;
    this.execCommand = exec;
    this.initRetry = { attempts: 3, delayMs: 5000 };
    this.pidFile = PID_FILE;
    this.stopTimeoutMs = 5000;     // SIGTERM to SIGKILL
    this.killGraceMs = 2000;       // wait for 'close' after SIGKILL
    this.restartPolicy = { baseMs: 1000, maxMs: 30000, stableMs: 60000 };
    this.setTimer = setTimeout;
    this.clearTimer = clearTimeout;
    this.now = Date.now;
    this.isVideoServerProcess = (pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('video-server.py');
      } catch (e) {
        return false;
      }
    };

    // Interval to send camera heartbeat events
    this.intervalObj = null;
    this.eventEmitter = new events.EventEmitter()

    this.devices = null;      // Video devices
    this.videoSettings = null;
    this.fcManager = null;    // Flight controller manager reference, set externally if available

    // Load saved settings from the 'camera' namespace
    this.active = this.settings.value('camera.active', false);
    this.cameraMode = videoStream.normalizeCameraMode(this.settings.value('camera.mavMode', 'video'));
    this.useCameraHeartbeat = this.settings.value('camera.useHeartbeat', false);

    this.videoSettings = videoStream.normalizeVideoSettings(this.settings.value('camera.videoSettings', null));
    this.visionBuffer = videoStream.normalizeVision(this.settings.value('camera.visionBuffer', null));

    // if it's an active device, stop then start it up
    // need to scan for video devices first though
    if (this.active) {
      this.active = false
      this.initialize()
    }
  }

  // Convert destination to relative path form for storage and UI display.
  // Any absolute path or empty value is converted to a relative path under mediaDir.
  //
  // e.g., 'subdir' stays as 'subdir'
  // and '/abs/path' is stored as a relative path under mediaDir
  toRelativePath(dest) {
    if (!dest || dest === '.') return '';
    if (path.isAbsolute(dest)) {
      dest = path.relative(logpaths.mediaDir, dest);
      if (dest === '.') return '';
    }
    return dest;
  }

  // Convert relative path to absolute before it is passed to Python.
  // Returns the media root directory if no destination is provided.
  toAbsolutePath(dest) {
    dest = this.toRelativePath(dest);
    return dest ? path.join(logpaths.mediaDir, dest) : logpaths.mediaDir;
  }

  // Reference the fcManager so we can access position data for geotagging
  setFlightControllerManager(fcManager) {
    this.fcManager = fcManager;
  }

  // Create dest (an absolute path, e.g. from toAbsolutePath()) if it doesn't
  // already exist, and confirm it's actually writable (mkdir succeeding
  // isn't enough - dest may already exist with the wrong permissions).
  // Used for photos, recordings and Record on Start. Returns true if dest is
  // usable, so callers can reject the request with a clear error.
  ensureMediaDirectoryWritable(dest) {
    try {
      fs.mkdirSync(dest, { recursive: true });
      fs.accessSync(dest, fs.constants.W_OK);
      console.log('Ensured media directory exists and is writable:', dest);
      return true;
    } catch (e) {
      console.error('Media directory is not writable:', dest, e.message);
      return false;
    }
  }

  // Start of a camera that was running at shutdown; a failure keeps the saved settings
  async initialize() {
    const { attempts, delayMs } = this.initRetry;
    // Changes on a start or stop from the page or MAVLink
    let generation = this.startGeneration;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await this.getVideoDevicesPromise();
        if (this.startGeneration !== generation) return;
        const start = this.startCameraPromise();
        generation = this.startGeneration;
        await start;
        this.active = true;
        return;
      } catch (err) {
        console.log(`Camera init attempt ${attempt}/${attempts} failed:`, err);
      }
      if (attempt < attempts) await new Promise(resolve => this.setTimer(resolve, delayMs));
      if (this.startGeneration !== generation) return;
    }
    console.log('Camera init failed - camera off, saved settings kept');
    this.active = false;
  }

  getVideoDevicesPromise() {
    // Promise wrapper for getVideoDevices
    return new Promise((resolve, reject) => {
      this.getVideoDevices((error) => {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      })
    })
  }

  startCameraPromise() {
    return new Promise((resolve, reject) => {
      this.startCamera((err, result) => {
        if (err) {
          reject(err)
        } else {
          resolve(result)
        }
      })
    })
  }


  // Format and store all the possible rtsp addresses
  populateAddresses (factory) {
    // set up the avail addresses
    this.ifaces = this.scanInterfaces()
    this.deviceAddresses = []
    // Nothing is served on the RTSP port when the transport is off
    if (this.videoSettings && videoStream.transportOf(this.videoSettings) === 'off') return

    // Remove leading slash if it exists to prevent double slashes
    let mountPoint = factory.toString();
    if (mountPoint.startsWith('/')) {
      mountPoint = mountPoint.substring(1);
    }

    for (let j = 0; j < this.ifaces.length; j++) {
      if (factory.includes('rtsp://')) {
        // remove any rtsp username or passwords, format rtsp://admin:admin@192.168.1.217:554/11
        let rtspfactory = factory
        rtspfactory = factory.replace('rtsp://', '')
        if (rtspfactory.includes('@')) {
          rtspfactory = rtspfactory.split('@')[1]
        }
        this.deviceAddresses.push('rtsp://' + this.ifaces[j] + ':8554/' + rtspfactory.replace(/\W/g, ''))
      } else {
        // note that video device URL's are the alphanumeric characters only. So /dev/video0 -> devvideo0
        this.deviceAddresses.push('rtsp://' + this.ifaces[j] + ':8554/' + factory.replace(/\W/g, ''))
      }
    }
  }

  getCompressionSelect(val) {
    // return the compression select object for a given value
    const options = [
      { value: 'H264', label: 'H.264' },
      { value: 'H265', label: 'H.265' },
    ]
    const sel = options.filter(it => it.value === val)
    if (sel.length === 1) {
      return sel[0]
    } else {
      return options[0]
    }
  }

  getTransportSelect(val) {
    // return the transport select object for a given value
    const options = [
      { value: 'RTP', label: 'RTP' },
      { value: 'RTSP', label: 'RTSP' },
      { value: 'wfb', label: 'wfb-ng' },
    ]
    const sel = options.filter(it => it.value === val)
    if (sel.length === 1) {
      return sel[0]
    } else {
      return options[1]
    }
  }

  getTransportOptions(){
    // get transport options
    return [
      { value: 'RTP', label: 'RTP' },
      { value: 'RTSP', label: 'RTSP' },
      { value: 'wfb', label: 'wfb-ng' },
    ];
  }

  // Build the {selectedDevice, selectedCap, selectedFps, selectedBitrate,
  // selectedRotation, mediaDestination} shape describing the saved settings
  // against a device list, so the frontend can pre-populate its dropdowns.
  buildModeSelection(settingsObj, devices) {
    const result = {
      selectedDevice: null,
      selectedCap: null,
      selectedFps: null,
      selectedBitrate: 1100,
      selectedRotation: { label: '0°', value: 0 },
      mediaDestination: '',
      recordLocally: false,
      compression: 'H264',
      transport: 'RTSP',
      streamWidth: null,
      streamHeight: null,
      streamFps: null
    };
    if (!settingsObj || !devices) return result;

    result.selectedDevice = devices.find(d => d.value === settingsObj.device) || null;
    if (result.selectedDevice) {
      // Safeguard the format string against missing slashes for V4L2 raw modes
      const formatStr = settingsObj.format || "";
      const formatShort = formatStr.includes('/') ? formatStr.split('/')[1] : formatStr;
      const capVal = `${settingsObj.width}x${settingsObj.height}x${formatShort}`;
      result.selectedCap = result.selectedDevice.caps.find(cap => cap.value === capVal) || null;
    }
    result.selectedFps = settingsObj.fps ?? null;
    result.selectedBitrate = settingsObj.bitrate || 1100;
    result.selectedRotation = { label: (settingsObj.rotation || 0) + '°', value: (settingsObj.rotation || 0) };
    result.mediaDestination = this.toRelativePath(settingsObj.mediaDestination || '');
    result.recordLocally = !!settingsObj.recordLocally;
    result.compression = settingsObj.compression || 'H264';
    result.transport = videoStream.transportOf(settingsObj);
    result.streamWidth = settingsObj.streamWidth ?? null;
    result.streamHeight = settingsObj.streamHeight ?? null;
    result.streamFps = settingsObj.streamFps ?? null;
    return result;
  }

  // Fields of the /api/videodevices response for the streaming pipeline
  videoExtras () {
    const transport = videoStream.transportOf(this.videoSettings);
    const encoders = this.encodersFor(this.videoSettings?.device);
    return {
      visionSettings: { ...this.visionBuffer },
      selectedTransport: transport,
      selectedUseUDP: transport === 'RTP',
      encoders: encoders || { H264: null, H265: null },
      compressionOptions: videoStream.compressionOptions(encoders)
    };
  }

  // Encoder labels of a device as gstcaps.py reports them per device, else the system-wide ones
  encodersFor (device) {
    const dev = (this.devices || []).find(d => d.value === device);
    return (dev && dev.encoders) || this.encoders;
  }

  // video streaming
  getVideoDevices (callback) {
    // get all video device details
    //dont update if streaming is running, as some camera won't be detected if in use
    const networkInterfaces = this.scanInterfaces();

    // Don't re-scan hardware if a stream is already running
    if (this.deviceStream !== null) {
      console.log("Camera active; returning cached hardware details.");

      const activeSettings = this.videoSettings;

      const responseData = {
        devices: this.devices || [],
        networkInterfaces: networkInterfaces,
        active: this.active,
        streamAddresses: this.deviceAddresses,
        selectedDevice: null,
        selectedCap: null,
        resolutionCaps: [],
        fpsOptions: [],
        fpsMax: 0
      };

      // 1. Find the device and capability currently being used
      if (activeSettings && this.devices) {
        responseData.selectedDevice = this.devices.find(d => d.value === activeSettings.device);
        if (responseData.selectedDevice) {
          // Safeguard the format string against missing slashes for V4L2 raw modes
          const formatStr = activeSettings.format || "";
          const formatShort = formatStr.includes('/') ? formatStr.split('/')[1] : formatStr;
          const capVal = `${activeSettings.width}x${activeSettings.height}x${formatShort}`;

          responseData.selectedCap = responseData.selectedDevice.caps.find(cap => cap.value === capVal);
          responseData.resolutionCaps = responseData.selectedDevice.caps;
          responseData.fpsMax = responseData.selectedCap?.fpsmax || 0;
          responseData.fpsOptions = responseData.selectedCap?.fps || [];
        }

        // 2. Map raw numbers back to the UI's Object format
        responseData.selectedRotation = {
          label: (activeSettings.rotation || 0) + '°',
          value: (activeSettings.rotation || 0)
        };
        responseData.selectedMavStreamURI = {
          label: this.videoSettings?.mavStreamSelected?.toString() || '127.0.0.1',
          value: this.videoSettings?.mavStreamSelected || '127.0.0.1'
        };

        // 3. Map simple values
        responseData.selectedIsRecording = this.recording;
        responseData.selectedBitrate = activeSettings.bitrate || 1100;
        responseData.selectedFps = activeSettings.fps || 30;
        responseData.selectedUseUDPIP = this.videoSettings?.useUDPIP || '127.0.0.1';
        responseData.selectedUseUDPPort = this.videoSettings?.useUDPPort || 5600;
        responseData.selectedUseTimestamp = this.videoSettings?.useTimestamp || false;
        responseData.selectedUseCameraHeartbeat = this.useCameraHeartbeat || false;
        responseData.customRTSPSource = this.videoSettings?.customRTSPSource || '';

        // Return an empty string if no media destination is given.
        responseData.videoMediaDestination = this.toRelativePath(activeSettings?.mediaDestination || '');
      }

      responseData.streamingSelection = this.buildModeSelection(this.videoSettings, this.devices);
      responseData.streamSelection = responseData.streamingSelection;
      Object.assign(responseData, this.videoExtras());

      return callback(null, responseData);
    }

    // If not streaming, proceed with hardware discovery
    const pythonPath = logpaths.getPythonPath();
    this.execCommand(`${pythonPath} ./python/gstcaps.py`, { env: CHILD_ENV }, (error, stdout, stderr) => {
      const responseData = {
        ...this.videoExtras(),
        devices: [],
        networkInterfaces: networkInterfaces,
        active: false,
        streamAddresses: [],
        selectedDevice: null,
        selectedCap: null,
        selectedRotation: { label: '0°', value: 0 },
        selectedBitrate: 1100,
        selectedFps: null,
        selectedUseUDPIP: this.videoSettings?.useUDPIP || '127.0.0.1',
        selectedUseUDPPort: this.videoSettings?.useUDPPort || 5600,
        selectedIsRecording: false,
        selectedUseTimestamp: this.videoSettings?.useTimestamp || false,
        fpsOptions: [],
        fpsMax: 0,
        resolutionCaps: [],
        selectedUseCameraHeartbeat: this.useCameraHeartbeat,
        selectedMavStreamURI: {
          label: this.videoSettings?.mavStreamSelected?.toString() || '127.0.0.1',
          value: this.videoSettings?.mavStreamSelected || '127.0.0.1'
        },
        videoMediaDestination: this.toRelativePath(this.videoSettings?.mediaDestination || '')
      };

      // stderr: libcamera, GStreamer and Mesa log output
      const stderrText = (stderr || '').toString().trim();
      if (stderrText) console.log('gstcaps.py stderr:', stderrText.slice(-2000));
      if (error) {
        return callback(`gstcaps.py failed: ${stderrText.split('\n').pop() || error.message}`, responseData);
      }

      try {
        const parsed = JSON.parse(stdout);
        // gstcaps.py returns {devices, encoders}; older versions returned the device list only
        const devices = Array.isArray(parsed) ? parsed : parsed.devices;
        if (!Array.isArray(devices)) throw new Error('No device list');
        if (!Array.isArray(parsed) && parsed.encoders) this.encoders = parsed.encoders;
        // Add RTSP source
        devices.push({ label: 'RTSP Source (H.264)', value: 'rtspsourceh264', caps: [{ label: 'Custom RTSP Source', value: '1x1xx-h264', width: 1, height: 1, format: 'video/x-h264', fps: [{ label: 'N/A', value: 1 }], fpsmax: 0 }] });
        devices.push({ label: 'RTSP Source (H.265)', value: 'rtspsourceh265', caps: [{ label: 'Custom RTSP Source', value: '1x1xx-h265', width: 1, height: 1, format: 'video/x-h265', fps: [{ label: 'N/A', value: 1 }], fpsmax: 0 }] });

        this.devices = devices;
        responseData.devices = devices;

        // Populate defaults or saved settings as before...
        let selectedDevice = devices[0];
        const preferredCap = videoStream.preferredCap(selectedDevice?.caps);
        let selectedCap = preferredCap || selectedDevice?.caps[0];

        responseData.selectedDevice = selectedDevice;
        responseData.selectedCap = selectedCap;
        responseData.resolutionCaps = selectedDevice?.caps || [];
        responseData.fpsOptions = selectedCap?.fps || [];
        responseData.fpsMax = selectedCap?.fpsmax || 0;
        responseData.selectedFps = preferredCap ? videoStream.maxFpsOf(preferredCap) : (responseData.fpsMax > 0 ? responseData.fpsMax : (responseData.fpsOptions[0]?.value ?? 30));

        responseData.streamingSelection = this.buildModeSelection(this.videoSettings, devices);
        responseData.streamSelection = responseData.streamingSelection;
        Object.assign(responseData, this.videoExtras());

        return callback(null, responseData);
      } catch (e) {
        return callback('Failed to process video devices', responseData);
      }
    });
  }

  saveSettings() {
    try {
      this.settings.setValue('camera.active', this.active);
      this.settings.setValue('camera.mavMode', this.cameraMode);
      this.settings.setValue('camera.useHeartbeat', this.useCameraHeartbeat);
      this.settings.setValue('camera.videoSettings', this.videoSettings);
      this.settings.setValue('camera.visionBuffer', this.visionBuffer);
    } catch (e) {
      console.error('Error saving camera settings:', e);
    }
  }

  resetCamera() {
    this.active = false;
    this.videoSettings = null;
    this.visionBuffer = videoStream.normalizeVision(null);
    this.cameraMode = 'video';
    try {
      this.settings.setValue('camera.active', false);
      this.settings.setValue('camera.mavMode', 'video');
      this.settings.setValue('camera.videoSettings', null);
      this.settings.setValue('camera.visionBuffer', null);
      this.settings.setValue('camera.useHeartbeat', false);
    } catch (e) {
      console.log('Error saving reset settings:', e);
    }
    console.log('Camera System Reset');
  }

  scanInterfaces() {
    // scan for available IP (v4 only) interfaces
    const iface = []
    const ifaces = os.networkInterfaces()

    for (const ifacename in ifaces) {
      let alias = 0
      for (let j = 0; j < ifaces[ifacename].length; j++) {
        if (ifaces[ifacename][j].family === 'IPv4' && alias >= 1) {
          // this single interface has multiple ipv4 addresses
          // console.log("Found IP " + ifacename + ':' + alias, ifaces[ifacename][j].address);
          iface.push(ifaces[ifacename][j].address)
        } else if (ifaces[ifacename][j].family === 'IPv4') {
          // this interface has only one ipv4 adress
          // console.log("Found IP " + ifacename, ifaces[ifacename][j].address);
          iface.push(ifaces[ifacename][j].address)
        }
        ++alias
      }
    }
    return iface
  }

  get startInProgress() {
    return this.startsInProgress > 0;
  }

  // Follows the wfb-ng service; camera.active is kept, so the camera starts again with the link
  setWfbEnabled(enabled, { start = true } = {}) {
    this.wfbEnabled = !!enabled;
    if (!start) return;
    if (videoStream.transportOf(this.videoSettings) !== 'wfb') return;
    if (this.wfbEnabled) {
      if (!this.settings.value('camera.active', false)) return;
      if (this.hasLiveProcess() || this.startInProgress || this.restarting) return;
      this.startCamera((err) => {
        if (err) console.log('Camera start after wfb-ng enable failed:', err.message || err);
      });
    } else {
      this.stopCamera(false);
      this.active = false;
    }
  }

  startCamera(callback, opts = {}) {
    if (this.videoSettings && videoStream.transportOf(this.videoSettings) === 'wfb' && !this.wfbEnabled) {
      return callback('wfb-ng disabled');
    }
    console.log('Attempting to start camera');
    if (!opts.restart) {
      // A start requested by the user begins with a clean restart history
      this.restarts = 0;
      this.restartAttempts = 0;
      this.lastError = null;
      this.softwareEncoder = false;
      this.restartAbandoned = false;
      this.streamEnabled = true;
      this.cancelPendingRestart('Superseded by a new start');
    }
    this.startsInProgress++;
    let settled = false;
    const done = (err, result) => {
      if (!settled) {
        settled = true;
        this.startsInProgress--;
      }
      callback(err, result);
      if (this.startsInProgress === 0) this.runStartWaiters();
    };
    try {
      // startVideoStreaming is async, so we must catch rejections
      this.startVideoStreaming(done, opts).catch(err => {
        console.error("Async Start Error:", err);
        done(err);
      });
    } catch (syncErr) {
      console.error("Sync Start Error:", syncErr);
      done(syncErr);
    }
  }

  // Runs the MAVLink actions that waited for the starts to end
  runStartWaiters() {
    const waiters = this.startWaiters;
    this.startWaiters = [];
    const ready = this.active && this.hasLiveProcess();
    for (const waiter of waiters) {
      if (ready) waiter.action();
      else waiter.reject();
    }
  }

  // Runs action() now when the pipeline is running. Otherwise starts it with the saved
  // (or default) streaming settings and runs action() once it is up; during a start made
  // elsewhere (UI, boot) action() waits for that start. A MAV_RESULT_IN_PROGRESS ack goes out
  // first; when the start fails, MAV_RESULT_FAILED for our own start and
  // MAV_RESULT_TEMPORARILY_REJECTED for one made elsewhere. action() sends its own ack.
  switchCameraModeAndTakeAction(commandId, senderSysId, senderCompId, targetComponent, action) {
    if (this.active && this.hasLiveProcess() && !this.startInProgress) {
      action();
      return;
    }
    const ack = (result) => this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, result)

    // 1 = MAV_RESULT_TEMPORARILY_REJECTED
    if (this.restarting) {
      console.log(`Cannot start the camera for command ${commandId} - a restart is in progress`)
      ack(1)
      return
    }

    // 5 = MAV_RESULT_IN_PROGRESS
    ack(5)
    if (this.startInProgress) {
      console.log(`Command ${commandId} waits for the camera start in progress`)
      this.startWaiters.push({ action, reject: () => ack(1) })
      return
    }

    console.log(`Starting the camera to service command ${commandId}`)
    // 4 = MAV_RESULT_FAILED
    this.startWaiters.push({ action, reject: () => ack(4) })
    this.ensureDefaultStreamingSettings()
    this.startCamera((err) => {
      if (err) console.log('Failed to start the camera:', err)
    })
  }

  // Runs action() after the start in progress, else now. reject() runs when that start fails.
  afterStart(action, reject) {
    if (this.startInProgress) {
      this.startWaiters.push({ action, reject });
      return;
    }
    action();
  }

  // gstcaps.py's fallback resolution tables inconsistently emit fpsmax as
  // either a number or a numeric string, unlike the normal UI-driven save
  // path (index.js's /api/camera/start), which always parseInt()s fps before
  // it reaches here - so explicitly coerce to a real number.
  defaultFpsFor(cap) {
    return Number(cap.fpsmax) > 0 ? Number(cap.fpsmax) : Number(cap.fps?.[0]?.value || 30);
  }

  // If the camera has never been configured via the web UI, populate it with defaults
  // (MJPEG 1280x720 if offered, else the first capability of the first device) so a
  // MAVLink command can still start it.
  // Persists the result so it behaves like a normal saved configuration from here on.
  // Start from the Overview page: saved settings, or defaults for the first camera
  startWithSavedSettings(callback) {
    this.ensureDefaultStreamingSettings();
    if (!this.videoSettings) return callback(new Error('No camera found'));
    this.startCamera(callback);
  }

  ensureDefaultStreamingSettings() {
    if (this.videoSettings) return;
    const device = (this.devices || []).find(d => d.caps && d.caps.length > 0);
    if (!device) return;
    const preferred = videoStream.preferredCap(device.caps);
    const cap = preferred || device.caps[0];
    // Use a fresh scan rather than this.ifaces, which is only populated once the
    // stream has actually started (too late to help here, the first time).
    const nonLoopbackIface = this.scanInterfaces().find(ip => ip !== '127.0.0.1') || '127.0.0.1';
    this.videoSettings = {
      device: device.value,
      width: cap.width,
      height: cap.height,
      format: cap.format,
      bitrate: 1100,
      fps: preferred ? videoStream.maxFpsOf(cap) : this.defaultFpsFor(cap),
      rotation: 0,
      transport: 'RTSP',
      streamWidth: null,
      streamHeight: null,
      streamFps: null,
      useUDPIP: '127.0.0.1',
      useUDPPort: 5600,
      useTimestamp: false,
      mavStreamSelected: nonLoopbackIface,
      compression: 'H264',
      mediaDestination: null,
      recordLocally: false
    };
    console.log('No saved camera settings found - using defaults:', this.videoSettings);
    this.saveSettings();
  }

  // Arguments for python/video-server.py in streaming mode. ipSource is true for the RTSP source devices.
  buildStreamingArgs(device, format, ipSource = false) {
    const vs = this.videoSettings;
    const transport = videoStream.transportOf(vs);
    const udp = transport === 'wfb' ? WFB_VIDEO_TARGET
      : (transport === 'RTP' ? `${vs.useUDPIP}:${vs.useUDPPort}` : '0');
    const args = [
      '-u', // force the stdout and stderr streams to be unbuffered
      './python/video-server.py',
      '--video=' + device,
      '--height=' + vs.height,
      '--width=' + vs.width,
      '--format=' + format,
      '--bitrate=' + vs.bitrate,
      '--rotation=' + vs.rotation,
      '--fps=' + vs.fps,
      '--transport=' + (transport === 'wfb' ? 'RTP' : transport),
      '--udp=' + udp,
      '--compression=' + vs.compression
    ];
    if (transport === 'wfb') args.push('--wfb');

    if (vs.useTimestamp) args.push('--timestamp');
    // Recordings started through the vision control socket
    args.push('--media-dir=' + this.toAbsolutePath(vs.mediaDestination));

    // Encoded sources are streamed without re-encoding, so there is no stream size or rate to set
    const passthrough = ipSource || format === 'video/x-h264' || format === 'video/x-h265';
    // A stream size or rate equal to the camera mode is the default and is not passed
    if (!passthrough) {
      const bounds = videoStream.outputBounds(vs);
      if (vs.streamWidth && vs.streamHeight &&
          !(Number(vs.streamWidth) === bounds.w && Number(vs.streamHeight) === bounds.h)) {
        args.push('--stream-width=' + vs.streamWidth, '--stream-height=' + vs.streamHeight);
      }
      if (vs.streamFps && Number(vs.streamFps) !== Number(vs.fps)) args.push('--stream-fps=' + vs.streamFps);
    }

    const vision = this.visionBuffer;
    if (vision && vision.enabled) {
      args.push(
        '--vision',
        '--vision-width=' + vision.width,
        '--vision-height=' + vision.height,
        '--vision-fps=' + vision.fps,
        '--vision-format=' + vision.pixelFormat
      );
    }

    if (this.softwareEncoder) args.push('--encoder=software');
    return args;
  }

  // opts.restart: start made by the restart logic. opts.retryEarlyExit: an exit before the
  // first output schedules another restart instead of returning an error.
  async startVideoStreaming(callback, opts = {}) {
    const generation = ++this.startGeneration;
    const superseded = () => generation !== this.startGeneration;
    if (!this.videoSettings) return callback(new Error('No video settings provided'));

    let device = this.videoSettings.device;
    let format = this.videoSettings.format;

    // Ubuntu RPI camera mapping
    if (await this.isUbuntu() && device === 'rpicam') {
      device = '/dev/video0';
      format = 'video/x-raw';
    }
    if (superseded()) return callback(new Error('Start cancelled'));
    if (this.hasLiveProcess()) return callback(new Error('Camera process is already running'));

    //format rtsp source differently
    const ipSource = device === 'rtspsourceh264' || device === 'rtspsourceh265';
    if (ipSource) {
      device = this.videoSettings.customRTSPSource;
    }

    this.populateAddresses(device);

    const args = this.buildStreamingArgs(device, format, ipSource);

    if (this.videoSettings.recordLocally) {
      const dest = this.toAbsolutePath(this.videoSettings.mediaDestination);
      if (!this.ensureMediaDirectoryWritable(dest)) {
        return callback(new Error(`Media Destination is not writable: ${dest}`));
      }
      args.push('--record=' + dest);
    }

    await this.cleanupStaleProcess();
    if (superseded()) return callback(new Error('Start cancelled'));
    if (opts.restart && !this.restarting) return callback(new Error('Restart cancelled'));
    if (this.hasLiveProcess()) return callback(new Error('Camera process is already running'));

    const pythonPath = logpaths.getPythonPath()
    const proc = this.spawnProcess(pythonPath, args)
    this.deviceStream = proc
    proc.startedAt = this.now()
    proc.restartAttempt = !!opts.restart
    proc.retryEarlyExit = !!opts.retryEarlyExit
    this.writePidFile(proc.pid)
    // A write to a process that has exited raises EPIPE on stdin
    if (proc.stdin) proc.stdin.on('error', (err) => console.error('Camera process stdin error:', err.message));
    this.setupStreamEvents('Streaming', callback);

    // Start MAVLink heartbeats if enabled
    if (this.useCameraHeartbeat) {
      // Send one immediate heartbeat before starting the timer
      this.eventEmitter.emit('cameraheartbeat', minimal.MavType.CAMERA, minimal.MavAutopilot.INVALID, minimal.MavComponent.CAMERA);
      this.startHeartbeatInterval();
      // Announce capabilities/settings on start, so a GCS/autopilot that doesn't
      // explicitly re-request CAMERA_INFORMATION still sees them.
      this.sendCameraInformation(null, minimal.MavComponent.CAMERA, null);
      this.sendCameraSettings(null, minimal.MavComponent.CAMERA, null);
      this.sendVideoStreamInformation(null, minimal.MavComponent.CAMERA, null);
    }
  }

  hasLiveProcess() {
    const proc = this.deviceStream;
    return !!proc && !proc.closed && proc.exitCode == null && proc.signalCode == null;
  }

  // Removes VISION and STREAM status lines from a stdout chunk and stores them.
  // Returns the remaining text. An unterminated status line waits in proc.statusTail.
  consumeStatusLines(proc, chunk) {
    const lines = ((proc.statusTail || '') + chunk).split('\n');
    proc.statusTail = '';
    let tail = lines.pop();
    if (tail && (/^(VISION|STREAM) /.test(tail) || 'VISION '.startsWith(tail) || 'STREAM '.startsWith(tail))) {
      proc.statusTail = tail;
      tail = '';
    }

    let text = '';
    for (const line of lines) {
      const m = /^(VISION|STREAM) (\{.*\})\s*$/.exec(line);
      if (!m) {
        text += line + '\n';
        continue;
      }
      try {
        const status = JSON.parse(m[2]);
        if (this.deviceStream === proc) {
          if (m[1] === 'VISION') {
            this.visionStatus = status;
          } else {
            this.streamStatus = status;
            if (typeof status.recording === 'boolean') this.recording = status.recording;
          }
        }
      } catch (e) {
        console.error(`Ignoring malformed ${m[1]} status line`);
      }
    }
    return text + tail;
  }

  // Keep the most recent error line of the process for the restart status. Command
  // replies ("Photo failed: ..." and the like) are not process errors.
  noteProcessError(proc, text) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (FAILED_LINE.test(trimmed)) continue;
      if (/^ENCODER_FAILED\b/.test(trimmed)) {
        proc.encoderFailed = trimmed.replace(/^ENCODER_FAILED\s*/, '') || true;
        proc.lastError = trimmed;
      } else if (/error|fail|could not|cannot/i.test(trimmed)) {
        proc.lastError = trimmed.slice(0, 300);
      }
    }
  }

  // One stdout line of video-server.py that is not a status line
  handleProcessLine(proc, line) {
    const current = this.deviceStream === proc;
    const saved = SAVED_LINE.exec(line);
    if (saved) {
      const filepath = saved[2];
      const kind = saved[1] === 'Photo saved' ? 'photo' : (saved[1] === 'Recording started' ? 'recording_started' : 'recording_saved');
      this.lastSavedFile = filepath;             // store for API read-after-post fallback
      this.eventEmitter.emit('filesaved', filepath, kind);
      this.eventEmitter.emit('logschanged', 'media');
      console.log('Detected saved file:', filepath);
      if (kind === 'photo') {
        this.photoAnswered(proc, true);
      } else if (kind === 'recording_started') {
        if (proc.recordPending === 'start') proc.recordPending = null;
        if (current) this.recording = true;
      } else {
        if (proc.recordPending === 'stop') proc.recordPending = null;
        if (current) this.recording = false;
      }
      return;
    }

    const failed = FAILED_LINE.exec(line);
    if (failed) {
      const [, kind, reason] = failed;
      // e.g. "Command failed: photo: <error>" from a command that raised in the producer
      const op = kind === 'Command failed' ? (reason.match(/^(photo|record start|record stop)\b/) || [])[1] : null;
      if (kind === 'Photo failed' || op === 'photo') {
        this.photoAnswered(proc, false);
      } else if (kind === 'Recording start failed' || op === 'record start') {
        if (proc.recordPending === 'start') proc.recordPending = null;
      } else if (kind === 'Recording stop failed' || op === 'record stop') {
        if (proc.recordPending === 'stop') proc.recordPending = null;
        // not recording: the requested state holds
        if (reason === 'not recording') return;
      }
      if (current) this.eventEmitter.emit('camerafailure', line);
      return;
    }

    // Without a command: disk space low, write error, shutdown, Record on Start failed
    if (/^Recording stopped\b/.test(line)) {
      if (current) this.recording = false;
      this.eventEmitter.emit('logschanged', 'media');
    }
  }

  setupStreamEvents(modeName, callback) {
    // A process killed by stopCamera() followed immediately by startCamera() doesn't
    // exit instantly - its listeners can still fire after a newer process has been
    // marked active. Guard every shared-state mutation below with
    // `this.deviceStream === proc` so a superseded process can't clobber the current one.
    const proc = this.deviceStream;
    let callbackCalled = false;

    const markActive = () => {
      proc.ready = true;
      if (this.deviceStream === proc) {
        this.active = true;
        this.restarting = false;
        this.saveSettings();
        // a restarted process starts with the stream on
        if (!this.streamEnabled) this.sendProcessCommand('stream off');
      }
    };

    // If nothing happens in 90 seconds, unblock the UI
    const timeout = setTimeout(() => {

      if (!callbackCalled) {
        callbackCalled = true;
        console.log(`${modeName}: No response from script after 90s, assuming start.`);
        markActive();
        callback(null, { active: true, addresses: this.deviceAddresses });
      }
    }, 90000);

    proc.on('error', (err) => {
      clearTimeout(timeout);
      console.error(`Failed to spawn ${modeName}:`, err);
      proc.lastError = err.message;
      if (!callbackCalled) {
        callbackCalled = true;
        callback(err);
      }
    });

    proc.stdout.on('data', (data) => {

      const chunk = this.consumeStatusLines(proc, data.toString());
      this.noteProcessError(proc, chunk);

      // Whole lines only; a line split across chunks waits in proc.lineTail
      const lines = ((proc.lineTail || '') + chunk).split('\n');
      proc.lineTail = lines.pop();
      for (const line of lines) this.handleProcessLine(proc, line.replace(/\r$/, ''));

      // Print chunk for debugging immediately
      const chunkTrimmed = chunk.trim();
      if (chunkTrimmed) console.log(`${modeName} chunk: ${chunkTrimmed}`);

      // The first output of video-server.py means it is running
      if (!callbackCalled) {
        clearTimeout(timeout);
        console.log(`${modeName} process is fully initialized.`);
        markActive();
        callbackCalled = true;
        callback(null, { active: true, addresses: this.deviceAddresses });
      }
    });

    proc.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) {
        console.error(`${modeName} error: ${msg}`);
        proc.lastError = msg.split('\n').pop().slice(0, 300);
      }
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      proc.closed = true;
      console.log(`${modeName} exited with code ${code}`);
      this.removePidFile(proc.pid);
      // Only update shared state if this is still the current process - a
      // stale, already-superseded process exiting late must not clobber the
      // new mode's state (see comment at the top of this method).
      const current = this.deviceStream === proc;
      let restartScheduled = false;
      if (current && !proc.stopRequested && modeName === 'Streaming') {
        restartScheduled = this.handleUnexpectedExit(proc, code, callbackCalled ? null : callback);
        if (restartScheduled) callbackCalled = true;
      }
      this.failPendingPhotos(proc);
      if (current) {
        this.deviceStream = null;
        if (!restartScheduled) this.active = false;
        if (this.intervalObj) {
          clearInterval(this.intervalObj);
          this.intervalObj = null;
        }
        this.visionStatus = null;
        this.streamStatus = null;
        this.recording = false;
      }
      if (!callbackCalled) {
        callbackCalled = true;
        callback(new Error(`${modeName} exited immediately (Code: ${code})`));
      }
    });
  }

  // Restart policy (docs/video.md, Process safeguards) for a streaming process that exited without a stop request.
  // Returns true when a restart was scheduled. pendingCallback is the start callback
  // when the process exited before reporting ready.
  handleUnexpectedExit(proc, code, pendingCallback) {
    const encoderFailed = (proc.encoderFailed || code === ENCODER_FAILED_CODE) && !this.softwareEncoder;
    if (!encoderFailed && !proc.ready && !proc.retryEarlyExit) return false;

    this.lastError = proc.lastError || `video-server.py exited with code ${code}`;

    if (encoderFailed) {
      this.softwareEncoder = true;
      this.lastError = 'Hardware encoder failed' + (typeof proc.encoderFailed === 'string' ? `: ${proc.encoderFailed}` : '');
      // A pending start callback gets the result of the software encoder start
      this.scheduleRestart(0, { callback: pendingCallback, retryEarlyExit: !pendingCallback });
      return true;
    }

    if (this.now() - proc.startedAt >= this.restartPolicy.stableMs) this.restartAttempts = 0;
    this.restartAttempts++;
    this.scheduleRestart(videoStream.restartDelayMs(this.restartAttempts, this.restartPolicy), { retryEarlyExit: true });
    return true;
  }

  scheduleRestart(delayMs, { callback = null, retryEarlyExit = true } = {}) {
    this.restarts++;
    this.restarting = true;
    this.restartDueAt = this.now() + delayMs;
    console.log(`Camera restart ${this.restarts} in ${delayMs} ms. Last error: ${this.lastError}`);
    if (this.restartTimer) this.clearTimer(this.restartTimer);
    this.restartCallback = callback || this.restartCallback;
    this.restartTimer = this.setTimer(() => {
      this.restartTimer = null;
      callback = this.restartCallback;
      this.restartCallback = null;
      if (!this.restarting) return;
      this.startCamera((err, result) => {
        if (callback) callback(err, result);
        // An early exit is handled by the close listener, which schedules the next restart.
        // Anything else that fails before a process runs ends the restarts.
        if (err && this.restarting && !this.restartTimer && !this.deviceStream) {
          this.restarting = false;
          this.active = false;
          this.lastError = err.message || String(err);
          this.restartAbandoned = true;
          console.error('Camera restart abandoned:', this.lastError);
        }
      }, { restart: true, retryEarlyExit });
    }, delayMs);
  }

  // Cancels a restart that has not started yet. A first-start callback it carries gets an error.
  cancelPendingRestart(reason) {
    this.restarting = false;
    if (this.restartTimer) {
      this.clearTimer(this.restartTimer);
      this.restartTimer = null;
    }
    const callback = this.restartCallback;
    this.restartCallback = null;
    if (callback) callback(new Error(reason));
  }

  writePidFile(pid) {
    if (!pid) return;
    try {
      fs.writeFileSync(this.pidFile, String(pid));
    } catch (e) {
      console.error('Could not write video process pid file:', e.message);
    }
  }

  removePidFile(pid) {
    if (!pid) return;
    try {
      if (fs.readFileSync(this.pidFile, 'utf8').trim() === String(pid)) fs.unlinkSync(this.pidFile);
    } catch (e) {
      // missing file, or one that belongs to a newer process
    }
  }

  // Ends a video-server.py left over from a previous run (started without systemd, or orphaned)
  async cleanupStaleProcess() {
    let pid;
    try {
      pid = parseInt(fs.readFileSync(this.pidFile, 'utf8'), 10);
    } catch (e) {
      return;
    }
    try {
      fs.unlinkSync(this.pidFile);
    } catch (e) {
      // already removed
    }
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !this.isVideoServerProcess(pid)) return;

    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return e.code === 'EPERM';
      }
    };
    const waitGone = async (ms) => {
      const end = Date.now() + ms;
      while (alive() && Date.now() < end) await sleep(50);
    };

    if (!alive()) return;
    console.log(`Stopping stale video process ${pid}`);
    try {
      process.kill(pid, 'SIGTERM');
      await waitGone(this.stopTimeoutMs);
      if (alive()) {
        process.kill(pid, 'SIGKILL');
        await waitGone(this.killGraceMs);
      }
    } catch (e) {
      console.error('Could not stop stale video process:', e.message);
    }
  }

  // SIGTERM, then SIGKILL after stopTimeoutMs. done() runs after the 'close' event, or
  // killGraceMs after SIGKILL if the process still has not closed.
  terminateProcess(proc, done) {
    if (proc.closed || proc.exitCode != null || proc.signalCode != null) return done();

    let finished = false;
    let killTimer = null;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.clearTimer(killTimer);
      this.clearTimer(graceTimer);
      done();
    };

    proc.once('close', finish);
    killTimer = this.setTimer(() => {
      console.log('Camera process did not exit after SIGTERM, sending SIGKILL');
      try {
        proc.kill('SIGKILL');
      } catch (e) {
        // already gone
      }
      graceTimer = this.setTimer(finish, this.killGraceMs);
    }, this.stopTimeoutMs);

    try {
      proc.kill('SIGTERM'); // Clean kill
    } catch (e) {
      finish();
    }
  }

  // Calls callback after the process has closed, so a new process does not start
  // while the old one still holds the camera and the RTSP port
  stopCamera(save=true, callback) {
    if (this.intervalObj) {
      clearInterval(this.intervalObj);
      this.intervalObj = null;
    }

    this.startGeneration++;
    this.restartAbandoned = false;
    this.cancelPendingRestart('Camera stopped');
    this.visionStatus = null;
    this.streamStatus = null;
    this.recording = false;

    const proc = this.deviceStream;
    this.deviceStream = null;

    if (save) {
      this.active = false;
      this.settings.setValue('camera.active', false);
      this.saveSettings();
    }

    if (!proc) {
      if (callback) callback(null, false);
      return;
    }
    proc.stopRequested = true;
    this.terminateProcess(proc, () => {
      if (callback) callback(null, false);
    });
  }

  async isUbuntu () {
    // Check if we are running Ubuntu
    let ret
    const data = await si.osInfo()
    if (data.distro.toString().includes('Ubuntu')) {
      console.log('Video Running Ubuntu')
      ret = true
    } else {
      ret = false
    }
    return ret
  }

  getStreamingStatus () {
    // return the current streaming status
    if (this.restarting) {
      return `Camera is restarting (attempt ${this.restarts})`
    }
    if (!this.active) return 'Camera is inactive'
    const off = videoStream.transportOf(this.videoSettings) === 'off' || !this.streamEnabled
    if (this.recording) {
      return off ? 'Camera is recording video locally' : 'Camera is streaming and recording video locally'
    }
    return off ? 'Camera is active, stream is off' : 'Camera is streaming video'
  }

  // socket.io VisionBufferStatus: the last VISION line plus the saved enabled flag.
  // note is informational (e.g. the IP camera frame rate fitted), error is a failure
  getVisionBufferStatus () {
    const vision = this.visionBuffer;
    return {
      active: false,
      readers: 0,
      fps: 0,
      width: vision.width,
      height: vision.height,
      format: vision.pixelFormat,
      decoder: null,
      error: null,
      note: null,
      ...(this.visionStatus || {}),
      enabled: vision.enabled
    };
  }

  // socket.io CameraPipelineStatus: the last STREAM line plus the restart state
  getPipelineStatus () {
    const stream = this.streamStatus || {};
    return {
      // recording stays null until the producer reports it
      active: this.active,
      transport: videoStream.transportOf(this.videoSettings),
      clients: 0,
      encoder: null,
      recording: null,
      ...stream,
      fallback: !!stream.fallback || this.softwareEncoder,
      restarts: this.restarts,
      lastError: this.lastError,
      restarting: this.restarting,
      abandoned: this.restartAbandoned,
      restartInMs: this.restartTimer ? Math.max(0, this.restartDueAt - this.now()) : 0
    };
  }

  startHeartbeatInterval () {
    // start the 1-sec loop to send heartbeat events
    this.intervalObj = setInterval(() => {
      const mavType = minimal.MavType.CAMERA
      const autopilot = minimal.MavAutopilot.INVALID
      const component = minimal.MavComponent.CAMERA

      this.eventEmitter.emit('cameraheartbeat', mavType, autopilot, component)
    }, 1000)
  }

  // Writes one command line to the stdin of video-server.py. Returns false when there is no
  // live process to receive it.
  sendProcessCommand(line) {
    const proc = this.deviceStream;
    if (!this.active || !this.hasLiveProcess() || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(line + '\n');
      return true;
    } catch (e) {
      console.error('Could not write to the camera process:', e.message);
      return false;
    }
  }

  // Absolute media directory for photos and recordings, created if missing. Returns null when it
  // cannot be used. A line break would end the stdin command early.
  mediaDirectory() {
    const dest = this.toAbsolutePath(this.videoSettings?.mediaDestination);
    if (/[\r\n]/.test(dest)) {
      console.error('Media Destination contains a line break:', JSON.stringify(dest));
      return null;
    }
    return this.ensureMediaDirectoryWritable(dest) ? dest : null;
  }

  // Sends a MAV_RESULT for a MAVLink-triggered action. UI-triggered calls have no commandId.
  ackCommand(commandId, senderSysId, senderCompId, targetComponent, result) {
    if (commandId && senderSysId !== null) {
      this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, result)
    }
  }

  // Returns true when the photo command was sent. The MAVLink command is accepted once sent;
  // CAMERA_TRIGGER and CAMERA_IMAGE_CAPTURED follow the producer's reply.
  captureStillPhoto(senderSysId, senderCompId, targetComponent, positionData = null, commandId = null) {
    console.log('Capturing still photo. Internal state: active=', this.active, 'deviceStream exists=', !!this.deviceStream);

    const failed = () => {
      // 4 = MAV_RESULT_FAILED
      this.ackCommand(commandId, senderSysId, senderCompId, targetComponent, 4)
      return false
    }

    if (!this.active || !this.hasLiveProcess()) {
      console.log('Cannot capture photo - camera not active')
      return failed()
    }

    const dest = this.mediaDirectory();
    if (!dest) return failed()

    const position = videoStream.photoPosition(positionData);
    if (!position) {
      console.log('No GPS position for the geotag.');
    }
    const num = (v) => (position && Number.isFinite(v) ? String(v) : 'nan');
    const proc = this.deviceStream;
    if (!this.sendProcessCommand(`photo ${num(position?.lat)} ${num(position?.lon)} ${num(position?.alt)} ${dest}`)) return failed()
    proc.pendingPhotos = proc.pendingPhotos || [];
    proc.pendingPhotos.push({ senderSysId, senderCompId, targetComponent, position });

    if (commandId && senderSysId !== null) {
      this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent)
    }
    return true
  }

  // Reply of the producer to the oldest photo request of proc
  photoAnswered(proc, ok) {
    const req = (proc.pendingPhotos || []).shift() || { senderSysId: null, senderCompId: null, targetComponent: null, position: null };
    if (!ok) {
      this.sendCameraImageCaptured(req.senderCompId, req.position, false);
      return;
    }
    const msg = new common.CameraTrigger()
    msg.timeUsec = BigInt(Date.now() * 1000)
    msg.seq = ++this.photoSeq
    this.eventEmitter.emit('cameratrigger', msg, req.senderCompId)
    this.sendCameraImageCaptured(req.senderCompId, req.position, true)
    this.sendStorageInfo(req.senderSysId, req.senderCompId, req.targetComponent)
  }

  // Photo requests of a process that exited without a reply
  failPendingPhotos(proc) {
    while (proc.pendingPhotos && proc.pendingPhotos.length > 0) this.photoAnswered(proc, false);
  }

  // position: {lat, lon, alt, relAlt} sent with the photo command; null without a fix
  sendCameraImageCaptured(senderCompId, position = null, success = true) {
    const msg = new common.CameraImageCaptured();

    const latitude = position ? position.lat : null;
    const longitude = position ? position.lon : null;
    const altitude = position ? position.alt : null;
    const relative_altitude = position ? position.relAlt : null;

    msg.timeBootMs = Math.floor(process.uptime() * 1000);
    msg.timeUtc = BigInt(Date.now()) * 1000n;
    msg.cameraId = 0;
    // for the mavlink message, lat/lon need to be int32_t in degrees * 1e7
    msg.lat = Number.isFinite(latitude) ? Math.round(latitude * 1e7) : 0;
    msg.lon = Number.isFinite(longitude) ? Math.round(longitude * 1e7) : 0;
    // alt/relativeAlt are int32_t in millimeters
    msg.alt = Number.isFinite(altitude) ? Math.round(altitude * 1000) : 0;
    msg.relativeAlt = Number.isFinite(relative_altitude) ? Math.round(relative_altitude * 1000) : 0;

    msg.q = [1,0,0,0]; // [1,0,0,0] for zero rotation
    msg.imageIndex = success ? this.photoSeq : -1;
    msg.captureResult = success ? 1 : 0;
    msg.fileUrl = '';               // Leave blank for now; not used

    console.log('Sending MAVLink CameraImageCaptured packet.');

    this.eventEmitter.emit('cameraimagecaptured', msg, senderCompId);
  }

  // Recording state the next toggle starts from: a sent command counts before its reply
  recordingIntent() {
    const pending = this.hasLiveProcess() ? this.deviceStream.recordPending : null;
    return pending ? pending === 'start' : this.recording;
  }

  // Returns true when the command was sent
  startVideoRecording() {
    if (!this.active || !this.hasLiveProcess()) {
      console.log('Cannot start recording - camera not active');
      return false;
    }
    const dest = this.mediaDirectory();
    if (!dest) return false;
    const proc = this.deviceStream;
    if (!this.sendProcessCommand(`record start ${dest}`)) return false;
    proc.recordPending = 'start';
    return true;
  }

  // Returns true when the command was sent
  stopVideoRecording() {
    const proc = this.deviceStream;
    if (!this.sendProcessCommand('record stop')) return false;
    proc.recordPending = 'stop';
    return true;
  }

  toggleVideoRecording() {
    return this.recordingIntent() ? this.stopVideoRecording() : this.startVideoRecording();
  }

  // Sends stream on/off to the running process. Returns false when it was not sent.
  setStreaming(on) {
    if (!this.sendProcessCommand(on ? 'stream on' : 'stream off')) return false;
    this.streamEnabled = on;
    return true;
  }

  // Web UI stream on/off. Returns the HTTP status and an error text for a failure.
  requestStreaming(on) {
    if (!this.active || !this.hasLiveProcess()) return { status: 400, error: 'Camera is not active.' };
    if (videoStream.transportOf(this.videoSettings) === 'off') return { status: 400, error: 'Stream transport is off.' };
    if (!this.setStreaming(on)) return { status: 500, error: 'Failed to send the stream command.' };
    return { status: 200, error: null };
  }

  // Helper to format uint8_t[] fields (e.g., vendorName, modelName) for mavlink messages
  toMavUint8Array(str, length) {
    const out = new Array(length).fill(0);
    const s = (str || "").toString();
    // Bound the loop by length directly (not just s.length) so a very
    // long input string can't drive an unbounded number of iterations.
    const n = Math.min(s.length, length);
    for (let i = 0; i < n; i++) {
      out[i] = s.charCodeAt(i);
    }
    return out;
  }

  // Helper to format char[] fields (e.g., camDefinitionUri) for mavlink messages
  toMavString(str, length) {
    if (!str) return "";
    return str.toString().slice(0, length - 1);
  }

  // Encode Rpanion's own package.json version (e.g. "0.12.0") for
  // CAMERA_INFORMATION.firmware_version, which per the MAVLink spec is packed
  // as (Dev << 24) | (Patch << 16) | (Minor << 8) | Major - i.e. Major is the
  // *least* significant byte. This is the opposite byte order to
  // AUTOPILOT_VERSION.flight_sw_version (major is the most significant byte
  // there), so don't reuse decodeFlightSwVersion()'s logic for this field.
  encodeFirmwareVersion(versionStr) {
    const parts = (versionStr || "").split('.').map(n => parseInt(n, 10) || 0);
    const major = parts[0] || 0;
    const minor = parts[1] || 0;
    const patch = parts[2] || 0;
    const dev = 0; // Not used/unspecified
    return ((dev & 0xff) << 24) | ((patch & 0xff) << 16) | ((minor & 0xff) << 8) | (major & 0xff);
  }

  // Extract a clean, short model name from a device ID string, e.g.
  // /base/soc/i2c0mux/i2c@1/imx415@1a -> imx415, CSI-imx415 -> imx415
  extractModelName(devicePath) {
    if (!devicePath) return "Unknown";
    if (devicePath.includes('rtspsource')) {
      return "RTSP Source";
    } else if (devicePath.includes('/')) {
      const parts = devicePath.split('/');
      const leaf = parts[parts.length - 1];
      return leaf.split('@')[0];
    } else if (devicePath.startsWith('CSI-')) {
      return devicePath.slice('CSI-'.length);
    }
    return devicePath;
  }

  sendCameraInformation(senderSysId, senderCompId, targetComponent) {
    console.log('Sending MAVLink CameraInformation packet')

    const msg = new common.CameraInformation();

    const devicePath = this.videoSettings && this.videoSettings.device ? this.videoSettings.device : null;
    const extractedModel = this.extractModelName(devicePath);

    msg.timeBootMs = process.uptime()*1000;
    msg.vendorName = this.toMavUint8Array("Rpanion", 32);
    msg.modelName = this.toMavUint8Array(extractedModel, 32);
    msg.firmwareVersion = this.encodeFirmwareVersion(rpanionVersion);
    msg.focalLength = 0;
    msg.sensorSizeH = 0;
    msg.sensorSizeV = 0;
    msg.lensId = 0;
    msg.camDefinitionVersion = 0;
    msg.camDefinitionUri = this.toMavString("", 140);
    msg.gimbalDeviceId = 0; // No gimbal
    msg.cameraDeviceId = 0; // 0 = MAVLink Camera with its own component ID

    // Photos and recordings run beside the stream in the same pipeline, so every
    // capability is advertised whatever mode the GCS has selected. Autopilots (e.g.
    // ArduPilot's AP_Camera_MAVLinkCamV2) gate commands like MAV_CMD_IMAGE_START_CAPTURE
    // on these flags.
    msg.flags = common.CameraCapFlags.CAPTURE_IMAGE | common.CameraCapFlags.CAPTURE_VIDEO | common.CameraCapFlags.HAS_VIDEO_STREAM |
      common.CameraCapFlags.HAS_MODES |
      common.CameraCapFlags.CAN_CAPTURE_IMAGE_IN_VIDEO_MODE | common.CameraCapFlags.CAN_CAPTURE_VIDEO_IN_IMAGE_MODE;

    // Photos and recordings are in the camera mode resolution
    msg.resolutionH = this.videoSettings?.width || 0;
    msg.resolutionV = this.videoSettings?.height || 0;

    this.eventEmitter.emit('camerainfo', msg, senderSysId, senderCompId, targetComponent);
  }

  sendCameraSettings(senderSysId, senderCompId, targetComponent) {
    console.log('Sending MAVLink CameraSettings packet')

    // build a CAMERA_SETTINGS packet
    const msg = new common.CameraSettings()

    msg.timeBootMs = process.uptime()*1000;

    // Camera modes: 0 = IMAGE, 1 = VIDEO, 2 = IMAGE_SURVEY. This is the mode the GCS
    // selected with SET_CAMERA_MODE, not the recording state.
    msg.modeId = this.cameraMode === 'image' ? 0 : 1

    msg.zoomLevel = null
    msg.focusLevel = null

    this.eventEmitter.emit('camerasettings', msg, senderSysId, senderCompId, targetComponent)
  }

  // Fields shared by every VIDEO_STREAM_INFORMATION message for the current stream,
  // regardless of which address/stream_id it's advertised under. Does NOT include
  // `name` - when advertising multiple addresses, each needs its own distinguishing
  // name so a GCS's stream picker doesn't show several identical-looking entries.
  // Size and rate of the stream: the stream settings when set, else the camera mode.
  // Encoded and IP sources are streamed as they are, so their stream settings do not apply.
  streamOutput() {
    const vs = this.videoSettings;
    const passthrough = vs.device === 'rtspsourceh264' || vs.device === 'rtspsourceh265' ||
      vs.format === 'video/x-h264' || vs.format === 'video/x-h265';
    const sized = !passthrough && vs.streamWidth && vs.streamHeight;
    return {
      width: sized ? vs.streamWidth : vs.width,
      height: sized ? vs.streamHeight : vs.height,
      fps: !passthrough && vs.streamFps ? vs.streamFps : vs.fps
    };
  }

  populateVideoStreamCommonFields(msg) {
    // 1 = VIDEO_STREAM_STATUS_FLAGS_RUNNING; cleared by VIDEO_STOP_STREAMING
    msg.flags = this.streamEnabled ? 1 : 0;
    const output = this.streamOutput();
    msg.framerate = output.fps;
    msg.resolutionH = output.width;
    msg.resolutionV = output.height;
    // Convert bitrate from kbps (shown in Web UI) to bps (as per MAVLink spec)
    msg.bitrate = this.videoSettings.bitrate * 1000;
    msg.rotation = this.videoSettings.rotation;
    // Rpanion doesn't collect field of view values, so set to zero
    msg.hfov = 0;
  }

  sendVideoStreamInformation(senderSysId, senderCompId, targetComponent) {
    // Log the SysID and CompID of the requester
    console.log(`Responding to MAVLink request for VideoStreamInformation from SysID: ${senderSysId}, CompID: ${targetComponent}`)

    // Without RTSP or RTP there is no stream to advertise
    if (this.videoSettings && ['off', 'wfb'].includes(videoStream.transportOf(this.videoSettings))) return

    const modelName = this.extractModelName(this.videoSettings && this.videoSettings.device);

    // RTP push mode has exactly one meaningful destination (useUDPIP), so there's
    // only ever a single stream to advertise - unlike RTSP, a GCS can't just try
    // a different address, since Rpanion is the one pushing to a fixed destination.
    if (this.videoSettings && videoStream.transportOf(this.videoSettings) === 'RTP') {
      const msg = new common.VideoStreamInformation()
      msg.streamId = 1
      msg.count = 1
      msg.type = 1
      // For RTP, just send the destination UDP port instead of a full URI
      msg.uri = this.toMavString(this.videoSettings.useUDPPort.toString(), 160);
      this.populateVideoStreamCommonFields(msg);
      msg.name = this.toMavString(modelName, 32);
      this.eventEmitter.emit('videostreaminfo', msg, senderSysId, senderCompId, targetComponent)
      return
    }

    // RTSP: the same stream is reachable via every address this device has, so
    // advertise all of them as separate stream_ids instead of just the one
    // configured as the "MAVLink video source IP" - a GCS on a different
    // interface can still find a working URI this way.
    const isLoopback = (addr) => /:\/\/127\./.test(addr);
    const matchedAddress = this.deviceAddresses.find(addr =>
      addr.includes(this.videoSettings.mavStreamSelected)
    );

    // Order: the explicitly-selected address first (if non-loopback), then any
    // other non-loopback addresses, then loopback last as a final fallback.
    const addresses = [];
    if (matchedAddress && !isLoopback(matchedAddress)) {
      addresses.push(matchedAddress);
    }
    for (const addr of this.deviceAddresses) {
      if (!isLoopback(addr) && !addresses.includes(addr)) addresses.push(addr);
    }
    for (const addr of this.deviceAddresses) {
      if (!addresses.includes(addr)) addresses.push(addr);
    }
    if (addresses.length === 0) {
      addresses.push(matchedAddress || "");
    }

    const encoding = this.videoSettings.compression === 'H264' ? 1 : (this.videoSettings.compression === 'H265' ? 2 : 0);

    addresses.forEach((addr, idx) => {
      const msg = new common.VideoStreamInformation()
      msg.streamId = idx + 1
      msg.count = addresses.length
      msg.type = 0
      msg.encoding = encoding
      // Convert URI string to the field's declared max length (160 bytes)
      msg.uri = this.toMavString(addr, 160);
      this.populateVideoStreamCommonFields(msg);
      // Distinguish each stream by its address, e.g. "imx415 (10.0.2.100)" -
      // otherwise every entry would show the same name in a GCS's stream picker.
      const ip = (addr.match(/^rtsp:\/\/([^:]+):/) || [])[1];
      msg.name = this.toMavString(ip ? `${modelName} (${ip})` : modelName, 32);
      this.eventEmitter.emit('videostreaminfo', msg, senderSysId, senderCompId, targetComponent)
    });
  }

  // Find how much media space there is in total, and how much is available
  async getStorageStats() {
    try {
      const s = await fs.promises.statfs(logpaths.mediaDir);
      const total = BigInt(s.bsize) * BigInt(s.blocks);
      const free = BigInt(s.bsize) * BigInt(s.bfree);
      const avail = BigInt(s.bsize) * BigInt(s.bavail);
      const used = total - free;
      const totalMiB = Number(total / BigInt(1024 * 1024));
      const usedMiB = Number(used / BigInt(1024 * 1024));
      const availableMiB = Number(avail / BigInt(1024 * 1024));
      return { totalMiB, usedMiB, availableMiB };
    } catch (e) {
      return { totalMiB: 0, usedMiB: 0, availableMiB: 0 };
    }
  }

  async sendStorageInfo(senderSysId, senderCompId, targetComponent) {
    console.log('Sending MAVLink StorageInformation packet')

    // Build a STORAGE_INFORMATION packet
    const msg = new common.StorageInformation()

    // Try to get real storage stats for mediaDir; fall back to safe defaults
    const stats = await this.getStorageStats().catch(() => ({ totalMiB: 0, usedMiB: 0 }));

    msg.timeBootMs = process.uptime()*1000;
    msg.storageId = 1;           // First storage device
    msg.storageCount = 1;       // One storage device available
    msg.status = common.StorageStatus.READY;
    msg.totalCapacity = stats.totalMiB;   // Capacity in MiB
    msg.usedCapacity = stats.usedMiB;
    msg.availableCapacity = Math.max(0, stats.availableMiB || 0);
    msg.readSpeed = 0;         // Speeds in MiB/s, just send zeroes for now
    msg.writeSpeed = 0;
    msg.type = common.StorageType.MICROSD;
    msg.name = this.toMavString('Rpanion Storage', 32);
    msg.storageUsage = 7; // Usage bitmask; 1 = Set (required), 2 = Photo, 4 = Video

    this.eventEmitter.emit('storageinfo', msg, senderSysId, senderCompId, targetComponent)
  }

  // Helper to log and emit an UNSUPPORTED ACK for MAVLink commands/messages we haven't implemented
  sendUnsupportedAck(emittedCommand, sysid, compid) {
    console.log(`MAVLink command ${emittedCommand} is unsupported. Sending UNSUPPORTED ACK.`)
    this.eventEmitter.emit('camera_command_ack', emittedCommand, sysid, minimal.MavComponent.CAMERA, compid, 3);
  }

  // send a response to a REQUEST_CAMERA_CAPTURE_STATUS command
  sendCaptureStatus(senderSysId, senderCompId, targetComponent) {
    console.log('Sending MAVLink CameraCaptureStatus packet')

    const msg = new common.CameraCaptureStatus()
    msg.timeBootMs = process.uptime()*1000;
    msg.imageStatus = 0; // Image capture is instantaneous
    msg.videoStatus = this.recording ? 1 : 0;

    this.eventEmitter.emit('camera_capture_status', msg, senderSysId, senderCompId, targetComponent)
  }

  onMavPacket(packet, data) {
    if (packet.header.msgid === common.CommandLong.MSG_ID &&
      data.targetComponent === minimal.MavComponent.CAMERA) {

      // Get the vehicle position if fcManager is available,
      // for operations that need it (e.g., photo geotagging).
      const currentPosition = this.fcManager?.getSystemStatus?.()?.vehiclePosition || null;

      // Handle message request commands (MAV_CMD_REQUEST_MESSAGE)
      if (data.command === common.MavCmd['REQUEST_MESSAGE']) {
        const requestedMsgId = data._param1;

        if (requestedMsgId === common.CameraInformation.MSG_ID) {
          console.log(`Responding to MAVLink request for CameraInformation from SysID: ${packet.header.sysid}, CompID: ${packet.header.compid}`)
          this.sendCameraInformation(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid);
        }
        else if (requestedMsgId === common.VideoStreamInformation.MSG_ID && this.videoSettings) {
          console.log('Responding to MAVLink request for VideoStreamInformation')
          this.sendVideoStreamInformation(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid);
        }
        else if (requestedMsgId === common.CameraSettings.MSG_ID) {
          console.log(`Responding to MAVLink request for CameraSettings from SysID: ${packet.header.sysid}, CompID: ${packet.header.compid}`)
          this.sendCameraSettings(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        }
        else if (requestedMsgId === common.CameraCaptureStatus.MSG_ID) {
          console.log(`Responding to MAVLink request for CameraCaptureStatus from SysID: ${packet.header.sysid}, CompID: ${packet.header.compid}`)
          this.sendCaptureStatus(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        }
        else if (requestedMsgId === common.StorageInformation.MSG_ID) {
          console.log(`Responding to MAVLink request for StorageInformation from SysID: ${packet.header.sysid}, CompID: ${packet.header.compid}`)
          this.sendStorageInfo(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        }
        else {
          this.sendUnsupportedAck(common.MavCmd['REQUEST_MESSAGE'], packet.header.sysid, packet.header.compid)
        }
      }
      // Handle message rate requests (MAV_CMD_SET_MESSAGE_INTERVAL)
      else if (data.command === common.MavCmd['SET_MESSAGE_INTERVAL']) {
        console.log(`Received SET_MESSAGE_INTERVAL command for msgId: ${data._param1}. Replying with ACCEPTED.`);
        // 0 is MAV_RESULT_ACCEPTED
        this.eventEmitter.emit('camera_command_ack', common.MavCmd['SET_MESSAGE_INTERVAL'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, 0);
      }
      else if (data.command === common.MavCmd['IMAGE_START_CAPTURE']) {
        console.log('Received MAVLink command to start image capture')
        this.switchCameraModeAndTakeAction(common.MavCmd['IMAGE_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          this.captureStillPhoto(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, currentPosition, common.MavCmd['IMAGE_START_CAPTURE'])
        })
      }
      else if (data.command === common.MavCmd['IMAGE_STOP_CAPTURE']) {
        console.log('Received IMAGE_STOP_CAPTURE command')
        this.eventEmitter.emit('camera_command_ack', common.MavCmd['IMAGE_STOP_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
      }
      else if (data.command === common.MavCmd['REQUEST_CAMERA_CAPTURE_STATUS']) {
        console.log('Received REQUEST_CAMERA_CAPTURE_STATUS command')
        this.sendCaptureStatus(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid);
      }
      else if (data.command === common.MavCmd['VIDEO_START_CAPTURE']) {
        console.log('Received MAVLink command to start video capture')
        this.switchCameraModeAndTakeAction(common.MavCmd['VIDEO_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          // Already recording counts as success: the requested state holds
          const ok = this.recordingIntent() || this.startVideoRecording()
          // 4 = MAV_RESULT_FAILED
          this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, ok ? 0 : 4)
        })
      }
      else if (data.command === common.MavCmd['VIDEO_STOP_CAPTURE']) {
        console.log('Received MAVLink command to stop video capture')
        const ack = () => this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_STOP_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        // Sent whatever the recording state; without a live process the requested state holds
        this.afterStart(() => {
          if (this.active && this.hasLiveProcess()) this.stopVideoRecording()
          ack()
        }, ack)
      }
      else if (data.command === common.MavCmd['VIDEO_START_STREAMING']) {
        console.log('Received MAVLink command to start video streaming')
        this.switchCameraModeAndTakeAction(common.MavCmd['VIDEO_START_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          // 4 = MAV_RESULT_FAILED
          this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_START_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, this.setStreaming(true) ? 0 : 4)
        })
      }
      else if (data.command === common.MavCmd['VIDEO_STOP_STREAMING']) {
        console.log('Received MAVLink command to stop video streaming')
        // Stops sending the stream only; recording, photos and vision continue
        const ack = (result) => this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_STOP_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, result)
        this.afterStart(() => {
          // 4 = MAV_RESULT_FAILED; without a live process the requested state holds
          if (this.active && this.hasLiveProcess()) ack(this.setStreaming(false) ? 0 : 4)
          else ack(0)
        }, () => ack(0))
      }
      else if (data.command === common.MavCmd['SET_CAMERA_MODE']) {
        console.log('Received MAVLink command to set camera mode')
        const requestedMode = data._param2;
        // No Rpanion equivalent for IMAGE_SURVEY
        if (requestedMode === common.CameraMode.IMAGE) {
          this.cameraMode = 'image';
        } else if (requestedMode === common.CameraMode.VIDEO) {
          this.cameraMode = 'video';
        } else {
          this.sendUnsupportedAck(common.MavCmd['SET_CAMERA_MODE'], packet.header.sysid, packet.header.compid)
          return
        }
        // Photos and recordings work in either mode, so no process is switched
        this.saveSettings();
        this.eventEmitter.emit('camera_command_ack', common.MavCmd['SET_CAMERA_MODE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
      }
      // MAVProxy: responds to DO_DIGICAM_CONFIGURE by requesting our capabilities
      else if (data.command === common.MavCmd['DO_DIGICAM_CONFIGURE']) {
        console.log('Received DoDigicamConfigureCommand command')
        this.sendCameraInformation(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid);
      }
      else if (data.command === common.MavCmd['DO_DIGICAM_CONTROL']) {
        console.log('Received MAV_CMD_DO_DIGICAM_CONTROL command')
        this.switchCameraModeAndTakeAction(common.MavCmd['DO_DIGICAM_CONTROL'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          this.captureStillPhoto(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, currentPosition, common.MavCmd['DO_DIGICAM_CONTROL'])
        })
      }
      else {
        this.sendUnsupportedAck(data.command, packet.header.sysid, packet.header.compid)
      }
    }
  }
}

// MJPEG 1280x720 is the default USB camera mode (docs/video.md, Camera mode of USB cameras)
videoStream.preferredCap = function (caps) {
  return (caps || []).find(c => c.format === 'image/jpeg' && Number(c.width) === 1280 && Number(c.height) === 720) || null;
};

// Highest rate a camera mode offers: its maximum, else the largest listed rate
videoStream.maxFpsOf = function (cap) {
  const max = Number(cap.fpsmax);
  if (max > 0) return max;
  const listed = (cap.fps || []).map(f => Number(f.value)).filter(v => v > 0);
  return listed.length > 0 ? Math.max(...listed) : 30;
};

// MAVLink camera mode: 'image' or 'video'
videoStream.normalizeCameraMode = function (mode) {
  return mode === 'image' ? 'image' : 'video';
};

// Copy of the vehicle position for a photo; null without a fix (0, 0 is the flight controller default)
videoStream.photoPosition = function (pos) {
  if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon) || (pos.lat === 0 && pos.lon === 0)) return null;
  return { lat: pos.lat, lon: pos.lon, alt: pos.alt, relAlt: pos.relAlt };
};

// Delay before restart number `attempt` (1-based): 1, 2, 4 ... seconds up to the cap
videoStream.restartDelayMs = function (attempt, policy) {
  return Math.min(policy.maxMs, policy.baseMs * 2 ** (attempt - 1));
};

videoStream.PIXEL_FORMATS = PIXEL_FORMATS;
videoStream.TRANSPORTS = TRANSPORTS;
videoStream.VISION_DEFAULTS = VISION_DEFAULTS;
videoStream.PID_FILE = PID_FILE;

// Streaming settings carry 'transport'; older saved settings have 'useUDP'
videoStream.transportOf = function (vs) {
  if (vs && TRANSPORTS.includes(vs.transport)) return vs.transport;
  return vs && vs.useUDP ? 'RTP' : 'RTSP';
};

videoStream.normalizeVideoSettings = function (vs) {
  if (!vs) return vs;
  const rest = { ...vs };
  delete rest.useUDP;
  return {
    ...rest,
    transport: videoStream.transportOf(vs),
    streamWidth: vs.streamWidth ?? null,
    streamHeight: vs.streamHeight ?? null,
    streamFps: vs.streamFps ?? null
  };
};

videoStream.normalizeVision = function (vision) {
  const merged = { ...VISION_DEFAULTS, ...(vision || {}) };
  if (!PIXEL_FORMATS.includes(merged.pixelFormat)) merged.pixelFormat = VISION_DEFAULTS.pixelFormat;
  merged.enabled = merged.enabled === true;
  return merged;
};

videoStream.compressionOptions = function (encoders) {
  const h265 = encoders ? encoders.H265 : undefined;
  const h264 = encoders ? encoders.H264 : undefined;
  return [
    { value: 'H264', label: 'H.264', encoder: h264 ?? null, disabled: false },
    h265 === null
      ? { value: 'H265', label: 'H.265 (not available)', encoder: null, disabled: true }
      : { value: 'H265', label: 'H.265', encoder: h265 ?? null, disabled: false }
  ];
};

// Camera modes from IP sources are reported as 1x1
videoStream.isIpCap = function (cap) {
  return !!cap && (cap.ip === true || (cap.width <= 1 && cap.height <= 1));
};

videoStream.aspectMatches = function (w, h, camW, camH) {
  const camRatio = camW / camH;
  return Math.abs(w / h - camRatio) / camRatio <= ASPECT_TOLERANCE;
};

// Camera dimensions as seen by the outputs (swapped for 90/270 degree rotation)
videoStream.outputBounds = function (cap) {
  const rot = Number(cap.rotation) || 0;
  return rot === 90 || rot === 270 ? { w: cap.height, h: cap.width } : { w: cap.width, h: cap.height };
};

videoStream.validateOutputSize = function (cap, width, height, label, requireEven) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return [`${label} resolution must be whole numbers`];
  }
  const errors = [];
  if (requireEven && (width % 2 !== 0 || height % 2 !== 0)) {
    errors.push(`${label} resolution ${width}x${height} must have even dimensions`);
  }
  if (videoStream.isIpCap(cap)) return errors;
  const bounds = videoStream.outputBounds(cap);
  if (width > bounds.w || height > bounds.h) {
    errors.push(`${label} resolution ${width}x${height} is larger than the camera mode ${bounds.w}x${bounds.h}`);
  } else if (!videoStream.aspectMatches(width, height, bounds.w, bounds.h)) {
    errors.push(`${label} resolution ${width}x${height} has a different aspect ratio than the camera mode ${bounds.w}x${bounds.h}`);
  }
  return errors;
};

// A rate other than a divisor of the camera rate gives uneven frame spacing with videorate drop-only
videoStream.validateOutputRate = function (cap, fps, label) {
  if (!Number.isInteger(fps) || fps < 1) return [`${label} framerate must be a whole number`];
  if (videoStream.isIpCap(cap)) return [];
  const camFps = Number(cap.fps);
  if (!(camFps >= 1)) return [];
  if (fps > camFps) return [`${label} framerate ${fps} is higher than the camera framerate ${camFps}`];
  if (camFps % fps !== 0) return [`${label} framerate ${fps} must divide the camera framerate ${camFps}`];
  return [];
};

// cap: {width, height, fps, rotation, ip?}. Returns a list of error messages.
videoStream.validateVisionSettings = function (cap, vision) {
  if (!vision || typeof vision !== 'object') return ['Onboard vision settings are missing'];
  if (!vision.enabled) return [];
  const errors = [];
  if (!PIXEL_FORMATS.includes(vision.pixelFormat)) {
    errors.push(`Vision pixel format must be one of ${PIXEL_FORMATS.join(', ')}`);
  }
  errors.push(...videoStream.validateOutputSize(cap, vision.width, vision.height, 'Vision', vision.pixelFormat === 'NV12'));
  errors.push(...videoStream.validateOutputRate(cap, vision.fps, 'Vision'));
  return errors;
};

// stream: {width, height, fps}, null values mean the camera mode
videoStream.validateStreamSettings = function (cap, stream) {
  if (!stream || cap.passthrough || videoStream.isIpCap(cap)) return [];
  const errors = [];
  const hasW = stream.width != null;
  const hasH = stream.height != null;
  if (hasW !== hasH) {
    errors.push('Stream width and height must be set together');
  } else if (hasW) {
    errors.push(...videoStream.validateOutputSize(cap, stream.width, stream.height, 'Stream', true));
  }
  if (stream.fps != null) errors.push(...videoStream.validateOutputRate(cap, stream.fps, 'Stream'));
  return errors;
};

const toBool = (v, fallback) => (v === undefined ? fallback : v === true || v === 'true');
const toIntOrNull = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

videoStream.streamFromBody = function (body) {
  return {
    width: toIntOrNull(body.streamWidth),
    height: toIntOrNull(body.streamHeight),
    fps: toIntOrNull(body.streamFps)
  };
};

videoStream.visionFromBody = function (body, previous = VISION_DEFAULTS) {
  return {
    enabled: toBool(body.visionEnabled, previous.enabled),
    width: body.visionWidth === undefined ? previous.width : Number(body.visionWidth),
    height: body.visionHeight === undefined ? previous.height : Number(body.visionHeight),
    fps: body.visionFps === undefined ? previous.fps : Number(body.visionFps),
    pixelFormat: body.visionFormat === undefined ? previous.pixelFormat : body.visionFormat
  };
};

videoStream.transportFromBody = function (body) {
  return TRANSPORTS.includes(body.transport) ? body.transport : (toBool(body.useUDP, false) ? 'RTP' : 'RTSP');
};

// Validates the stream and vision fields of a POST /api/camera/start body in streaming mode
videoStream.validateStreamingRequest = function (body, previousVision = VISION_DEFAULTS) {
  const width = parseInt(body.width, 10);
  const height = parseInt(body.height, 10);
  const cap = {
    width,
    height,
    fps: parseInt(body.fps, 10),
    rotation: parseInt(body.rotation, 10) || 0,
    ip: String(body.videoDevice || '').startsWith('rtspsource') || (width <= 1 && height <= 1),
    passthrough: body.format === 'video/x-h264' || body.format === 'video/x-h265'
  };
  return [
    ...videoStream.validateStreamSettings(cap, videoStream.streamFromBody(body)),
    ...videoStream.validateVisionSettings(cap, videoStream.visionFromBody(body, previousVision))
  ];
};

module.exports = videoStream
