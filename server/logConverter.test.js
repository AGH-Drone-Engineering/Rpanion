const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sinon = require('sinon')
const settings = require('settings-store')
const logpaths = require('./paths.js')
const LogConverter = require('./logConverter')

describe('Log converter', function () {
  let tmp, savedKmzDir, clock, converter

  beforeEach(function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kmz-'))
    savedKmzDir = logpaths.kmzDir
    logpaths.kmzDir = path.join(tmp, 'kmz')
    fs.mkdirSync(logpaths.kmzDir)
    clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    settings.clear()
    converter = new LogConverter(settings)
  })

  afterEach(function () {
    if (converter) converter.quitting()
    clock.restore()
    sinon.restore()
    logpaths.kmzDir = savedKmzDir
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  function startInterpreter (interpreter) {
    sinon.stub(logpaths, 'getPythonPath').returns(interpreter)
    converter.options.doLogConversion = true
    clock.tick(20000)
    return new Promise((resolve) => {
      converter.converterPid.on('close', () => setImmediate(resolve))
    })
  }

  function start (scriptBody) {
    const script = path.join(tmp, 'python')
    fs.writeFileSync(script, scriptBody, { mode: 0o755 })
    return startInterpreter(script)
  }

  async function run (scriptBody) {
    const types = []
    converter.eventEmitter.on('logschanged', (t) => types.push(t))
    await start(scriptBody)
    return types
  }

  it('emits kmz when a run produced files', async function () {
    const types = await run(`#!/bin/sh\ntouch "${path.join(tmp, 'kmz', 'a.kmz')}"\n`)
    assert.deepEqual(types, ['kmz'])
  })

  it('stays silent when a run produced nothing', async function () {
    const types = await run('#!/bin/sh\nexit 0\n')
    assert.deepEqual(types, [])
  })

  it('status is Disabled when conversion is off', function () {
    assert.equal(converter.conStatusLogStr(), 'Disabled')
  })

  it('status is Waiting for run before the first run', function () {
    converter.options.doLogConversion = true
    assert.equal(converter.conStatusLogStr(), 'Waiting for run')
  })

  it('status is Running while the converter runs, then Success with the run time', async function () {
    const done = start('#!/bin/sh\nsleep 0.3\n')
    assert.equal(converter.conStatusLogStr(), 'Running')
    await done
    assert.match(converter.conStatusLogStr(), /^Success, last run \d\d:\d\d:\d\d$/)
  })

  it('status is Error after a non-zero exit', async function () {
    await start('#!/bin/sh\necho "conversion failed" >&2\nexit 3\n')
    assert.equal(converter.conStatusLogStr(), 'Error: exit code 3, conversion failed')
  })

  it('status is Error when the converter cannot be started', async function () {
    await startInterpreter(path.join(tmp, 'missing'))
    assert.equal(converter.conStatusLogStr(), 'Error: ENOENT')
  })

  it('does not start a new run while one is running', async function () {
    const done = start('#!/bin/sh\nsleep 0.3\n')
    const first = converter.converterPid
    clock.tick(20000)
    assert.strictEqual(converter.converterPid, first)
    await done
  })
})
