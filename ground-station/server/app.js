const express = require('express')
const os = require('os')
const path = require('path')
const RateLimit = require('express-rate-limit')
const createNetworkRouter = require('../../server/routes/network')
const createGsRouter = require('./routes/gs')

function createApp ({ auth, gsManager, networkManager, networkClients, staticDir }) {
  const app = express()
  app.use(RateLimit({
    windowMs: 1 * 60 * 1000,
    max: 600,
    message: { error: 'Too many requests, please try again later.' }
  }))
  app.use(express.json())

  app.get('/api/devicename', (req, res) => res.json({ hostname: os.hostname() }))
  app.use(auth.router)
  app.use(createNetworkRouter({ networkManager, authenticateToken: auth.authenticateToken }))
  app.use(createGsRouter({ gsManager, auth }))

  app.get('/api/networkclients', auth.authenticateToken, (req, res) => {
    networkClients.getClients((err, apname, apclients) => {
      res.json({ error: err, apname, apclients })
    })
  })

  app.use(express.static(staticDir))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next()
    return res.sendFile(path.join(path.resolve(staticDir), 'index.html'))
  })

  return app
}

module.exports = createApp
