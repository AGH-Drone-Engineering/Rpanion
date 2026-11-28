const assert = require('assert')
const settings = require('settings-store')
const Ntrip = require('./ntrip')
const { UNKOWN_HEADER_ERROR } = require('ntrip-decoder/lib/config')

describe('NTRIP Functions', function () {
  it('#ntripinit()', function () {
    settings.clear()
    const ntripClient = new Ntrip(settings)

    // check initial status
    assert.equal(ntripClient.options.active, false)
  })

  it('#ntriptryconnect()', function () {
    // Getting starting client with bad details
    settings.clear()
    const ntripClient = new Ntrip(settings)

    // ntripClient.setSettings ("auscors.ga.gov.au", 2101, "MNT", "name", "pwd", true)

    // check initial status
    assert.equal(ntripClient.conStatusStr(), 'Not active | Disabled')

    // ntripClient.client.xyz = [5000, 5000, 0]
    // ntripClient.status = 3

    // assert.equal(ntripClient.conStatusStr(), 'No RTCM server connection')

    ntripClient.setSettings('auscors.ga.gov.au', 2101, 'MNT', 'name', 'pwd', false, false)

    assert.equal(ntripClient.conStatusStr(), 'Not active | Disabled')
  })

  describe('formatError', function () {
    let ntripClient

    before(function () {
      settings.clear()
      ntripClient = new Ntrip(settings)
    })

    it('maps HTTP 401 to a credentials hint', function () {
      const msg = ntripClient.formatError(UNKOWN_HEADER_ERROR + 'HTTP/1.1 401 Unauthorized\r\nServer: <b>x</b>')
      assert.equal(msg, 'Unauthorized (401). Incorrect credentials?')
    })

    it('maps HTTP 404 to mountpoint not found', function () {
      const msg = ntripClient.formatError(UNKOWN_HEADER_ERROR + 'HTTP/1.0 404 Not Found')
      assert.equal(msg, 'Mountpoint not found (404)')
    })

    it('maps other HTTP codes to a generic message', function () {
      assert.equal(ntripClient.formatError(UNKOWN_HEADER_ERROR + 'HTTP/1.1 500 <script>alert(1)</script>'), 'Connection failed')
      assert.equal(ntripClient.formatError(UNKOWN_HEADER_ERROR + 'HTTP/1.1 403 Forbidden'), 'Connection failed')
    })

    it('does not return a non-HTTP caster response', function () {
      const msg = ntripClient.formatError(UNKOWN_HEADER_ERROR + '<script>alert(1)</script>')
      assert.ok(!msg.includes('<script>'))
    })

    it('formats Error objects and plain strings', function () {
      assert.equal(ntripClient.formatError(new Error('connect ECONNREFUSED')), '[Error] connect ECONNREFUSED')
      assert.equal(ntripClient.formatError('socket closed'), 'socket closed')
    })
  })

  describe('dropped RTCM blocks', function () {
    it('shows the count in the status', function () {
      settings.clear()
      const ntripClient = new Ntrip(settings)
      assert.equal(ntripClient.conStatusStr(), 'Not active | Disabled')
      ntripClient.rtcmBlockDropped()
      ntripClient.rtcmBlockDropped()
      assert.equal(ntripClient.conStatusStr(), 'Not active | Disabled, 2 RTCM blocks over 720 bytes dropped')
    })
  })
})
