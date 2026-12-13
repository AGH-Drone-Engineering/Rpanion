// Imported by ground-station/
const fs = require('fs')
const path = require('path')

const WFB_DRIVER = 'rtl88x2eu'

function detectCards (sysClassNet = '/sys/class/net') {
  let names
  try {
    names = fs.readdirSync(sysClassNet)
  } catch (_) {
    return []
  }
  return names.filter(name => {
    try {
      return path.basename(fs.readlinkSync(path.join(sysClassNet, name, 'device', 'driver'))) === WFB_DRIVER
    } catch (_) {
      return false
    }
  })
}

function isWfbInterface (name, sysClassNet = '/sys/class/net') {
  return name.includes('wfb') || detectCards(sysClassNet).includes(name)
}

module.exports = { WFB_DRIVER, detectCards, isWfbInterface }
