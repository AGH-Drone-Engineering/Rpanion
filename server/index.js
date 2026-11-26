const express = require('express')
const fileUpload = require('express-fileupload')
const compression = require('compression')
const process = require('process')
const jwt = require('jsonwebtoken');
const { common } = require('node-mavlink')

const networkManager = require('./networkManager')
const aboutPage = require('./aboutInfo')
const { SystemMonitor } = require('./systemMonitor')
const videoStream = require('./videostream')
const fcManagerClass = require('./flightController')
const flightLogger = require('./flightLogger.js')
const networkClients = require('./networkClients.js')
const ntrip = require('./ntrip.js')
const Adhoc = require('./adhocManager.js')
const cloudManager = require('./cloudUpload.js')
const VPNManager = require('./vpn')
const logConversionManager = require('./logConverter.js')
const userLogin = require('./userLogin.js')
const logpaths = require('./paths.js')

const settings = require('settings-store')

const app = express()
const http = require('http').Server(app)
const path = require('path')
const os = require('os')
const appRoot = require('app-root-path')  // for resolving relative paths

// MEDIA_ROOT is the default storage area used by the Python helpers.
// For security, user-provided paths are required to live within it.
const MEDIA_ROOT = logpaths.mediaDir; // absolute path to the media folder


// A lost client is detected after pingInterval + pingTimeout (default 25 s + 20 s); the terminal
// then detaches its tmux client
const io = require('socket.io')(http, { cookie: false, pingInterval: 5000, pingTimeout: 5000 })
const { check, validationResult } = require('express-validator')
const crypto = require('crypto');

// set up rate limiter: 120 requests per minute with JSON response
const RateLimit = require('express-rate-limit')
const pppConnection = require('./pppConnection.js')
const ResourceGuard = require('./resourceGuard.js')
const createNetworkRouter = require('./routes/network.js')
const createSystemRouter = require('./routes/system.js')
const { createSystemIdentity } = require('./systemIdentity.js')
const createTerminalRouter = require('./routes/terminal.js')
const { createTerminalSystem } = require('./terminalSystem.js')
const { createTerminalLogs } = require('./terminalLogs.js')
const { createTerminal } = require('./terminal.js')
const { forwardLogsChanged } = require('./logsChanged.js')
const { createOomWatch } = require('./memoryWatch.js')
const limiter = RateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 120,
  message: { error: 'Too many requests, please try again later.' }
})

// Generate a new key if not provided
function generateSecretKey() {
  return crypto.randomBytes(64).toString('hex');
}
const RPANION_SECRET_KEY = process.env.RPANION_SECRET_KEY || generateSecretKey();
let tokenBlacklist = [];

// Helper functions for consistent API responses

// apply rate limiter to all requests
app.use(limiter)

// use file uploader for Wireguard profiles
app.use(fileUpload({ limits: { fileSize: 1000 }, abortOnLimit: true, useTempFiles: true, tempFileDir: '/tmp/', safeFileNames: true, preserveExtension: 4 }))

// Init settings before running the other classes
settings.init({
  appName: 'Rpanion-server', // required,
  reverseDNS: 'com.server.rpanion', // required for macOS
  filename: logpaths.settingsFile
})

const vManager = new videoStream(settings)
const fcManager = new fcManagerClass(settings)
const logManager = new flightLogger()
const ntripClient = new ntrip(settings)
const cloud = new cloudManager(settings, fcManager)

// Pass the fcManager instance to the videoStream,
// so it can access position data for geotagging photos
vManager.setFlightControllerManager(fcManager)

const logConversion = new logConversionManager(settings)
const adhocManager = new Adhoc(settings)
const userMgmt = new userLogin()
const pppConnectionManager = new pppConnection(settings)

// Must be wired synchronously after construction: PPP autostart runs after
// async serial detection and already uses the guard.
const resourceGuard = new ResourceGuard({ fcManager, pppManager: pppConnectionManager, networkManager })
fcManager.setStartGuard((request) => resourceGuard.checkTelemetryStart(request))
pppConnectionManager.setStartGuard((request) => resourceGuard.checkPppStart(request))
networkManager.setStaticAddressGuard((subnet) => resourceGuard.checkStaticIp(subnet))
networkManager.migrateLegacyAliasSettings()

// Graceful shutdown implementation
let isShuttingDown = false
const SHUTDOWN_TIMEOUT = 10000 // 10 seconds

async function gracefulShutdown(signal, exitCode = 0) {
  if (isShuttingDown) {
    return
  }
  
  isShuttingDown = true
  console.log(`Received ${signal}. Shutting down gracefully...`)
  
  // Set a timeout to force shutdown if graceful shutdown takes too long
  const forceShutdownTimer = setTimeout(() => {
    console.error('Graceful shutdown timeout exceeded. Forcing shutdown...')
    process.exit(1)
  }, SHUTDOWN_TIMEOUT)
  
  try {
    // Detach the tmux clients first; io.close() would drop the sockets without it
    terminal.closeAll()

    // io.close() disconnects Socket.IO clients and also closes the http server.
    // Closing http first hangs until SHUTDOWN_TIMEOUT on open websockets.
    console.log('Closing Socket.IO and HTTP server...')
    await io.close()
    http.closeAllConnections()
    
    // Clear intervals
    systemMonitor.stop()
    if (FCStatusLoop) {
      clearInterval(FCStatusLoop)
      FCStatusLoop = null
      console.log('Status loop cleared')
    }
    
    // Stop all managed services
    console.log('Stopping managed services...')

    // The camera stop can take up to stopTimeoutMs + killGraceMs; it runs alongside the other services
    const cameraStopped = vManager
      ? new Promise((resolve) => vManager.stopCamera(false, resolve)).then(() => console.log('Camera processes stopped'))
      : Promise.resolve()

    fcManager.stopDFLogger()
    await new Promise((resolve) => fcManager.closeLink(resolve))
    if (ntripClient.client) {
      ntripClient.client.close()
      ntripClient.client = null
    }

    oomWatch.stop()
    pppConnectionManager.quitting()
    cloud.quitting()
    logConversion.quitting()
    await cameraStopped
    console.log('All services stopped')
    
    clearTimeout(forceShutdownTimer)
    console.log('---Shutdown Rpanion Complete---')
    process.exit(exitCode)
  } catch (err) {
    console.error('Error during graceful shutdown:', err)
    clearTimeout(forceShutdownTimer)
    process.exit(1)
  }
}

// Handle SIGINT (Ctrl+C)
process.on('SIGINT', () => {
  gracefulShutdown('SIGINT', 0)
})

// Handle SIGTERM (systemd stop)
process.on('SIGTERM', () => {
  gracefulShutdown('SIGTERM', 0)
})

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err)
  gracefulShutdown('uncaughtException', 1)
})

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled rejection at:', promise, 'reason:', reason)
  gracefulShutdown('unhandledRejection', 1)
})

// Handle nodemon restarts (SIGUSR2)
process.once('SIGUSR2', () => {
  console.log('Received SIGUSR2. Shutting down gracefully...')
  gracefulShutdown('SIGUSR2', 0).then(() => {
    process.kill(process.pid, 'SIGUSR2')
  })
})

// Got an RTCM message, send to flight controller
ntripClient.eventEmitter.on('rtcmpacket', (msg, seq) => {
  // logManager.writetlog(msg.buf);
  try {
    if (fcManager.m) {
      fcManager.m.sendRTCMMessage(msg, seq)
    }
  } catch (err) {
    console.log(err)
  }
})


// Capture a single still photo when in photo mode
// This code responds to the button on the web interface
app.post('/api/capturestillphoto', authenticateToken, function (req, res) {
  if (vManager.active && vManager.cameraMode === 'photo') {
    console.log("[API /api/capturestillphoto] Conditions met. Calling vManager.captureStillPhoto()");
    const currentPosition = fcManager.getSystemStatus().vehiclePosition;
    
    // Call without MAVLink sender/target info as it's a UI trigger
    vManager.captureStillPhoto(null, null, null, currentPosition);
    res.status(200).send({ message: 'Capture signal sent.' });
  } else {
    console.log("[API /api/capturestillphoto] Conditions NOT met. Sending 400.");
    res.status(400).send({ error: 'Camera not active or not in photo mode.' });
  }
})

// Toggle local video recording on/off
// This code responds to the button on the web interface
app.post('/api/togglevideorecording', authenticateToken, function (req, res) {
  console.log(`[API /togglevideorecording] Received request. Server state: vManager.active=${vManager.active}, vManager.cameraMode=${vManager.cameraMode}`);

  // Check if active and in the correct mode
  if (vManager.active && vManager.cameraMode === 'video') {
    try {
      vManager.toggleVideoRecording(); // Use the new method name
      console.log('Toggled video recording via API.');
      res.status(200).send({ success: true, message: 'Toggle signal sent.' });
    } catch (err) {
      console.log('Error toggling video recording:', err);
      res.status(500).send({ error: 'Failed to send toggle signal.' });
    }
  } else {
    console.log(`[API /togglevideorecording] Condition NOT met (active=${vManager.active}, mode=${vManager.cameraMode}). Sending 400.`);
    res.status(400).send({ error: 'Camera is not active or not in video recording mode.' });
  }
})

// General command ack response with optional result code (default 0 = ACCEPTED)
vManager.eventEmitter.on('camera_command_ack', (commandId, senderSysId, senderCompId, targetComponent, result = 0) => {
  try {
    if (fcManager.m) {
      fcManager.m.sendCommandAck(commandId, result, senderSysId, senderCompId, targetComponent)
    }
  } catch (err) {
    console.log(`Error sending ACK for command ${commandId}:`, err);
  }
})

// send back camera capture status to flight controller
vManager.eventEmitter.on('camera_capture_status', (msg, senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the CAMERA_CAPTURE_STATUS request
      // Ack the MAV_CMD_REQUEST_MESSAGE (512), NOT the requested message ID.
      fcManager.m.sendCommandAck(common.MavCmd['REQUEST_MESSAGE'], 0, senderSysId, senderCompId, targetComponent)
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending CameraCaptureStatus:', err);
  }
})

// This function responds to a MAVLink command to capture a photo.
vManager.eventEmitter.on('digicamcontrol', (senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the MAV_CMD_DO_DIGICAM_CONTROL command
      fcManager.m.sendCommandAck(203, 0, senderSysId, senderCompId, targetComponent)
    }
  } catch (err) {
    console.log('Error acknowledging DoDigicamControl:', err);
  }
})

// Got a camera heartbeat event, send to flight controller
vManager.eventEmitter.on('cameraheartbeat', (mavType, autopilot, component) => {
  try {
    if (fcManager.m) {
      fcManager.m.sendHeartbeat(mavType, autopilot, component)
    }
  } catch (err) {
    console.log('Error sending camera heartbeat:', err);
  }
})

// Got a CAMERA_INFORMATION event, send to flight controller
vManager.eventEmitter.on('camerainfo', (msg, senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the CAMERA_INFORMATION request
      // Ack the MAV_CMD_REQUEST_MESSAGE (512), NOT the requested message ID.
      fcManager.m.sendCommandAck(common.MavCmd['REQUEST_MESSAGE'], 0, senderSysId, senderCompId, targetComponent)
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending CameraInformation:', err);
  }
})

// Got a VIDEO_STREAM_INFORMATION event, send to flight controller
vManager.eventEmitter.on('videostreaminfo', (msg, senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the VIDEO_STREAM_INFORMATION request
      // Ack the MAV_CMD_REQUEST_MESSAGE (512), NOT the requested message ID.
      fcManager.m.sendCommandAck(common.MavCmd['REQUEST_MESSAGE'], 0, senderSysId, senderCompId, targetComponent)
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending VideoStreamInformation:', err);
  }
})

// Got a CAMERA_SETTINGS event, send to flight controller
vManager.eventEmitter.on('camerasettings', (msg, senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the CAMERA_SETTINGS request
      // Ack the MAV_CMD_REQUEST_MESSAGE (512), NOT the requested message ID.
      fcManager.m.sendCommandAck(common.MavCmd['REQUEST_MESSAGE'], 0, senderSysId, senderCompId, targetComponent)
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending CameraSettings:', err);
    // console.log(err)
  }
})

// Got a STORAGE_INFORMATION event, send to flight controller
vManager.eventEmitter.on('storageinfo', (msg, senderSysId, senderCompId, targetComponent) => {
  try {
    if (fcManager.m) {
      // Acknowledge the STORAGE_INFORMATION request
      // Ack the MAV_CMD_REQUEST_MESSAGE (512), NOT the requested message ID.
      fcManager.m.sendCommandAck(common.MavCmd['REQUEST_MESSAGE'], 0, senderSysId, senderCompId, targetComponent)
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending StorageInformation:', err);
  }
})

// Got a CAMERA_TRIGGER event, send to flight controller
vManager.eventEmitter.on('cameratrigger', (msg, senderCompId) => {
  try {
    if (fcManager.m) {
      // Send the CAMERA_TRIGGER message to the flight controller
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending CameraTrigger:', err);
  }
})

// Got a CAMERA_IMAGE_CAPTURED event, send to flight controller
vManager.eventEmitter.on('cameraimagecaptured', (msg, senderCompId) => {
  try {
    if (fcManager.m) {
      // Send the CAMERA_IMAGE_CAPTURED message to the flight controller
      fcManager.m.sendData(msg, senderCompId)
    }
  } catch (err) {
    console.log('Error sending CameraImageCaptured:', err);
  }
})

vManager.eventEmitter.on('filesaved', (filepath) => {
  try {
    io.sockets.emit('camera:filesaved', { filename: filepath });
    console.log('Pushed filesaved to clients:', filepath);
  } catch (e) {
    console.error('Failed to emit filesaved:', e);
  }
});

forwardLogsChanged(io, [vManager.eventEmitter, fcManager.eventEmitter, logConversion.eventEmitter])

// Connecting the flight controller datastream to the logger
// and ntrip and video
fcManager.eventEmitter.on('gotMessage', (packet, data) => {
  try {
    ntripClient.onMavPacket(packet, data)
    vManager.onMavPacket(packet, data)
  } catch (err) {
    console.log('Error processing MAVLink message in listener:', err);
  }
})

let FCStatusLoop = null

// Samples only reach sockets that joined the 'systemstats' room (About page)
const systemMonitor = new SystemMonitor({
  onSample: (sample) => io.to('systemstats').emit('SystemStats', sample)
})
systemMonitor.start()

app.use(express.urlencoded({ extended: true }))

// Simply pass `compression` as an Express middleware!
app.use(compression())
app.use(express.json())

// Serve the static files from the React app
app.use(express.static(path.join(__dirname, '..', '/build')))

// User login
app.post('/api/login', [check('username').escape().isLength({ min: 2, max:20 }), check('password').escape().isLength({ min: 2, max:20 })], async (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/login', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  // Capture the input fields
  let username = req.body.username
  let password = req.body.password

  userMgmt.checkLoginDetails(username, password).then((match) => {
    if (match) {
      // Generate a token with user information
      const token = jwt.sign({ username: username }, RPANION_SECRET_KEY, {
        expiresIn: '1h', // Token expires in 1 hour
      })
      res.send({
        token: token
      })
    } else {
      res.status(401).send(JSON.stringify({error: 'Invalid username or password'}))
    }
  })
})

// List all users
app.get('/api/users', authenticateToken, (req, res) => {
  userMgmt.getAllUsers().then((users) => {
    res.send(JSON.stringify({users: users}))
  })
})

// Update existing user password
app.post('/api/updateUserPassword', authenticateToken, [check('username').escape().isLength({ min: 2, max:20 }), check('password').escape().isLength({ min: 2, max:20 })], async (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/updateUserPassword', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  const { username, password } = req.body;

  if (!username || !password) {
    //return res.status(400).send({
    //  error: 'Username and password are required'
    //})
    res.status(400).send(JSON.stringify({error: 'Username and password are required'}))
  }

  userMgmt.changePassword(username, password).then((success) => {
    if (success) {
      res.send(JSON.stringify({infoMessage: 'User password updated successfully'}))
    } else {
      res.status(500).send(JSON.stringify({error: 'Error updating user password'}))
    }
  })
})

// Create new user
app.post('/api/createUser', authenticateToken, [check('username').escape().isLength({ min: 2, max:20 }), check('password').escape().isLength({ min: 2, max:20 })], async (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/logout', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  const { username, password } = req.body

  if (!username || !password) {
    return res.status(400).send(JSON.stringify({error: 'Username and password are required'}))
  }

  userMgmt.addUser(username, password).then((success) => {
    if (success) {
      res.send(JSON.stringify({infoMessage: 'User created successfully'}))
    } else {
      res.status(500).send(JSON.stringify({error: 'Error creating user'}))
    }
  })
})

// Delete a user
app.post('/api/deleteUser', authenticateToken, [check('username').escape().isLength({ min: 2, max:20 })], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/logout', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  const { username } = req.body

  if (!username) {
    return res.status(400).send(JSON.stringify({error: 'Username is required'}))
  }

  userMgmt.deleteUser(username).then((success) => {
    if (success) {
      terminal.closeUser(username)
      res.send(JSON.stringify({infoMessage: 'User deleted successfully'}))
    } else {
      res.status(500).send(JSON.stringify({error: 'Error deleting user'}))
    }
  })
})

// User logout
app.post('/api/logout', authenticateToken, async (req, res) => {
  const authHeader = req.headers['authorization']
  const token = authHeader && authHeader.split(' ')[1]

  // Add token to the blacklist
  tokenBlacklist.push(token)
  terminal.closeToken(token)

  res.send({
    token: token
  })
})

// Simple token authentication call
app.post('/api/auth', authenticateToken, async (req, res) => {
  const authEnabled = !(process.env.NODE_ENV === 'development' || process.env.DISABLE_AUTH === '1')

  res.setHeader('Content-Type', 'application/json')
  res.send(JSON.stringify({
    authEnabled
  }))
})

// Middleware to check if the request has a valid token
function authenticateToken(req, res, next) {
  // Skip authentication in development mode
  if (process.env.NODE_ENV === 'development' || process.env.DISABLE_AUTH === '1') {
    return next();
  }

  // Determine if this is a Socket.IO request
  const isSocketIO = typeof res.status !== 'function'
  
  // Helper function to send error responses
  const sendError = (statusCode, message) => {
    if (isSocketIO) {
      return next(new Error(message))
    }
    return res.status(statusCode).json({ error: message, message })
  }

  // Extract token
  let token;
  try {
    const authHeader = req.headers['authorization']
    token = authHeader && authHeader.split(' ')[1]
  } catch (err) {
    return sendError(401, 'Access denied. No token provided.')
  }

  if (!token) {
    return sendError(401, 'Access denied. No token provided.')
  }

  // Check if the token is blacklisted
  if (tokenBlacklist.includes(token)) {
    return sendError(401, 'Invalid token')
  }

  // Verify token
  jwt.verify(token, RPANION_SECRET_KEY, (err, user) => {
    if (err) {
      return sendError(403, 'Invalid token')
    }
    req.user = user
    next()
  })
}

//pppConnectionManager url endpoints
app.get('/api/pppconfig', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  pppConnectionManager.getPPPSettings((err, settings) => {  
    if (err) {
      console.log('Error in /api/pppconfig', { message: err })
      res.send(JSON.stringify({ error: err }))
      return
    }
    res.send(JSON.stringify(settings))
  })
})

app.post('/api/pppmodify', authenticateToken, [
  check('device').not().isEmpty(),
  check('baudrate').isInt(), 
  check('localIP').isIP(),
  check('remoteIP').isIP(),
  check('enabled').isBoolean()
], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/pppmodify', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  if (req.body.enabled === true) {
    console.log('Starting PPP connection');
    res.setHeader('Content-Type', 'application/json')
    pppConnectionManager.startPPP(req.body.device, req.body.baudrate, req.body.localIP, req.body.remoteIP, (err, settings) => {
      if (err !== null) {
        console.log('Error in /api/pppmodify', { message: err })
        console.log(JSON.stringify({settings, error: err }))
        res.send(JSON.stringify({settings, error: err.message || err.toString() }))
        return
      } else {
        res.send(JSON.stringify({settings}))
        return
      }
    })
  }
  else if (req.body.enabled === false) {
    pppConnectionManager.stopPPP((err, settings) => {
      if (err) {
        //console.log('Error in /api/pppmodify', { message: err })
        console.log('Error in /api/pppmodify: ' + (err.message || err))
        res.send(JSON.stringify({settings, error: err.message || err }))
        return
      } else {
        res.send(JSON.stringify({settings}))
        return
      }
    })
  }
})

// Serve the logfile
app.get('/api/logfile', authenticateToken, (req, res) => {
  aboutPage.getsystemctllog((logStr) => {
    console.log(logStr)
    res.setHeader('Content-Disposition', 'attachment; filename="rpanion.log"')
    res.setHeader('Content-Type', 'text/plain')
    res.send(logStr)
  })
})

// Serve the vpn zerotier info
app.get('/api/vpnzerotier', authenticateToken, (req, res) => {
  VPNManager.getVPNStatusZerotier(null, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusZerotier: statusJSON }))
  })
})

// Add zerotier network
app.post('/api/vpnzerotieradd', authenticateToken, [check('network').isAlphanumeric()], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/vpnzerotieradd', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  VPNManager.addZerotier(req.body.network, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusZerotier: statusJSON }))
  })
})

// Remove zerotier network
app.post('/api/vpnzerotierdel', authenticateToken, [check('network').isAlphanumeric()], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/vpnzerotierdel', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }
  VPNManager.removeZerotier(req.body.network, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusZerotier: statusJSON }))
  })
})

// Serve the vpn wireguard info
app.get('/api/vpnwireguard', authenticateToken, (req, res) => {
  VPNManager.getVPNStatusWireguard(null, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusWireguard: statusJSON }))
  })
})

// Add new wireguard network
app.post('/api/vpnwireguardprofileadd', authenticateToken, (req, res) => {
  if (!req.files || Object.keys(req.files).length === 0 || req.files.wgprofile.truncated) {
    console.log("Couldn't upload")
    res.setHeader('Content-Type', 'application/json')
    return res.send(JSON.stringify({ error: 'Bad wireguard profile' }))
  }

  VPNManager.addWireguardProfile(req.files.wgprofile.name, req.files.wgprofile.tempFilePath, (err) => {
    if (err) {
      console.log('Error in /api/vpnwireguardprofileadd', { message: err })
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ error: err }))
    } else {
      // get refreshed status
      VPNManager.getVPNStatusWireguard(null, (stderr, statusJSON) => {
        res.setHeader('Content-Type', 'application/json')
        res.send(JSON.stringify({ error: stderr, statusWireguard: statusJSON }))
      })
    }
  })
})

// Activate wireguard network
app.post('/api/vpnwireguardactivate', authenticateToken, [check('network').not().isEmpty().not().contains(';').not().contains('\'').not().contains('"').trim()], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/vpnwireguardactivate', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  VPNManager.activateWireguardProfile(req.body.network, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusWireguard: statusJSON }))
  })
})

// Deactivate wireguard network
app.post('/api/vpnwireguarddeactivate', authenticateToken, [check('network').not().isEmpty().not().contains(';').not().contains('\'').not().contains('"').trim()], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/vpnwireguarddeactivate', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  VPNManager.deactivateWireguardProfile(req.body.network, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusWireguard: statusJSON }))
  })
})

// Delete wireguard network
app.post('/api/vpnwireguardelete', authenticateToken, [check('network').not().isEmpty().not().contains(';').not().contains('\'').not().contains('"').trim()], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/vpnwireguardelete', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  VPNManager.deleteWireguardProfile(req.body.network, (stderr, statusJSON) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: stderr, statusWireguard: statusJSON }))
  })
})

// Serve the ntrip info
app.get('/api/ntripconfig', authenticateToken, (req, res) => {
  ntripClient.getSettings((host, port, mountpoint, username, password, active, useTLS) => {
    res.setHeader('Content-Type', 'application/json')
    // console.log(JSON.stringify({host: host,  port: port, mountpoint: mountpoint, username: username, password: password}))
    res.send({ host, port, mountpoint, username, password, active, useTLS })
  })
})

// Serve the cloud info
app.get('/api/cloudinfo', authenticateToken, (req, res) => {
  cloud.getSettings((uploadEnabled, uploadLogs, uploadMedia, binUploadLink, syncDeletions, windowsDestination, onlyWhenDisarmed, vehicleArmedState, pubkey) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ uploadEnabled, uploadLogs, uploadMedia, binUploadLink, syncDeletions, windowsDestination, onlyWhenDisarmed, vehicleArmedState, pubkey }))
  })
})

// activate or deactivate cloud upload
app.post('/api/binlogupload', authenticateToken, [check('uploadEnabled').isBoolean(),
  check('uploadLogs').isBoolean(),
  check('uploadMedia').isBoolean(),
  check('binUploadLink').not().isEmpty().not().contains(';').not().contains('\'').not().contains('"').trim(),
  check('syncDeletions').isBoolean(),
  check('windowsDestination').isBoolean(),
  check('onlyWhenDisarmed').isBoolean()], function (req, res) {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log(req.body)
    console.log('Bad POST vars in /api/binlogupload', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  } else {
    cloud.setSettingsBin(req.body.uploadEnabled, req.body.uploadLogs, req.body.uploadMedia, req.body.binUploadLink, req.body.syncDeletions, req.body.windowsDestination, req.body.onlyWhenDisarmed)
    // send back refreshed settings
    cloud.getSettings((uploadEnabled, uploadLogs, uploadMedia, binUploadLink, syncDeletions, windowsDestination, onlyWhenDisarmed, vehicleArmedState) => {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ uploadEnabled, uploadLogs, uploadMedia, binUploadLink, syncDeletions, windowsDestination, onlyWhenDisarmed, vehicleArmedState }))
    })
  }
})

// manually trigger a sync now, regardless of the uploadEnabled/onlyWhenDisarmed settings
app.post('/api/cloudsyncnow', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  try {
    cloud.syncNow()
    res.send(JSON.stringify({ ok: true }))
  } catch (e) {
    console.error('Failed to trigger cloud sync:', e)
    res.status(500).send(JSON.stringify({ error: e.message }))
  }
})

// Serve the logconversion info
app.get('/api/logconversioninfo', authenticateToken, (req, res) => {
  logConversion.getSettings((doLogConversion) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ doLogConversion }))
  })
})

// activate or deactivate logconversion
app.post('/api/logconversion', authenticateToken, [check('doLogConversion').isBoolean()
], function (req, res) {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log(req.body)
    console.log('Bad POST vars in /api/logconversion', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  } else {
    logConversion.setSettingsLog(req.body.doLogConversion)
    // send back refreshed settings
    logConversion.getSettings((doLogConversion) => {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ doLogConversion }))
    })
  }
})

// Serve the adhocwifi info
app.get('/api/adhocadapters', authenticateToken, (req, res) => {
  adhocManager.getAdapters((err, netDeviceList, netDeviceSelected, settings) => {
    if (!err) {
      res.setHeader('Content-Type', 'application/json')
      const ret = { netDevice: netDeviceList, netDeviceSelected, curSettings: settings }
      res.send(JSON.stringify(ret))
    } else {
      res.setHeader('Content-Type', 'application/json')
      const ret = { netDevice: [], netDeviceSelected: [], cursettings: [], error: err }
      res.send(JSON.stringify(ret))
      console.log('Error in /api/adhocadapters ', { message: err })
    }
  })
})

// activate or deactivate adhoc wifi
app.post('/api/adhocadaptermodify', authenticateToken, [check('settings.isActive').isBoolean(),
  check('toState').isBoolean(),
  check('netDeviceSelected').isAlphanumeric(),
  check('settings.ipaddress').if(check('toState').isIn([true])).isIP(),
  check('settings.wpaType').isIn(['none', 'wep']),
  check('settings.password').if(check('settings.wpaType').isIn(['wep'])).isAlphanumeric(),
  check('settings.ssid').if(check('toState').isIn([true])).isAlphanumeric(),
  check('settings.band').isIn(['a', 'bg']),
  check('settings.channel').if(check('toState').isIn([true])).isInt(),
  check('settings.gateway').optional({ checkFalsy: true }).if(check('toState').isIn([true])).isIP()], function (req, res) {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log(req.body)
    console.log('Bad POST vars in /api/adhocadaptermodify', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  } else {
    adhocManager.setAdapter(req.body.toState, req.body.netDeviceSelected, req.body.settings, (err, netDeviceList, netDeviceSelected, settings) => {
      if (!err) {
        res.setHeader('Content-Type', 'application/json')
        const ret = { netDevice: netDeviceList, netDeviceSelected, curSettings: settings }
        res.send(JSON.stringify(ret))
      } else {
        res.setHeader('Content-Type', 'application/json')
        const ret = { netDevice: netDeviceList, netDeviceSelected, curSettings: settings, error: err }
        res.send(JSON.stringify(ret))
        console.log('Error in /api/adhocadapters ', { message: err })
      }
    })
  }
})

// change ntrip settings
app.post('/api/ntripmodify', authenticateToken, [check('active').isBoolean(),
  check('host').isLength({ min: 5 }),
  check('port').isPort(),
  check('mountpoint').isLength({ min: 1 }),
  check('username').isLength({ min: 5 }),
  check('password').isLength({ min: 5 }),
  check('useTLS').isBoolean()], function (req, res) {
  // User wants to start/stop NTRIP
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/ntripmodify', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  ntripClient.setSettings(JSON.parse(req.body.host), req.body.port, JSON.parse(req.body.mountpoint), JSON.parse(req.body.username),
                          JSON.parse(req.body.password), req.body.active, req.body.useTLS)
  ntripClient.getSettings((host, port, mountpoint, username, password, active, useTLS) => {
    res.setHeader('Content-Type', 'application/json')
    // console.log(JSON.stringify({host: host,  port: port, mountpoint: mountpoint, username: username, password: password}))
    res.send(JSON.stringify({ host, port, mountpoint, username, password, active, useTLS }))
  })
})

// Serve the AP clients info
app.get('/api/networkclients', authenticateToken, (req, res) => {
  networkClients.getClients((err, apnamev, apclientsv) => {
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ error: err, apname: apnamev, apclients: apclientsv }))
  })
})

// Serve the logfiles
app.use('/logdownload/telemetry', express.static(logpaths.tlogDir))
app.use('/logdownload/bin', express.static(logpaths.binDir))
app.use('/logdownload/kmz', express.static(logpaths.kmzDir))
// Serve the media files
app.use('/media', express.static(MEDIA_ROOT))

app.get('/api/logfiles', authenticateToken, (req, res) => {
  try {
    logManager.getLogs((err, tlogs, binlogs, kmzlogs, media) => {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ TlogFiles: tlogs, BinlogFiles: binlogs, KMZlogFiles: kmzlogs, MediaFiles: media, url: req.protocol + '://' + req.headers.host }))
    })
  } catch (e) {
    console.error('Error listing log files:', e)
    res.status(500).json({ error: 'Error listing log files: ' + e.message })
  }
})

app.post('/api/deletelogfiles', authenticateToken, [check('logtype').isIn(['tlog', 'binlog', 'kmzlog', 'media'])], (req, res) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/deletelogfiles', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  try {
    const result = logManager.clearlogs(req.body.logtype, [fcManager.activeLogs.tlog, fcManager.activeLogs.bin])
    res.json({ deleted: result.deleted, skipped: result.skipped })
  } catch (e) {
    console.error('Error deleting log files:', e)
    res.status(500).json({ error: 'Error deleting log files: ' + e.message })
  }
})

app.get('/api/approot', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  res.send(JSON.stringify({ appRoot: appRoot.toString(), mediaRoot: MEDIA_ROOT }))
})

app.get('/api/softwareinfo', authenticateToken, (req, res) => {
  aboutPage.getSoftwareInfo((OSV, NodeV, RpanionV, hostname, err) => {
    if (!err) {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ OSVersion: OSV, Nodejsversion: NodeV, rpanionversion: RpanionV, hostname }))
      console.log('/api/softwareinfo OS:' + OSV + ' Node:' + NodeV + ' Rpanion:' + RpanionV + ' Hostname: ' + hostname)
    } else {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ OSVersion: err, Nodejsversion: err, rpanionversion: err, hostname: err }))
      console.log('Error in /api/softwareinfo ', { message: err })
    }
  })
})

app.get('/api/videodevices', authenticateToken, (req, res) => {

  vManager.getVideoDevices((err, responseData) => {
    res.setHeader('Content-Type', 'application/json');
    if (err) {
      console.error('Error getting video devices /api/videodevices:', err);
      // Determine appropriate status code and send minimal fallback data
      const status = (err === 'No video devices found') ? 404 : 500;
      return res.status(status).json({
        error: `Failed to get video devices: ${err}`,
        active: vManager.active,
        cameraMode: vManager.cameraMode,
        networkInterfaces: vManager.scanInterfaces()
      });
    }
    // Send the whole responseData object directly
    res.send(JSON.stringify(responseData));
  });
});

// GET Still Camera Device information
app.get('/api/camera/still_devices', authenticateToken, (req, res) => {
  vManager.getStillDevices((err, stillData) => {
    res.setHeader('Content-Type', 'application/json');
    if (err) {
      console.error('Error getting still devices:', err);
      return res.status(500).json({
        error: `Failed to get still camera devices: ${err}`,
        devices: []
      });
    }

    // stillData contains { devices, selectedDevice, selectedCap }
    res.send(JSON.stringify({
      ...stillData,
      error: null
    }));
  });
});

app.get('/api/hardwareinfo', authenticateToken, (req, res) => {
  aboutPage.getHardwareInfo((RAM, CPU, hatData, sysData, err) => {
    if (!err) {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ CPUName: CPU, RAMName: RAM, HATName: hatData, SYSName: sysData }))
    } else {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ CPUName: err, RAMName: err, HATName: err, SYSName: err }))
      console.log('Error in /api/hardwareinfo ', { message: err })
    }
  })
})

app.get('/api/diskinfo', authenticateToken, (req, res) => {
  aboutPage.getDiskInfo((total, used, percent, err) => {
    if (!err) {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ diskSpaceStatus: 'Used ' + used + '/' + total + ' Gb (' + percent + '%)' }))
    } else {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ diskSpaceStatus: err }))
      console.log('Error in /api/diskinfo ', { message: err })
    }
  })
})

app.get('/api/systemstats', authenticateToken, (req, res) => {
  res.json(systemMonitor.getHistory())
})

app.get('/api/FCOutputs', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  res.send(JSON.stringify({ UDPoutputs: fcManager.getUDPOutputs() }))
})

app.get('/api/FCDetails', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  fcManager.getDeviceSettings((err, devices, bauds, seldevice, selbaud, mavers, selmav,
    active, enableHeartbeat, enableTCP, enableUDPB, UDPBPort, enableDSRequest, enableTimesync, enableComputerStatus, doLogging,
    udpInputPort, selInputType, inputTypes) => {
    // hacky way to pass through the
    if (!err) {
      console.log('Sending')
      console.log(devices)
      res.send(JSON.stringify({
        telemetryStatus: active,
        serialPorts: devices,
        baudRates: bauds,
        serialPortSelected: seldevice,
        mavVersions: mavers,
        mavVersionSelected: selmav,
        baudRateSelected: selbaud,
        enableHeartbeat,
        enableTCP,
        enableUDPB,
        UDPBPort,
        enableDSRequest,
        enableTimesync,
        enableComputerStatus,
        doLogging,
        udpInputPort,
        selInputType,
        inputTypes
      }))
    } else {
      console.log(devices)
      res.send(JSON.stringify({
        error: err.toString(),
        telemetryStatus: active,
        serialPorts: devices,
        baudRates: bauds,
        serialPortSelected: seldevice,
        mavVersions: mavers,
        mavVersionSelected: selmav,
        baudRateSelected: selbaud,
        enableHeartbeat,
        enableTCP,
        enableUDPB,
        UDPBPort,
        enableDSRequest,
        enableTimesync,
        enableComputerStatus,
        doLogging,
        udpInputPort,
        selInputType,
        inputTypes
      }))
      console.log('Error in /api/FCDetails ', { message: err })
    }
  })
})

app.post('/api/shutdowncc', authenticateToken, function () {
  // User wants to shutdown the computer
  aboutPage.shutdownCC()
})

app.post('/api/rebootcc', authenticateToken, function () {
  aboutPage.rebootCC()
})

app.post('/api/resetsettings', authenticateToken, function (req, res) {
  // User wants to reset all settings to defaults
  try {
    const fs = require('fs')
    const settingsPath = logpaths.settingsFile
    
    // Delete the settings file
    if (fs.existsSync(settingsPath)) {
      fs.unlinkSync(settingsPath)
      console.log('Settings file deleted:', settingsPath)
    }
    
    // Create empty settings object
    fs.writeFileSync(settingsPath, '{}')
    console.log('Settings reset to defaults')
    
    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ success: true, message: 'Settings have been reset. Please restart the application for changes to take effect.' }))
  } catch (error) {
    console.error('Error resetting settings:', error)
    res.status(500).send(JSON.stringify({ error: 'Failed to reset settings: ' + error.message }))
  }
})

app.post('/api/FCModify', authenticateToken, [check('device'), check('baud').isInt(), check('mavversion').isInt(), check('enableHeartbeat').isBoolean(), check('enableTCP').isBoolean(), check('enableUDPB').isBoolean(), check('UDPBPort').isPort(), check('enableDSRequest').isBoolean(), check('enableTimesync').isBoolean(), check('enableComputerStatus').isBoolean(), check('doLogging').isBoolean()], function (req, res) {
  // User wants to start/stop FC telemetry
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/FCModify', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  fcManager.startStopTelemetry(req.body.device, req.body.baud, req.body.mavversion, req.body.enableHeartbeat,
                               req.body.enableTCP, req.body.enableUDPB, req.body.UDPBPort, req.body.enableDSRequest,
                               req.body.enableTimesync, req.body.enableComputerStatus, req.body.doLogging, req.body.inputType, req.body.udpInputPort, (err, isSuccess) => {
    if (!err) {
      res.setHeader('Content-Type', 'application/json')
      // console.log(isSuccess);
      res.send(JSON.stringify({ telemetryStatus: isSuccess, error: null }))
    } else {
      res.setHeader('Content-Type', 'application/json')
      res.send(JSON.stringify({ telemetryStatus: false, error: err.message || err }))
      console.log('Error in /api/FCModify ', { message: err })
    }
  })
})

app.post('/api/FCReboot', authenticateToken, function () {
  fcManager.rebootFC()
})

app.post('/api/addudpoutput', authenticateToken, [check('newoutputIP').isIP(), check('newoutputPort').isInt({ min: 1 })], function (req, res) {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/addudpoutput ', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  const newOutput = fcManager.addUDPOutput(req.body.newoutputIP, parseInt(req.body.newoutputPort))

  res.setHeader('Content-Type', 'application/json')
  res.send(JSON.stringify({ UDPoutputs: newOutput }))
})

app.post('/api/removeudpoutput', authenticateToken, [check('removeoutputIP').isIP(), check('removeoutputPort').isInt({ min: 1 })], function (req, res) {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    console.log('Bad POST vars in /api/removeudpoutput ', { message: JSON.stringify(errors.array()) })
    return res.status(422).json({ error: JSON.stringify(errors.array()) })
  }

  const newOutput = fcManager.removeUDPOutput(req.body.removeoutputIP, parseInt(req.body.removeoutputPort))

  res.setHeader('Content-Type', 'application/json')
  res.send(JSON.stringify({ UDPoutputs: newOutput }))
})

io.engine.use((req, res, next) => {
  const isHandshake = req._query.sid === undefined
  if (isHandshake) {
    authenticateToken(req, res, next)
  } else {
    next()
  }
})

const terminalSystem = createTerminalSystem()
const terminal = createTerminal({
  io,
  system: terminalSystem,
  isAuthEnabled: () => !(process.env.NODE_ENV === 'development' || process.env.DISABLE_AUTH === '1')
})

// An OOM kill in the session slice (main.py started from the terminal) is reported to the GCS
const oomWatch = createOomWatch({
  readOomKills: () => terminalSystem.readOomKills(),
  onKill: (delta) => {
    console.log(`OOM kill in user-1000.slice: ${delta} process(es)`)
    fcManager.sendStatusText(common.MavSeverity.WARNING, 'Companion OOM: process killed')
  }
})

io.on('connection', function (socket) {
  socket.on('subscribeSystemStats', () => socket.join('systemstats'))
  socket.on('unsubscribeSystemStats', () => socket.leave('systemstats'))

  socket.on('disconnect', () => {
    if (io.engine.clientsCount === 0 && FCStatusLoop !== null) {
      clearInterval(FCStatusLoop)
      FCStatusLoop = null
    }
  })

  // only set interval if not already set
  if (FCStatusLoop !== null) {
    return
  }
  // send Flight Controller and NTRIP status out 1 per second
  FCStatusLoop = setInterval(function () {
    io.sockets.emit('FCStatus', fcManager.getSystemStatus())
    io.sockets.emit('NTRIPStatus', ntripClient.conStatusStr())
    io.sockets.emit('CloudUploadStatus', cloud.conStatusStr())
    io.sockets.emit('CloudVehicleArmedState', cloud.getVehicleArmedState())
    io.sockets.emit('LogConversionStatus', logConversion.conStatusLogStr())
    io.sockets.emit('PPPStatus', pppConnectionManager.conStatusStr())
    io.sockets.emit('VideoStreamStatus', vManager.getStreamingStatus())
    io.sockets.emit('VisionBufferStatus', vManager.getVisionBufferStatus())
    io.sockets.emit('CameraPipelineStatus', vManager.getPipelineStatus())
  }, 1000)
})

// POST to START a specific camera mode (streaming, photo, video)
app.post('/api/camera/start', authenticateToken, [
  check('cameraMode').isIn(['streaming', 'photo', 'video']),
  check('useCameraHeartbeat').isBoolean(),
  // Validation for modes that use a video pipeline ('streaming' or 'video')
  check('videoDevice').if(check('cameraMode').isIn(['streaming', 'video'])).isString().notEmpty(),
  check('height').if(check('cameraMode').isIn(['streaming', 'video'])).isInt({ min: 1 }),
  check('width').if(check('cameraMode').isIn(['streaming', 'video'])).isInt({ min: 1 }),
  check('bitrate').if(check('cameraMode').isIn(['streaming', 'video'])).isInt({ min: 50, max: 50000 }),
  check('fps').if(check('cameraMode').isIn(['streaming', 'video'])).isInt({ min: 0, max: 120 }),
  check('rotation').if(check('cameraMode').isIn(['streaming', 'video'])).isInt().isIn([0, 90, 180, 270]),
  check('format').if(check('cameraMode').isIn(['streaming', 'video'])).isIn(['video/x-raw', 'video/x-h264', 'video/x-h265', 'image/jpeg']),
  check('customRTSPSource').if(check('cameraMode').isIn(['streaming', 'video'])).custom((value) => {
    if (value === '' || value === null || value === undefined) {
      return true;
    }
    return check('customRTSPSource').isURL().run({ body: { customRTSPSource: value } });
  }),
  // Validation ONLY for 'photo' mode
  check('stillDevice').if(check('cameraMode').equals('photo')).isString().notEmpty(),
  check('stillWidth').if(check('cameraMode').equals('photo')).isInt({ min: 1 }),
  check('stillHeight').if(check('cameraMode').equals('photo')).isInt({ min: 1 }),
  // Stream and Onboard Vision Output settings for streaming mode (optional)
  check('transport').if(check('cameraMode').equals('streaming')).optional().isIn(videoStream.TRANSPORTS),
  check('streamWidth').if(check('cameraMode').equals('streaming')).optional({ nullable: true }).isInt({ min: 1 }),
  check('streamHeight').if(check('cameraMode').equals('streaming')).optional({ nullable: true }).isInt({ min: 1 }),
  check('streamFps').if(check('cameraMode').equals('streaming')).optional({ nullable: true }).isInt({ min: 1, max: 120 }),
  check('visionEnabled').if(check('cameraMode').equals('streaming')).optional().isBoolean(),
  check('visionWidth').if(check('cameraMode').equals('streaming')).optional().isInt({ min: 1 }),
  check('visionHeight').if(check('cameraMode').equals('streaming')).optional().isInt({ min: 1 }),
  check('visionFps').if(check('cameraMode').equals('streaming')).optional().isInt({ min: 1, max: 120 }),
  check('visionFormat').if(check('cameraMode').equals('streaming')).optional().isIn(videoStream.PIXEL_FORMATS),
  // Local recording toggle for streaming mode (optional, defaults to off)
  check('recordLocally').if(check('cameraMode').equals('streaming')).optional().isBoolean(),
  // Media destination for photo, video, and streaming (local recording) modes (optional, but validate if provided)
  check('mediaDestination')
    .if(check('cameraMode').isIn(['photo', 'video', 'streaming']))
    .optional({ checkFalsy: true }) // Allow blank inputs (to save to MEDIA_ROOT without a subdir)
    .isString()
    .trim()
    .customSanitizer(dest => {
      // For ease of use:
      // If the user pasted the full absolute media path, strip it down to just the folder name
      if (dest.startsWith(MEDIA_ROOT)) {
        dest = dest.slice(MEDIA_ROOT.length);
      }
      // Also for ease of use:
      // Strip leading slashes so that if an absolute path is entered
      // by mistake, it's converted to a relative path instead of being rejected
      return dest.replace(/^[\/\\]+/, '');
    })
      // Check for path traversal attemptsa and null characters
    .custom(dest => {
      if (dest.includes('\0')) {
        throw new Error('Media Destination contains invalid characters');
      }
      if (dest.includes('..')) {
        throw new Error('Directory traversal is not allowed');
      }
      // Final check that an absolute path didn't make it through the sanitizer
      if (path.isAbsolute(dest)) {
        throw new Error('Media Destination must be a relativefolder name, not an absolute path');
      }
      return true;
    })
], (req, res) => {
  console.log("--- Received /api/camera/start request ---");
  const errors = validationResult(req);

  if (!errors.isEmpty()) {
 console.error('Validation failed for /api/camera/start:', errors.array());
    return res.status(422).json({ error: 'Invalid media destination', details: errors.array() });
  }

  if (req.body.cameraMode === 'streaming') {
    const problems = videoStream.validateStreamingRequest(req.body, vManager.visionBuffer);
    if (problems.length > 0) {
      console.error('Invalid stream or vision settings in /api/camera/start:', problems);
      return res.status(422).json({ error: problems.join('. '), details: problems });
    }
  }

  const mode = req.body.cameraMode;
  vManager.cameraMode = mode;
  vManager.useCameraHeartbeat = req.body.useCameraHeartbeat;

// Sanitize the user-provided media destination
  let safeMediaDestination = null;
    if (req.body.mediaDestination) {

      // Force the input into a string format
      const userInput = String(req.body.mediaDestination);

      // Explicitly check for traversal strings inline
      if (userInput.includes('..') || userInput.includes('\0')) {
        return res.status(403).json({ error: 'Path traversal characters detected' });
      }

      const targetPath = path.join(MEDIA_ROOT, userInput);

      const relative = path.relative(MEDIA_ROOT, targetPath);
      // Double-check strict path boundaries to prevent any evasion
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return res.status(403).json({ error: 'Invalid media destination path boundaries' });
      }

      // Store only the path relative to the media directory
      safeMediaDestination = relative === '.' ? '' : relative;
      
    }

  // Map incoming request to the internal settings objects used by videostream.js.
  // Streaming and Video Recording are independent pipelines/settings objects
  // (video-server.py/GStreamer vs photovideo.py/Picamera2), so a save in one
  // mode must not overwrite the other's saved device/resolution/fps/etc.
  if (mode === 'streaming') {
    const stream = videoStream.streamFromBody(req.body);
    vManager.videoSettings = {
      device: req.body.videoDevice,
      height: parseInt(req.body.height, 10),
      width: parseInt(req.body.width, 10),
      format: req.body.format,
      bitrate: parseInt(req.body.bitrate, 10),
      fps: parseInt(req.body.fps, 10),
      rotation: parseInt(req.body.rotation, 10),
      transport: videoStream.transportFromBody(req.body),
      streamWidth: stream.width,
      streamHeight: stream.height,
      streamFps: stream.fps,
      useUDPIP: req.body.useUDPIP,
      useUDPPort: parseInt(req.body.useUDPPort, 10),
      useTimestamp: req.body.useTimestamp === true || req.body.useTimestamp === 'true',
      mavStreamSelected: req.body.mavStreamSelected,
      compression: req.body.compression,
      mediaDestination: safeMediaDestination,
      customRTSPSource: req.body.customRTSPSource,
      recordLocally: req.body.recordLocally === true || req.body.recordLocally === 'true'
    };
    vManager.visionBuffer = videoStream.visionFromBody(req.body, vManager.visionBuffer);
  } else if (mode === 'video') {
    vManager.videoRecordSettings = {
      device: req.body.videoDevice,
      isRecording: false,
      height: parseInt(req.body.height, 10),
      width: parseInt(req.body.width, 10),
      format: req.body.format,
      bitrate: parseInt(req.body.bitrate, 10),
      fps: parseInt(req.body.fps, 10),
      rotation: parseInt(req.body.rotation, 10),
      mediaDestination: safeMediaDestination,
      customRTSPSource: req.body.customRTSPSource
    };
  } else if (mode === 'photo') {
    vManager.stillSettings = {
      device: req.body.stillDevice,
      width: parseInt(req.body.stillWidth, 10),
      height: parseInt(req.body.stillHeight, 10),
      format: req.body.stillFormat,
      mediaDestination: safeMediaDestination
    };
  }

  // Persist the selected media destination and mode settings immediately.
  vManager.saveSettings();

  vManager.startCamera((err, result) => {
    res.setHeader('Content-Type', 'application/json');
    if (err) {
      // Use %s for the mode variable so it is treated as data, not a format string
      console.error(`Error starting camera in %s mode:`, mode, err);
      return res.status(500).json({ error: err.message || err });
    }
    res.send(JSON.stringify({ ...result, error: null }));
  });
});

// POST to STOP the currently active camera mode
app.post('/api/camera/stop', authenticateToken, (req, res) => {
  vManager.stopCamera(true, (err, active) => {
    res.setHeader('Content-Type', 'application/json');
    if (err) {
      console.error('Error stopping camera:', err);
      return res.status(500).json({ error: 'Failed to stop camera cleanly' });
    }
    res.send(JSON.stringify({ active: active, error: null }));
  });
});

app.use(createNetworkRouter({ networkManager, authenticateToken }))
app.use(createSystemRouter({ systemIdentity: createSystemIdentity(), authenticateToken }))
app.use(createTerminalRouter({ terminalSystem, authenticateToken, terminalLogs: createTerminalLogs({ listPanes: () => terminalSystem.listPanes() }) }))

// Pass GUI requests to the React app only in production mode
if (process.env.NODE_ENV !== 'development')
{
  app.get(['/', '/controller', '/about', '/network',
          '/video', '/vpn', '/ntrip', '/cloud', '/flightlogs',
          '/apclients', '/adhoc', '/logoutconfirm', '/users', '/device', '/ppp', '/terminal'], (req, res) => {
    res.sendFile(path.join(__dirname, '..', '/build/index.html'))
  })
}

module.exports = app;

// Only start the server if this file is being run directly (not imported)
if (require.main === module) {
  const port = process.env.PORT || 3001;
  http.listen(port, () => {
    console.log(`Server running on port ${port}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'production'}`);
    console.log('Press Ctrl+C to stop');
    oomWatch.start()
  });
}

