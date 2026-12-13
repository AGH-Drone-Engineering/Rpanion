const crypto = require('crypto')
const { execFile } = require('child_process')
const defaultPaths = require('./paths')
const gsModel = require('./gsModel')
const { WfbStats } = require('../../server/wfbStats')
const { detectCards: defaultDetectCards } = require('../../server/wfbCards')

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex')

function execRun (cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  })
}

class GsManager {
  constructor ({ configPath = defaultPaths.gsFile, run = execRun, stats, settings, helper = defaultPaths.HELPER, detectCards = defaultCards } = {}) {
    this.configPath = configPath
    this.run = run
    this.settings = settings
    this.helper = helper
    this.detectCards = detectCards
    this.keys = new Map()
    this.wfbVersion = undefined
    this.stats = stats
    this.queue = Promise.resolve()
    this.hadCards = null
    this.cardTimer = null
  }

  // Link service changes run one at a time; a failed step does not block the next one
  serial (fn) {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => {})
    return run
  }

  hasCard () {
    return this.detectCards().length > 0
  }

  profiles (config) {
    return [...config.drones].sort((a, b) => a.n - b.n).map(d => `gs${d.n}`).join(':')
  }

  config () {
    return gsModel.loadConfig(this.configPath)
  }

  sudo (...args) {
    return this.run('sudo', ['-n', this.helper, ...args])
  }

  // Without a card wfb-server exits at start and systemd restarts it every 5 s
  apply (config) {
    return this.serial(async () => {
      await this.sudo('apply', ...gsModel.helperArgs(config))
      if (!this.hasCard()) await this.sudo('link', 'stop', this.profiles(config))
    })
  }

  // wfb-ng reads the keys at start; a new key leaves the config unchanged, so apply does not restart the link
  restartLink (config) {
    return this.serial(async () => {
      if (this.hasCard()) await this.sudo('link', 'restart', this.profiles(config))
    })
  }

  // Acts on the card state when the queued step runs, so fast replugs end in the last state
  checkCards () {
    const has = this.hasCard()
    if (has === this.hadCards) return Promise.resolve()
    const first = this.hadCards === null
    this.hadCards = has
    return this.serial(async () => {
      const config = this.config()
      if (!this.hasCard()) return this.sudo('link', 'stop', this.profiles(config))
      if (first && await this.linkActive(config)) return
      return this.sudo('link', 'restart', this.profiles(config))
    }).catch(err => console.error('wfb-ng service change after a card change failed:', err.message))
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

  async readKey (n) {
    if (this.keys.has(n)) return this.keys.get(n)
    const key = (await this.sudo('dronekey', String(n))).trim()
    this.keys.set(n, key)
    return key
  }

  // dronekey exits 3 only when the key file is missing; other failures leave the key unknown
  async ensureKey (config, n) {
    try {
      return await this.readKey(n)
    } catch (e) {
      if (e.code !== 3) throw e
      await this.sudo('newkey', String(n))
      await this.apply(config)
      await this.restartLink(config)
      return this.readKey(n)
    }
  }

  requireDrone (config, n) {
    if (!config.drones.some(d => d.n === n)) {
      const e = new Error(`No drone ${n}`)
      e.status = 404
      throw e
    }
  }

  async version () {
    if (!this.wfbVersion) {
      try {
        this.wfbVersion = (await this.run('dpkg-query', ['-W', '-f=${Version}', 'wfb-ng'])).trim() || undefined
      } catch (e) {
        this.wfbVersion = undefined
      }
    }
    return this.wfbVersion || null
  }

  async linkActive (config) {
    try {
      const out = await this.run('systemctl', ['is-active', `wifibroadcast@${this.profiles(config)}`])
      return out.trim() === 'active'
    } catch (e) {
      return false
    }
  }

  async status () {
    const config = this.config()
    const wfbVersion = await this.version()
    const drones = []
    for (const d of config.drones) {
      let key = null
      try {
        key = await this.ensureKey(config, d.n)
      } catch (e) {
        console.error(`Key of drone ${d.n} unavailable: ${e.message}`)
      }
      const view = gsModel.droneView(config, d.n, key)
      view.bundleHash = key ? sha256(this.bundleText(config, d.n, key, wfbVersion)) : null
      drones.push(view)
    }
    return {
      config,
      drones,
      cards: this.detectCards(),
      wfbVersion,
      downloaded: this.settings.value('gs.downloaded', {})
    }
  }

  // Codec applies to every drone
  async setRadio (radio, power, codec) {
    const config = this.config()
    const drones = config.drones.map(d => ({ ...d, codec }))
    const next = gsModel.validateConfig({ ...config, radio, power, drones })
    gsModel.saveConfig(this.configPath, next)
    await this.apply(next)
    return this.status()
  }

  bundleText (config, n, key, version) {
    return gsModel.makeBundle(config, n, key, version ? version.split('-')[0] : null)
  }

  async newKey (n) {
    const config = this.config()
    this.requireDrone(config, n)
    await this.sudo('newkey', String(n))
    this.keys.delete(n)
    await this.apply(config)
    await this.restartLink(config)
    return this.status()
  }

  async bundle (n) {
    const config = this.config()
    this.requireDrone(config, n)
    const version = await this.version()
    if (!version) throw new Error('wfb-ng version unknown')
    const key = await this.ensureKey(config, n)
    const text = this.bundleText(config, n, key, version)
    this.settings.setValue('gs.downloaded', { ...this.settings.value('gs.downloaded', {}), [n]: sha256(text) })
    return text
  }

  async links () {
    const config = this.config()
    const active = await this.linkActive(config)
    const stats = this.stats || {}
    return config.drones.map(d => ({
      n: d.n,
      active,
      stats: stats[d.n] ? this.stats[d.n].summary() : null
    }))
  }

  reboot () {
    return this.run('sudo', ['-n', '/usr/sbin/shutdown', '-r', 'now'])
  }

  start () {
    if (!this.stats) {
      try {
        this.stats = Object.fromEntries(this.config().drones.map(d => [d.n, new WfbStats({ port: 8100 + d.n })]))
      } catch (e) {
        console.error(`No link statistics: ${e.message}`)
        this.stats = {}
      }
    }
    Object.values(this.stats).forEach(s => s.start())
    this.startCardWatch()
  }

  stop () {
    Object.values(this.stats || {}).forEach(s => s.stop())
    this.stopCardWatch()
  }
}

function defaultCards () {
  return defaultDetectCards()
}

module.exports = GsManager
