/*
 * HTTP routes for ZeroTier networks and WireGuard profiles.
 */
const express = require('express')
const fileUpload = require('express-fileupload')
const fs = require('fs')
const os = require('os')
const { check, validationResult } = require('express-validator')

const WIREGUARD_MAX_BYTES = 64 * 1024

function createVpnRouter ({ vpnManager, authenticateToken }) {
  const router = express.Router()

  const wireguardUpload = fileUpload({
    limits: { fileSize: WIREGUARD_MAX_BYTES, files: 1 },
    useTempFiles: true,
    tempFileDir: os.tmpdir(),
    tempFilePermissions: 0o600,
    safeFileNames: true,
    preserveExtension: 6
  })

  const profileCheck = [check('network').not().isEmpty().not().contains(';').not().contains('\'').not().contains('"').trim()]

  const validate = (req, res, path) => {
    const errors = validationResult(req)
    if (errors.isEmpty()) {
      return true
    }
    console.log(`Bad POST vars in ${path}`, { message: JSON.stringify(errors.array()) })
    res.status(422).json({ error: JSON.stringify(errors.array()) })
    return false
  }

  const sendZerotier = (res) => (stderr, statusJSON) => res.json({ error: stderr, statusZerotier: statusJSON })
  const sendWireguard = (res) => (stderr, statusJSON) => res.json({ error: stderr, statusWireguard: statusJSON })

  router.get('/api/vpnzerotier', authenticateToken, (req, res) => {
    vpnManager.getVPNStatusZerotier(null, sendZerotier(res))
  })

  router.post('/api/vpnzerotieradd', authenticateToken, [check('network').isAlphanumeric()], (req, res) => {
    if (validate(req, res, '/api/vpnzerotieradd')) {
      vpnManager.addZerotier(req.body.network, sendZerotier(res))
    }
  })

  router.post('/api/vpnzerotierdel', authenticateToken, [check('network').isAlphanumeric()], (req, res) => {
    if (validate(req, res, '/api/vpnzerotierdel')) {
      vpnManager.removeZerotier(req.body.network, sendZerotier(res))
    }
  })

  router.get('/api/vpnwireguard', authenticateToken, (req, res) => {
    vpnManager.getVPNStatusWireguard(null, sendWireguard(res))
  })

  router.post('/api/vpnwireguardprofileadd', authenticateToken, wireguardUpload, (req, res) => {
    const file = req.files?.wgprofile
    if (!file || Array.isArray(file)) {
      console.log("Couldn't upload")
      return res.json({ error: 'Bad wireguard profile' })
    }
    if (file.truncated) {
      fs.rm(file.tempFilePath, { force: true }, () => {})
      return res.status(413).json({ error: `Wireguard profile larger than ${WIREGUARD_MAX_BYTES / 1024} KiB` })
    }

    vpnManager.addWireguardProfile(file.name, file.tempFilePath, (err) => {
      if (err) {
        console.log('Error in /api/vpnwireguardprofileadd', { message: err })
        return res.json({ error: err })
      }
      vpnManager.getVPNStatusWireguard(null, sendWireguard(res))
    })
  })

  router.post('/api/vpnwireguardactivate', authenticateToken, profileCheck, (req, res) => {
    if (validate(req, res, '/api/vpnwireguardactivate')) {
      vpnManager.activateWireguardProfile(req.body.network, sendWireguard(res))
    }
  })

  router.post('/api/vpnwireguarddeactivate', authenticateToken, profileCheck, (req, res) => {
    if (validate(req, res, '/api/vpnwireguarddeactivate')) {
      vpnManager.deactivateWireguardProfile(req.body.network, sendWireguard(res))
    }
  })

  router.post('/api/vpnwireguardelete', authenticateToken, profileCheck, (req, res) => {
    if (validate(req, res, '/api/vpnwireguardelete')) {
      vpnManager.deleteWireguardProfile(req.body.network, sendWireguard(res))
    }
  })

  return router
}

module.exports = createVpnRouter
