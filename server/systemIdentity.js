/*
 * Device name (hostname, mDNS name and optionally the WiFiAP SSID) and SSH password.
 * Changes go through the root helper /usr/local/sbin/rpanion-system, the
 * only command allowed through sudoers for this. Validation rules match
 * the helper's valid_device_name().
 */
const childProcess = require('child_process')
const os = require('os')
const nmcli = require('./nmcli')

const HELPER = '/usr/local/sbin/rpanion-system'
const SSH_USER = 'pi'
// The device name can also become the AP SSID, which is limited to 32 bytes
const DEVICE_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/
const DEVICE_NAME_RULES = 'Device name must be 1-32 characters: lowercase letters, digits and hyphens, ' +
  'not starting or ending with a hyphen, not only digits, not "localhost"'
const MIN_PASSWORD_LENGTH = 8
// nss-mdns waits up to 5 s for a name nobody answers; hosts that hold a name reply well within this
const MDNS_LOOKUP_MS = 3000
const MAX_PASSWORD_LENGTH = 64

// All-digit names are read as IPv4 numbers by inet_aton()
function isValidDeviceName (name) {
  return typeof name === 'string' && DEVICE_NAME_RE.test(name) && name !== 'localhost' && !/^[0-9]+$/.test(name)
}

function invalid (message, status = 422) {
  const error = new Error(message)
  error.status = status
  return error
}

// IPv4 addresses answering for <name>.local (through nss-mdns); [] when none answers in time
function lookupMdns (name) {
  return new Promise((resolve) => {
    childProcess.execFile('getent', ['ahostsv4', `${name}.local`], { timeout: MDNS_LOOKUP_MS }, (err, stdout) => {
      if (err) return resolve([])
      resolve([...new Set(String(stdout).split('\n').map(line => line.split(/\s+/)[0]).filter(Boolean))])
    })
  })
}

// SSIDs of saved Wi-Fi profiles that are not access points; [] when nmcli fails
async function savedClientSsids () {
  try {
    const out = await nmcli.run(['-t', '-f', 'UUID,TYPE', 'connection', 'show'])
    const ssids = []
    for (const line of out.split('\n').filter(Boolean)) {
      const [uuid, type] = nmcli.parseTerseRow(line)
      if (type !== '802-11-wireless') continue
      const [mode = '', ssid = ''] = (await nmcli.run(['-e', 'no', '-g', '802-11-wireless.mode,802-11-wireless.ssid', 'connection', 'show', 'uuid', uuid])).split('\n')
      if (mode !== 'ap' && ssid) ssids.push(ssid)
    }
    return ssids
  } catch {
    return []
  }
}

function ownAddresses () {
  return Object.values(os.networkInterfaces()).flat().map(a => a.address)
}

function createSystemIdentity ({ execFile = childProcess.execFile, getHostname = os.hostname, lookup = lookupMdns, getOwnAddresses = ownAddresses, listClientSsids = savedClientSsids } = {}) {
  // input is written to the helper's stdin so passwords stay out of argv
  const runHelper = (args, input) => new Promise((resolve, reject) => {
    // -n: fail instead of waiting for a password when the sudoers rule is missing
    const child = execFile('sudo', ['-n', HELPER, ...args], (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || '').trim() || err.message))
      }
      resolve(stdout)
    })
    if (input !== undefined) {
      child.stdin.end(input + '\n')
    }
  })

  return {
    getIdentity () {
      return { hostname: getHostname(), sshUser: SSH_USER }
    },

    async setHostname (name, { updateApSsid = false } = {}) {
      if (!isValidDeviceName(name)) {
        throw invalid(DEVICE_NAME_RULES)
      }
      // an AP with the SSID of a network this device or its users join breaks the fallback
      if (updateApSsid) {
        const clash = (await listClientSsids()).find(ssid => ssid.toLowerCase() === name)
        if (clash) {
          throw invalid(`Access point SSID ${name} would match the saved Wi-Fi network ${clash}. Choose another name, or keep the current SSID.`, 409)
        }
      }
      // avahi would rename this host to <name>-2.local on a conflict
      if (name !== getHostname()) {
        const own = new Set(getOwnAddresses())
        const other = (await lookup(name)).find(address => !own.has(address))
        if (other) {
          throw invalid(`${name}.local is already used by ${other} on the network. Choose another name.`, 409)
        }
      }
      await runHelper(updateApSsid ? ['hostname', name, '--ap'] : ['hostname', name])
    },

    async setSshPassword (password) {
      if (typeof password !== 'string' ||
          password.length < MIN_PASSWORD_LENGTH ||
          password.length > MAX_PASSWORD_LENGTH ||
          /[\x00-\x1f\x7f]/.test(password)) {
        throw invalid(`SSH password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters without control characters`)
      }
      await runHelper(['sshpassword'], password)
    }
  }
}

module.exports = { createSystemIdentity, isValidDeviceName, DEVICE_NAME_RULES, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH }
