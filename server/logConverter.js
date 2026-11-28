const spawn = require('child_process').spawn
const fs = require('fs')
const { EventEmitter } = require('events')
const path = require('path')
const appRoot = require('app-root-path')
const logpaths = require('./paths.js')

class logConverter {
  constructor (settings) {
    this.options = {
      // the interval of sync, every 20 sec
      interval: 20
    }

    this.pythonFolder = path.join(appRoot.toString(), 'python')
    this.pythonScript = path.join(this.pythonFolder, 'tlog2kmz.py')

    this.eventEmitter = new EventEmitter()
    this.converterPid = null
    this.tlogfilename = null

    // load settings
    this.settings = settings
    this.options.doLogConversion = this.settings.value('logConverter.doLogConversion', false)

    this.lastRun = null

    // interval for conversion checks
    this.intervalObj = setInterval(() => {
      if (this.options.doLogConversion && !this.isRunning()) {
        this.runConverter()
      }
    }, this.options.interval * 1000)
  }

  isRunning () {
    return this.lastRun !== null && this.lastRun.state === 'running'
  }

  runConverter () {
    console.log('Doing log conversion...')
    const before = this.kmzSnapshot()
    const run = { state: 'running', time: null, error: '' }
    this.lastRun = run
    let stderr = ''
    const finish = (state, error) => {
      if (run.state !== 'running') return
      run.state = state
      run.time = new Date()
      run.error = error
    }
    try {
      this.converterPid = spawn(logpaths.getPythonPath(), [this.pythonScript, logpaths.tlogDir, logpaths.kmzDir])
    } catch (error) {
      console.log(error)
      finish('error', error.code || error.message)
      return
    }
    this.converterPid.stdout.on('data', (data) => {
      console.log(`stdout from log converter: ${data}`)
    })
    this.converterPid.stderr.on('data', (data) => {
      console.log(`stderr from log converter: ${data}`)
      stderr = (stderr + data).slice(-4096)
    })
    this.converterPid.on('error', (error) => {
      console.log(`Log converter error: ${error.message}`)
      finish('error', error.code || error.message)
    })
    this.converterPid.on('close', (code, signal) => {
      console.log(`Log converter exited with code ${code}`)
      if (code === 0) {
        finish('success', '')
      } else {
        const lastLine = stderr.trim().split('\n').pop().trim().slice(0, 120)
        const reason = signal ? `signal ${signal}` : `exit code ${code}`
        finish('error', lastLine ? `${reason}, ${lastLine}` : reason)
      }
      if (this.kmzSnapshot() !== before) {
        this.eventEmitter.emit('logschanged', 'kmz')
      }
    })
  }

  kmzSnapshot () {
    try {
      return fs.readdirSync(logpaths.kmzDir).sort().join('\n')
    } catch (e) {
      return ''
    }
  }

  quitting () {
    if (this.converterPid) {
      this.converterPid.kill()
    }
    clearInterval(this.intervalObj)
  }

  getSettings (callback) {
    // get current settings
    return callback(this.options.doLogConversion)
  }

  setSettingsLog (doLogConversion) {
    // save new settings
    this.options.doLogConversion = doLogConversion
    // and save to file
    try {
      this.settings.setValue('logConverter.doLogConversion', this.options.doLogConversion)
      console.log('Saved Log Converter settings')
    } catch (e) {
      console.log(e)
    }
  }

  conStatusLogStr () {
    if (!this.options.doLogConversion) {
      return 'Disabled'
    }
    if (this.lastRun === null) {
      return 'Waiting for run'
    }
    if (this.lastRun.state === 'running') {
      return 'Running'
    }
    if (this.lastRun.state === 'success') {
      return 'Success, last run ' + this.lastRun.time.toTimeString().slice(0, 8)
    }
    return 'Error: ' + this.lastRun.error
  }
}

module.exports = logConverter
