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
  compressionOptions, defaultCap, defaultFps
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
    return "Photo and Video";
  }

  renderCameraSection(model) {
    const { active, videoCaps, vidCapSelected, videoDevices } = this.state;
    return (
      <Accordion.Item eventKey="cam">
        <Accordion.Header>Camera</Accordion.Header>
        <Accordion.Body>
          <Row label="Video Device">
            <Form.Select disabled={active} onChange={this.handleVideoDeviceChange} value={this.state.vidDeviceSelected}>
              {videoDevices.map((d, idx) => <option key={idx} value={d.value}>{d.label}</option>)}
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
            <Form.Control disabled={active} type="text" value={this.state.mediaDestination} placeholder="e.g., flight_01" onChange={this.handleMediaDestinationChange} />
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
          {/* Show Source IP only if Heartbeat Enabled AND RTSP (Server) mode */}
          {(this.state.enableCameraHeartbeat && this.state.transportSelected === 'RTSP') && (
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
      : transportSelected === 'RTSP'
        ? `Stream: RTSP, ${clients} ${clients === 1 ? 'client' : 'clients'}, ${model.passthrough ? 'source passthrough' : `${effStream} @ ${model.streamRate} fps, ${this.state.compression === 'H265' ? 'H.265' : 'H.264'}`}`
        : `Stream: RTP to ${this.state.useUDPIP}:${this.state.useUDPPort}`;
    const recording = this.isRecording();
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
    const { active, waiting } = this.state;
    const model = this.getStreamingModel();
    const recording = this.isRecording();

    return (
      <Form style={{ width: 600 }}>
        <p>Locally saved photos and videos can be viewed or deleted from the <Link to="/flightlogs">Flight Logs and Media</Link> page.</p>
        <p>Use CAMn_TYPE=6 (MAVLinkCamV2) to allow ArduPilot to trigger photos and recording.</p>

        <Accordion defaultActiveKey={['cam', 'stream', 'vis']} alwaysOpen>
          {this.renderCameraSection(model)}
          {this.renderStreamSection(model)}
          {this.renderVisionSection(model)}
          {this.renderMavlinkSection()}
        </Accordion>

        {/* --- Control Buttons --- */}
        <div style={{ marginTop: '15px', display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: '600px', textAlign: 'center' }}>
            {active && (
              <>
                <Button onClick={this.handleCaptureStill} variant="secondary" disabled={waiting} style={{ marginRight: '10px', marginBottom: '10px' }}>
                  Take Photo
                </Button>
                <Button onClick={this.handleToggleVideoRecording} variant={recording ? 'warning' : 'secondary'} disabled={waiting} style={{ marginRight: '10px', marginBottom: '10px' }}>
                  {recording ? 'Stop Recording' : 'Start Recording'}
                </Button>
                {this.state.transportSelected !== 'off' && (
                  <Button onClick={this.handleToggleStream} variant={this.isStreaming() ? 'secondary' : 'warning'} disabled={waiting} style={{ marginRight: '10px', marginBottom: '10px' }}>
                    {this.isStreaming() ? 'Stop Stream' : 'Start Stream'}
                  </Button>
                )}
              </>
            )}

            <Button onClick={active ? this.handleStopCamera : this.handleStartCamera} disabled={waiting} className="btn btn-primary" style={{ marginBottom: '10px' }}>
              {waiting ? 'Processing...' : (active ? 'Stop Camera' : 'Start Camera')}
            </Button>

            {this.state.notification && (
              <Alert variant={recording ? 'warning' : 'info'} dismissible onClose={() => this.setState({ notification: '' })}>
                {this.state.notification}
              </Alert>
            )}
          </div>
          <br />
        </div>

        {this.renderStreamingStatus(model)}

        {/* --- Connection Strings --- */}
        {active && !(this.state.pipelineStatus && this.state.pipelineStatus.restarting) && (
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
