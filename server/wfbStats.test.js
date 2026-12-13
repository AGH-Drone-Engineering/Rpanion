const assert = require('assert')
const net = require('net')
const { WfbStats, summarize, lossWindow } = require('./wfbStats')

// Recorded from wfb-ng 26.8.27 drone profile, api_port 8102
const VIDEO_TX = { type: 'tx', id: 'video tx', packets: { fec_timeouts: [0, 0], incoming: [50, 97495], incoming_bytes: [131250, 11851649], injected: [75, 148077], injected_bytes: [197500, 39696793], dropped: [2, 2], truncated: [0, 0] }, rf_temperature: { 0: 37 }, tx_ant_stats: [{ ant: 255, pkt_sent: 75, pkt_drop: 0, lat_min: 4, lat_avg: 16, lat_max: 89 }] }
const MAVLINK_RX = { type: 'rx', id: 'mavlink rx', tx_wlan: 0, packets: { all: [3, 6263], all_bytes: [186, 389068], dec_err: [0, 0], session: [1, 1955], data: [2, 4308], uniq: [2, 4308], fec_rec: [1, 13], lost: [0, 30], bad: [0, 0], out: [1, 2170], out_bytes: [21, 48538] }, session: { fec_type: 'VDM_RS', fec_k: 1, fec_n: 2, epoch: 0 }, rx_ant_stats: [{ ant: 1, freq: 5825, mcs: 1, bw: 20, pkt_recv: 2, rssi_min: -82, rssi_avg: -82, rssi_max: -82, snr_min: 14, snr_avg: 15, snr_max: 15 }, { ant: 0, freq: 5825, mcs: 1, bw: 20, pkt_recv: 2, rssi_min: -79, rssi_avg: -79, rssi_max: -79, snr_min: 17, snr_avg: 18, snr_max: 18 }] }
const TUNNEL_RX = { type: 'rx', id: 'tunnel rx', tx_wlan: 0, packets: { all: [5, 11228], all_bytes: [200, 496010], dec_err: [0, 0], session: [1, 2135], data: [4, 9093], uniq: [4, 9093], fec_rec: [0, 25], lost: [2, 46], bad: [0, 0], out: [2, 4576], out_bytes: [0, 26763] }, session: { fec_type: 'VDM_RS', fec_k: 1, fec_n: 2, epoch: 0 }, rx_ant_stats: [{ ant: 1, freq: 5825, mcs: 1, bw: 20, pkt_recv: 6, rssi_min: -81, rssi_avg: -78, rssi_max: -77, snr_min: 17, snr_avg: 19, snr_max: 19 }] }

const entries = (...msgs) => new Map(msgs.map(m => [m.id, { msg: m, at: 1000 }]))

describe('wfbStats', function () {
  it('#summarize() per-antenna signal weighted by packets, losses, video rate', function () {
    const history = [{ at: 1000, lost: 2, out: 3, fecRec: 1 }]
    assert.deepStrictEqual(summarize(entries(VIDEO_TX, MAVLINK_RX, TUNNEL_RX), 1000, 1500, history), {
      antennas: [{ ant: 0, rssi: -79, snr: 18 }, { ant: 1, rssi: -79, snr: 18 }],
      rx: { lossPct: 60, lost: 3, fecRec: 1, windowS: 60 },
      video: { inKbps: 1050, airKbps: 1580, dropped: 2 },
      pps: 8,
      tempC: 37
    })
  })

  it('#lossWindow() sums the last 60 s, lost on air in percent of packets due', function () {
    const history = [
      { at: 0, lost: 50, out: 0, fecRec: 50 },
      { at: 30000, lost: 2, out: 300, fecRec: 4 },
      { at: 70000, lost: 7, out: 681, fecRec: 6 }
    ]
    assert.deepStrictEqual(lossWindow(history, 80000), { lossPct: 1.9, lost: 19, fecRec: 10, windowS: 60 })
    assert.deepStrictEqual(lossWindow([], 80000), { lossPct: null, lost: 0, fecRec: 0, windowS: 60 })
  })

  it('#summarize() scales counters to per second', function () {
    const s = summarize(entries(VIDEO_TX, TUNNEL_RX), 2000, 1500)
    assert.deepStrictEqual(s.video, { inKbps: 525, airKbps: 790, dropped: 1 })
    assert.strictEqual(s.pps, 3)
  })

  it('#summarize() no packets from GS: no antennas', function () {
    const quiet = { ...TUNNEL_RX, rx_ant_stats: [] }
    assert.deepStrictEqual(summarize(entries(quiet), 1000, 1500).antennas, [])
  })

  it('#summarize() null when stale or empty', function () {
    assert.strictEqual(summarize(new Map(), 1000, 1500), null)
    assert.strictEqual(summarize(entries(VIDEO_TX), 1000, 1000 + 3000), null)
  })

  it('#start() reads JSON lines from the API port, reconnects', function (done) {
    let conns = 0
    const server = net.createServer((sock) => {
      conns += 1
      if (conns === 1) {
        sock.end(JSON.stringify({ type: 'settings', settings: { common: { log_interval: 1000 } } }) + '\n' + 'garbage\n')
        return
      }
      sock.write(JSON.stringify(VIDEO_TX) + '\n' + JSON.stringify(MAVLINK_RX).slice(0, 20))
      sock.write(JSON.stringify(MAVLINK_RX).slice(20) + '\n')
    })
    server.listen(0, '127.0.0.1', () => {
      const stats = new WfbStats({ port: server.address().port, retryMs: 20 })
      stats.start()
      const check = setInterval(() => {
        const s = stats.summary()
        if (!s || !s.video || s.antennas.length === 0) return
        clearInterval(check)
        stats.stop()
        server.close()
        assert.strictEqual(conns, 2)
        assert.strictEqual(s.video.inKbps, 1050)
        assert.strictEqual(s.antennas.length, 2)
        assert.deepStrictEqual(s.rx, { lossPct: 100, lost: 1, fecRec: 1, windowS: 60 })
        done()
      }, 10)
    })
  })

  it('#summary() null after stop()', function () {
    const stats = new WfbStats({ port: 1 })
    stats.entries.set('video tx', { msg: VIDEO_TX, at: Date.now() })
    stats.stop()
    assert.strictEqual(stats.summary(), null)
  })
})
