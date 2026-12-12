const express = require('express')
const fileUpload = require('express-fileupload')
const { BUNDLE_MAX_BYTES } = require('../wfbLink')

function createWfbRouter ({ wfbManager, authenticateToken }) {
  const router = express.Router()

  const bundleUpload = fileUpload({
    limits: { fileSize: BUNDLE_MAX_BYTES, files: 1 },
    abortOnLimit: true,
    useTempFiles: false
  })

  const status = async (req) => {
    const s = await wfbManager.getStatus()
    const tunnel = wfbManager.tunnelIp()
    const local = String(req.socket.localAddress || '').replace(/^::ffff:/, '')
    return { ...s, viaTunnel: tunnel !== null && local === tunnel }
  }

  const reply = (handler) => async (req, res) => {
    try {
      await handler(req)
      res.json(await status(req))
    } catch (err) {
      res.status(422).json({ error: err.message })
    }
  }

  router.get('/api/wfb', authenticateToken, reply(async () => {}))

  router.post('/api/wfb/bundle', authenticateToken, bundleUpload, reply(async (req) => {
    const file = req.files && req.files.bundle
    if (!file || Array.isArray(file)) throw new Error('No bundle file uploaded')
    await wfbManager.installBundle(file.data.toString('utf8'))
  }))

  router.post('/api/wfb/power', authenticateToken, reply(async (req) => {
    await wfbManager.setPower(req.body.powerSource, req.body.txpower)
  }))

  router.post('/api/wfb/enabled', authenticateToken, reply(async (req) => {
    if (typeof req.body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
    await wfbManager.setEnabled(req.body.enabled)
  }))

  return router
}

module.exports = createWfbRouter
