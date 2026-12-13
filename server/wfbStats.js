// Imported by ground-station/
const net = require('net')

// JSON API of wfb-server, profile drone ([drone] api_port in wfb-ng master.cfg)
const API_PORT = 8102
const STALE_MS = 3000
const RETRY_MS = 3000
const WINDOW_MS = 60000

// Packets from the GS over the last WINDOW_MS. wfb-ng lost = not recovered; out = delivered, FEC-recovered included.
// lost here = lost on air (wfb-ng lost + fec_rec), lossPct of the packets due (out + wfb-ng lost)
function lossWindow (history, now) {
  let unrecovered = 0
  let out = 0
  let fecRec = 0
  for (const h of history) {
    if (now - h.at >= WINDOW_MS) continue
    unrecovered += h.lost
    out += h.out
    fecRec += h.fecRec
  }
  const due = out + unrecovered
  const lost = unrecovered + fecRec
  return { lossPct: due > 0 ? Math.round(lost * 1000 / due) / 10 : null, lost, fecRec, windowS: WINDOW_MS / 1000 }
}

// Per-interval counters are packets.X[0]; the interval is log_interval from the settings message
function summarize (entries, intervalMs = 1000, now = Date.now(), history = []) {
  const fresh = [...entries.values()].filter(e => now - e.at < STALE_MS).map(e => e.msg)
  if (fresh.length === 0) return null
  const perSec = 1000 / intervalMs
  const ants = new Map()
  for (const m of fresh.filter(m => m.type === 'rx')) {
    for (const a of m.rx_ant_stats || []) {
      const e = ants.get(a.ant) || { ant: a.ant, pkts: 0, rssi: 0, snr: 0 }
      e.pkts += a.pkt_recv
      e.rssi += a.rssi_avg * a.pkt_recv
      e.snr += a.snr_avg * a.pkt_recv
      ants.set(a.ant, e)
    }
  }
  const antennas = [...ants.values()].filter(e => e.pkts > 0).sort((a, b) => a.ant - b.ant)
    .map(e => ({ ant: e.ant, rssi: Math.round(e.rssi / e.pkts), snr: Math.round(e.snr / e.pkts) }))
  const video = fresh.find(m => m.type === 'tx' && m.id === 'video tx')
  const kbps = (bytes) => Math.round(bytes * 8 * perSec / 1000)
  const temps = fresh.flatMap(m => Object.values(m.rf_temperature || {}))
  // packets.all: received on air in the last interval, FEC packets included
  const all = fresh.filter(m => m.type === 'rx').reduce((n, m) => n + ((m.packets.all && m.packets.all[0]) || 0), 0)
  return {
    antennas,
    rx: lossWindow(history, now),
    video: video
      ? { inKbps: kbps(video.packets.incoming_bytes[0]), airKbps: kbps(video.packets.injected_bytes[0]), dropped: Math.round(video.packets.dropped[0] * perSec) }
      : null,
    pps: Math.round(all * perSec),
    tempC: temps.length > 0 ? Math.max(...temps) : null
  }
}

class WfbStats {
  constructor ({ port = API_PORT, host = '127.0.0.1', connect = net.connect, retryMs = RETRY_MS } = {}) {
    this.port = port
    this.host = host
    this.connect = connect
    this.retryMs = retryMs
    this.entries = new Map()
    this.history = []
    this.intervalMs = 1000
    this.socket = null
    this.timer = null
    this.running = false
  }

  start () {
    if (this.running) return
    this.running = true
    this.open()
  }

  stop () {
    this.running = false
    clearTimeout(this.timer)
    this.timer = null
    if (this.socket) this.socket.destroy()
    this.socket = null
    this.entries.clear()
    this.history = []
  }

  open () {
    let buf = ''
    const socket = this.connect({ port: this.port, host: this.host })
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        this.handleLine(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null
      if (!this.running) return
      this.timer = setTimeout(() => this.open(), this.retryMs)
      this.timer.unref()
    })
  }

  handleLine (line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch (e) {
      return
    }
    if (msg.type === 'settings') {
      const ms = msg.settings && msg.settings.common && msg.settings.common.log_interval
      if (Number.isFinite(ms) && ms > 0) this.intervalMs = ms
    } else if ((msg.type === 'rx' || msg.type === 'tx') && typeof msg.id === 'string' && msg.packets) {
      const now = Date.now()
      this.entries.set(msg.id, { msg, at: now })
      if (msg.type === 'rx') {
        const p = msg.packets
        this.history.push({ at: now, lost: p.lost[0], out: p.out[0], fecRec: p.fec_rec[0] })
        while (this.history.length > 0 && now - this.history[0].at >= WINDOW_MS) this.history.shift()
      }
    }
  }

  summary (now = Date.now()) {
    return summarize(this.entries, this.intervalMs, now, this.history)
  }
}

module.exports = { WfbStats, summarize, lossWindow }
