import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';
import InputGroup from 'react-bootstrap/InputGroup';
import Alert from 'react-bootstrap/Alert';
import React from 'react'
import IPAddressInput from './components/IPAddressInput.jsx';
import {
  sizeKey, parseSize, rotatedSize, resolutionOptions, fitSize, divisorsOf, fitRate, cameraRates, capLabel, isEncodedCap,
  compressionLabel, compressionOptions, defaultCap, defaultFps
} from './components/video/visionOptions.js';

import basePage from './basePage.jsx';
import Section from './components/ui/Section.jsx';
import StatusDot from './components/ui/StatusDot.jsx';
import LockedHint from './components/ui/LockedHint.jsx';
import { transportOptions } from './components/wfb/wfbModel.js';


const DEFAULT_COMPRESSION_OPTIONS = [{ value: 'H264', label: 'H.264' }, { value: 'H265', label: 'H.265' }];

const LOCKED_TEXT = 'Stop the camera first to change this';

// locked: tooltip over the control while the camera runs; inline: hint only over a checkbox
function Row({ label, children, labelCols = 4, locked = false, inline = false }) {
  return (
    <div className="form-group row mb-2">
      <label className={`col-sm-${labelCols} col-form-label`}>{label}</label>
      <div className={`col-sm-${12 - labelCols}`}>
        <LockedHint locked={locked} text={LOCKED_TEXT} className={inline ? 'locked-hint-inline' : undefined}>{children}</LockedHint>
      </div>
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
      mediaDestination: this.props.mediaDestination || '',
      recordLocally: false,

      // Global state
      active: this.props.streamingStatus || false,
      streamAddresses: [],

      // Video options
      rotations: [{ label: "0°", value: 0 }, { label: "90°", value: 90 }, { label: "180°", value: 180 }, { label: "270°", value: 270 }],
      rotSelected: 0,
      bitrate: 1000,
      transportSelected: "RTSP",
      wfbEnabled: false,
      wfbCodec: null,
      wfbVideoMaxKbps: null,
      lastTransport: "RTSP",
      copiedLabel: '',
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
  // kind: 'photo', 'recording_started' or 'recording_saved'
  handleFileSaved = (data) => {
    const fname = data && (data.filename || data.file);
    if (!fname) return;
    const kind = data.kind || (/\.jpe?g$|\.png$/i.test(fname) ? 'photo' : 'recording_saved');
    this.setState((state) => {
      const text = kind === 'photo' ? `Photo saved to ${fname}`
        : (kind === 'recording_started' ? `Recording started to ${fname}` : `Recording saved to ${fname}`);
      if (kind === 'photo') return { notification: text };
      const recording = kind === 'recording_started';
      return {
        notification: text,
        videoIsRecording: recording,
        pipelineStatus: state.pipelineStatus ? { ...state.pipelineStatus, recording } : state.pipelineStatus
      };
    });
  }

  // "Photo failed: ...", "Recording start failed: ..." and the like from the camera process
  handleCameraFailure = (data) => {
    if (data && data.message) this.setState({ error: data.message });
  }

  // The producer's STREAM status wins; before the first one the last known state is used
  isRecording() {
    const reported = this.state.pipelineStatus && this.state.pipelineStatus.recording;
    return typeof reported === 'boolean' ? reported : this.state.videoIsRecording;
  }

  handlePipelineStatus = (status) => this.setState((state) => (
    state.waiting || typeof status.active !== 'boolean'
      ? { pipelineStatus: status }
      : { pipelineStatus: status, active: status.active }
  ));

  fetchWfb = () => {
    fetch('/api/wfb', { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then((res) => { if (!res.ok) throw new Error('wfb status unavailable'); return res.json(); })
      .then((data) => {
        const wfbCodec = data.enabled === true ? (data.codec ?? null) : null;
        this.setState((s) => ({
          wfbEnabled: data.enabled === true,
          wfbCodec,
          wfbVideoMaxKbps: data.videoMaxKbps ?? null,
          ...(s.transportSelected === 'wfb' && wfbCodec ? { compression: wfbCodec, compressionReplaced: false } : {})
        }));
      })
      .catch(() => this.setState({ wfbEnabled: false, wfbCodec: null, wfbVideoMaxKbps: null }));
  };

  handleTransportChange = (event) => {
    this.setState({ transportSelected: event.target.value });
    this.fetchWfb();
  };

  componentDidMount() {
    this.socket.on('VisionBufferStatus', this.handleVisionStatus);
    this.socket.on('CameraPipelineStatus', this.handlePipelineStatus);
    this.socket.on('camera:filesaved', this.handleFileSaved);
    this.socket.on('camera:failure', this.handleCameraFailure);

    // Fetch app root path
    fetch(`/api/approot`, { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then(res => res.json())
      .then(data => {
        this.setState({
          appRoot: data.appRoot,
          mediaRoot: data.mediaRoot
        });
      })
      .catch(err => console.error('Failed to fetch app root:', err));

    this.fetchWfb();

    fetch(`/api/videodevices`, { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then((videoRes) => videoRes.json())
      .then((videoData) => {

        // --- Process Network Interfaces ---
        // Prefer a non-loopback interface as the default MAVLink video source IP,
        // since 127.0.0.1 is never reachable by a remote GCS.
        const ifaceList = (videoData.networkInterfaces || []).map(ip => ip);
        const defaultMavStreamIface = ifaceList.find(ip => ip !== '127.0.0.1') || ifaceList[0] || '127.0.0.1';

        // --- Process Video Data ---
        const vidDevs = videoData.devices || [];

        // Stream, vision and compression settings saved for the camera
        const streamSel = videoData.streamingSelection || {};
        const vision = videoData.visionSettings || {};
        const compressionOptions = videoData.compressionOptions || DEFAULT_COMPRESSION_OPTIONS;
        let compression = streamSel.compression || 'H264';
        const compressionReplaced = !!compressionOptions.find(o => o.value === compression && o.disabled);
        if (compressionReplaced) compression = 'H264';

        const activeResolved = this.resolveModeSelection(videoData.streamingSelection, vidDevs);

        this.setState({
          // Network
          ifaces: ifaceList,

          // Video State
          videoDevices: vidDevs,
          vidDeviceSelected: activeResolved.device,
          videoCaps: activeResolved.caps,
          vidCapSelected: activeResolved.cap,
          // Before the first STREAM status the producer has not reported recording; Record on Start applies
          videoIsRecording: videoData.selectedIsRecording ?? (!!videoData.active && activeResolved.recordLocally),

          // Common
          active: videoData.active || false,
          streamAddresses: videoData.streamAddresses || [],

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

          mediaDestination: activeResolved.mediaDestination,
          customRTSPSource: videoData.customRTSPSource || '',
          recordLocally: activeResolved.recordLocally
        }, () => {
          const { transportSelected, wfbCodec } = this.state;
          if (transportSelected === 'wfb' && wfbCodec) this.setState({ compression: wfbCodec, compressionReplaced: false });
        });

        if (videoData.selectedUseUDPIP) this.isMulticastUpdateIP(videoData.selectedUseUDPIP);
        this.loadDone();
      })
      .catch(err => {
        console.error("Error loading devices:", err);
        this.setState({ error: "Failed to load camera configuration." });
        this.loadDone();
      });
    }

// Disconnect the socket that listens for file save events
componentWillUnmount() {
  clearTimeout(this.copyTimer);
  if (this.socket) {
    this.socket.off('camera:filesaved', this.handleFileSaved);
    this.socket.off('camera:failure', this.handleCameraFailure);
    this.socket.off('VisionBufferStatus', this.handleVisionStatus);
    this.socket.off('CameraPipelineStatus', this.handlePipelineStatus);
  }
  if (super.componentWillUnmount) super.componentWillUnmount();
}

  // Resolve the saved selection (backend's streamingSelection) against the current
  // device list, falling back to the first device/resolution/fps if nothing was saved
  // yet or it no longer matches an available device/capability.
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
    if (!cap) cap = defaultCap(caps);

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
    const fps = savedFpsIsValid ? savedFps : defaultFps(cap, caps);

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

  // --- Video Device Handlers ---
  handleVideoDeviceChange = (event) => {
    const value = event.target.value;
    const device = this.state.videoDevices.find(d => d.value === value);

    if (device) {
      const newCaps = device.caps || [];
      const newDefaultCap = defaultCap(newCaps);

      // Recalculate FPS
      const newFpsOpts = newDefaultCap ? newDefaultCap.fps : [];
      const newFpsMax = newDefaultCap ? newDefaultCap.fpsmax : 0;
      const newFps = defaultFps(newDefaultCap, newCaps);

      // Encoder labels differ per device (e.g. v4l2h264enc for CSI, x264 for USB on a Pi 4)
      const newCompressionOptions = device.encoders ? compressionOptions(device.encoders) : this.state.compressionOptions;
      const compressionUnavailable = newCompressionOptions.some(o => o.value === this.state.compression && o.disabled);

      this.setState({
        vidDeviceSelected: value,
        videoCaps: newCaps,
        vidCapSelected: newDefaultCap ? newDefaultCap.value : '',
        FPSMax: newFpsMax,
        fpsOptions: newFpsOpts,
        fpsSelected: newFps,
        compressionOptions: newCompressionOptions,
        ...(compressionUnavailable ? { compression: 'H264', compressionReplaced: false } : {})
      });

      // Auto-set compression if H264 native
      if (newDefaultCap && newDefaultCap.format === "video/x-h264") {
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

  handleMediaDestinationChange = (event) => {
    this.setState({ mediaDestination: event.target.value });
  }

  handleRecordLocallyChange = () => {
    this.setState({ recordLocally: !this.state.recordLocally });
  }

  // POST to a camera command endpoint; the server error text is shown when it fails
  postCameraCommand(url, failureText, body = null) {
    this.setState({ waiting: true, error: null });
    return fetch(url, {
      method: 'POST',
      headers: body
        ? { 'Authorization': `Bearer ${this.state.token}`, 'Content-Type': 'application/json' }
        : { 'Authorization': `Bearer ${this.state.token}` },
      ...(body ? { body: JSON.stringify(body) } : {})
    })
      .then(async (res) => {
        if (res.ok) return;
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || failureText);
      })
      .catch(err => this.setState({ error: err.message }))
      .finally(() => this.setState({ waiting: false }));
  }

  handleCaptureStill = () => this.postCameraCommand('/api/capturestillphoto', 'Capture failed');

  handleToggleStream = () => this.postCameraCommand('/api/camera/stream', 'Stream command failed', { on: !this.isStreaming() });

  isStreaming() {
    return !(this.state.pipelineStatus && this.state.pipelineStatus.streaming === false);
  }

  handleToggleVideoRecording = () => this.postCameraCommand('/api/togglevideorecording', 'Toggle recording failed');

  handleStartCamera = () => {
    const { vidDeviceSelected, vidCapSelected, videoDevices } = this.state;

    this.setState({ waiting: true, error: null });

    try {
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

      const body = {
        useCameraHeartbeat: this.state.enableCameraHeartbeat,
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
        mediaDestination: this.state.mediaDestination
      };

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
            videoIsRecording: this.state.recordLocally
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
          notification: ''
        });
      })
      .catch(err => this.setState({ error: err.message }))
      .finally(() => this.setState({ waiting: false }));
  }

  // Options and effective values of the Camera, Stream and Onboard Vision Output sections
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
    return "Camera";
  }

  renderCameraSection(model) {
    const { active, videoCaps, vidCapSelected, videoDevices } = this.state;
    return (
      <Section title="Camera">
          <Row label="Video Device" locked={active}>
            <Form.Select disabled={active} onChange={this.handleVideoDeviceChange} value={this.state.vidDeviceSelected}>
              {videoDevices.map((d, idx) => <option key={idx} value={d.value}>{d.label}</option>)}
            </Form.Select>
            {model.isIP && this.state.transportSelected === 'wfb' && this.state.wfbCodec && (this.state.vidDeviceSelected === 'rtspsourceh265' ? 'H265' : 'H264') !== this.state.wfbCodec && (
              <div className="form-text text-warning">GS expects {this.state.wfbCodec === 'H265' ? 'H.265' : 'H.264'}</div>
            )}
          </Row>
          {model.isIP ? (
            <Row label="RTSP Source URL" locked={active}>
              <Form.Control type="text" disabled={active} value={this.state.customRTSPSource} onChange={(e) => this.setState({ customRTSPSource: e.target.value })} />
            </Row>
          ) : (
            <>
              <Row label="Camera Mode" locked={active}>
                <Form.Select disabled={active} onChange={this.handleVideoResChange} value={model.cap ? model.cap.value : vidCapSelected}>
                  {videoCaps.map((c, idx) => <option key={idx} value={c.value}>{capLabel(c)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Framerate" locked={active}>
                <Form.Select disabled={active} value={model.camFps} onChange={(e) => this.setState({ fpsSelected: Number(e.target.value) })}>
                  {model.camRates.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Rotation" locked={active}>
                <Form.Select disabled={active || model.encoded} onChange={this.handleRotChange} value={this.state.rotSelected}>
                  {this.state.rotations.map((r, i) => <option key={i} value={r.value}>{r.label}</option>)}
                </Form.Select>
              </Row>
            </>
          )}
        </Section>
    );
  }

  handleStreamEnabledChange = (e) => {
    if (e.target.checked) {
      this.setState({ transportSelected: this.state.lastTransport });
    } else {
      this.setState({ lastTransport: this.state.transportSelected, transportSelected: 'off' });
    }
  }

  copyText = (label, text) => {
    const done = () => {
      this.setState({ copiedLabel: label });
      clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => this.setState({ copiedLabel: '' }), 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => {});
      return;
    }
    // navigator.clipboard is undefined on plain http
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { if (document.execCommand('copy')) done(); } catch (err) { /* copy unavailable */ }
    document.body.removeChild(ta);
  }

  renderStreamSection(model) {
    const { active, transportSelected } = this.state;
    const codec = this.state.vidDeviceSelected === 'rtspsourceh265' ? 'H.265' : 'H.264';
    const { wfbCodec } = this.state;
    const gsCodec = wfbCodec === 'H265' ? 'H.265' : 'H.264';
    return (
      <Section title="Stream, Recording and Photos">
          <Row label="Stream" locked={active} inline>
            <Form.Check type="checkbox" disabled={active} checked={transportSelected !== 'off'} onChange={this.handleStreamEnabledChange} />
          </Row>
          {transportSelected !== 'off' && (
            <Row label="Stream Protocol" locked={active}>
              <Form.Select disabled={active} value={transportSelected} onChange={this.handleTransportChange}>
                {transportOptions(this.state.wfbEnabled, transportSelected, this.state.wfbEnabled && this.state.wfbCodec !== null && this.state.wfbVideoMaxKbps === null).map((opt) => <option key={opt.value} value={opt.value} disabled={!!opt.disabled}>{opt.label}</option>)}
              </Form.Select>
            </Row>
          )}
          {model.passthrough ? (
            <Row label="Compression">
              <Form.Select disabled value="src"><option value="src">{codec} (source, not re-encoded)</option></Form.Select>
            </Row>
          ) : (
            <>
              <Row label="Resolution" locked={active}>
                <Form.Select disabled={active} value={model.streamSizeValue} onChange={(e) => this.setState({ streamSize: e.target.value })}>
                  <option value="camera">Same as camera ({model.cameraSize ? sizeKey(model.cameraSize) : ''})</option>
                  {model.streamOptions.slice(1).map((s) => <option key={sizeKey(s)} value={sizeKey(s)}>{sizeKey(s)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Framerate" locked={active}>
                <Form.Select disabled={active} value={model.streamRate} onChange={(e) => this.setState({ streamFps: Number(e.target.value) })}>
                  {model.rateOptions.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Compression" locked={active}>
                <Form.Select disabled={active} value={this.state.compression} onChange={(e) => this.setState({ compression: e.target.value, compressionReplaced: false })}>
                  {this.state.compressionOptions.map((o) => {
                    const other = transportSelected === 'wfb' && wfbCodec && o.value !== wfbCodec;
                    return <option key={o.value} value={o.value} disabled={!!o.disabled || other}>{compressionLabel(o)}{other ? ` (GS expects ${gsCodec})` : ''}</option>;
                  })}
                </Form.Select>
              </Row>
              <Row label="Max Bitrate" locked={active}>
                <InputGroup className="input-narrow">
                  <Form.Control disabled={active} type="number" min="50" max="50000" step="100" onChange={this.handleBitrateChange} value={this.state.bitrate} />
                  <InputGroup.Text>kbps</InputGroup.Text>
                </InputGroup>
                {transportSelected === 'wfb' && this.state.wfbVideoMaxKbps !== null && (
                  <div className={'form-text' + (Number(this.state.bitrate) > this.state.wfbVideoMaxKbps ? ' text-warning' : '')}>
                    wfb-ng link max ~{this.state.wfbVideoMaxKbps} kbps
                  </div>
                )}
              </Row>
              <Row label="Timestamp" locked={active} inline>
                <Form.Check type="checkbox" disabled={active} onChange={this.handleTimestampChange} checked={this.state.timestamp} />
              </Row>
            </>
          )}
          {transportSelected === 'RTP' && (
            <>
              <Row label="Destination IP" locked={active}>
                <IPAddressInput name="ipaddress" value={this.state.useUDPIP} onChange={this.handleUDPIPChange} disabled={active} />
              </Row>
              <Row label="Destination Port" locked={active}>
                <Form.Control type="number" disabled={active} value={this.state.useUDPPort} onChange={this.handleUDPPortChange} />
              </Row>
            </>
          )}
          <Row label="Media Destination" locked={active}>
            <InputGroup>
              <InputGroup.Text>{this.state.mediaRoot}/</InputGroup.Text>
              <Form.Control disabled={active} type="text" value={this.state.mediaDestination} placeholder="e.g., flight_01" onChange={this.handleMediaDestinationChange} />
            </InputGroup>
          </Row>
          <Row label="Record on Start" locked={active} inline>
            <Form.Check type="checkbox" disabled={active} onChange={this.handleRecordLocallyChange} checked={this.state.recordLocally} />
          </Row>
          {this.renderConnectionStrings()}
        </Section>
    );
  }

  renderVisionSection(model) {
    const { active, visEnabled } = this.state;
    const status = this.state.visionStatus || {};
    const running = active && !!status.active;
    return (
      <Section title="Onboard Vision Output">
          <Row label="Enabled" locked={active} inline>
            <Form.Check type="checkbox" disabled={active} checked={visEnabled} onChange={(e) => this.setState({ visEnabled: e.target.checked })} />
          </Row>
          {visEnabled && (
            <>
              <Row label="Resolution" locked={active}>
                <Form.Select disabled={active} value={model.visSizeValue} onChange={(e) => this.setState({ visSize: e.target.value })}>
                  {model.visOptions.map((s) => <option key={sizeKey(s)} value={sizeKey(s)}>{sizeKey(s)}</option>)}
                </Form.Select>
              </Row>
              <Row label="Framerate" locked={active}>
                <Form.Select disabled={active} value={model.visRate} onChange={(e) => this.setState({ visFps: Number(e.target.value) })}>
                  {model.rateOptions.map((r) => <option key={r} value={r}>{r} fps</option>)}
                </Form.Select>
              </Row>
              <Row label="Pixel Format" locked={active}>
                <Form.Select disabled={active} value={this.state.visFormat} onChange={(e) => this.setState({ visFormat: e.target.value })}>
                  <option value="NV12">NV12</option>
                  <option value="GRAY8">GRAY8</option>
                  <option value="BGR">BGR</option>
                </Form.Select>
              </Row>
              <dl className="kv mt-3">
                <dt>Status</dt><dd>{!active ? 'Off' : (status.error ? 'Error' : (status.active ? 'Active' : 'Idle'))}</dd>
                <dt>Readers</dt><dd>{active ? (status.readers ?? 0) : 0}</dd>
                <dt>Framerate</dt><dd>{running ? `${Number(status.fps || 0).toFixed(1)} fps` : '-'}</dd>
                {model.isIP && <><dt>Decoder</dt><dd>{active && status.decoder ? status.decoder : '-'}</dd></>}
                {active && status.error && <><dt>Error</dt><dd>{status.error}</dd></>}
                {active && status.note && <><dt>Note</dt><dd>{status.note}</dd></>}
                <dt>Path</dt><dd><code>/dev/shm/rpanion-vision</code></dd>
              </dl>
            </>
          )}
        </Section>
    );
  }

  renderMavlinkSection() {
    const { active } = this.state;
    return (
      <Section title="MAVLink Video Streaming Service">
          <Row label="Enable camera heartbeats" labelCols={5} locked={active} inline>
            <Form.Check type="checkbox" disabled={active} checked={this.state.enableCameraHeartbeat} onChange={this.handleUseCameraHeartbeatChange} />
          </Row>
          {/* Show Source IP only if Heartbeat Enabled AND RTSP (Server) mode */}
          {(this.state.enableCameraHeartbeat && this.state.transportSelected === 'RTSP') && (
            <Row label="Video source IP Address" labelCols={5} locked={active}>
              <Form.Select disabled={active} onChange={this.handleMavStreamChange} value={this.state.mavStreamSelected}>
                {this.state.ifaces.map((ip, i) => <option key={i} value={ip}>{ip}</option>)}
              </Form.Select>
            </Row>
          )}
        </Section>
    );
  }

  renderStreamingStatus(model) {
    const { active, transportSelected, pipelineStatus, visEnabled, visionStatus } = this.state;
    const pipeline = pipelineStatus || {};
    const vision = visionStatus || {};
    const restarting = !!pipeline.restarting;
    const clients = pipeline.clients ?? 0;
    const effStream = model.streamSizeValue === 'camera' ? (model.cameraSize ? sizeKey(model.cameraSize) : 'source') : model.streamSizeValue;
    // streaming: false after MAVLink VIDEO_STOP_STREAMING
    const streamDesc = transportSelected === 'off' ? 'Stream off'
      : pipeline.streaming === false ? `Stream: ${transportSelected}, stopped`
      : transportSelected === 'wfb'
        ? (this.state.wfbEnabled ? 'Stream: wfb-ng' : 'Stream: wfb-ng disabled')
      : transportSelected === 'RTSP'
        ? `Stream: RTSP, ${clients} ${clients === 1 ? 'client' : 'clients'}, ${model.passthrough ? 'source passthrough' : `${effStream} @ ${model.streamRate} fps, ${this.state.compression === 'H265' ? 'H.265' : 'H.264'}`}`
        : `Stream: RTP to ${this.state.useUDPIP}:${this.state.useUDPPort}`;
    const recording = this.isRecording();
    const delaySeconds = Math.ceil((pipeline.restartInMs || 0) / 1000);

    const state = !active ? 'off' : (restarting ? 'warn' : 'ok');
    const stateText = !active ? 'Camera is inactive' : (restarting ? 'Camera restarting' : 'Camera active');
    const recordingNow = this.isRecording();
    const { waiting } = this.state;

    // capture actions filled, stream and camera control outlined
    const actions = (
      <>
        {active && (
          <div className="action-group">
            <Button onClick={this.handleCaptureStill} variant="primary" size="sm" disabled={waiting}>Take Photo</Button>
            <Button onClick={this.handleToggleVideoRecording} variant={recordingNow ? 'danger' : 'primary'} size="sm" disabled={waiting}>
              {recordingNow ? 'Stop Recording' : 'Start Recording'}
            </Button>
          </div>
        )}
        <div className="action-group">
          {active && transportSelected !== 'off' && (
            <Button onClick={this.handleToggleStream} variant="outline-secondary" size="sm" disabled={waiting}>
              {this.isStreaming() ? 'Stop Stream' : 'Start Stream'}
            </Button>
          )}
          <Button onClick={active ? this.handleStopCamera : this.handleStartCamera} variant={active ? 'outline-secondary' : 'primary'} size="sm" disabled={waiting}>
            {waiting ? 'Processing...' : (active ? 'Stop Camera' : 'Start Camera')}
          </Button>
        </div>
      </>
    );

    return (
      <Section title="Status" actions={actions}>
        <p><StatusDot state={state}>{stateText}</StatusDot></p>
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
          <ul className="mb-0">
            <li>{streamDesc}</li>
            <li>{recording ? 'Recording' : 'Not recording'}</li>
            {pipeline.restarts > 0 && pipeline.lastError && (
              <li>Restarted {pipeline.restarts} {pipeline.restarts === 1 ? 'time' : 'times'}, last error: {pipeline.lastError}</li>
            )}
            <li>Onboard vision output: {visEnabled ? (vision.error ? 'error' : `${vision.active ? 'active' : 'idle'}, ${vision.readers ?? 0} ${vision.readers === 1 ? 'reader' : 'readers'}`) : 'off'}</li>
          </ul>
        )}
        {this.state.notification && (
          <Alert variant={recordingNow ? 'warning' : 'info'} className="mt-3 mb-0" dismissible onClose={() => this.setState({ notification: '' })}>
            {this.state.notification}
          </Alert>
        )}
      </Section>
    );
  }

  renderStrings(label, strings, open = false) {
    return (
      <details className="conn-block" key={label} open={open}>
        <summary className="conn-label">{label}</summary>
        {strings.map((str, i) => {
          const key = `${label}-${i}`;
          return (
            <div className="conn-row" key={key}>
              <code className="conn-code text-break user-select-all">{str}</code>
              <Button size="sm" variant="outline-secondary" onClick={() => this.copyText(key, str)}>
                {this.state.copiedLabel === key ? 'Copied' : 'Copy'}
              </Button>
            </div>
          );
        })}
      </details>
    );
  }

  renderConnectionStrings() {
    const { active, transportSelected, streamAddresses, compression, pipelineStatus } = this.state;
    if (!active || (pipelineStatus && pipelineStatus.restarting)) return null;
    const h264 = compression === 'H264';
    let rows = null;
    if (transportSelected === 'RTSP') {
      rows = (
        <>
          {this.renderStrings('RTSP', streamAddresses, true)}
          {this.renderStrings('GStreamer', streamAddresses.map((item) => `gst-launch-1.0 rtspsrc location=${item} latency=0 is-live=True ! queue ! decodebin ! autovideosink`))}
          {this.renderStrings('Mission Planner', streamAddresses.map((item) => `rtspsrc location=${item} latency=0 is-live=True ! queue ! application/x-rtp ! ${h264 ? 'rtph264depay' : 'rtph265depay'} ! ${h264 ? 'avdec_h264' : 'avdec_h265'} ! videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink`))}
        </>
      );
    } else if (transportSelected === 'RTP') {
      rows = (
        <>
          {this.renderStrings('QGroundControl', [this.doQGCformatselection(), `Port: ${this.state.useUDPPort}`], true)}
          {this.renderStrings('GStreamer', [this.doGstreamerRTPString()])}
          {this.renderStrings('Mission Planner', [this.doMissionPlannerRTPString()])}
        </>
      );
    }
    if (!rows) return null;
    return (
      <details className="conn-strings">
        <summary className="conn-strings-title">Connection strings</summary>
        <div className="conn-strings-body">{rows}</div>
      </details>
    );
  }

  renderContent() {
    const model = this.getStreamingModel();

    return (
      <Form>
        {this.renderStreamingStatus(model)}
        {this.renderCameraSection(model)}
        {this.renderStreamSection(model)}
        {this.renderVisionSection(model)}
        {this.renderMavlinkSection()}
      </Form>
    );
  }
}

export default VideoPage;
