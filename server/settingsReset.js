const childProcess = require('child_process')
const fs = require('fs')
const path = require('path')

// Match the sudoers rules in server/rpanion-sudoers and deploy/configure_system.sh
const RESTART_CMD = ['/usr/bin/systemctl', 'restart', '--no-block', 'rpanion-server']
const SYSTEM_RESET_CMD = ['/usr/local/sbin/rpanion-system', 'factoryreset']

// Cloud upload key and known hosts
const SSH_FILES = ['id_rsa', 'id_rsa.pub', 'known_hosts', 'known_hosts.old']

function createSettingsReset ({
  settingsPath, usersPath, factoryUsersPath, sshDir,
  execFile = childProcess.execFile, readFile = fs.readFileSync, writeFile = fs.writeFileSync, rm = fs.rmSync
}) {
  // -n: fail instead of waiting for a password when the sudoers rule is missing
  const sudo = (args) => new Promise((resolve) => {
    execFile('sudo', ['-n', ...args], (err, stdout, stderr) => resolve(err ? (String(stderr || '').trim() || err.message) : null))
  })

  return {
    // Image defaults; resolves { restarting, systemError }. systemError: the system part failed or is not permitted
    async reset () {
      writeFile(settingsPath, '{}')
      if (path.resolve(usersPath) !== path.resolve(factoryUsersPath)) {
        writeFile(usersPath, readFile(factoryUsersPath, 'utf8'))
      }
      for (const name of SSH_FILES) rm(path.join(sshDir, name), { force: true })
      const systemError = await sudo(SYSTEM_RESET_CMD)
      const restarting = (await sudo(['-l', ...RESTART_CMD])) === null
      return { restarting, systemError }
    },

    async restart () {
      return (await sudo(RESTART_CMD)) === null
    }
  }
}

module.exports = { createSettingsReset, RESTART_CMD, SYSTEM_RESET_CMD }
