/*
 VPN management. Currently supports Zerotier and Wireguard
*/
const fs = require('fs')
const path = require('path')
const { exec, execFile } = require('child_process')
const logpaths = require('./paths.js')

const config = { wireguardDir: '/etc/wireguard' }
const WIREGUARD_EXTENSIONS = ['.conf', '.config']
// wg-quick interface name limit
const WIREGUARD_NAME = /^[a-zA-Z0-9_-]{1,15}$/

function getVPNStatusZerotier (errpass, callback) {
  execFile('which', ['zerotier-cli'], (errorzt, stdoutzt, stderrzt) => {
    // which returns exit code 1 when binary not found (stderr is empty)
    if (errorzt !== null || stdoutzt.toString().trim() === '') {
      console.log('ZT not installed:', errorzt?.code || 'binary not found')
      return callback(null, { installed: false, status: false, text: JSON.parse('[]') })
    }
    
    exec('sudo zerotier-cli info && sudo zerotier-cli listnetworks -j', (error, stdout, stderr) => {
      if (stderr.toString().trim() !== '') {
        console.log(`exec error3: ${error}`)
        return callback(stderr.toString().trim(), { installed: false, status: false, text: JSON.parse('[]') })
      } else {
        // zerotier's in JSON format anyway, so just pipe through
        if (stdout.search('connection failed') > -1) {
          return callback(error, { installed: true, status: false, text: JSON.parse('[]') })
        } else {
          const infoout = stdout.slice(0, stdout.indexOf('[\n]'))
          const networkout = stdout.slice(stdout.indexOf('\n') + 1)
          const isOnline = infoout.search('ONLINE') > -1 || infoout.search('TUNNELED') > -1
          return callback(errpass, { installed: true, status: isOnline, text: JSON.parse(networkout) })
        }
      }
    })
  })
}

function addZerotier (network, callback) {
  console.log('Adding: ' + network)
  execFile('sudo', ['zerotier-cli', 'join', network], (error, stdout, stderr) => {
    if (stderr.toString().trim() !== '') {
      console.error(`exec error: ${error}`)
      return getVPNStatusZerotier(stderr.toString().trim(), callback)
    } else if (stdout.search('200 join OK') > -1) {
      return getVPNStatusZerotier(null, callback)
    } else {
      return getVPNStatusZerotier(stdout.toString().trim(), callback)
    }
  })
}

function removeZerotier (network, callback) {
  console.log('Removing: ' + network)
  execFile('sudo', ['zerotier-cli', 'leave', network], (error, stdout, stderr) => {
    if (stderr.toString().trim() !== '') {
      console.error(`exec error: ${error}`)
      return getVPNStatusZerotier(stderr.toString().trim(), callback)
    } else if (stdout.search('200 leave OK') > -1) {
      return getVPNStatusZerotier(null, callback)
    } else {
      return getVPNStatusZerotier(stdout.toString().trim(), callback)
    }
  })
}

function addWireguardProfile (filename, tmpfilepath, callback) {
  const parsed = path.parse(path.basename(filename))
  let err = null
  if (!WIREGUARD_EXTENSIONS.includes(parsed.ext)) {
    err = 'Bad extension'
  } else if (!WIREGUARD_NAME.test(parsed.name)) {
    err = 'Bad profile name: use up to 15 letters, digits, _ or -'
  }
  if (err) {
    console.log(err)
    return fs.rm(tmpfilepath, { force: true }, () => callback(err))
  }

  // wg-quick only reads <name>.conf
  const dest = path.join(config.wireguardDir, parsed.name + '.conf')
  fs.copyFile(tmpfilepath, dest, (copyErr) => {
    fs.rm(tmpfilepath, { force: true }, () => {
      if (copyErr) {
        console.error(`copy error: ${copyErr}`)
        return callback(copyErr.message)
      }
      fs.chmod(dest, 0o600, (chmodErr) => callback(chmodErr ? chmodErr.message : null))
    })
  })
}

function activateWireguardProfile (filename, callback) {
  // activate a wireguard profile
  const profile = path.parse(filename).name
  execFile('sudo', ['wg-quick', 'up', profile], (errorw, stdoutw) => {
    execFile('sudo', ['systemctl', 'enable', 'wg-quick@' + profile], (error, stdout) => {
      if (error !== null || errorw !== null) {
        console.error(`exec error: ${error} ${errorw}`)
        let errstr = (error !== null ? error.toString().trim() : '') + (errorw !== null ? errorw.toString().trim() : '')
        getVPNStatusWireguard(errstr, (stderrnot, statusJSON) => {
          return callback(stderrnot, statusJSON)
        })
      } else if (stdout.toString().includes('does not exist') === true) {
        console.error(`exec error2: ${stdout} ${stdoutw}`)
        getVPNStatusWireguard(stdout.toString().trim() + stdoutw.toString().trim(), (stderrnot, statusJSON) => {
          return callback(stderrnot, statusJSON)
        })
      } else {
        getVPNStatusWireguard(null, (stderrnot, statusJSON) => {
          return callback(null, statusJSON)
        })
      }
    })
  })
}

function deactivateWireguardProfile (filename, callback) {
  // deactivate a wireguard profile

  const profile = path.parse(filename).name
    execFile('sudo', ['systemctl', 'disable', 'wg-quick@' + profile], (error, stdout) => {
      execFile('sudo', ['wg-quick', 'down', profile], (errorw, stdoutw) => {
        if (error !== null || errorw !== null) {
        console.error(`exec error: ${error} ${errorw}`)
        let errstr = (error !== null ? error.toString().trim() : '') + (errorw !== null ? errorw.toString().trim() : '')
        getVPNStatusWireguard(errstr, (stderrnot, statusJSON) => {
          return callback(stderrnot, statusJSON)
        })
      } else if (stdout.toString().includes('does not exist') === true) {
        console.error(`exec error: ${stdout} ${stdoutw}`)
        getVPNStatusWireguard(stdout.toString().trim() + stdoutw.toString().trim(), (stderrnot, statusJSON) => {
          return callback(stderrnot, statusJSON)
        })
      } else {
        getVPNStatusWireguard(null, (stderrnot, statusJSON) => {
          return callback(null, statusJSON)
        })
      }
    })
  })
}

function deleteWireguardProfile (filename, callback) {
  const wgprofile = path.basename(filename)

  if (!WIREGUARD_EXTENSIONS.includes(path.extname(wgprofile))) {
    console.log('Bad extension')
    return getVPNStatusWireguard(null, (stderrnot, statusJSON) => {
      return callback('Bad extension', statusJSON)
    })
  }

  fs.rm(path.join(config.wireguardDir, wgprofile), (error) => {
    if (error) {
      console.error(`rm error: ${error}`)
    }
    getVPNStatusWireguard(null, (stderrnot, statusJSON) => {
      return callback(error ? error.message : null, statusJSON)
    })
  })
}

function getVPNStatusWireguard (errpass, callback) {
  // get status of VPN
  execFile('which', ['wg-quick'], (errorwg, stdoutwg, stderrwg) => {
    // check if installed
    if (errorwg !== null || stdoutwg.toString().trim() === '') {
      console.log('Wireguard not installed:', errorwg?.code || 'binary not found')
      return callback(null, { installed: false, status: false, text: JSON.parse('[]') })
    } else {
      const pythonPath = logpaths.getPythonPath()
      execFile(pythonPath, ['./python/wireguardconfig.py'], (error, stdout, stderr) => {
        if (error !== null) {
          console.error(`exec error: ${error}`)
          return callback(stderr, { installed: false, status: false, text: JSON.parse('[]') })
        } else {
          // output in JSON format anyway, so just pipe through
          console.log(stdout)
          return callback(errpass, { installed: true, status: true, text: JSON.parse(stdout) })
        }
      })
    }
  })
}

module.exports = {
  config,
  getVPNStatusZerotier,
  getVPNStatusWireguard,
  addZerotier,
  removeZerotier,
  addWireguardProfile,
  deleteWireguardProfile,
  activateWireguardProfile,
  deactivateWireguardProfile
}
