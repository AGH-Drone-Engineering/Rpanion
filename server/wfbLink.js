// Imported by ground-station/
const crypto = require('crypto')

const BUNDLE_MAX_BYTES = 16384
const KEY_BYTES = 64
const TXPOWER_MAX = 3150
const POWER = {
  usb: { default: 500, ceiling: 800 },
  external: { default: 1500, ceiling: TXPOWER_MAX }
}
const PHY_KBPS = [6500, 13000, 19500, 26000, 39000, 52000, 58500, 65000]

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max

function radioError (r) {
  if (r === null || typeof r !== 'object') return 'Missing radio section'
  if (!isInt(r.channel, 1, 7125)) return 'Invalid channel'
  if (r.bandwidth !== 10 && r.bandwidth !== 20) return 'Invalid bandwidth'
  if (typeof r.region !== 'string' || !/^[A-Z0-9]{2}$/.test(r.region)) return 'Invalid region'
  if (!isInt(r.mcs, 0, 7)) return 'Invalid mcs'
  if (!isInt(r.stbc, 0, 3)) return 'Invalid stbc'
  if (r.ldpc !== 0 && r.ldpc !== 1) return 'Invalid ldpc'
  if (typeof r.short_gi !== 'boolean') return 'Invalid short_gi'
  return null
}

function parseBundle (text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > BUNDLE_MAX_BYTES) {
    throw new Error('Bundle too large')
  }
  let o
  try {
    o = JSON.parse(text)
  } catch (e) {
    throw new Error('Bundle is not valid JSON')
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) {
    throw new Error('Bundle must be a JSON object')
  }
  if (o.format !== 'rpanion-wfb/1') throw new Error('Unsupported bundle format')
  if (!isInt(o.drone, 1, 254)) throw new Error('Invalid drone number')
  if (typeof o.link_domain !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(o.link_domain)) {
    throw new Error('Invalid link_domain')
  }
  const rerr = radioError(o.radio)
  if (rerr) throw new Error(rerr)
  const r = o.radio
  const m = typeof o.tunnel_ifaddr === 'string' && /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(o.tunnel_ifaddr)
  if (!m || m.slice(1, 5).some(p => Number(p) > 255) || Number(m[5]) < 8 || Number(m[5]) > 30) {
    throw new Error('Invalid tunnel_ifaddr')
  }
  if (typeof o.wfb_version !== 'string' || o.wfb_version.length > 64) throw new Error('Invalid wfb_version')
  if (o.codec !== 'H264' && o.codec !== 'H265') throw new Error('Invalid codec')
  if (o.video_max_kbps !== null && !isInt(o.video_max_kbps, 0, 100000)) throw new Error('Invalid video_max_kbps')
  const b64 = o.drone_key
  const key = typeof b64 === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null
  if (key === null || key.length !== KEY_BYTES) throw new Error('Invalid drone key')

  return {
    bundle: {
      format: o.format,
      drone: o.drone,
      link_domain: o.link_domain,
      radio: {
        channel: r.channel,
        bandwidth: r.bandwidth,
        region: r.region,
        mcs: r.mcs,
        stbc: r.stbc,
        ldpc: r.ldpc,
        short_gi: r.short_gi
      },
      tunnel_ifaddr: o.tunnel_ifaddr,
      wfb_version: o.wfb_version,
      codec: o.codec,
      video_max_kbps: o.video_max_kbps
    },
    key
  }
}

const pyBool = (v) => (v ? 'True' : 'False')

// Same value as the fingerprint on the ground station Link page
function radioFingerprint (bundle) {
  const r = bundle.radio
  const s = `WIFI_CHANNEL=${r.channel}|BANDWIDTH=${r.bandwidth}|WIFI_REGION=${r.region}|MCS_INDEX=${r.mcs}|` +
    `STBC=${r.stbc}|LDPC=${r.ldpc}|SHORT_GI=${pyBool(r.short_gi)}|LINK_DOMAIN=${bundle.link_domain}|`
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
}

function keyHash (key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function linkBudgetKbps (radio) {
  const bw = radio.bandwidth === 10 ? 0.5 : 1
  const gi = radio.short_gi ? 10 / 9 : 1
  return Math.floor(PHY_KBPS[radio.mcs] * bw * gi * 0.4 * 8 / 12)
}

const USB_POWER_TEXT = 'USB power allows at most 800 mBm: higher TX power draws more current than a USB port supplies. Set Source to External for more.'

function powerError (source, txpower) {
  if (!Object.prototype.hasOwnProperty.call(POWER, source)) return 'Invalid power source'
  if (!isInt(txpower, 0, TXPOWER_MAX)) return `TX power must be 0 to ${TXPOWER_MAX} mBm`
  if (source === 'usb' && txpower > POWER.usb.ceiling) return USB_POWER_TEXT
  return null
}

function applyArgs (bundle, txpower) {
  const r = bundle.radio
  return [r.channel, r.bandwidth, r.region, r.mcs, r.stbc, r.ldpc, pyBool(r.short_gi),
    bundle.link_domain, bundle.tunnel_ifaddr, txpower].map(String)
}

function tunnelAddress (bundle) {
  return bundle.tunnel_ifaddr.split('/')[0]
}

module.exports = {
  BUNDLE_MAX_BYTES,
  POWER,
  isInt,
  radioError,
  TXPOWER_MAX,
  parseBundle,
  radioFingerprint,
  keyHash,
  linkBudgetKbps,
  powerError,
  applyArgs,
  tunnelAddress
}
