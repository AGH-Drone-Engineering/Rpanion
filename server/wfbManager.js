const EventEmitter = require('events')
const childProcess = require('child_process')
const fs = require('fs')
const wfbLink = require('./wfbLink')
const { detectCards } = require('./wfbCards')
const { WfbStats } = require('./wfbStats')

const HELPER = '/usr/local/sbin/rpanion-system'
const WFB_TX = '/usr/bin/wfb_tx'
// systemctl restart waits for the start job; a hung job must not hold the queue
const HELPER_TIMEOUT_MS = 60000

class WfbManager extends EventEmitter {
  constructor ({ settings, execFile = childProcess.execFile, sysClassNet = '/sys/class/net', fileExists = fs.existsSync, stats = new WfbStats() }) {
    super()
    this.stats = stats
    this.settings = settings
    this.execFile = execFile
    this.sysClassNet = sysClassNet
    this.fileExists = fileExists
    this.cardTimer = null
    this.hadCards = null
    this.queue = Promise.resolve()
  }

  // Service changes run one at a time; a failed step does not block the next one
  serial (fn) {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => {})
    return run
  }

  hasCard () {
    return detectCards(this.sysClassNet).length > 0
  }

  // Without a card wfb-server exits at start and systemd restarts it every 5 s
  async stopWithoutCard () {
    if (!this.hasCard()) await this.helper(['stop'])
  }

  isEnabled () {
    return this.settings.value('wfb.enabled', false) === true
  }

  tunnelIp () {
    const bundle = this.settings.value('wfb.bundle', null)
    return bundle ? wfbLink.tunnelAddress(bundle) : null
  }

  run (cmd, args) {
    return new Promise((resolve, reject) => {
      this.execFile(cmd, args, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || '').trim() || err.message))
        resolve(String(stdout || ''))
      })
    })
  }

  helper (args, stdin) {
    return new Promise((resolve, reject) => {
      const child = this.execFile('sudo', ['-n', HELPER, 'wfb', ...args], { timeout: HELPER_TIMEOUT_MS }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || '').trim() || err.message))
        resolve()
      })
      if (stdin && child && child.stdin) {
        child.stdin.on && child.stdin.on('error', () => {})
        child.stdin.end(stdin)
      }
    })
  }

  async getStatus () {
    const bundleStored = this.settings.value('wfb.bundle', null)
    const powerSource = this.settings.value('wfb.powerSource', 'usb')
    const txpower = this.settings.value('wfb.txpower', wfbLink.POWER[powerSource].default)
    const [version, active] = await Promise.all([
      this.run('dpkg-query', ['-W', '-f=$' + '{Version}', 'wfb-ng']).then(v => v.trim() || null, () => null),
      this.serviceActive()
    ])
    let bundle = null
    let keyHash = null
    if (bundleStored) {
      ({ keyHash, ...bundle } = bundleStored)
    }
    return {
      installed: this.fileExists(WFB_TX),
      version,
      cards: detectCards(this.sysClassNet),
      active,
      enabled: this.isEnabled(),
      bundle,
      fingerprint: bundle ? wfbLink.radioFingerprint(bundle) : null,
      keyHash,
      versionMismatch: Boolean(bundle && version && !version.startsWith(bundle.wfb_version)),
      powerSource,
      txpower,
      codec: bundle?.codec ?? null,
      videoMaxKbps: bundle?.video_max_kbps ?? null,
      stats: active ? this.stats.summary() : null
    }
  }

  setEnabledState (enabled) {
    const changed = this.isEnabled() !== enabled
    this.settings.setValue('wfb.enabled', enabled)
    if (changed) this.emit('enabled', enabled)
  }

  async installBundle (text) {
    const { bundle, key } = wfbLink.parseBundle(text)
    const txpower = this.settings.value('wfb.txpower', 500)
    return this.serial(async () => {
      await this.helper(['install', ...wfbLink.applyArgs(bundle, txpower)], key)
      this.settings.setValue('wfb.bundle', { ...bundle, keyHash: wfbLink.keyHash(key) })
      this.setEnabledState(true)
      await this.stopWithoutCard()
    })
  }

  async setPower (source, txpower) {
    const error = wfbLink.powerError(source, txpower)
    if (error) throw new Error(error)
    return this.serial(async () => {
      const bundle = this.settings.value('wfb.bundle', null)
      if (bundle) await this.helper(['apply', ...wfbLink.applyArgs(bundle, txpower)])
      this.settings.setValue('wfb.powerSource', source)
      this.settings.setValue('wfb.txpower', txpower)
      if (bundle && this.isEnabled() && this.hasCard()) await this.helper(['restart'])
    })
  }

  async setEnabled (enabled) {
    if (enabled && !this.settings.value('wfb.bundle', null)) throw new Error('No bundle installed')
    return this.serial(async () => {
      await this.helper([enabled ? 'enable' : 'disable'])
      this.setEnabledState(enabled)
      if (enabled) await this.stopWithoutCard()
    })
  }

  // Acts on the card state when the queued step runs, so fast replugs end in the last state
  checkCards () {
    const has = this.hasCard()
    if (has === this.hadCards) return Promise.resolve()
    const first = this.hadCards === null
    this.hadCards = has
    return this.serial(async () => {
      if (!this.isEnabled()) return
      if (!this.hasCard()) return this.helper(['stop'])
      if (first && await this.serviceActive()) return
      return this.helper(['restart'])
    }).catch(err => console.error('wfb-ng service change after a card change failed:', err.message))
  }

  serviceActive () {
    return this.run('systemctl', ['is-active', 'wifibroadcast@drone']).then(v => v.trim() === 'active', () => false)
  }

  startCardWatch (intervalMs = 2000) {
    this.stopCardWatch()
    this.hadCards = null
    this.cardTimer = setInterval(() => this.checkCards(), intervalMs)
    this.cardTimer.unref()
    return this.checkCards()
  }

  stopCardWatch () {
    if (this.cardTimer) clearInterval(this.cardTimer)
    this.cardTimer = null
  }
}

module.exports = WfbManager
