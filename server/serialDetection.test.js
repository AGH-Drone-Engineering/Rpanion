const assert = require('assert')
const fs = require('fs')
const sinon = require('sinon')
const hardwareDetection = require('./serialDetection.js')

describe('Hardware Detection Functions', function () {
  describe('#detectSerialDevices()', function () {
    it('should return an array of serial devices', async function () {
      const devices = await hardwareDetection.detectSerialDevices()
      assert(Array.isArray(devices), 'Should return an array')
      
      // Each device should have required properties
      devices.forEach(device => {
        assert(device.hasOwnProperty('value'), 'Device should have value property')
        assert(device.hasOwnProperty('label'), 'Device should have label property')
      })
    })
  })

  describe('#isPi()', function () {
    it('should return a boolean', function () {
      const result = hardwareDetection.isPi()
      assert(typeof result === 'boolean', 'Should return boolean')
    })
  })

  describe('#isOrangePi()', function () {
    it('should return a boolean', function () {
      const result = hardwareDetection.isOrangePi()
      assert(typeof result === 'boolean', 'Should return boolean')
    })
  })

  describe('#isModemManagerInstalled()', function () {
    it('should return a boolean', function () {
      const result = hardwareDetection.isModemManagerInstalled()
      assert(typeof result === 'boolean', 'Should return boolean')
    })
  })

  describe('#resolveSerialPath()', function () {
    const scan = [{ value: 'usb-ArduPilot_FC_1-if00', path: '/dev/ttyACM0' }, { value: '/dev/serial0', path: '/dev/serial0' }]
    let links

    beforeEach(function () {
      links = ['/dev/serial/by-id', '/dev/serial/by-id/usb-ArduPilot_FC_1-if00']
      sinon.stub(fs, 'existsSync').callsFake((p) => links.includes(p))
    })

    afterEach(function () {
      sinon.restore()
    })

    it('returns the by-id link of a connected USB device', function () {
      assert.strictEqual(hardwareDetection.resolveSerialPath('usb-ArduPilot_FC_1-if00', scan), '/dev/serial/by-id/usb-ArduPilot_FC_1-if00')
      assert.strictEqual(hardwareDetection.resolveSerialPath('usb-ArduPilot_FC_1-if00', []), '/dev/serial/by-id/usb-ArduPilot_FC_1-if00')
    })

    it('returns null for a USB device without a by-id link', function () {
      links = ['/dev/serial/by-id']
      assert.strictEqual(hardwareDetection.resolveSerialPath('usb-ArduPilot_FC_1-if00', scan), null)
    })

    it('uses the scanned path for other devices', function () {
      assert.strictEqual(hardwareDetection.resolveSerialPath('/dev/serial0', scan), '/dev/serial0')
      assert.strictEqual(hardwareDetection.resolveSerialPath('unknown', []), null)
    })

    it('does not leave the by-id directory', function () {
      links = ['/dev/serial/by-id', '/dev/serial', '/dev/ttyS0']
      assert.strictEqual(hardwareDetection.byIdPath('..'), null)
      assert.strictEqual(hardwareDetection.byIdPath('../../ttyS0'), null)
    })
  })
})
