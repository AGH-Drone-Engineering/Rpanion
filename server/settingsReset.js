const childProcess = require('child_process')
const fs = require('fs')

// Matches the sudoers rule in debian/postinst and deploy/configure_system.sh
const RESTART_CMD = ['/usr/bin/systemctl', 'restart', '--no-block', 'rpanion-server']

// Top-level sections kept by the reset; Ethernet aliases also live in /etc/default/rpanion-eth-alias
const KEPT_SECTIONS = ['ethernet']

function keptSettings (text) {
  try {
    const current = JSON.parse(text)
    const kept = {}
    for (const key of KEPT_SECTIONS) {
      if (current && current[key] !== undefined) kept[key] = current[key]
    }
    return kept
  } catch {
    return {}
  }
}

function createSettingsReset ({ settingsPath, execFile = childProcess.execFile, readFile = fs.readFileSync, writeFile = fs.writeFileSync }) {
  // -n: fail instead of waiting for a password when the sudoers rule is missing
  const sudo = (args) => new Promise((resolve) => {
    execFile('sudo', ['-n', ...args], (err) => resolve(!err))
  })

  return {
    // Clears the settings file except KEPT_SECTIONS; resolves true when sudoers permits the service restart
    async reset () {
      let current = ''
      try {
        current = readFile(settingsPath, 'utf8')
      } catch {}
      writeFile(settingsPath, JSON.stringify(keptSettings(current)))
      return sudo(['-l', ...RESTART_CMD])
    },

    restart () {
      return sudo(RESTART_CMD)
    }
  }
}

module.exports = { createSettingsReset, RESTART_CMD }
