const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const HELPER = path.join(__dirname, '..', 'gs-system.sh')
const GOLDEN = path.join(__dirname, 'golden')
const DEFAULTS = ['165', '20', 'BO', '1', '1', '0', 'False', '500', 'gs']

describe('gs-system.sh', function () {
  let tmp, bin, state, env

  const run = (args, opts = {}) => spawnSync('bash', [HELPER, ...args], { env: { ...env, ...(opts.env || {}) }, encoding: 'utf8' })
  const apply = (drones, overrides = {}) => {
    const v = [...DEFAULTS]
    Object.entries(overrides).forEach(([i, x]) => { v[i] = x })
    return run(['apply', ...v, ...drones])
  }
  const log = () => (fs.existsSync(path.join(state, 'systemctl.log')) ? fs.readFileSync(path.join(state, 'systemctl.log'), 'utf8').split('\n').filter(Boolean) : [])
  const wfb = () => path.join(tmp, 'wifibroadcast.cfg')
  const rtsp = () => path.join(tmp, 'rtsp.json')
  const golden = (f) => fs.readFileSync(path.join(GOLDEN, f), 'utf8')

  beforeEach(function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-system-'))
    bin = path.join(tmp, 'bin')
    state = path.join(tmp, 'state')
    fs.mkdirSync(bin)
    fs.mkdirSync(state)
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/bash\n' + body, { mode: 0o755 })
    stub('systemctl', 'echo "$*" >> "$STATE/systemctl.log"\n' +
      '[ -n "$FAIL_LINK" ] && [ "$1" = restart ] && [[ "$2" == wifibroadcast@* ]] && exit 1\n' +
      '[ "$1" = list-units ] && [ -f "$STATE/units" ] && cat "$STATE/units"\nexit 0\n')
    stub('wfb_keygen', 'pwd > "$STATE/keygen.cwd"\necho "$#" > "$STATE/keygen.argc"\n' +
      'printf gskey > gs.key\nprintf dronekey > drone.key\nchmod 0644 gs.key drone.key\n')
    env = {
      PATH: bin + ':' + process.env.PATH,
      STATE: state,
      RPANION_GS_WFB_CFG: wfb(),
      RPANION_GS_RTSP_CFG: rtsp(),
      RPANION_GS_KEYS: '/KEYS'
    }
  })

  afterEach(function () {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('link stop and restart act on the given profiles', function () {
    assert.strictEqual(run(['link', 'stop', 'gs1']).status, 0)
    assert.strictEqual(run(['link', 'restart', 'gs1:gs2']).status, 0)
    assert.deepStrictEqual(log(), ['stop wifibroadcast@gs1', 'restart wifibroadcast@gs1:gs2'])
  })

  it('link rejects other actions and profile names', function () {
    for (const args of [['link', 'start', 'gs1'], ['link', 'stop', 'drone'], ['link', 'stop', 'gs1 x'], ['link', 'stop'], ['link', 'stop', 'gs1', 'gs2']]) {
      assert.strictEqual(run(args).status, 2, args.join(' '))
    }
    assert.deepStrictEqual(log(), [])
  })

  it('renders one drone', function () {
    const r = apply(['1:H264'])
    assert.strictEqual(r.status, 0, r.stderr)
    assert.strictEqual(fs.readFileSync(wfb(), 'utf8'), golden('wfb-1.cfg'))
    assert.strictEqual(fs.readFileSync(rtsp(), 'utf8'), '[{"n":1,"port":5601,"codec":"H264"}]\n')
    assert.strictEqual(fs.statSync(wfb()).mode & 0o777, 0o644)
    assert.strictEqual(fs.statSync(rtsp()).mode & 0o777, 0o644)
  })

  it('renders four drones with unique ports and peers', function () {
    const r = apply(['1:H264', '2:H264', '3:H265', '4:H264'])
    assert.strictEqual(r.status, 0, r.stderr)
    const cfg = fs.readFileSync(wfb(), 'utf8')
    assert.strictEqual(cfg, golden('wfb-4.cfg'))
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(rtsp(), 'utf8')).map(d => d.codec), ['H264', 'H264', 'H265', 'H264'])
    for (const key of ['stats_port', 'api_port', 'peer', 'ifaddr', 'ifname', 'link_domain', 'keypair']) {
      const values = [...cfg.matchAll(new RegExp('^' + key + ' = (.*)$', 'gm'))].map(m => m[1])
      assert.strictEqual(values.length, key === 'peer' ? 8 : 4, key)
      assert.strictEqual(new Set(values).size, values.length, key)
    }
  })

  it('enables the profile list and the base service', function () {
    apply(['1:H264', '2:H264', '3:H264', '4:H264'])
    const l = log()
    assert.ok(l.includes('enable wifibroadcast.service wifibroadcast@gs1:gs2:gs3:gs4'), l.join('\n'))
    assert.ok(l.includes('restart wifibroadcast@gs1:gs2:gs3:gs4'))
    assert.ok(l.includes('restart rpanion-gs-rtsp'))
  })

  it('sorts drones by number', function () {
    apply(['2:H265', '1:H264'])
    assert.ok(log().includes('enable wifibroadcast.service wifibroadcast@gs1:gs2'))
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(rtsp(), 'utf8')).map(d => d.n), [1, 2])
  })

  it('restarts RTSP and exits 0 when the link fails to start', function () {
    const r = run(['apply', ...DEFAULTS, '1:H264'], { env: { FAIL_LINK: '1' } })
    assert.strictEqual(r.status, 0, r.stderr)
    assert.ok(r.stderr.includes('wifibroadcast@gs1 not started'))
    assert.ok(log().includes('restart rpanion-gs-rtsp'))
  })

  it('does not restart on an identical second apply', function () {
    apply(['1:H264'])
    fs.rmSync(path.join(state, 'systemctl.log'))
    const r = apply(['1:H264'])
    assert.strictEqual(r.status, 0, r.stderr)
    assert.deepStrictEqual(log().filter(x => x.startsWith('restart')), [])
  })

  it('restarts only the link when the MCS changes', function () {
    apply(['1:H264'])
    fs.rmSync(path.join(state, 'systemctl.log'))
    const r = apply(['1:H264'], { 3: '3' })
    assert.strictEqual(r.status, 0, r.stderr)
    assert.deepStrictEqual(log().filter(x => x.startsWith('restart')), ['restart wifibroadcast@gs1'])
    assert.match(fs.readFileSync(wfb(), 'utf8'), /mcs_index = 3/)
  })

  it('restarts only the RTSP service when the codec changes', function () {
    apply(['1:H264'])
    fs.rmSync(path.join(state, 'systemctl.log'))
    apply(['1:H265'])
    assert.deepStrictEqual(log().filter(x => x.startsWith('restart')), ['restart rpanion-gs-rtsp'])
  })

  it('disables stale wifibroadcast instances', function () {
    fs.writeFileSync(path.join(state, 'units'),
      'wifibroadcast@gs1:gs2.service loaded active running wfb-ng\nwifibroadcast@gs1.service loaded active running wfb-ng\n')
    apply(['1:H264'])
    const l = log()
    assert.ok(l.includes('disable --now wifibroadcast@gs1:gs2'), l.join('\n'))
    assert.ok(!l.includes('disable --now wifibroadcast@gs1'))
  })

  const invalid = {
    'prefix with quote': [['1:H264'], { 8: "a'b" }],
    'prefix too long': [['1:H264'], { 8: 'a'.repeat(29) }],
    'codec with quote': [["1:H264'"], {}],
    'unknown codec': [['1:VP9'], {}],
    'drone 0': [['0:H264'], {}],
    'drone 255': [['255:H264'], {}],
    'duplicate drone': [['1:H264', '1:H264'], {}],
    'duplicate with leading zero': [['1:H264', '01:H264'], {}],
    'nine drones': [[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => n + ':H264'), {}],
    'no drones': [[], {}],
    'short_gi true': [['1:H264'], { 6: 'true' }],
    'bad region': [['1:H264'], { 2: "B'" }],
    'bad bandwidth': [['1:H264'], { 1: '40' }],
    'txpower too high': [['1:H264'], { 7: '3151' }]
  }
  Object.entries(invalid).forEach(([name, [drones, overrides]]) => {
    it('rejects ' + name + ' without writing', function () {
      fs.writeFileSync(wfb(), 'old wfb\n')
      fs.writeFileSync(rtsp(), 'old rtsp\n')
      const r = apply(drones, overrides)
      assert.strictEqual(r.status, 2)
      assert.match(r.stderr, /Invalid gs setting/)
      assert.strictEqual(fs.readFileSync(wfb(), 'utf8'), 'old wfb\n')
      assert.strictEqual(fs.readFileSync(rtsp(), 'utf8'), 'old rtsp\n')
      assert.deepStrictEqual(fs.readdirSync(tmp).sort(), ['bin', 'rtsp.json', 'state', 'wifibroadcast.cfg'])
      assert.deepStrictEqual(log(), [])
    })
  })

  describe('keys', function () {
    let keys
    beforeEach(function () {
      keys = path.join(tmp, 'keys')
      env.RPANION_GS_KEYS = keys
    })

    it('newkey runs wfb_keygen without arguments in the drone directory', function () {
      const r = run(['newkey', '1'])
      assert.strictEqual(r.status, 0, r.stderr)
      assert.strictEqual(fs.readFileSync(path.join(state, 'keygen.cwd'), 'utf8').trim(), fs.realpathSync(path.join(keys, 'drone1')))
      assert.strictEqual(fs.readFileSync(path.join(state, 'keygen.argc'), 'utf8').trim(), '0')
      assert.strictEqual(fs.statSync(path.join(keys, 'drone1')).mode & 0o777, 0o700)
      assert.strictEqual(fs.statSync(path.join(keys, 'drone1', 'gs.key')).mode & 0o777, 0o600)
      assert.strictEqual(fs.statSync(path.join(keys, 'drone1', 'drone.key')).mode & 0o777, 0o600)
    })

    it('newkey rejects drone 0 and 255', function () {
      assert.strictEqual(run(['newkey', '0']).status, 2)
      assert.strictEqual(run(['newkey', '255']).status, 2)
      assert.strictEqual(fs.existsSync(keys), false)
    })

    it('dronekey prints the base64 of drone.key', function () {
      run(['newkey', '1'])
      const r = run(['dronekey', '1'])
      assert.strictEqual(r.status, 0, r.stderr)
      assert.strictEqual(r.stdout, Buffer.from('dronekey').toString('base64'))
    })

    it('dronekey exits 3 when the key is missing', function () {
      run(['newkey', '1'])
      assert.strictEqual(run(['dronekey', '2']).status, 3)
    })
  })
})
