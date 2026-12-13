const assert = require('assert')
const { buildRouterConfig } = require('./routerConfig')

// Command line arguments built by Rpanion-server before the router moved to a configuration file
function legacyArgs (o) {
  const cmd = ['-e', '127.0.0.1:14540', '-e', '127.0.0.1:14541', '--tcp-port']
  cmd.push(o.enableTCP === true ? '5760' : '0')
  for (const out of o.outputs) {
    cmd.push('-e')
    cmd.push(out.IP + ':' + out.port)
  }
  if (o.enableUDPB === true) {
    cmd.push('0.0.0.0:' + o.UDPBPort)
  }
  if (o.inputType === 'UART') {
    cmd.push(o.serialPath + ':' + o.baud)
  } else {
    cmd.push('0.0.0.0:' + o.udpInputPort)
  }
  return cmd
}

// Reduces the command line to a sorted list of endpoint descriptions
function endpointsFromArgs (args) {
  const eps = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-e') {
      eps.push('udp-normal ' + args[++i])
    } else if (args[i] === '--tcp-port') {
      eps.push('tcp-server ' + args[++i])
    } else if (args[i].startsWith('/dev/')) {
      eps.push('uart ' + args[i])
    } else {
      eps.push('udp-server ' + args[i])
    }
  }
  return eps.sort()
}

function parseConf (text) {
  const sections = []
  for (const line of text.split('\n')) {
    const header = /^\[(\w+)(?: (\w+))?\]$/.exec(line)
    if (header) {
      sections.push({ type: header[1], name: header[2], opts: {} })
    } else if (line.trim() !== '') {
      const kv = /^(\w+) = (.*)$/.exec(line)
      assert.ok(kv, 'unparsable line: ' + line)
      sections[sections.length - 1].opts[kv[1]] = kv[2]
    }
  }
  return sections
}

function endpointsFromConf (text) {
  const eps = []
  for (const s of parseConf(text)) {
    if (s.type === 'General') {
      eps.push('tcp-server ' + s.opts.TcpServerPort)
    } else if (s.type === 'UdpEndpoint') {
      eps.push((s.opts.Mode === 'Server' ? 'udp-server ' : 'udp-normal ') + s.opts.Address + ':' + s.opts.Port)
    } else if (s.type === 'UartEndpoint') {
      eps.push('uart ' + s.opts.Device + ':' + s.opts.Baud)
    }
  }
  return eps.sort()
}

function section (text, name) {
  return parseConf(text).find((s) => s.name === name)
}

const base = {
  inputType: 'UART',
  serialPath: '/dev/ttyACM0',
  baud: 57600,
  udpInputPort: 9000,
  outputs: [],
  enableTCP: false,
  enableUDPB: true,
  UDPBPort: 14550
}

describe('mavlink-router configuration', function () {
  const FACADE = 'udp-server 127.0.0.1:14542'
  const cases = {
    'defaults': {},
    'TCP enabled': { enableTCP: true },
    'UDP server disabled': { enableUDPB: false },
    'custom UDP server port': { UDPBPort: 14560 },
    'user outputs': { outputs: [{ IP: '192.168.1.50', port: 14550 }, { IP: '10.0.0.2', port: 15000, desc: 'laptop' }] },
    'UDP input': { inputType: 'UDP', serialPath: null, udpInputPort: 9100 },
    'everything': { enableTCP: true, UDPBPort: 14551, outputs: [{ IP: '192.168.1.50', port: 14550 }], inputType: 'UDP', udpInputPort: 9001 }
  }

  describe('facade endpoint', function () {
    it('gives the old command line endpoints plus the facade server', function () {
      for (const [name, change] of Object.entries(cases)) {
        const opts = { ...base, ...change }
        assert.deepStrictEqual(endpointsFromConf(buildRouterConfig(opts)), [...endpointsFromArgs(legacyArgs(opts)), FACADE].sort(), name)
      }
    })

    it('is one Server mode endpoint on 127.0.0.1:14542', function () {
      const conf = buildRouterConfig(base)
      const facade = section(conf, 'facade')
      assert.strictEqual(facade.opts.Address, '127.0.0.1')
      assert.strictEqual(facade.opts.Port, '14542')
      assert.strictEqual(facade.opts.Mode, 'Server')
      assert.strictEqual(endpointsFromConf(conf).filter((e) => e.endsWith('127.0.0.1:14542')).length, 1)
    })

    it('is present with a UDP server input and with the UDP server disabled', function () {
      assert.ok(endpointsFromConf(buildRouterConfig({ ...base, inputType: 'UDP', serialPath: null })).includes(FACADE))
      assert.ok(endpointsFromConf(buildRouterConfig({ ...base, enableUDPB: false })).includes(FACADE))
    })

    it('skips a saved output on 127.0.0.1:14542', function () {
      const conf = buildRouterConfig({ ...base, outputs: [{ IP: '127.0.0.1', port: 14542 }, { IP: '10.0.0.2', port: 15000 }] })
      assert.deepStrictEqual(endpointsFromConf(conf).filter((e) => e.endsWith(':14542')), [FACADE])
      assert.ok(endpointsFromConf(conf).includes('udp-normal 10.0.0.2:15000'))
    })

    it('has no message filters', function () {
      const conf = buildRouterConfig({ ...base, enableTCP: true, outputs: [{ IP: '10.0.0.2', port: 15000 }] })
      assert.ok(!conf.includes('BlockMsgIdOut'))
    })
  })

  describe('validation', function () {
    it('ignores the description field', function () {
      const conf = buildRouterConfig({ ...base, outputs: [{ IP: '10.0.0.2', port: 15000, desc: '[General]\nTcpServerPort = 1' }] })
      assert.strictEqual(parseConf(conf).filter((s) => s.type === 'General').length, 1)
    })

    it('rejects an output address that is not an IP', function () {
      assert.throws(() => buildRouterConfig({ ...base, outputs: [{ IP: '1.2.3.4\nPort = 1', port: 15000 }] }), /Invalid UDP output/)
    })

    it('rejects a bad port', function () {
      assert.throws(() => buildRouterConfig({ ...base, outputs: [{ IP: '10.0.0.2', port: 70000 }] }), /Invalid port/)
      assert.throws(() => buildRouterConfig({ ...base, UDPBPort: 'abc' }), /Invalid port/)
    })

    it('rejects the UDP server port on 14540 to 14542 only when the server is enabled', function () {
      for (const port of [14540, 14541, 14542, '14541']) {
        assert.throws(() => buildRouterConfig({ ...base, UDPBPort: port }), /UDP server ports 14540-14543/, 'port ' + port)
        assert.doesNotThrow(() => buildRouterConfig({ ...base, enableUDPB: false, UDPBPort: port }))
      }
      assert.doesNotThrow(() => buildRouterConfig({ ...base, UDPBPort: 14544 }))
    })

    it('rejects ports 14543 and 5602 for UDP server and UDP input', function () {
      for (const port of [14543, 5602]) {
        assert.throws(() => buildRouterConfig({ ...base, UDPBPort: port }), /14540-14543 and 5602/)
        assert.throws(() => buildRouterConfig({ ...base, inputType: 'UDP', serialPath: null, udpInputPort: port }), /14540-14543 and 5602/)
      }
    })

    it('adds the wfb endpoint only when enabled', function () {
      assert.ok(buildRouterConfig({ ...base, enableWfb: true }).includes('[UdpEndpoint wfb]\nMode = Normal\nAddress = 127.0.0.1\nPort = 14543'))
      assert.ok(!buildRouterConfig(base).includes('wfb'))
    })

    it('skips saved outputs on reserved loopback ports', function () {
      for (const port of [14540, 14541, 14542, 14543, 5602]) {
        const conf = buildRouterConfig({ ...base, enableWfb: true, outputs: [{ IP: '127.0.0.1', port }] })
        assert.ok(!conf.includes('[UdpEndpoint out'), 'port ' + port)
      }
    })

    it('rejects the UDP input port on 14540 to 14542 only for a UDP input', function () {
      const udp = { ...base, inputType: 'UDP', serialPath: null }
      for (const port of [14540, 14541, 14542, '14542']) {
        assert.throws(() => buildRouterConfig({ ...udp, udpInputPort: port }), /UDP input ports 14540-14543/, 'port ' + port)
        assert.doesNotThrow(() => buildRouterConfig({ ...base, udpInputPort: port }))
      }
      assert.doesNotThrow(() => buildRouterConfig({ ...udp, udpInputPort: 14539 }))
    })

    it('rejects a missing serial path and unknown input type', function () {
      assert.throws(() => buildRouterConfig({ ...base, serialPath: null }), /Invalid serial device/)
      assert.throws(() => buildRouterConfig({ ...base, inputType: 'X' }), /Unknown input type/)
    })
  })
})
