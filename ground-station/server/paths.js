const path = require('path')

const isDev = process.env.NODE_ENV === 'development'
const CONFIG_DIR = isDev ? path.join(__dirname, '..', 'dev-config') : '/etc/rpanion-gs/app'

module.exports = {
  CONFIG_DIR,
  gsFile: path.join(CONFIG_DIR, 'gs.json'),
  usersFile: path.join(CONFIG_DIR, 'user.json'),
  settingsFile: path.join(CONFIG_DIR, 'settings.json'),
  HELPER: '/usr/local/sbin/rpanion-gs-system'
}
