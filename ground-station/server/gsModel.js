const fs = require('fs')
const path = require('path')
const wfb = require('../../server/wfbLink')

const DEFAULT_CONFIG = {
  radio: { channel: 165, bandwidth: 20, region: 'BO', mcs: 1, stbc: 1, ldpc: 0, short_gi: false },
  link_prefix: 'gs',
  power: { source: 'usb', txpower: 500 },
  drones: [{ n: 1, codec: 'H264' }]
}

const { isInt } = wfb
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function invalid (msg) {
  const e = new Error(msg)
  e.status = 422
  return e
}

function validateConfig (c) {
  if (!isObj(c)) throw invalid('Config must be an object')
  const rerr = wfb.radioError(c.radio)
  if (rerr) throw invalid(rerr)
  const r = c.radio
  if (typeof c.link_prefix !== 'string' || !/^[A-Za-z0-9_-]{1,28}$/.test(c.link_prefix)) {
    throw invalid('Invalid link prefix')
  }
  const p = c.power
  if (!isObj(p)) throw invalid('Invalid power')
  const powerError = wfb.powerError(p.source, p.txpower)
  if (powerError) throw invalid(powerError)
  if (!Array.isArray(c.drones) || c.drones.length < 1 || c.drones.length > 8) {
    throw invalid('Between 1 and 8 drones required')
  }
  const seen = new Set()
  const drones = c.drones.map((d) => {
    if (!isObj(d) || !isInt(d.n, 1, 254)) throw invalid('Invalid drone number')
    if (seen.has(d.n)) throw invalid('Duplicate drone number')
    seen.add(d.n)
    if (d.codec !== 'H264' && d.codec !== 'H265') throw invalid('Invalid codec')
    return { n: d.n, codec: d.codec }
  })
  return {
    radio: {
      channel: r.channel,
      bandwidth: r.bandwidth,
      region: r.region,
      mcs: r.mcs,
      stbc: r.stbc,
      ldpc: r.ldpc,
      short_gi: r.short_gi
    },
    link_prefix: c.link_prefix,
    power: { source: p.source, txpower: p.txpower },
    drones
  }
}

function loadConfig (file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return JSON.parse(JSON.stringify(DEFAULT_CONFIG))
    throw e
  }
  return validateConfig(JSON.parse(text))
}

function saveConfig (file, config) {
  const valid = validateConfig(config)
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(valid, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

const byN = (config) => [...config.drones].sort((a, b) => a.n - b.n)

function helperArgs (config) {
  const r = config.radio
  return [
    r.channel, r.bandwidth, r.region, r.mcs, r.stbc, r.ldpc, r.short_gi ? 'True' : 'False',
    config.power.txpower, config.link_prefix
  ].map(String).concat(byN(config).map(d => `${d.n}:${d.codec}`))
}

function videoMaxKbps (config, n) {
  const d = config.drones.find(x => x.n === n)
  if (!d) return null
  return Math.floor(wfb.linkBudgetKbps(config.radio) / config.drones.length)
}

function findDrone (config, n) {
  const d = config.drones.find(x => x.n === n)
  if (!d) {
    const e = new Error(`No drone ${n}`)
    e.status = 404
    throw e
  }
  return d
}

const linkDomain = (config, n) => `${config.link_prefix}${n}`

function makeBundle (config, n, droneKeyB64, wfbVersion) {
  const d = findDrone(config, n)
  return JSON.stringify({
    format: 'rpanion-wfb/1',
    drone: n,
    link_domain: linkDomain(config, n),
    radio: { ...config.radio },
    tunnel_ifaddr: `10.5.${n}.2/24`,
    wfb_version: wfbVersion,
    drone_key: droneKeyB64,
    codec: d.codec,
    video_max_kbps: videoMaxKbps(config, n)
  }, null, 2) + '\n'
}

function droneView (config, n, keyB64) {
  const d = findDrone(config, n)
  return {
    n,
    linkDomain: linkDomain(config, n),
    fingerprint: wfb.radioFingerprint({ radio: config.radio, link_domain: linkDomain(config, n) }),
    keyHash: keyB64 ? wfb.keyHash(Buffer.from(keyB64, 'base64')) : null,
    codec: d.codec,
    videoMaxKbps: videoMaxKbps(config, n)
  }
}

module.exports = {
  DEFAULT_CONFIG,
  validateConfig,
  loadConfig,
  saveConfig,
  helperArgs,
  videoMaxKbps,
  makeBundle,
  droneView
}
