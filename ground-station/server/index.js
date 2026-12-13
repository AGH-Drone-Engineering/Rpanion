const fs = require('fs')
const http = require('http')
const path = require('path')
const settings = require('settings-store')
const paths = require('./paths')

if (!fs.existsSync(paths.CONFIG_DIR)) {
  console.error(`${paths.CONFIG_DIR} is missing, run ground-station/install.sh`)
  process.exit(1)
}

settings.init({
  appName: 'Rpanion-gs',
  reverseDNS: 'com.server.rpanion-gs',
  filename: paths.settingsFile
})

const { createAuth } = require('../../server/auth')
const networkManager = require('../../server/networkManager')
const networkClients = require('../../server/networkClients')
const GsManager = require('./gsManager')
const createApp = require('./app')

const auth = createAuth({
  secret: process.env.RPANION_SECRET_KEY,
  usersFile: paths.usersFile
})
const gsManager = new GsManager({ configPath: paths.gsFile, settings })
gsManager.start()

const app = createApp({
  auth,
  gsManager,
  networkManager,
  networkClients,
  staticDir: path.join(__dirname, '..', 'build')
})

const port = Number(process.env.PORT) || 80
http.createServer(app).listen(port, () => console.log(`Ground station listening on ${port}`))
