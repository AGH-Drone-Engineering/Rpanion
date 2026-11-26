const { exec, execSync, spawn } = require('child_process')
const os = require('os')
const path = require('path')
const si = require('systeminformation')
const events = require('events')
const { minimal, common } = require('node-mavlink')
const logpaths = require('./paths.js')
const fs = require('fs')
const rpanionVersion = require('../package.json').version

// The software H.264 encoder runs behind mavlink-router, which shares the CPU with it.
// nice replaces itself with the command, so the pid and signals are those of the Python process.
function spawnLowPriority (command, args) {
  return spawn('nice', ['-n', '10', command, ...args])
}

const PID_FILE = '/dev/shm/rpanion-video.pid'
const PIXEL_FORMATS = ['NV12', 'GRAY8', 'BGR']
const TRANSPORTS = ['off', 'RTSP', 'RTP']
const VISION_DEFAULTS = { enabled: false, width: 640, height: 360, fps: 15, pixelFormat: 'NV12' }
// Exit code of video-server.py when the hardware encoder fails
const ENCODER_FAILED_CODE = 3
// Relative difference allowed between aspect ratios (1640x922 is not exactly 16:9)
const ASPECT_TOLERANCE = 0.01

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

class videoStream {
  constructor (settings) {
    this.settings = settings

    // Properties used in all modes
    this.active = false
    this.deviceStream = null
    this.deviceAddresses = []
    this.cameraMode = null; // 'streaming', 'photo', or 'video'
    this.photoSeq = 0;
    this.modeSwitchInProgress = false; // true while switchCameraModeAndTakeAction() is mid-switch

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

    // Replaceable in tests
    this.spawnProcess = spawnLowPriority;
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

    // Mode-specific hardware lists/settings
    this.devices = null;      // Video devices
    this.stillDevices = null; // Still devices
    this.videoSettings = null;       // Streaming mode settings
    this.videoRecordSettings = null; // Video Recording mode settings (independent of Streaming's)
    this.stillSettings = null;
    this.fcManager = null;    // Flight controller manager reference, set externally if available

    // Load saved settings from the 'camera' namespace
    this.active = this.settings.value('camera.active', false);
    this.cameraMode = this.settings.value('camera.mode', 'streaming');
    this.useCameraHeartbeat = this.settings.value('camera.useHeartbeat', false);

    // Load specific settings based on mode. Streaming and Video Recording are
    // separate pipelines (video-server.py/GStreamer vs photovideo.py/Picamera2)
    // and are kept as independent settings objects so configuring one (e.g.
    // resolution/fps) doesn't overwrite the other's saved values.
    this.videoSettings = videoStream.normalizeVideoSettings(this.settings.value('camera.videoSettings', null));
    this.visionBuffer = videoStream.normalizeVision(this.settings.value('camera.visionBuffer', null));
    this.videoRecordSettings = this.settings.value('camera.videoRecordSettings', null);
    this.stillSettings = this.settings.value('camera.stillSettings', null);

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
  // Shared by every mode that writes media to disk (Streaming's local
  // recording, Photo, Video Recording). Returns true if dest is usable, so
  // callers can reject the request with a clear error instead of pushing a
  // doomed path through to the recording pipeline.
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

  async initialize() {
    try {
      // Discover Video Hardware and wait for data
      await new Promise((resolve, reject) => {
        this.getVideoDevices((err, data) => {  // Get the data
          if (err) {
            reject(err);
          } else {
            // this.devices is now populated inside getVideoDevices callback
            resolve();
          }
        });
      });

      // 2. Discover Still Photo Hardware (We will add this function in Step 2)
      // For now, we wrap it in a try/catch so it doesn't crash if the helper isn't there yet
      try {
        await new Promise((resolve, reject) => {
          this.getStillDevices((err) => err ? reject(err) : resolve());
        });
      } catch (e) {
        console.log("Still hardware discovery skipped or failed.");
      }

      // 3. Start the camera in the last saved mode
      this.startCamera((err) => {
        if (err) {
          console.error('Camera start error during init:', err);
          this.resetCamera();
        } else {
          this.active = true;
        }
      });
    } catch (error) {
      console.log('Resetting camera - initialization failed:', error);
      this.resetCamera();
    }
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
    ];
  }

  // Build the {selectedDevice, selectedCap, selectedFps, selectedBitrate,
  // selectedRotation, mediaDestination} shape describing a saved settings
  // object (this.videoSettings for Streaming, this.videoRecordSettings for
  // Video Recording) against a device list. Used so the frontend can
  // pre-populate each mode's Resolution/FPS dropdowns independently, since
  // the two modes no longer share a single settings object.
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

      // Streaming and Video Recording have independent settings; use whichever
      // one matches the mode that's actually running.
      const activeSettings = this.cameraMode === 'video' ? this.videoRecordSettings : this.videoSettings;

      const responseData = {
        devices: this.devices || [],
        networkInterfaces: networkInterfaces,
        active: this.active,
        cameraMode: this.cameraMode,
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
        // Transport (RTSP/RTP) fields only exist on Streaming's settings object -
        // Video Recording has no analogous concept, so always read these from
        // this.videoSettings regardless of which mode is currently active.
        responseData.selectedMavStreamURI = {
          label: this.videoSettings?.mavStreamSelected?.toString() || '127.0.0.1',
          value: this.videoSettings?.mavStreamSelected || '127.0.0.1'
        };

        // 3. Map simple values
        responseData.selectedIsRecording = this.videoRecordSettings?.isRecording || false;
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

      // Independent per-mode selections, so the frontend can correctly
      // pre-populate BOTH the Streaming and Video Recording tabs even though
      // only one of them is actually running right now.
      responseData.streamingSelection = this.buildModeSelection(this.videoSettings, this.devices);
      responseData.streamSelection = responseData.streamingSelection;
      responseData.videoRecordSelection = this.buildModeSelection(this.videoRecordSettings, this.devices);
      Object.assign(responseData, this.videoExtras());

      return callback(null, responseData);
    }

    // If not streaming, proceed with hardware discovery
    const pythonPath = logpaths.getPythonPath();
    exec(`${pythonPath} ./python/gstcaps.py`, (error, stdout, stderr) => {
      const responseData = {
        ...this.videoExtras(),
        devices: [],
        networkInterfaces: networkInterfaces,
        active: false,
        cameraMode: this.cameraMode,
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

      const warnstrings = ['DeprecationWarning', 'gst_element_message_full_with_details', 'camera_manager.cpp', 'Unsupported V4L2 pixel format'];
      if (stderr && !warnstrings.some(wrn => stderr.includes(wrn))) {
        return callback(stderr, responseData);
      }

      try {
        const parsed = JSON.parse(stdout);
        // gstcaps.py returns {devices, encoders}; older versions returned the device list only
        const devices = Array.isArray(parsed) ? parsed : parsed.devices;
        if (!Array.isArray(parsed) && parsed.encoders) this.encoders = parsed.encoders;
        // Add RTSP source
        devices.push({ label: 'RTSP Source (H.264)', value: 'rtspsourceh264', caps: [{ label: 'Custom RTSP Source', value: '1x1xx-h264', width: 1, height: 1, format: 'video/x-h264', fps: [{ label: 'N/A', value: 1 }], fpsmax: 0 }] });
        devices.push({ label: 'RTSP Source (H.265)', value: 'rtspsourceh265', caps: [{ label: 'Custom RTSP Source', value: '1x1xx-h265', width: 1, height: 1, format: 'video/x-h265', fps: [{ label: 'N/A', value: 1 }], fpsmax: 0 }] });

        this.devices = devices;
        responseData.devices = devices;

        // Populate defaults or saved settings as before...
        let selectedDevice = devices[0];
        let selectedCap = selectedDevice?.caps[0];

        responseData.selectedDevice = selectedDevice;
        responseData.selectedCap = selectedCap;
        responseData.resolutionCaps = selectedDevice?.caps || [];
        responseData.fpsOptions = selectedCap?.fps || [];
        responseData.fpsMax = selectedCap?.fpsmax || 0;
        responseData.selectedFps = responseData.fpsMax > 0 ? responseData.fpsMax : (responseData.fpsOptions[0]?.value ?? 30);

        // Independent per-mode selections, so the frontend can pre-populate
        // both the Streaming and Video Recording tabs from their own saved
        // settings, even while the camera isn't currently running.
        responseData.streamingSelection = this.buildModeSelection(this.videoSettings, devices);
        responseData.streamSelection = responseData.streamingSelection;
        responseData.videoRecordSelection = this.buildModeSelection(this.videoRecordSettings, devices);
        Object.assign(responseData, this.videoExtras());

        return callback(null, responseData);
      } catch (e) {
        return callback('Failed to process video devices', responseData);
      }
    });
  }

  getStillDevices(callback) {
    const defaultResponse = {
      devices: [],
      capabilities: { cv2: false, picamera2: false },
      selectedDevice: undefined,
      selectedCap: undefined,
      stillMediaDestination: ''
    };

    const pythonPath = logpaths.getPythonPath();
    exec(`${pythonPath} ./python/get_camera_caps.py`, (error, stdout, stderr) => {
      if (error) return callback(stderr || error.message, defaultResponse);

      try {
        const output = JSON.parse(stdout);
        const cameraDevices = output.devices || [];
        const capabilities = output.capabilities || { cv2: false, picamera2: false };
        
        this.stillDevices = cameraDevices;

        const { selectedDevice, selectedCap } = videoStream.selectStillDevice(cameraDevices, this.stillSettings);
        const stillMediaDestination = this.toRelativePath(this.stillSettings?.mediaDestination || '');

        return callback(null, {
          devices: cameraDevices,
          capabilities: capabilities,
          selectedDevice,
          selectedCap,
          stillMediaDestination
        });
      } catch (e) {
        return callback('Invalid JSON from get_camera_caps.py', defaultResponse);
      }
    });
  }


  saveSettings() {
    try {
      this.settings.setValue('camera.active', this.active);
      this.settings.setValue('camera.mode', this.cameraMode);
      this.settings.setValue('camera.useHeartbeat', this.useCameraHeartbeat);
      this.settings.setValue('camera.videoSettings', this.videoSettings);
      this.settings.setValue('camera.visionBuffer', this.visionBuffer);
      this.settings.setValue('camera.videoRecordSettings', this.videoRecordSettings);
      this.settings.setValue('camera.stillSettings', this.stillSettings);
    } catch (e) {
      console.error('Error saving camera settings:', e);
    }
  }

  resetCamera() {
    this.active = false;
    this.videoSettings = null;
    this.visionBuffer = videoStream.normalizeVision(null);
    this.videoRecordSettings = null;
    this.stillSettings = null;
    try {
      this.settings.setValue('camera.active', false);
      this.settings.setValue('camera.mode', 'streaming');
      this.settings.setValue('camera.videoSettings', null);
      this.settings.setValue('camera.visionBuffer', null);
      this.settings.setValue('camera.videoRecordSettings', null);
      this.settings.setValue('camera.stillSettings', null);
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

  startCamera(callback, opts = {}) {
    console.log(`Attempting to start camera in mode: ${this.cameraMode}`);
    if (!opts.restart) {
      // A start requested by the user begins with a clean restart history
      this.restarts = 0;
      this.restartAttempts = 0;
      this.lastError = null;
      this.softwareEncoder = false;
      this.restartAbandoned = false;
      this.cancelPendingRestart('Superseded by a new start');
    }
    try {
      if (this.cameraMode === 'streaming') {
        // startVideoStreaming is async, so we must catch rejections
        this.startVideoStreaming(callback, opts).catch(err => {
          console.error("Async Start Error:", err);
          callback(err);
        });
      } else if (this.cameraMode === 'photo') {
        this.startPhotoMode(callback);
      } else if (this.cameraMode === 'video') {
        this.startVideoMode(callback);
      } else {
        callback(new Error(`Unsupported camera mode: ${this.cameraMode}`));
      }
    } catch (syncErr) {
      console.error("Sync Start Error:", syncErr);
      callback(syncErr);
    }
  }

  // Switch to targetMode (stopping whatever's currently running and starting
  // targetMode's process) if not already there, then call action(). Used so a
  // MAVLink command (e.g. take a photo) can be serviced regardless of which
  // mode the camera happens to be in when it arrives, rather than rejecting it.
  //
  // Starting a new mode's process can take a while (spawning
  // photovideo.py/video-server.py, camera library init, etc.), so a
  // MAV_RESULT_IN_PROGRESS ack is sent immediately if a switch is actually
  // needed, to avoid the GCS timing out while it waits - followed by a final
  // MAV_RESULT_FAILED ack if the switch itself fails. On success, action() is
  // called and is responsible for its own ack.
  switchCameraModeAndTakeAction(targetMode, commandId, senderSysId, senderCompId, targetComponent, action) {
    if (this.active && this.cameraMode === targetMode) {
      action();
      return;
    }

    if (this.modeSwitchInProgress) {
      console.log(`Cannot switch to '${targetMode}' mode - another mode switch is already in progress`)
      // 1 = MAV_RESULT_TEMPORARILY_REJECTED
      this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, 1)
      return
    }

    console.log(`Switching camera mode from '${this.cameraMode}' to '${targetMode}' to service command ${commandId}`)
    this.modeSwitchInProgress = true
    // 5 = MAV_RESULT_IN_PROGRESS
    this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, 5)

    this.stopCamera(true, () => {
      this.cameraMode = targetMode
      this.ensureDefaultSettingsForMode(targetMode)
      this.startCamera((err) => {
        this.modeSwitchInProgress = false
        if (err) {
          console.log(`Failed to switch to '${targetMode}' mode:`, err)
          // 4 = MAV_RESULT_FAILED
          this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, 4)
          return
        }
        action()
      })
    })
  }

  // gstcaps.py's fallback resolution tables inconsistently emit fpsmax as
  // either a number or a numeric string, unlike the normal UI-driven save
  // path (index.js's /api/camera/start), which always parseInt()s fps before
  // it reaches here - so explicitly coerce to a real number.
  defaultFpsFor(cap) {
    return Number(cap.fpsmax) > 0 ? Number(cap.fpsmax) : Number(cap.fps?.[0]?.value || 30);
  }

  // If targetMode has never been configured via the web UI, populate it with
  // reasonable defaults (first available device/capability) so an
  // autopilot-triggered auto-switch can still start it, rather than failing
  // just because nobody has visited that mode's tab yet. Persists the result
  // so it behaves like a normal saved configuration from here on.
  ensureDefaultSettingsForMode(targetMode) {
    if (targetMode === 'photo' && !this.stillSettings) {
      const device = (this.stillDevices || []).find(d => d.caps && d.caps.length > 0);
      if (!device) return;
      const cap = device.caps[0];
      this.stillSettings = {
        device: device.id,
        width: cap.width,
        height: cap.height,
        format: cap.format,
        mediaDestination: ''
      };
      console.log('No saved Photo settings found - using defaults:', this.stillSettings);
      this.saveSettings();
    } else if (targetMode === 'video' && !this.videoRecordSettings) {
      const device = (this.devices || []).find(d => d.caps && d.caps.length > 0);
      if (!device) return;
      const cap = device.caps[0];
      this.videoRecordSettings = {
        device: device.value,
        isRecording: false,
        width: cap.width,
        height: cap.height,
        format: cap.format,
        bitrate: 1100,
        fps: this.defaultFpsFor(cap),
        rotation: 0,
        mediaDestination: ''
      };
      console.log('No saved Video Recording settings found - using defaults:', this.videoRecordSettings);
      this.saveSettings();
    } else if (targetMode === 'streaming' && !this.videoSettings) {
      const device = (this.devices || []).find(d => d.caps && d.caps.length > 0);
      if (!device) return;
      const cap = device.caps[0];
      // Use a fresh scan rather than this.ifaces, which is only populated once
      // Streaming has actually started (too late to help here, the first time).
      const nonLoopbackIface = this.scanInterfaces().find(ip => ip !== '127.0.0.1') || '127.0.0.1';
      this.videoSettings = {
        device: device.value,
        width: cap.width,
        height: cap.height,
        format: cap.format,
        bitrate: 1100,
        fps: this.defaultFpsFor(cap),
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
      console.log('No saved Streaming settings found - using defaults:', this.videoSettings);
      this.saveSettings();
    }
  }

  // Arguments for python/video-server.py in streaming mode. ipSource is true for the RTSP source devices.
  buildStreamingArgs(device, format, ipSource = false) {
    const vs = this.videoSettings;
    const transport = videoStream.transportOf(vs);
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
      '--transport=' + transport,
      '--udp=' + (transport === 'RTP' ? `${vs.useUDPIP}:${vs.useUDPPort}` : '0'),
      '--compression=' + vs.compression
    ];

    if (vs.useTimestamp) args.push('--timestamp');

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
    this.setupStreamEvents('Streaming', callback);

    // Start MAVLink heartbeats if enabled
    if (this.useCameraHeartbeat) {
      // Send one immediate heartbeat before starting the timer
      this.eventEmitter.emit('cameraheartbeat', minimal.MavType.CAMERA, minimal.MavAutopilot.INVALID, minimal.MavComponent.CAMERA);
      this.startHeartbeatInterval();
      // Proactively announce capabilities/settings on start, same as Photo and
      // Video Recording modes - otherwise a GCS/autopilot that doesn't
      // explicitly re-request CAMERA_INFORMATION never sees it while
      // Streaming (Rpanion's default mode) is active.
      this.sendCameraInformation(null, minimal.MavComponent.CAMERA, null);
      this.sendCameraSettings(null, minimal.MavComponent.CAMERA, null);
      this.sendVideoStreamInformation(null, minimal.MavComponent.CAMERA, null);
    }
  }

  hasLiveProcess() {
    const proc = this.deviceStream;
    return !!proc && !proc.closed && proc.exitCode == null && proc.signalCode == null;
  }

  buildPhotoArgs() {
    const args = [
      '-u', // force the stdout and stderr streams to be unbuffered
      './python/photovideo.py',
      '--mode=photo'
    ];
    if (this.stillSettings.device) args.push('--device=' + this.stillSettings.device);
    if (this.stillSettings.width) args.push('--width=' + this.stillSettings.width);
    if (this.stillSettings.height) args.push('--height=' + this.stillSettings.height);
    if (this.stillSettings.format) args.push('--format=' + this.stillSettings.format);
    return args;
  }

  startPhotoMode(callback) {
    if (!this.stillSettings) return callback(new Error('No still settings provided'));

    const dest = this.toAbsolutePath(this.stillSettings.mediaDestination);

    const args = this.buildPhotoArgs();
    if (dest) {
      if (!this.ensureMediaDirectoryWritable(dest)) {
        return callback(new Error(`Media Destination is not writable: ${dest}`));
      }
      args.push('--destination=' + dest);
    }

    const pythonPath = logpaths.getPythonPath()
    this.deviceStream = spawnLowPriority(pythonPath, args)
    this.setupStreamEvents('Photo Mode', callback);

    // Start MAVLink heartbeats if enabled
    if (this.useCameraHeartbeat) {
      // Send one immediate heartbeat before starting the timer
      this.eventEmitter.emit('cameraheartbeat', minimal.MavType.CAMERA, minimal.MavAutopilot.INVALID, minimal.MavComponent.CAMERA);
      this.startHeartbeatInterval();
      this.sendCameraInformation(null, minimal.MavComponent.CAMERA, null);
      this.sendCameraSettings(null, minimal.MavComponent.CAMERA, null);
    }
  }

  buildVideoArgs(bitrateBps) {
    return [
      '-u', // force the stdout and stderr streams to be unbuffered
      './python/photovideo.py',
      '--mode=video',
      '--device=' + this.videoRecordSettings.device,
      '--width=' + this.videoRecordSettings.width,
      '--height=' + this.videoRecordSettings.height,
      '--fps=' + this.videoRecordSettings.fps,
      '--bitrate=' + bitrateBps,
      '--rotation=' + this.videoRecordSettings.rotation,
      '--format=' + this.videoRecordSettings.format
    ];
  }

  startVideoMode(callback) {
    if (!this.videoRecordSettings) return callback(new Error('No video settings provided'));

    const dest = this.toAbsolutePath(this.videoRecordSettings.mediaDestination);

    // Convert bitrate from kbps to bps Picamera2
    const bitrateBps = this.videoRecordSettings.bitrate * 1000;

    const args = this.buildVideoArgs(bitrateBps);

    if (dest) {
      if (!this.ensureMediaDirectoryWritable(dest)) {
        return callback(new Error(`Media Destination is not writable: ${dest}`));
      }
      args.push('--destination=' + dest);
    }

    const pythonPath = logpaths.getPythonPath()
    this.deviceStream = spawnLowPriority(pythonPath, args)
    this.setupStreamEvents('Video Mode', callback);

    // Start MAVLink heartbeats if enabled
    if (this.useCameraHeartbeat) {
      // Send one immediate heartbeat before starting the timer
      this.eventEmitter.emit('cameraheartbeat', minimal.MavType.CAMERA, minimal.MavAutopilot.INVALID, minimal.MavComponent.CAMERA);
      this.startHeartbeatInterval();
      this.sendCameraInformation(null, minimal.MavComponent.CAMERA, null);
      this.sendCameraSettings(null, minimal.MavComponent.CAMERA, null);
    }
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
          if (m[1] === 'VISION') this.visionStatus = status;
          else this.streamStatus = status;
        }
      } catch (e) {
        console.error(`Ignoring malformed ${m[1]} status line`);
      }
    }
    return text + tail;
  }

  // Keep the most recent error line of the process for the restart status
  noteProcessError(proc, text) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (/^ENCODER_FAILED\b/.test(trimmed)) {
        proc.encoderFailed = trimmed.replace(/^ENCODER_FAILED\s*/, '') || true;
        proc.lastError = trimmed;
      } else if (/error|fail|could not|cannot/i.test(trimmed)) {
        proc.lastError = trimmed.slice(0, 300);
      }
    }
  }

  setupStreamEvents(modeName, callback) {
    // Capture the specific process this setup call is for. A process killed
    // during a mode switch (stopCamera() followed immediately by
    // startCamera()) doesn't exit instantly - its listeners can still fire
    // well after a newer process has already started and been marked active.
    // Guard every shared-state mutation below with `this.deviceStream === proc`
    // so a stale, superseded process can't clobber the current mode's state.
    const proc = this.deviceStream;
    let callbackCalled = false;
    let stdoutBuffer = ''; // Buffer for accumulating data chunks

    const markActive = () => {
      proc.ready = true;
      if (this.deviceStream === proc) {
        this.active = true;
        this.restarting = false;
        this.saveSettings();
      }
    };

    // Importing cv2 and Picamera2 on a Pi can take a minute or more
    // Safety Timeout: If nothing happens in 90 seconds, unblock the UI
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

    // Listen continuously until we hear "Camera is ready"
    // or in streaming mode
    proc.stdout.on('data', (data) => {

      const chunk = this.consumeStatusLines(proc, data.toString());
      stdoutBuffer += chunk;
      this.noteProcessError(proc, chunk);

      // Detect recording start/stop from photovideo.py's output - only if this
      // is still the current process, and only in Video Recording mode (Streaming's
      // own "Recording started to <path>" line has no isRecording flag to set).
      if (this.deviceStream === proc && this.cameraMode === 'video') {
        const lower = chunk.toLowerCase();
        // start patterns printed by photovideo.py:
        // "Picamera2 recording started to <path>"
        // "V4L2 recording started to <path>"
        // also generic "recording started"
        if (lower.includes('recording started') || lower.includes('recording started to')) {
          this.setRecordingFlag(true);
          this.saveSettings();
          console.log('Detected recorder START; isRecording=true');
        }
        // stop patterns printed by photovideo.py:
        // "Picamera2 recording stopped."
        // "V4L2 recording stopped."
        // also generic "recording stopped"
        if (lower.includes('recording stopped')) {
          this.setRecordingFlag(false);
          this.saveSettings();
          console.log('Detected recorder STOP; isRecording=false');
        }
      }

      // "Photo saved to", "recording started to" and "Recording saved to" lines
      const re = /(?:photo saved|recording started|recording saved)\s+to\s+(\S+\.(?:jpg|jpeg|png|h264|mp4|avi))/ig;
      let m;
      while ((m = re.exec(chunk)) !== null) {
        const filepath = m[1];
        this.lastSavedFile = filepath;             // store for API read-after-post fallback
        this.eventEmitter.emit('filesaved', filepath); // internal event
        console.log('Detected saved file:', filepath);
      }
      if (/photo saved to|recording (?:started|stopped|saved)/i.test(chunk)) {
        this.eventEmitter.emit('logschanged', 'media');
      }

      // Print chunk for debugging immediately
      const chunkTrimmed = chunk.trim();
      if (chunkTrimmed) console.log(`${modeName} chunk: ${chunkTrimmed}`);

      if (!callbackCalled) {
        // For Photo/Video mode (photovideo.py): Wait for "Camera is ready"
        // For Streaming (video-server.py): Wait for any data (assumed ready)

        let isReady = false;

        if (modeName === 'Streaming') {
          isReady = true; // Assuming first output from Gstreamer script means it's running
        } else {
          // photovideo.py prints "Camera is ready in..."
          if (stdoutBuffer.includes("Camera is ready")) {
            isReady = true;
          }
        }

        if (isReady) {
          clearTimeout(timeout);
          console.log(`${modeName} process is fully initialized.`);
          markActive();
          callbackCalled = true;
          callback(null, { active: true, addresses: this.deviceAddresses });
        }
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
      if (current) {
        this.deviceStream = null;
        if (!restartScheduled) this.active = false;
        if (this.intervalObj) {
          clearInterval(this.intervalObj);
          this.intervalObj = null;
        }
        this.visionStatus = null;
        this.streamStatus = null;
        // Clear the video recording flag
        if (this.cameraMode === 'video' && this.videoRecordSettings) {
          this.setRecordingFlag(false);
          this.saveSettings();
        }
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

    const proc = this.deviceStream;
    this.deviceStream = null;

    if (save) {
      this.active = false;
      this.settings.setValue('camera.active', false);
      // Clear the video recording flag and persist the current mode's settings.
      if (this.cameraMode === 'video' && this.videoRecordSettings) {
        this.setRecordingFlag(false);
      }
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
    if (this.active) {
      if (this.cameraMode === 'streaming' && videoStream.transportOf(this.videoSettings) === 'off') {
        return this.videoSettings?.recordLocally ? 'Camera is recording video locally' : 'Camera is active, stream is off'
      } else if (this.cameraMode === 'streaming' && this.videoSettings?.recordLocally) {
        return 'Camera is streaming and recording video locally'
      } else if (this.cameraMode === 'streaming') {
        return 'Camera is streaming video'
      } else if (this.cameraMode === 'photo') {
        return 'Camera is active in photo mode'
      } else if (this.cameraMode === 'video' && this.videoRecordSettings?.isRecording) {
        return 'Camera is currently recording a video'
      } else if (this.cameraMode === 'video' && !this.videoRecordSettings?.isRecording) {
        return 'Camera is active in video mode'
      }
    } else {
      return 'Camera is inactive'
    }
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

  captureStillPhoto(senderSysId, senderCompId, targetComponent, positionData = null, commandId = null) {
    console.log('Attempting captureStillPhoto. Internal state: active=', this.active, 'mode=', this.cameraMode, 'deviceStream exists=', !!this.deviceStream);

    // Capture a single still photo
    console.log('Capturing still photo')

    // deviceStream is whichever process is currently running for the active
    // cameraMode - if that's not 'photo', sending SIGUSR1 to it either does
    // nothing (streaming) or does something else entirely (SIGUSR1 toggles
    // video recording when deviceStream is running photovideo.py --mode=video).
    if (this.cameraMode !== 'photo') {
      console.log(`Cannot capture photo - camera is in '${this.cameraMode}' mode, not 'photo'`)
      if (commandId && senderSysId !== null) {
        // 1 = MAV_RESULT_TEMPORARILY_REJECTED: valid command, but not right now -
        // switch to photo mode (or retry once auto-switching exists) and it'll work.
        this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent, 1)
      }
      return
    }

    if (!this.active || !this.deviceStream) {
      console.log('Cannot capture photo - camera not active')
      console.log('Internal check failed: Cannot capture photo - camera not active or no deviceStream.');
      return
    }

    // Write GPS data to a temporary file for Python to read
    if (positionData) {
      try {
        const gpsPayload = JSON.stringify(positionData);
        fs.writeFileSync('/tmp/rpanion_gps.json', gpsPayload);
        console.log('Wrote GPS data for geotagging:', gpsPayload);
      } catch (e) {
        console.error('Failed to write GPS temp file:', e);
      }
    } else {
      console.error('GPS data not available for geotagging. Check that "Enable datastream requests" is enabled on the Flight Controller page.');
      // Clean up old file to prevent stale tags
      if (fs.existsSync('/tmp/rpanion_gps.json')) {
        fs.unlinkSync('/tmp/rpanion_gps.json');
      }
    }

    // Signal the Python process to capture a photo
    this.deviceStream.kill('SIGUSR1')

    // Build MAVLink CAMERA_TRIGGER packet for geotagging/logging
    const msg = new common.CameraTrigger()
    // Date.now() returns time in milliseconds
    msg.timeUsec = BigInt(Date.now() * 1000)
    // Pre-increment the photo counter so that it's correct for
    // both the CameraTrigger and the CameraImageCaptured messages
    msg.seq = ++this.photoSeq

    // If triggered by a MAVLink command, emit a generalized ACK event
    if (commandId && senderSysId !== null) {
      this.eventEmitter.emit('camera_command_ack', commandId, senderSysId, senderCompId, targetComponent)
    } else {
      // Fallback for legacy listeners or safety
      this.eventEmitter.emit('digicamcontrol', senderSysId, senderCompId, targetComponent)
    }

    // Advertise that an image was captured
    this.eventEmitter.emit('cameratrigger', msg, senderCompId)
    this.sendCameraImageCaptured(senderCompId)

    // Send updated storage availability
    this.sendStorageInfo(senderSysId, senderCompId, targetComponent)
  }

  sendCameraImageCaptured(senderCompId) {
    const msg = new common.CameraImageCaptured();

    // Import the most recently saved GPS coordinates
    let latitude = null, longitude = null, altitude = null, relative_altitude = null;
    if (fs.existsSync('/tmp/rpanion_gps.json')) {
      try {
        const data = JSON.parse(fs.readFileSync('/tmp/rpanion_gps.json', 'utf8'));
        latitude = data.lat;
        longitude = data.lon;
        altitude = data.alt;
        relative_altitude = data.relAlt;
      } catch (e) {
        console.error('sendCameraImageCaptured: Failed to read GPS file:', e);
      }
    } else {
      console.log('sendCameraImageCaptured: GPS file not found, skipping geotagging.');
    }

    msg.timeBootMs = Math.floor(process.uptime() * 1000);
    msg.timeUtc = BigInt(Date.now()) * 1000n;
    msg.cameraId = 0;
    // for the mavlink message, lat/lon need to be int32_t in degrees * 1e7
    msg.lat = latitude !== null ? Math.round(latitude * 1e7) : 0;
    msg.lon = longitude !== null ? Math.round(longitude * 1e7) : 0;
    // alt/relativeAlt are int32_t in millimeters
    msg.alt = altitude !== null ? Math.round(altitude * 1000) : 0;
    msg.relativeAlt = relative_altitude !== null ? Math.round(relative_altitude * 1000) : 0;

    msg.q = [1,0,0,0]; // [1,0,0,0] for zero rotation
    msg.imageIndex = this.photoSeq;
    msg.captureResult = 1;          // Hard-code that capture was a success (for now)
    msg.fileUrl = '';               // Leave blank for now; not used

    console.log('Sending MAVLink CameraImageCaptured packet.');

    this.eventEmitter.emit('cameraimagecaptured', msg, senderCompId);
  }

  toggleVideoRecording() {
    if (!this.active || !this.deviceStream) {
      console.log('Cannot toggle video - camera not active');
      return;
    }

    console.log('Toggling local video recording via SIGUSR1');
    // Signal the Python process to start or stop the file write
    this.deviceStream.kill('SIGUSR1');
  }

  // Helper to set the isRecording flag by replacing the object
  // instead of mutating the property
  setRecordingFlag(val) {
    if (!this.videoRecordSettings) return;
    this.videoRecordSettings = { ...this.videoRecordSettings, isRecording: val };
    this.saveSettings();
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

  // Extract a clean, short model name from a device/still-image ID string, e.g.
  // /base/soc/i2c0mux/i2c@1/imx415@1a -> imx415, CSI-imx415 -> imx415 (the
  // latter is a synthetic still-device ID from get_camera_caps.py).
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

    // Get the camera model name, and handle cases where settings might be null
    let devicePath = null;
    if (this.cameraMode === 'photo' && this.stillSettings && this.stillSettings.device) {
      devicePath = this.stillSettings.device;
    } else if (this.cameraMode === 'video' && this.videoRecordSettings && this.videoRecordSettings.device) {
      devicePath = this.videoRecordSettings.device;
    } else if (this.videoSettings && this.videoSettings.device) {
      devicePath = this.videoSettings.device;
    }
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

    // Rpanion can auto-switch modes to service any of these requests, so
    // advertise the full combined capability set regardless of the mode
    // it currently happens to be in. Autopilots (e.g. ArduPilot's
    // AP_Camera_MAVLinkCamV2) gate whether they even send commands like
    // MAV_CMD_IMAGE_START_CAPTURE on these flags, so reporting only the
    // current mode's capability would prevent them from ever requesting
    // a mode switch in the first place.
    msg.flags = common.CameraCapFlags.CAPTURE_IMAGE | common.CameraCapFlags.CAPTURE_VIDEO | common.CameraCapFlags.HAS_VIDEO_STREAM;

    // Mode-specific Configuration
    if (this.cameraMode === 'photo') {
      msg.resolutionH = this.stillSettings?.width || 0;
      msg.resolutionV = this.stillSettings?.height || 0;
    }
    else if (this.cameraMode === 'video') {
      msg.resolutionH = this.videoRecordSettings?.width || 0;
      msg.resolutionV = this.videoRecordSettings?.height || 0;
    }
    else {
      // streaming
      msg.resolutionH = this.videoSettings?.width || 0;
      msg.resolutionV = this.videoSettings?.height || 0;
    }

    this.eventEmitter.emit('camerainfo', msg, senderSysId, senderCompId, targetComponent);
  }

  sendCameraSettings(senderSysId, senderCompId, targetComponent) {
    console.log('Sending MAVLink CameraSettings packet')

    // build a CAMERA_SETTINGS packet
    const msg = new common.CameraSettings()

    msg.timeBootMs = process.uptime()*1000;

    // Camera modes: 0 = IMAGE, 1 = VIDEO, 2 = IMAGE_SURVEY
    if (this.cameraMode === 'photo') {
      msg.modeId = 0
    } else {
      msg.modeId = 1
    }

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
    // 1 = VIDEO_STREAM_STATUS_FLAGS_RUNNING
    msg.flags = 1;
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
    if (this.videoSettings && videoStream.transportOf(this.videoSettings) === 'off') return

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
    msg.videoStatus = (this.cameraMode === 'video' && this.videoRecordSettings?.isRecording) ? 1 : 0;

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
        else if (requestedMsgId === common.VideoStreamInformation.MSG_ID && this.cameraMode === "streaming") {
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
        this.switchCameraModeAndTakeAction('photo', common.MavCmd['IMAGE_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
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
        this.switchCameraModeAndTakeAction('video', common.MavCmd['VIDEO_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          if (!this.videoRecordSettings?.isRecording) {
            this.toggleVideoRecording()
          }
          // Already recording, or just started - either way the requested state now holds
          this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_START_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        })
      }
      else if (data.command === common.MavCmd['VIDEO_STOP_CAPTURE']) {
        console.log('Received MAVLink command to stop video capture')
        if (this.cameraMode === 'video' && this.videoRecordSettings?.isRecording) {
          this.toggleVideoRecording()
        }
        // Not recording (whether because we were never in video mode, or
        // already stopped) - the requested state already holds either way.
        // Unlike START, there's nothing sensible to auto-switch mode for here.
        this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_STOP_CAPTURE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
      }
      else if (data.command === common.MavCmd['VIDEO_START_STREAMING']) {
        console.log('Received MAVLink command to start video streaming')
        this.switchCameraModeAndTakeAction('streaming', common.MavCmd['VIDEO_START_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_START_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        })
      }
      else if (data.command === common.MavCmd['VIDEO_STOP_STREAMING']) {
        console.log('Received MAVLink command to stop video streaming')
        if (this.cameraMode === 'streaming' && this.active) {
          this.stopCamera(true, () => {
            this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_STOP_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
          })
        } else {
          // Not streaming - the requested state already holds
          this.eventEmitter.emit('camera_command_ack', common.MavCmd['VIDEO_STOP_STREAMING'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
        }
      }
      else if (data.command === common.MavCmd['SET_CAMERA_MODE']) {
        console.log('Received MAVLink command to set camera mode')
        const requestedMode = data._param2;
        let targetMode = null;
        if (requestedMode === common.CameraMode.IMAGE) {
          targetMode = 'photo';
        } else if (requestedMode === common.CameraMode.VIDEO) {
          targetMode = 'video';
        }
        // No Rpanion equivalent for IMAGE_SURVEY. Streaming isn't reachable
        // via this command - see VIDEO_START_STREAMING/VIDEO_STOP_STREAMING.
        if (targetMode === null) {
          this.sendUnsupportedAck(common.MavCmd['SET_CAMERA_MODE'], packet.header.sysid, packet.header.compid)
        } else {
          this.switchCameraModeAndTakeAction(targetMode, common.MavCmd['SET_CAMERA_MODE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
            this.eventEmitter.emit('camera_command_ack', common.MavCmd['SET_CAMERA_MODE'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid)
          })
        }
      }
      // MAVProxy: responds to DO_DIGICAM_CONFIGURE by requesting our capabilities
      else if (data.command === common.MavCmd['DO_DIGICAM_CONFIGURE']) {
        console.log('Received DoDigicamConfigureCommand command')
        this.sendCameraInformation(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid);
      }
      else if (data.command === common.MavCmd['DO_DIGICAM_CONTROL']) {
        console.log('Received MAV_CMD_DO_DIGICAM_CONTROL command')
        this.switchCameraModeAndTakeAction('photo', common.MavCmd['DO_DIGICAM_CONTROL'], packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, () => {
          this.captureStillPhoto(packet.header.sysid, minimal.MavComponent.CAMERA, packet.header.compid, currentPosition, common.MavCmd['DO_DIGICAM_CONTROL'])
        })
      }
      else {
        this.sendUnsupportedAck(data.command, packet.header.sysid, packet.header.compid)
      }
    }
  }
}

// Saved photo device and resolution, else the first device with caps and its first cap
videoStream.selectStillDevice = function (devices, saved) {
  const withCaps = devices.filter(dev => dev.caps && dev.caps.length > 0);
  const savedDevice = saved && withCaps.find(dev => dev.id === saved.device || dev.device === saved.device);
  const selectedDevice = savedDevice || withCaps[0];
  const savedCap = savedDevice && savedDevice.caps.find(c =>
    c.width === saved.width && c.height === saved.height && (!saved.format || c.format === saved.format));
  return { selectedDevice, selectedCap: savedCap || selectedDevice?.caps[0] };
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
  const suffix = (kind) => kind ? ` (${kind})` : '';
  return [
    { value: 'H264', label: 'H.264', encoder: h264 ?? null, disabled: false },
    h265 === null
      ? { value: 'H265', label: 'H.265 (not available)', encoder: null, disabled: true }
      : { value: 'H265', label: 'H.265' + suffix(h265), encoder: h265 ?? null, disabled: false }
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
