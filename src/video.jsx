import Button from 'react-bootstrap/Button';
import Accordion from 'react-bootstrap/Accordion';
import Form from 'react-bootstrap/Form';
import Alert from 'react-bootstrap/Alert';
import Table from 'react-bootstrap/Table';
import React from 'react'
import { Link } from 'react-router-dom';
import IPAddressInput from './components/IPAddressInput.jsx';
import {
  sizeKey, parseSize, rotatedSize, resolutionOptions, fitSize, divisorsOf, fitRate, cameraRates, capLabel, isEncodedCap,
  compressionOptions
} from './components/video/visionOptions.js';

import basePage from './basePage.jsx';

import './css/styles.css';

const DEFAULT_COMPRESSION_OPTIONS = [{ value: 'H264', label: 'H.264' }, { value: 'H265', label: 'H.265' }];

function Row({ label, children, labelCols = 4 }) {
  return (
    <div className="form-group row" style={{ marginBottom: '5px' }}>
      <label className={`col-sm-${labelCols} col-form-label`}>{label}</label>
      <div className={`col-sm-${12 - labelCols}`}>{children}</div>
    </div>
  );
}

class VideoPage extends basePage {
  constructor(props) {
    super(props, true) // Enable Socket.IO;
    this.state = {
      ...this.state,
      appRoot: '',
      mediaRoot: '',
      ifaces: [],
      dev: [],

      // Video State
      videoDevices: [],
      vidDeviceSelected: this.props.selectedVideoDevice || '',
      videoCaps: [],
      vidCapSelected: this.props.selectedVideoCap || '',
      videoIsRecording: false,
      // Notification text to show when a photo or video file is saved
      notification: '',
      currentVideoFile: '',
      
      // Still Photo State
      stillDevices: [],
      stillDeviceSelected: this.props.selectedStillDevice || '',
      stillCaps: [],
      stillCapSelected: this.props.selectedStillCap || '',
      videoMediaDestination: this.props.videoMediaDestination || '',
      stillMediaDestination: this.props.stillMediaDestination || '',
      recordLocally: false,

      // Global state
      active: this.props.streamingStatus || false,
      cameraMode: this.props.cameraMode || 'streaming', // Default to streaming mode; other options are 'photo', 'video'
      streamAddresses: [],
      photoVideoAvailable: true, // Whether photo/video modes are available based on installed libraries
      showOpenCVWarning: true, // Whether to show the OpenCV missing libraries warning

      // Video options
      rotations: [{ label: "0°", value: 0 }, { label: "90°", value: 90 }, { label: "180°", value: 180 }, { label: "270°", value: 270 }],
      rotSelected: 0,
      bitrate: 1000,
      transportSelected: "RTSP",
      transportOptions: [{ label: "Off", value: "off" }, { label: "RTSP", value: "RTSP" }, { label: "RTP", value: "RTP" }],
      useUDPIP: "127.0.0.1",
      useUDPPort: 5600,
      FPSMax: 0,
      fpsOptions: [],
      fpsSelected: 1,
      timestamp: false,
      
      // Transport options
      multicastString: " ",
      compression: 'H264',
      compressionOptions: DEFAULT_COMPRESSION_OPTIONS,
      compressionReplaced: false,
      customRTSPSource: this.props.customRTSPSource || '',

      // Stream size and rate ('camera' and null mean the camera mode)
      streamSize: 'camera',
      streamFps: null,

      // Onboard Vision Output
      visEnabled: false,
      visSize: '640x360',
      visFps: 15,
      visFormat: 'NV12',

      // Status events from the backend
      visionStatus: null,
      pipelineStatus: null,

      // Mavlink options
      enableCameraHeartbeat: false,
      mavStreamSelected: this.props.mavStreamSelected || ''
    }
  }

  handleVisionStatus = (status) => this.setState({ visionStatus: status });

  // The backend ends the restarts of a failed camera with active=false; the start and stop
  // responses own `active` while a request is in flight
  handlePipelineStatus = (status) => this.setState((state) => (
    state.waiting || typeof status.active !== 'boolean'
      ? { pipelineStatus: status }
      : { pipelineStatus: status, active: status.active }
  ));

  componentDidMount() {
    this.socket.on('VisionBufferStatus', this.handleVisionStatus);
    this.socket.on('CameraPipelineStatus', this.handlePipelineStatus);

    // Fetch app root path
    fetch(`/api/approot`, { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then(res => res.json())
      .then(data => {
        this.setState({
          appRoot: data.appRoot,
          mediaRoot: data.mediaRoot,
          photoMediaDestination: this.state.photoMediaDestination || '',
          videoMediaDestination: this.state.videoMediaDestination || ''
        });
      })
      .catch(err => console.error('Failed to fetch app root:', err));

    // Fetch both Video and Still device lists
    Promise.all([
      fetch(`/api/videodevices`, { headers: { Authorization: `Bearer ${this.state.token}` } }),
      fetch(`/api/camera/still_devices`, { headers: { Authorization: `Bearer ${this.state.token}` } })
    ])
      .then(async ([videoRes, stillRes]) => {
        const videoData = await videoRes.json();
        const stillData = await stillRes.json();

        // --- Process Network Interfaces ---
        // Prefer a non-loopback interface as the default MAVLink video source IP,
        // since 127.0.0.1 is never reachable by a remote GCS.
        const ifaceList = (videoData.networkInterfaces || []).map(ip => ip);
        const defaultMavStreamIface = ifaceList.find(ip => ip !== '127.0.0.1') || ifaceList[0] || '127.0.0.1';

        // --- Process Video Data ---
        const vidDevs = videoData.devices || [];

        // --- Process Still Data ---
        const stillDevs = stillData.devices || [];
        const selStillDev = stillData.selectedDevice || (stillDevs.length > 0 ? stillDevs[0] : null);
        const stillCaps = selStillDev ? selStillDev.caps : [];
        const selStillCap = stillData.selectedCap || (stillCaps.length > 0 ? stillCaps[0] : null);

        // --- Check if photo/video modes are available ---
        const capabilities = stillData.capabilities || { cv2: false, picamera2: false };
        const photoVideoAvailable = capabilities.cv2; // cv2 is required for photo and video modes

        // Stream, vision and compression settings saved for Streaming mode
        const streamSel = videoData.streamingSelection || {};
        const vision = videoData.visionSettings || {};
        const compressionOptions = videoData.compressionOptions || DEFAULT_COMPRESSION_OPTIONS;
        let compression = streamSel.compression || 'H264';
        const compressionReplaced = !!compressionOptions.find(o => o.value === compression && o.disabled);
        if (compressionReplaced) compression = 'H264';

        // If photo/video isn't available, force streaming mode
        const cameraModeToUse = (!photoVideoAvailable && (videoData.cameraMode === 'photo' || videoData.cameraMode === 'video')) 
          ? 'streaming' 
          : (videoData.cameraMode || 'streaming');

        // Streaming and Video Recording have independent saved settings on the
        // backend - resolve each against the device list, then remember both
        // for the session so switching the mode radio button later restores
        // the other mode's own selection instead of resetting to the first
        // device/cap (see handleCameraModeChange).
        const streamingResolved = this.resolveModeSelection(videoData.streamingSelection, vidDevs);
        const videoRecordResolved = this.resolveModeSelection(videoData.videoRecordSelection, vidDevs);
        this._modeSelectionCache = { streaming: streamingResolved, video: videoRecordResolved };

        const activeResolved = cameraModeToUse === 'video' ? videoRecordResolved : streamingResolved;


        this.setState({
          // Network
          ifaces: ifaceList,

          // Video State
          videoDevices: vidDevs,
          vidDeviceSelected: activeResolved.device,
          videoCaps: activeResolved.caps,
          vidCapSelected: activeResolved.cap,
          videoIsRecording: videoData.selectedIsRecording || false,

          // Still State
          stillDevices: stillDevs,
          stillDeviceSelected: selStillDev ? selStillDev.id : '',
          stillCaps: stillCaps,
          stillCapSelected: selStillCap ? this.getStillCapValue(selStillCap) : '',

          // Common
          active: videoData.active || false,
          cameraMode: cameraModeToUse,
          streamAddresses: videoData.streamAddresses || [],
          photoVideoAvailable: photoVideoAvailable,

          // Options
          transportSelected: videoData.selectedTransport || (videoData.selectedUseUDP === true ? "RTP" : "RTSP"),
          streamSize: streamSel.streamWidth && streamSel.streamHeight ? `${streamSel.streamWidth}x${streamSel.streamHeight}` : 'camera',
          streamFps: streamSel.streamFps ?? null,
          visEnabled: !!vision.enabled,
          visSize: vision.width && vision.height ? `${vision.width}x${vision.height}` : '640x360',
          visFps: vision.fps || 15,
          visFormat: vision.pixelFormat || 'NV12',
          useUDPIP: videoData.selectedUseUDPIP || "127.0.0.1",
          useUDPPort: videoData.selectedUseUDPPort || 5600,
          bitrate: activeResolved.bitrate,
          rotSelected: activeResolved.rotation,
          timestamp: videoData.selectedUseTimestamp || false,
          enableCameraHeartbeat: videoData.selectedUseCameraHeartbeat || false,
          mavStreamSelected: (videoData.selectedMavStreamURI && videoData.selectedMavStreamURI.value) ? videoData.selectedMavStreamURI.value : defaultMavStreamIface,

          FPSMax: activeResolved.fpsMax,
          fpsOptions: activeResolved.fpsOptions,
          fpsSelected: activeResolved.fps,

          compression: compression,
          compressionOptions: compressionOptions,
          compressionReplaced: compressionReplaced,

          videoMediaDestination: activeResolved.mediaDestination,
          stillMediaDestination: stillData.stillMediaDestination || '',
          customRTSPSource: videoData.customRTSPSource || '',
          recordLocally: activeResolved.recordLocally
        });

        if (videoData.selectedUseUDPIP) this.isMulticastUpdateIP(videoData.selectedUseUDPIP);
        this.loadDone();

        // Open socket and listen for file saves
        this.socket.on('camera:filesaved', (data) => {
          const fname = data && (data.filename || data.file);
          if (fname) {
            // Store the filename in the state
            this.setState(prevState => {
              const isRecording = prevState.videoIsRecording;
              const cameraMode = prevState.cameraMode;
              let notification = '';

              // Change the notification after recording is stopped
              if (cameraMode === 'video') {
                notification = isRecording
                ? `Recording video to ${fname}`
                : `Recorded video to ${fname}`
              } else if (cameraMode === 'streaming') {
                notification = `Recording stream locally to ${fname}`
              } else {
                notification = `Saved photo to ${fname}`
              }

              return {
                currentVideoFile: fname,
                notification: notification
              };
            });
        }
      });
      })
      .catch(err => {
        console.error("Error loading devices:", err);
        this.setState({ error: "Failed to load camera configuration." });
        this.loadDone();
      });
    }

// Disconnect the socket that listens for file save events
componentWillUnmount() {
  if (this.socket) {
    this.socket.off('camera:filesaved');
    this.socket.off('VisionBufferStatus', this.handleVisionStatus);
    this.socket.off('CameraPipelineStatus', this.handlePipelineStatus);
  }
  if (super.componentWillUnmount) super.componentWillUnmount();
}

  // Helper to generate a unique string value for still caps (since they don't always have a 'value' property)
  getStillCapValue(cap) {
    if (!cap) return '';
    if (cap.value) return cap.value;
    return `${cap.width}x${cap.height}x${cap.format}`;
  }

  // Resolve a saved per-mode selection (backend's streamingSelection/
  // videoRecordSelection) against the current device list, falling back to
  // the first device/resolution/fps if nothing was saved yet or it no longer
  // matches an available device/capability.
  resolveModeSelection(selection, vidDevs) {
    const savedDeviceValue = selection?.selectedDevice ? selection.selectedDevice.value : null;
    let device = vidDevs.find(d => d.value === savedDeviceValue);
    if (!device && vidDevs.length > 0) device = vidDevs[0];

    if (!device) {
      return { device: '', caps: [], cap: '', fpsOptions: [], fpsMax: 0, fps: 30, rotation: 0, bitrate: 1100, mediaDestination: '', recordLocally: false };
    }

    const caps = device.caps || [];
    const savedCapValue = selection?.selectedCap ? selection.selectedCap.value : null;
    let cap = caps.find(c => c.value === savedCapValue);
    if (!cap && caps.length > 0) cap = caps[0];

    const fpsOptions = cap ? (cap.fps || []) : [];
    const fpsMax = cap ? (cap.fpsmax || 0) : 0;
    const savedFps = selection?.selectedFps;
    // Only reuse the saved FPS if it's actually valid for the matched
    // capability - if the saved device/resolution wasn't found above and we
    // fell back to a different one, its FPS range/options may differ.
    const savedFpsIsValid = savedFps != null && (
      (fpsMax > 0 && savedFps >= 1 && savedFps <= fpsMax) ||
      (fpsMax === 0 && fpsOptions.some(f => String(f.value) === String(savedFps)))
    );
    const fps = savedFpsIsValid ? savedFps : (fpsMax > 0 ? fpsMax : (fpsOptions.length > 0 ? fpsOptions[0].value : 30));

    return {
      device: device.value,
      caps,
      cap: cap ? cap.value : '',
      fpsOptions,
      fpsMax,
      fps,
      rotation: (selection?.selectedRotation && selection.selectedRotation.value != null) ? selection.selectedRotation.value : 0,
      bitrate: selection?.selectedBitrate || 1100,
      mediaDestination: selection?.mediaDestination || '',
      recordLocally: !!selection?.recordLocally
    };
  }

  handleCameraModeChange = (event) => {
    const newMode = event.target.value;
    const prevMode = this.state.cameraMode;

    // Streaming and Video Recording share the same device/cap/rotation/bitrate
    // UI fields, but should not clobber each other's selection just because
    // the user flipped the mode radio button. Remember the mode being left,
    // then restore the target mode's last selection (seeded at load time from
    // the backend's saved settings, and kept up to date as the user edits
    // each mode) instead of resetting to the first device/cap.
    this._modeSelectionCache = this._modeSelectionCache || {};
    if (prevMode === 'streaming' || prevMode === 'video') {
      this._modeSelectionCache[prevMode] = {
        device: this.state.vidDeviceSelected,
        caps: this.state.videoCaps,
        cap: this.state.vidCapSelected,
        fpsOptions: this.state.fpsOptions,
        fpsMax: this.state.FPSMax,
        fps: this.state.fpsSelected,
        rotation: this.state.rotSelected,
        bitrate: this.state.bitrate,
        mediaDestination: this.state.videoMediaDestination,
        recordLocally: this.state.recordLocally
      };
    }

    const updates = { cameraMode: newMode };
    const cached = (newMode === 'streaming' || newMode === 'video') ? this._modeSelectionCache[newMode] : null;

    if (cached) {
      updates.vidDeviceSelected = cached.device;
      updates.videoCaps = cached.caps;
      updates.vidCapSelected = cached.cap;
      updates.fpsOptions = cached.fpsOptions;
      updates.FPSMax = cached.fpsMax;
      updates.fpsSelected = cached.fps;
      updates.rotSelected = cached.rotation;
      updates.bitrate = cached.bitrate;
      updates.videoMediaDestination = cached.mediaDestination;
      updates.recordLocally = !!cached.recordLocally;
    } else if (newMode === 'video' || newMode === 'streaming') {
      // No previous selection for this mode - default to the first available
      // device/resolution/fps.
      const firstVidDevice = this.state.videoDevices.length > 0 ? this.state.videoDevices[0] : null;
      const firstCap = firstVidDevice && firstVidDevice.caps.length > 0 ? firstVidDevice.caps[0] : null;

      updates.vidDeviceSelected = firstVidDevice ? firstVidDevice.value : '';
      updates.videoCaps = firstVidDevice ? firstVidDevice.caps : [];
      updates.vidCapSelected = firstCap ? firstCap.value : '';
      updates.fpsOptions = firstCap ? (firstCap.fps || []) : [];
      updates.FPSMax = firstCap ? (firstCap.fpsmax || 0) : 0;
      updates.recordLocally = false;
      updates.fpsSelected = updates.FPSMax > 0 ? updates.FPSMax : (updates.fpsOptions.length > 0 ? updates.fpsOptions[0].value : 30);
    }
    const device = updates.vidDeviceSelected !== undefined && this.state.videoDevices.find(d => d.value === updates.vidDeviceSelected);
    if (device && device.encoders) {
      updates.compressionOptions = compressionOptions(device.encoders);
      if (updates.compressionOptions.some(o => o.value === this.state.compression && o.disabled)) {
        updates.compression = 'H264';
      }
    }

    this.setState(updates);
  }

  // --- Video Device Handlers ---
  handleVideoDeviceChange = (event) => {
    const value = event.target.value;
    const device = this.state.videoDevices.find(d => d.value === value);

    if (device) {
      const newCaps = device.caps || [];
      const defaultCap = newCaps.length > 0 ? newCaps[0] : null;

      // Recalculate FPS
      const newFpsOpts = defaultCap ? defaultCap.fps : [];
      const newFpsMax = defaultCap ? defaultCap.fpsmax : 0;
      const newFps = newFpsMax > 0 ? newFpsMax : (newFpsOpts.length > 0 ? newFpsOpts[0].value : 30);

      // Encoder labels differ per device (e.g. v4l2h264enc for CSI, x264 for USB on a Pi 4)
      const newCompressionOptions = device.encoders ? compressionOptions(device.encoders) : this.state.compressionOptions;
      const compressionUnavailable = newCompressionOptions.some(o => o.value === this.state.compression && o.disabled);

      this.setState({
        vidDeviceSelected: value,
        videoCaps: newCaps,
        vidCapSelected: defaultCap ? defaultCap.value : '',
        FPSMax: newFpsMax,
        fpsOptions: newFpsOpts,
        fpsSelected: newFps,
        compressionOptions: newCompressionOptions,
        ...(compressionUnavailable ? { compression: 'H264', compressionReplaced: false } : {})
      });

      // Auto-set compression if H264 native
      if (defaultCap && defaultCap.format === "video/x-h264") {
        this.setState({ compression: 'H264' });
      }
    }
  }

  handleVideoResChange = (event) => {
    const value = event.target.value;
    const cap = this.state.videoCaps.find(c => c.value === value);

    if (cap) {
      const newFpsOpts = cap.fps || [];
      const newFpsMax = cap.fpsmax || 0;

      // Keep the currently-selected FPS if it's still valid for the new
      // resolution's range/options, instead of always resetting it - e.g.
      // switching between two resolutions that both support up to 30fps
      // shouldn't discard a deliberately-chosen lower FPS.
      const currentFps = this.state.fpsSelected;
      const currentFpsIsValid = currentFps != null && (
        (newFpsMax > 0 && currentFps >= 1 && currentFps <= newFpsMax) ||
        (newFpsMax === 0 && newFpsOpts.some(f => String(f.value) === String(currentFps)))
      );
      const newFps = currentFpsIsValid ? currentFps : (newFpsMax > 0 ? newFpsMax : (newFpsOpts.length > 0 ? newFpsOpts[0].value : 30));

      this.setState({
        vidCapSelected: value,
        FPSMax: newFpsMax,
        fpsOptions: newFpsOpts,
        fpsSelected: newFps
      });

    if (cap.format === "video/x-h264") {
        this.setState({ compression: 'H264' });
      }
    }
  }

  isH264CapsSelected() {
    const selectedCap = this.state.videoCaps.find(c => c.value === this.state.vidCapSelected);
    return selectedCap && selectedCap.format === "video/x-h264";
  }

  handleStillDeviceChange = (event) => {
    const id = event.target.value;
    const device = this.state.stillDevices.find(d => d.id === id);

    if (device) {
      const newCaps = device.caps || [];
      this.setState({
        stillDeviceSelected: id,
        stillCaps: newCaps,
        stillCapSelected: newCaps.length > 0 ? this.getStillCapValue(newCaps[0]) : ''
      });
    }
  }

  handleStillCapChange = (event) => {
    this.setState({ stillCapSelected: event.target.value });
  }

  handleRotChange = (event) => {
    //rotation box new selected value
    this.setState({ rotSelected: parseInt(event.target.value) });
  }

  handleBitrateChange = (event) => {
    //bitrate spinner new value
    this.setState({ bitrate: event.target.value });
  }

  isMulticastUpdateIP(ip) {
    // Split the IP address into its four octets
    const octets = ip.split('.').map(Number);
    let udpmult = " ";

    // Check if the IP address has 4 octets and all are within the valid range
    if (octets.length !== 4 || octets.some(octet => isNaN(octet) || octet < 0 || octet > 255)) {
      udpmult = "multicast-group=" + ip + " ";
    }

    // Check if the first octet is within the multicast range (224-239)
    if (octets[0] >= 224 && octets[0] <= 239) {
      udpmult = "multicast-group=" + ip + " ";
    }

    this.setState({multicastString: udpmult});
  }

  handleUDPIPChange = (event) => {
    //IP address new value
    this.isMulticastUpdateIP(event.target.value);
    this.setState({ useUDPIP: event.target.value });
  }

  handleUDPPortChange = (event) => {
    //port spinner new value
    this.setState({ useUDPPort: event.target.value });
  }

  handleFPSChange = (event) => {
    //bitrate spinner new value
    this.setState({ fpsSelected: event.target.value });
  }

  handleFPSChangeSelect = (event) => {
    //fps dropdown new selected value
    this.setState({ fpsSelected: event.target.value });
  }

  handleTimestampChange = () => {
    //use timestamp new value
    this.setState({ timestamp: !this.state.timestamp });
  }

  handleUseCameraHeartbeatChange = () => {
    // Toggle camera heartbeat events
    this.setState({ enableCameraHeartbeat: !this.state.enableCameraHeartbeat });
  }

  handleMavStreamChange = (event) => {
    //new value for selected stream IP
    this.setState({ mavStreamSelected: event.target.value });
  }

  handleMediaDestinationChange = (event, mode) => {
    // Update media destination paths for photos and videos. Streaming's
    // local-recording destination shares the same field/cache slot as Video
    // Recording's (see the mode-selection cache in handleCameraModeChange).
    if (mode === 'video' || mode === 'streaming') {
      this.setState({ videoMediaDestination: event.target.value });
    } else {
      this.setState({ stillMediaDestination: event.target.value });
    }
  }

  handleRecordLocallyChange = () => {
    this.setState({ recordLocally: !this.state.recordLocally });
  }

  handleCaptureStill = () => {
    if (!this.state.active || this.state.cameraMode !== 'photo') {
      this.setState({ error: "Camera must be active in Photo Mode." });
      return;
    }
    this.setState({ waiting: true, error: null });
    fetch('/api/capturestillphoto', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.state.token}` }
    })
      .then(res => { if (!res.ok) throw new Error("Capture failed"); })
      .catch(err => this.setState({ error: err.message }))
      .finally(() => this.setState({ waiting: false }));
  }

  handleToggleVideoRecording = () => {
    if (!this.state.active || this.state.cameraMode !== 'video') {
      this.setState({ error: "Camera must be active in Video Mode." });
      return;
    }
    this.setState({ waiting: true, error: null });

    fetch('/api/togglevideorecording', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.state.token}` }
    })
      .then(res => { if (!res.ok) throw new Error("Toggle recording failed"); })
      .then(() => {
        // Toggle the recording state
        this.setState(prevState => {
          const starting = !prevState.videoIsRecording;
          let newNotification = prevState.notification;
          if (starting) {
            // Display an interim notification until the filename is available
            newNotification = 'Starting video recording...';
          } else if (prevState.currentVideoFile){
            // Change the notification to display the filename after recording was stopped
              newNotification = `Recorded video to ${prevState.currentVideoFile}`;            
          } else {
              newNotification = 'Video recording stopped';
          }
        return {
          videoIsRecording: starting,
          currentVideoFile: starting ? '' : prevState.currentVideoFile,
          notification: newNotification
        };
        });
      })
      .catch(err => this.setState({ error: err.message }))
      .finally(() => this.setState({ waiting: false }));
  }

  handleStartCamera = () => {
    const {
      cameraMode, vidDeviceSelected, vidCapSelected, videoCaps, videoDevices,
      stillDeviceSelected, stillCapSelected, stillCaps, stillDevices
    } = this.state;

    this.setState({ waiting: true, error: null });

    let body = {
      cameraMode: cameraMode,
      useCameraHeartbeat: this.state.enableCameraHeartbeat
    };

    try {
      if (cameraMode === 'streaming') {
        // Streaming mode: use videoDevices
        // 1. Find the device
        const device = videoDevices.find(d => d.value === vidDeviceSelected);

        // SAFETY CHECK: If device isn't found
        if (!device) {
          throw new Error("Video device not found. Please select a device from the list.");
        }

        // 2. Find the resolution (capability)
        const capsObj = device.caps.find(c => c.value === vidCapSelected);

        // SAFETY CHECK: If resolution isn't found
        if (!capsObj) {
          throw new Error("Selected resolution is not valid for this device. Please select a Resolution.");
        }

        const model = this.getStreamingModel();
        const streamSize = model.passthrough || model.streamSizeValue === 'camera' ? null : parseSize(model.streamSizeValue);
        const visSize = parseSize(model.visSizeValue);

        body = {
          ...body,
          videoDevice: vidDeviceSelected,
          height: capsObj.height,
          width: capsObj.width,
          format: capsObj.format,
          rotation: model.rotation,
          fps: model.isIP ? parseInt(this.state.fpsSelected) : model.camFps, // Make sure FPS is an integer
          bitrate: parseInt(this.state.bitrate), // Make sure bitrate is an integer
          transport: this.state.transportSelected,
          streamWidth: streamSize ? streamSize[0] : null,
          streamHeight: streamSize ? streamSize[1] : null,
          streamFps: model.passthrough || model.streamRate === model.camFps ? null : model.streamRate,
          visionEnabled: this.state.visEnabled,
          visionWidth: visSize ? visSize[0] : undefined,
          visionHeight: visSize ? visSize[1] : undefined,
          visionFps: model.visRate,
          visionFormat: this.state.visFormat,
          useUDPIP: this.state.useUDPIP,
          useUDPPort: this.state.useUDPPort,
          useTimestamp: this.state.timestamp,
          mavStreamSelected: this.state.mavStreamSelected,
          compression: this.state.compression,
          customRTSPSource: this.state.customRTSPSource,
          recordLocally: this.state.recordLocally,
          mediaDestination: this.state.videoMediaDestination
        };

      } else if (cameraMode === 'video') {
        // Video recording mode now uses videoDevices instead of stillDevices
        const device = videoDevices.find(d => d.value === vidDeviceSelected);
        if (!device) throw new Error("Video device not found. Please select a device from the list.");

        const capObj = device.caps.find(c => c.value === vidCapSelected);
        if (!capObj) throw new Error("Selected resolution is not valid for this device.");

        body = {
          ...body,
          videoDevice: vidDeviceSelected,
          height: capObj.height,
          width: capObj.width,
          format: capObj.format,
          rotation: this.state.rotSelected,
          fps: parseInt(this.state.fpsSelected),
          bitrate: parseInt(this.state.bitrate),
          mediaDestination: this.state.videoMediaDestination
        };

      } else if (cameraMode === 'photo') {

        const device = stillDevices.find(d => d.id === stillDeviceSelected);
        if (!device) throw new Error("Photo device not found.");

        const capObj = stillCaps.find(c => this.getStillCapValue(c) === stillCapSelected);
        if (!capObj) throw new Error("Photo resolution not valid.");

        body = {
          ...body,
          stillDevice: stillDeviceSelected,
          stillWidth: capObj.width,
          stillHeight: capObj.height,
          stillFormat: capObj.format,
          mediaDestination: this.state.stillMediaDestination
        };
      }

      console.log("Starting camera with:", body);

      fetch('/api/camera/start', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify(body)
      })
        .then(res => res.json().then(data => ({ ok: res.ok, data })))
        .then(({ ok, data }) => {
          if (!ok) throw new Error(data.error || "Failed to start camera");
          this.setState({
            active: data.active,
            streamAddresses: data.addresses || [],
            videoIsRecording: false
          });

          // Re-fetch devices to update status if necessary
          return fetch('/api/videodevices', { headers: { Authorization: `Bearer ${this.state.token}` } });
        })
        .then(res => res.json())
        .then(data => {
          // Update network interfaces if they changed
          if (data.networkInterfaces) this.setState({ ifaces: data.networkInterfaces });
        })
        .catch(err => {
          console.error("Start error:", err);
          this.setState({ error: err.message });
        })
        .finally(() => this.setState({ waiting: false }));

    } catch (err) {
      this.setState({ error: err.message, waiting: false });
    }
  }

  handleStopCamera = () => {
    this.setState({ waiting: true, error: null });

    // Before stopping the camera, check if it's chandleStopCameraurrently recording
    const wasRecording = this.state.videoIsRecording;
    const lastFile = this.state.currentVideoFile;


    fetch('/api/camera/stop', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.state.token}` }
    })
      .then(res => res.json())
      .then(data => {
        this.setState({
          active: data.active,
          streamAddresses: [],
          videoIsRecording: false,
          // If the camera was recording, update the notification
          notification: (wasRecording && lastFile)
            ? `Recorded video to ${lastFile}`
            : this.state.notification
        });
      })
      .catch(err => this.setState({ error: err.message }))
      .finally(() => this.setState({ waiting: false }));
  }

  // Options and effective values of the Streaming mode sections for the selected camera mode
  getStreamingModel() {
    const { videoCaps, vidCapSelected, rotSelected, fpsSelected, streamSize, streamFps, visSize, visFps, visFormat } = this.state;
    const isIP = this.isrtspSourceSelected();
    const cap = isIP ? null : (videoCaps.find(c => c.value === vidCapSelected) || videoCaps[0] || null);
    const encoded = isEncodedCap(cap);
    const rotation = isIP ? 0 : rotSelected;
    const camRates = cap ? cameraRates(cap) : [];
    const camFps = isIP ? 30 : fitRate(camRates.length > 0 ? camRates : [Number(fpsSelected) || 30], fpsSelected);
    const rateOptions = divisorsOf(camFps);
    const streamOptions = cap && !encoded ? resolutionOptions(cap, rotation) : [];
    const visOptions = resolutionOptions(cap, rotation, { evenOnly: visFormat === 'NV12' });
    return {
      isIP,
      cap,
      encoded,
      passthrough: isIP || encoded,
      rotation,
      camRates: camRates.length > 0 ? camRates : [camFps],
      camFps,
      rateOptions,
      cameraSize: cap ? rotatedSize([cap.width, cap.height], rotation) : null,
      streamOptions,
      streamSizeValue: streamOptions.slice(1).some(s => sizeKey(s) === streamSize) ? streamSize : 'camera',
      streamRate: streamFps == null ? camFps : fitRate(rateOptions, streamFps),
      visOptions,
      visSizeValue: fitSize(visOptions, visSize),
      visRate: fitRate(rateOptions, visFps)
    };
  }

  isrtspSourceSelected() {
    return this.state.vidDeviceSelected && (this.state.vidDeviceSelected === "rtspsourceh264" || this.state.vidDeviceSelected === "rtspsourceh265");
  }

  doGstreamerRTPString() {
    //generate gstreamer RTP string for UDP streaming
    let gststring = "gst-launch-1.0 udpsrc " + this.state.multicastString + "port=" + this.state.useUDPPort + " buffer-size=90000 ! application/x-rtp ! rtpjitterbuffer ! ";
    if (!this.isrtspSourceSelected()) {
      if (this.state.compression === "H264") {
        gststring += "rtph264depay ! h264parse ! avdec_h264 ! videoconvert ! autovideosink sync=false";
      }
      else {
        gststring += "rtph265depay ! h265parse ! avdec_h265 ! videoconvert ! autovideosink sync=false";
      }
    }
    else {
      if (this.state.vidDeviceSelected === "rtspsourceh264") {
        gststring += "rtph264depay ! h264parse ! avdec_h264 ! videoconvert ! autovideosink sync=false";
      }
      else {
        gststring += "rtph265depay ! h265parse ! avdec_h265 ! videoconvert ! autovideosink sync=false";
      }
    }
    return gststring;
  }

  doMissionPlannerRTPString() {
    //generate mission planner RTP string for UDP streaming
    let mpstring = "udpsrc " + this.state.multicastString + "port=" + this.state.useUDPPort + " buffer-size=90000 ! application/x-rtp ! rtpjitterbuffer ! ";
    if (!this.isrtspSourceSelected()) {
      if (this.state.compression === "H264") {
        mpstring += "rtph264depay ! h264parse ! avdec_h264 ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink sync=false";
      }
      else {
        mpstring += "rtph265depay ! h265parse ! avdec_h265 ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink sync=false";
      }
    }
    else {
      if (this.state.vidDeviceSelected === "rtspsourceh264") {
        mpstring += "rtph264depay ! h264parse ! avdec_h264 ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink sync=false";
      }
      else {
        mpstring += "rtph265depay ! h265parse ! avdec_h265 ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink sync=false";
      }
    }
    return mpstring;
  }

  doQGCformatselection() {
    //generate QGC format selection string
    let qgcstring = "Video Source: UDP ";
    if (!this.isrtspSourceSelected()) {
      if (this.state.compression === "H264") {
        qgcstring += "h.264 Video Stream";
      }
      else {
        qgcstring += "h.265 Video Stream";
      }
    } else {
      if (this.state.vidDeviceSelected === "rtspsourceh264") {
        qgcstring += "h.264 Video Stream";
      }
      else {
        qgcstring += "h.265 Video Stream";
      }
    }
    return qgcstring;
  }

  renderTitle() {
    return "Photo and Video";
  }

  renderCameraSection(model) {
    const { active, videoCaps, vidCapSelected, videoDevices, cameraMode } = this.state;
    return (
      <Accordion.Item eventKey="cam">
        <Accordion.Header>Camera</Accordion.Header>
        <Accordion.Body>
          <Row label="Video Device">
            <Form.Select disabled={active} onChange={this.handleVideoDeviceChange} value={this.state.vidDeviceSelected}>
              {videoDevices
                .filter(d => !(cameraMode === 'video' && d.value.startsWith('rtspsource')))
                .map((d, idx) => <option key={idx} value={d.value}>{d.label}</option>)}
            </Form.Select>
          </Row>
          {model.isIP ? (
            <Row label="RTSP Source URL">
              <Form.Control type="text" disabled={active} value={this.state.customRTSPSource} onChange={(e) => this.setState({ customRTSPSource: e.target.value })} />
            </Row>
          ) : (
            <>
              <Row label="Camera Mode">
                <Form.Select disabled={active} onChange={this.handleVideoResChange} value={model.cap ? model.cap.value : vidCapSelected}>
                  {videoCaps.map((c, idx) => <option key={idx} value={c.value}>{capLabel(c)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Framerate">
                <Form.Select disabled={active} value={model.camFps} onChange={(e) => this.setState({ fpsSelected: Number(e.target.value) })}>
                  {model.camRates.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Rotation">
                <Form.Select disabled={active || model.encoded} onChange={this.handleRotChange} value={this.state.rotSelected}>
                  {this.state.rotations.map((r, i) => <option key={i} value={r.value}>{r.label}</option>)}
                </Form.Select>
              </Row>
            </>
          )}
        </Accordion.Body>
      </Accordion.Item>
    );
  }

  renderStreamSection(model) {
    const { active, transportSelected } = this.state;
    const codec = this.state.vidDeviceSelected === 'rtspsourceh265' ? 'H.265' : 'H.264';
    return (
      <Accordion.Item eventKey="stream">
        <Accordion.Header>Stream, Recording and Photos</Accordion.Header>
        <Accordion.Body>
          <Row label="Streaming Mode">
            <Form.Select disabled={active} value={transportSelected} onChange={(e) => this.setState({ transportSelected: e.target.value })}>
              {this.state.transportOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </Form.Select>
          </Row>
          {model.passthrough ? (
            <Row label="Compression">
              <Form.Select disabled value="src"><option value="src">{codec} (source, not re-encoded)</option></Form.Select>
            </Row>
          ) : (
            <>
              <Row label="Stream Resolution">
                <Form.Select disabled={active} value={model.streamSizeValue} onChange={(e) => this.setState({ streamSize: e.target.value })}>
                  <option value="camera">Same as camera ({model.cameraSize ? sizeKey(model.cameraSize) : ''})</option>
                  {model.streamOptions.slice(1).map((s) => <option key={sizeKey(s)} value={sizeKey(s)}>{sizeKey(s)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Stream Framerate">
                <Form.Select disabled={active} value={model.streamRate} onChange={(e) => this.setState({ streamFps: Number(e.target.value) })}>
                  {model.rateOptions.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Compression">
                <Form.Select disabled={active} value={this.state.compression} onChange={(e) => this.setState({ compression: e.target.value, compressionReplaced: false })}>
                  {this.state.compressionOptions.map((o) => <option key={o.value} value={o.value} disabled={!!o.disabled}>{o.label}</option>)}
                </Form.Select>
              </Row>
              <Row label="Max Bitrate">
                <Form.Control disabled={active} type="number" min="50" max="50000" step="100" onChange={this.handleBitrateChange} value={this.state.bitrate} style={{ width: '100px', display: 'inline-block' }} /> kbps
              </Row>
              <Row label="Timestamp">
                <Form.Check type="checkbox" disabled={active} onChange={this.handleTimestampChange} checked={this.state.timestamp} />
              </Row>
            </>
          )}
          {transportSelected === 'RTP' && (
            <>
              <Row label="Destination IP">
                <IPAddressInput name="ipaddress" value={this.state.useUDPIP} onChange={this.handleUDPIPChange} disabled={active} />
              </Row>
              <Row label="Destination Port">
                <Form.Control type="number" disabled={active} value={this.state.useUDPPort} onChange={this.handleUDPPortChange} />
              </Row>
            </>
          )}
          <p>Media destination folder (an optional relative sub-folder inside: <i>{this.state.mediaRoot}/</i>)</p>
          <Row label="Media Destination">
            <Form.Control disabled={active} type="text" value={this.state.videoMediaDestination} placeholder="e.g., flight_01" onChange={(e) => this.handleMediaDestinationChange(e, 'streaming')} />
          </Row>
          <Row label="Record on Start">
            <Form.Check type="checkbox" disabled={active} onChange={this.handleRecordLocallyChange} checked={this.state.recordLocally} />
          </Row>
        </Accordion.Body>
      </Accordion.Item>
    );
  }

  renderVisionSection(model) {
    const { active, visEnabled } = this.state;
    const status = this.state.visionStatus || {};
    const running = active && !!status.active;
    return (
      <Accordion.Item eventKey="vis">
        <Accordion.Header>Onboard Vision Output</Accordion.Header>
        <Accordion.Body>
          <Row label="Enabled">
            <Form.Check type="checkbox" disabled={active} checked={visEnabled} onChange={(e) => this.setState({ visEnabled: e.target.checked })} />
          </Row>
          {visEnabled && (
            <>
              <Row label="Resolution">
                <Form.Select disabled={active} value={model.visSizeValue} onChange={(e) => this.setState({ visSize: e.target.value })}>
                  {model.visOptions.map((s) => <option key={sizeKey(s)} value={sizeKey(s)}>{sizeKey(s)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Framerate">
                <Form.Select disabled={active} value={model.visRate} onChange={(e) => this.setState({ visFps: Number(e.target.value) })}>
                  {model.rateOptions.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Pixel Format">
                <Form.Select disabled={active} value={this.state.visFormat} onChange={(e) => this.setState({ visFormat: e.target.value })}>
                  <option value="NV12">NV12</option>
                  <option value="GRAY8">GRAY8</option>
                  <option value="BGR">BGR</option>
                </Form.Select>
              </Row>
              <Table size="sm" bordered style={{ marginTop: '10px' }}>
                <tbody>
                  <tr><td>Status</td><td>{!active ? 'Off' : (status.error ? 'Error' : (status.active ? 'Active' : 'Idle'))}</td></tr>
                  <tr><td>Readers</td><td>{active ? (status.readers ?? 0) : 0}</td></tr>
                  <tr><td>Framerate</td><td>{running ? `${Number(status.fps || 0).toFixed(1)} fps` : '-'}</td></tr>
                  {model.isIP && <tr><td>Decoder</td><td>{active && status.decoder ? status.decoder : '-'}</td></tr>}
                  {active && status.error && <tr><td>Error</td><td>{status.error}</td></tr>}
                  {active && status.note && <tr><td>Note</td><td>{status.note}</td></tr>}
                  <tr><td>Path</td><td><code>/dev/shm/rpanion-vision</code></td></tr>
                </tbody>
              </Table>
            </>
          )}
        </Accordion.Body>
      </Accordion.Item>
    );
  }

  renderMavlinkSection() {
    const { active } = this.state;
    return (
      <Accordion.Item eventKey="mav">
        <Accordion.Header>MAVLink Video Streaming Service</Accordion.Header>
        <Accordion.Body>
          <Row label="Enable camera heartbeats" labelCols={5}>
            <Form.Check type="checkbox" disabled={active} checked={this.state.enableCameraHeartbeat} onChange={this.handleUseCameraHeartbeatChange} />
          </Row>
          {/* Show Source IP only if Heartbeat Enabled AND Streaming Mode AND RTSP (Server) mode */}
          {(this.state.enableCameraHeartbeat && this.state.cameraMode === 'streaming' && this.state.transportSelected === 'RTSP') && (
            <Row label="Video source IP Address" labelCols={5}>
              <Form.Select disabled={active} onChange={this.handleMavStreamChange} value={this.state.mavStreamSelected}>
                {this.state.ifaces.map((ip, i) => <option key={i} value={ip}>{ip}</option>)}
              </Form.Select>
            </Row>
          )}
        </Accordion.Body>
      </Accordion.Item>
    );
  }

  // Video Recording and Photo modes, unchanged apart from the shared sections
  renderLegacySections() {
    const { active, cameraMode } = this.state;
    const isVideo = cameraMode === 'video';
    return (
      <>
        <p>Media destination folder (an optional relative sub-folder inside: <i>{this.state.mediaRoot}/</i>)</p>
        <Accordion defaultActiveKey={['config']} alwaysOpen>
          <Accordion.Item eventKey="config">
            <Accordion.Header>Configuration</Accordion.Header>
            <Accordion.Body>
              {isVideo && (
                <>
                  <Row label="Video Device">
                    <Form.Select disabled={active} onChange={this.handleVideoDeviceChange} value={this.state.vidDeviceSelected}>
                      {this.state.videoDevices
                        .filter(d => !d.value.startsWith('rtspsource'))
                        .map((d, idx) => <option key={idx} value={d.value}>{d.label}</option>)}
                    </Form.Select>
                  </Row>
                  <Row label="Resolution">
                    <Form.Select disabled={active} onChange={this.handleVideoResChange} value={this.state.vidCapSelected}>
                      {this.state.videoCaps.map((c, idx) => <option key={idx} value={c.value}>{c.width}x{c.height} ({c.format})</option>)}
                    </Form.Select>
                  </Row>
                  <Row label="Rotation">
                    <Form.Select disabled={active || this.isH264CapsSelected()} onChange={this.handleRotChange} value={this.state.rotSelected}>
                      {this.state.rotations.map((r, i) => <option key={i} value={r.value}>{r.label}</option>)}
                    </Form.Select>
                  </Row>
                  <Row label="Max Bitrate">
                    <Form.Control disabled={active || this.isH264CapsSelected()} type="number" min="50" max="50000" step="100" onChange={this.handleBitrateChange} value={this.state.bitrate} style={{ width: '100px', display: 'inline-block' }} /> kbps
                  </Row>
                  <Row label="Framerate">
                    {this.state.FPSMax === 0 ? (
                      <Form.Select disabled={active} value={this.state.fpsSelected} onChange={this.handleFPSChange}>
                        {this.state.fpsOptions.map((f, i) => <option key={i} value={f.value}>{f.label}</option>)}
                      </Form.Select>
                    ) : (
                      <>
                        <Form.Control disabled={active} type="number" min="1" max={this.state.FPSMax} onChange={this.handleFPSChange} value={this.state.fpsSelected} style={{ width: '80px', display: 'inline-block' }} />
                        <span> fps (max: {this.state.FPSMax})</span>
                      </>
                    )}
                  </Row>
                  <Row label="Media Destination">
                    <Form.Control disabled={active} type="text" onChange={(e) => this.handleMediaDestinationChange(e, 'video')} value={this.state.videoMediaDestination} placeholder="e.g., flight_01" />
                  </Row>
                </>
              )}
              {cameraMode === 'photo' && (
                <>
                  <Row label="Photo Device">
                    <Form.Select disabled={active} onChange={this.handleStillDeviceChange} value={this.state.stillDeviceSelected}>
                      {this.state.stillDevices.map((d, i) => <option key={i} value={d.id}>{d.type}: {d.card_name}</option>)}
                    </Form.Select>
                  </Row>
                  <Row label="Resolution">
                    <Form.Select disabled={active} onChange={this.handleStillCapChange} value={this.state.stillCapSelected}>
                      {this.state.stillCaps.map((c, i) => <option key={i} value={this.getStillCapValue(c)}>{c.width}x{c.height} ({c.format})</option>)}
                    </Form.Select>
                  </Row>
                  <Row label="Media Destination">
                    <Form.Control disabled={active} type="text" onChange={(e) => this.handleMediaDestinationChange(e, 'photo')} value={this.state.stillMediaDestination} placeholder="e.g., flight_01" />
                  </Row>
                </>
              )}
            </Accordion.Body>
          </Accordion.Item>
          {this.renderMavlinkSection()}
        </Accordion>
      </>
    );
  }

  renderStreamingStatus(model) {
    const { active, transportSelected, pipelineStatus, visEnabled, visionStatus } = this.state;
    const pipeline = pipelineStatus || {};
    const vision = visionStatus || {};
    const restarting = !!pipeline.restarting;
    const clients = pipeline.clients ?? 0;
    const effStream = model.streamSizeValue === 'camera' ? (model.cameraSize ? sizeKey(model.cameraSize) : 'source') : model.streamSizeValue;
    const streamDesc = transportSelected === 'off' ? 'Stream off'
      : transportSelected === 'RTSP'
        ? `Stream: RTSP, ${clients} ${clients === 1 ? 'client' : 'clients'}, ${model.passthrough ? 'source passthrough' : `${effStream} @ ${model.streamRate} fps, ${this.state.compression === 'H265' ? 'H.265' : 'H.264'}`}`
        : `Stream: RTP to ${this.state.useUDPIP}:${this.state.useUDPPort}`;
    // Before the first STREAM line the producer has not reported recording
    const recording = pipeline.recording ?? this.state.recordLocally;
    const delaySeconds = Math.ceil((pipeline.restartInMs || 0) / 1000);

    return (
      <>
        <h3>Status</h3>
        {!active && <p>Camera is inactive</p>}
        {!active && pipeline.abandoned && (
          <Alert variant="danger">
            Camera stopped after the pipeline could not be restarted.
            {pipeline.lastError ? ` Last error: ${pipeline.lastError}` : ''}
          </Alert>
        )}
        {active && restarting && (
          <Alert variant="danger">
            Pipeline restarting (attempt {pipeline.restarts}{delaySeconds > 0 ? `, next in ${delaySeconds} s` : ''}).
            {pipeline.lastError ? ` Last error: ${pipeline.lastError}` : ''}
          </Alert>
        )}
        {active && !restarting && this.state.compressionReplaced && (
          <Alert variant="warning">Saved compression H.265 has no encoder on this device. Streaming with H.264.</Alert>
        )}
        {active && !restarting && (
          <ul>
            <li>{streamDesc}{transportSelected !== 'off' && pipeline.fallback ? ' (software encoder fallback)' : ''}</li>
            <li>{recording ? 'Recording' : 'Not recording'}</li>
            {pipeline.restarts > 0 && pipeline.lastError && (
              <li>Restarted {pipeline.restarts} {pipeline.restarts === 1 ? 'time' : 'times'}, last error: {pipeline.lastError}</li>
            )}
            <li>Onboard vision output: {visEnabled ? (vision.error ? 'error' : `${vision.active ? 'active' : 'idle'}, ${vision.readers ?? 0} ${vision.readers === 1 ? 'reader' : 'readers'}`) : 'off'}</li>
          </ul>
        )}
      </>
    );
  }

  renderContent() {
    const { active, cameraMode, waiting } = this.state;
    const isStreaming = cameraMode === 'streaming';
    const isVideo = cameraMode === 'video';
    const isPhoto = cameraMode === 'photo';
    const model = this.getStreamingModel();

    return (
      <Form style={{ width: 600 }}>
        <p>Locally saved photos and videos can be viewed or deleted from the <Link to="/flightlogs">Flight Logs and Media</Link> page.</p>
        <p>Use CAMn_TYPE=6 (MAVLinkCamV2) with Photo or Video Recording mode to allow ArduPilot to
          trigger the camera.
        </p>

        {/* Camera Mode Selection */}
        <div className="form-group row" style={{ marginBottom: '15px' }}>
          <label className="col-sm-4 col-form-label">Camera Mode</label>
          <div className="col-sm-8">
            <Form.Check
              inline
              type="radio"
              label="Streaming"
              name="cameramode"
              value="streaming"
              disabled={active}
              onChange={this.handleCameraModeChange}
              checked={isStreaming}
            />
            <Form.Check
              inline
              type="radio"
              label="Photo"
              name="cameramode"
              value="photo"
              disabled={active || !this.state.photoVideoAvailable}
              onChange={this.handleCameraModeChange}
              checked={isPhoto}
            />
            <Form.Check
              inline
              type="radio"
              label="Video Recording"
              name="cameramode"
              value="video"
              disabled={active || !this.state.photoVideoAvailable}
              onChange={this.handleCameraModeChange}
              checked={isVideo}
            />
          </div>
        </div>

        {!this.state.photoVideoAvailable && this.state.showOpenCVWarning && (
          <div className="alert alert-warning" role="alert" style={{ marginBottom: '15px' }}>
            <strong>Photo and Video modes unavailable:</strong> OpenCV is not installed on this system. Only Streaming mode is available.
            <Button variant="link" onClick={() => this.setState({ showOpenCVWarning: false })} style={{ marginLeft: '8px', padding: 0 }}>Dismiss</Button>
          </div>
        )}

        {isStreaming ? (
          <Accordion defaultActiveKey={['cam', 'stream', 'vis']} alwaysOpen>
            {this.renderCameraSection(model)}
            {this.renderStreamSection(model)}
            {this.renderVisionSection(model)}
            {this.renderMavlinkSection()}
          </Accordion>
        ) : this.renderLegacySections()}

        {/* --- Control Buttons --- */}
        <div style={{ marginTop: '15px', display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: '600px', textAlign: 'center' }}>

            {/* Take Photo Button */}
            {active && isPhoto && (
              <Button onClick={this.handleCaptureStill} variant="secondary" disabled={waiting} style={{ marginRight: '10px', marginBottom: '10px' }}>
                Take Photo
              </Button>
            )}

            {/* Toggle Recording Button */}
            {active && isVideo && (
              <Button onClick={this.handleToggleVideoRecording} variant="secondary" disabled={waiting} style={{ marginRight: '10px', marginBottom: '10px' }}>
                {this.state.videoIsRecording ? 'Stop Recording' : 'Start Recording'}
              </Button>
            )}

            {/* Main Start/Stop Button */}
            <Button onClick={active ? this.handleStopCamera : this.handleStartCamera} disabled={waiting} className="btn btn-primary" style={{ marginBottom: '10px' }}>
              {waiting ? 'Processing...' : (isStreaming
                ? (active ? 'Stop Camera' : 'Start Camera')
                : (active
                  ? `Stop ${isPhoto ? 'Photo Mode' : 'Video Mode'}`
                  : `Start ${isPhoto ? 'Photo Mode' : 'Video Mode'}`
                )
              )}
            </Button>
            {/* Photo/video taken notification text box */}
            {this.state.notification && (
              <div
                className={`alert ${this.state.videoIsRecording ? 'alert-warning' : 'alert-info'}`}
                role="alert"
                style={{ marginBottom: '0px' }}
              >
                {this.state.notification}
                <Button variant="link" onClick={() => this.setState({ notification: '' })} style={{ marginLeft: '8px', padding: 0 }}>Dismiss</Button>
              </div>
            )}
          </div>
          <br />
        </div>

        {isStreaming && this.renderStreamingStatus(model)}

        {/* --- Connection Strings (Streaming Only) --- */}
        {active && isStreaming && !(this.state.pipelineStatus && this.state.pipelineStatus.restarting) && (
          <>
            <br />
            <h3>Connection strings for video stream</h3>

            {/* RTSP Strings */}
            {this.state.transportSelected === 'RTSP' && (
              <Accordion defaultActiveKey="0">
                <Accordion.Item eventKey="0">
                  <Accordion.Header>+ RTSP Streaming Addresses</Accordion.Header>
                  <Accordion.Body>
                    {this.state.streamAddresses.map((item, index) => <p key={index} style={{ fontFamily: "monospace" }}>{item}</p>)}
                  </Accordion.Body>
                </Accordion.Item>
                <Accordion.Item eventKey="1">
                  <Accordion.Header>+ GStreamer</Accordion.Header>
                  <Accordion.Body>
                    {this.state.streamAddresses.map((item, index) => <p key={index} style={{ fontFamily: "monospace" }}>gst-launch-1.0 rtspsrc location={item} latency=0 is-live=True ! queue ! decodebin ! autovideosink</p>)}
                  </Accordion.Body>
                </Accordion.Item>
                <Accordion.Item eventKey="2">
                  <Accordion.Header>+ Mission Planner</Accordion.Header>
                  <Accordion.Body>
                    {this.state.streamAddresses.map((item, index) => <p key={index} style={{ fontFamily: "monospace" }}>rtspsrc location={item} latency=0 is-live=True ! queue ! application/x-rtp ! {this.state.compression === "H264" ? "rtph264depay" : "rtph265depay"} ! {this.state.compression === "H264" ? "avdec_h264" : "avdec_h265"} ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink</p>)}
                  </Accordion.Body>
                </Accordion.Item>
              </Accordion>
            )}

            {/* RTP Strings */}
            {this.state.transportSelected === 'RTP' && (
              <Accordion defaultActiveKey="0">
                <Accordion.Item eventKey="0">
                  <Accordion.Header>+ QGroundControl</Accordion.Header>
                  <Accordion.Body>
                    <p style={{ fontFamily: "monospace" }}>{this.doQGCformatselection()}</p>
                    <p style={{ fontFamily: "monospace" }}>Port: {this.state.useUDPPort}</p>
                  </Accordion.Body>
                </Accordion.Item>
                <Accordion.Item eventKey="1">
                  <Accordion.Header>+ GStreamer</Accordion.Header>
                  <Accordion.Body>
                    <p style={{ fontFamily: "monospace" }}>{this.doGstreamerRTPString()}</p>
                  </Accordion.Body>
                </Accordion.Item>
                <Accordion.Item eventKey="2">
                  <Accordion.Header>+ Mission Planner</Accordion.Header>
                  <Accordion.Body>
                    <p style={{ fontFamily: "monospace" }}>{this.doMissionPlannerRTPString()}</p>
                  </Accordion.Body>
                </Accordion.Item>
              </Accordion>
            )}
          </>
        )}
      </Form>
    );
  }
}


export default VideoPage;
