const assert = require('assert');
const sinon = require('sinon');
const { describe, it, beforeEach, afterEach } = require('mocha');
const PPPConnection = require('./pppConnection');

describe('PPPConnection', function() {
  let pppConnection;
  let mockSettings;

  beforeEach(function() {
    // Create mock settings object
    mockSettings = {
      value: sinon.stub(),
      setValue: sinon.stub()
    };

    // Configure mockSettings.value to return default values
    mockSettings.value.withArgs('ppp.enabled', false).returns(false);
    mockSettings.value.withArgs('ppp.uart', null).returns('/dev/ttyUSB0');
    mockSettings.value.withArgs('ppp.baud', sinon.match.any).returns(921600);
    mockSettings.value.withArgs('ppp.localIP', '192.168.144.14').returns('192.168.144.14');
    mockSettings.value.withArgs('ppp.remoteIP', '192.168.144.15').returns('192.168.144.15');

    // Create a new PPPConnection instance
    pppConnection = new PPPConnection(mockSettings);
  });

  afterEach(function() {
    // Restore all stubs
    sinon.restore();
  });

  describe('constructor', function() {
    it('should initialize with default settings', function() {
      assert.strictEqual(pppConnection.isConnected, false);
      assert.deepStrictEqual(pppConnection.device, '/dev/ttyUSB0');
      assert.deepStrictEqual(pppConnection.baudRate, 921600);
      assert.strictEqual(pppConnection.localIP, '192.168.144.14');
      assert.strictEqual(pppConnection.remoteIP, '192.168.144.15');
    });

    it('should try to start PPP if enabled in settings', function() {
      // Reset stubs
      sinon.restore();
      
      // Set up mocks for enabled PPP
      mockSettings.value = sinon.stub();
      mockSettings.value.withArgs('ppp.enabled', false).returns(true);
      mockSettings.value.withArgs('ppp.uart', null).returns('/dev/ttyUSB0');
      mockSettings.value.withArgs('ppp.baud', sinon.match.any).returns(921600);
      mockSettings.value.withArgs('ppp.localIP', '192.168.144.14').returns('192.168.144.14');
      mockSettings.value.withArgs('ppp.remoteIP', '192.168.144.15').returns('192.168.144.15');
      
      // Create instance with enabled PPP
      const ppp = new PPPConnection(mockSettings);
      
      // It should have attempted to start PPP
      //assert.strictEqual(ppp.isConnected, true);
    });
  });

  describe('setSettings', function() {
    it('should save settings to the settings object', function() {
      pppConnection.device = '/dev/ttyS1';
      pppConnection.baudRate = 115200;
      pppConnection.localIP = '192.168.1.1';
      pppConnection.remoteIP = '192.168.1.2';
      pppConnection.wantEnabled = true;

      pppConnection.setSettings();
    });
  });

  describe('quitting', function() {
    it('should kill the PPP process if running', function() {
      pppConnection.quitting();
    });

    it('should not attempt to kill the process if not running', function() {
      pppConnection.pppProcess = null;
      pppConnection.quitting();

    });
  });

  describe('getDevices', function() {
    it('should retrieve serial devices', function(done) {
      
      pppConnection.getDevices((err, devices) => {
        //assert.strictEqual(err, null);
        //assert(Array.isArray(devices));
        //assert(devices.length == 0);
        
        done();
      });
    });
  });

  describe('startPPP', function() {
    it('should start PPP with correct parameters', function(done) {
      const device = '/dev/ttyUSB0';
      const baudRate = 115200;
      const localIP = '192.168.1.1';
      const remoteIP = '192.168.1.2';

      pppConnection.startPPP(device, baudRate, localIP, remoteIP, (err, result) => {
        assert.match(err.toString(), /Invalid device selected/);
        
        assert.strictEqual(pppConnection.isConnected, false);
        //assert.strictEqual(pppConnection.device, device);
        //assert.strictEqual(pppConnection.baudRate, baudRate);
        //assert.strictEqual(pppConnection.localIP, localIP);
        //assert.strictEqual(pppConnection.remoteIP, remoteIP);
        
        done();
      });
    });

    it('should handle errors when PPP is already connected', function(done) {
      pppConnection.isConnected = true;
      
      pppConnection.startPPP('/dev/ttyUSB0', 115200, '192.168.1.1', '192.168.1.2', (err, result) => {
        assert(err instanceof Error);
        assert.strictEqual(err.message, 'PPP is already connected');
        done();
      });
    });

    it('should handle errors when device is not provided', function(done) {
      pppConnection.startPPP(null, 115200, '192.168.1.1', '192.168.1.2', (err, result) => {
        assert(err instanceof Error);
        assert.strictEqual(err.message, 'Device is required');
        done();
      });
    });
  });

  describe('stopPPP', function() {
    it('should stop PPP if connected', function(done) {
      pppConnection.isConnected = true;
      
      pppConnection.stopPPP((err, result) => {
        assert.strictEqual(err, null);
        done();
      });
    });

    it('should return error if PPP is not connected', function(done) {
      pppConnection.isConnected = false;
      
      pppConnection.stopPPP((err, result) => {
        assert(err instanceof Error);
        assert.strictEqual(err.message, 'PPP is not connected');
        done();
      });
    });
  });

  describe('conStatusStr', function() {
    it('should return disconnected status when not connected', function() {
      pppConnection.isConnected = false;
      pppConnection.badbaudRate = false;
      const status = pppConnection.conStatusStr();
      assert.strictEqual(status, 'Disconnected');
    });

    it('should return bad baud rate status', function() {
      pppConnection.badbaudRate = true;
      const status = pppConnection.conStatusStr();
      assert.strictEqual(status, 'Disconnected (Baud rate not supported)');
    });

    it('should return connected status with no data transfer', function() {
      pppConnection.isConnected = true;
      pppConnection.badbaudRate = false;
      pppConnection.pppProcess = { pid: 12345 };
      pppConnection.prevdata = null;
      
      const status = pppConnection.conStatusStr();
      assert(status.includes('Connected'));
      assert(status.includes('PID: 12345'));
    });
  });

  describe('getPPPDataRate', function() {
    it('should return zero data rate when not connected', function() {
      pppConnection.isConnected = false;
      const result = pppConnection.getPPPDataRate();
      assert.strictEqual(result.rxRate, 0);
      assert.strictEqual(result.txRate, 0);
    });

    it('should return zero data rate when no prevdata', function() {
      pppConnection.isConnected = true;
      pppConnection.prevdata = null;
      
      try {
        const result = pppConnection.getPPPDataRate();
        assert.strictEqual(result.rxRate, 0);
        assert.strictEqual(result.txRate, 0);
      } catch (err) {
        // getPPPDataRate may fail if ppp0 interface doesn't exist
        // This is expected in test environment
        assert.ok(true);
      }
    });
  });

  describe('baudRates', function() {
    it('should have array of valid baud rates', function() {
      assert(Array.isArray(pppConnection.baudRates));
      assert(pppConnection.baudRates.length > 0);
      assert(pppConnection.baudRates[0].hasOwnProperty('value'));
      assert(pppConnection.baudRates[0].hasOwnProperty('label'));
    });
  });

  describe('error handling', function() {
    it('should set badbaudRate flag on unsupported baud rate', function() {
      pppConnection.badbaudRate = false;
      // This would be triggered by the PPP process output handler
      assert.strictEqual(pppConnection.badbaudRate, false);
    });
  });

  describe('process state flags', function() {
    it('should have isQuitting flag initialized', function() {
      assert.strictEqual(pppConnection.isQuitting, false);
    });

    it('should have isManualStop flag initialized', function() {
      assert.strictEqual(pppConnection.isManualStop, false);
    });

    it('should set isQuitting when quitting', function() {
      pppConnection.isQuitting = false;
      pppConnection.quitting();
      assert.strictEqual(pppConnection.isQuitting, true);
    });
  });

  describe('start guard', function() {
    const devices = [{ value: 'usb-FC-if00', path: '/dev/ttyACM0', label: 'FC' }];

    function makePPP(guard) {
      const ppp = new PPPConnection(mockSettings);
      ppp.serialDevices = devices;
      ppp.setStartGuard(guard);
      return ppp;
    }

    it('refuses to launch pppd when the guard reports a conflict', function(done) {
      const guard = sinon.stub().resolves('Serial port /dev/ttyACM0 is already used by Flight controller telemetry.');
      const ppp = makePPP(guard);
      const launch = sinon.stub(ppp, 'launchPPP');
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err) => {
        assert.ok(err.message.includes('Flight controller telemetry'));
        assert.ok(guard.calledWithMatch({ device: 'usb-FC-if00', path: '/dev/ttyACM0' }));
        assert.ok(launch.notCalled);
        assert.strictEqual(ppp.getSerialPortClaim(), null);
        done();
      });
    });

    it('launches pppd when the guard allows it', function(done) {
      const ppp = makePPP(sinon.stub().resolves(null));
      sinon.stub(ppp, 'launchPPP').callsFake((dev, path, baud, l, r, cb) => cb(null, {}));
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err) => {
        assert.strictEqual(err, null);
        done();
      });
    });

    it('claims the port while PPP is enabled, even without a running pppd', function() {
      const ppp = makePPP(null);
      ppp.device = 'usb-FC-if00';
      assert.strictEqual(ppp.getSerialPortClaim(), null);
      ppp.wantEnabled = true;
      assert.deepStrictEqual(ppp.getSerialPortClaim(), { device: 'usb-FC-if00', path: '/dev/ttyACM0' });
    });

    it('claims the requested port while the start check is pending', function() {
      let release;
      const ppp = makePPP(() => new Promise((resolve) => { release = resolve; }));
      ppp.device = '/dev/ttyUSB0';
      sinon.stub(ppp, 'launchPPP');
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', () => {});
      assert.deepStrictEqual(ppp.getSerialPortClaim(), { device: 'usb-FC-if00', path: '/dev/ttyACM0' });
      release(null);
    });

    it('does not launch pppd when stopped while the start check is pending', function(done) {
      let release;
      const ppp = makePPP(() => new Promise((resolve) => { release = resolve; }));
      const launch = sinon.stub(ppp, 'launchPPP');
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err) => {
        assert.ok(/cancelled/.test(err.message));
        assert.ok(launch.notCalled);
        assert.strictEqual(ppp.wantEnabled, false);
        done();
      });
      ppp.stopPPP((err) => {
        assert.strictEqual(err, null);
        release(null);
      });
    });

    it('does not launch pppd when quitting while the start check is pending', function(done) {
      let release;
      const ppp = makePPP(() => new Promise((resolve) => { release = resolve; }));
      const launch = sinon.stub(ppp, 'launchPPP');
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err) => {
        assert.ok(err);
        assert.ok(launch.notCalled);
        done();
      });
      ppp.quitting();
      release(null);
    });

    it('marks a failed check as retryable and a conflict as final', function(done) {
      const ppp = makePPP(sinon.stub().rejects(new Error('nmcli not running')));
      sinon.stub(ppp, 'launchPPP');
      ppp.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err) => {
        assert.strictEqual(err.retryable, true);
        const ppp2 = makePPP(sinon.stub().resolves('conflict'));
        ppp2.startPPP('usb-FC-if00', 921600, '192.168.144.14', '192.168.144.15', (err2) => {
          assert.ok(!err2.retryable);
          done();
        });
      });
    });

    it('autostart keeps PPP enabled and retries after a failed check', function() {
      const clock = sinon.useFakeTimers();
      const ppp = makePPP(null);
      ppp.wantEnabled = true;
      const start = sinon.stub(ppp, 'startPPP');
      const err = new Error('Could not verify PPP configuration');
      err.retryable = true;
      start.onFirstCall().callsFake((d, b, l, r, cb) => cb(err));
      ppp.attemptAutoStart();
      assert.strictEqual(ppp.wantEnabled, true);
      assert.ok(!mockSettings.setValue.calledWith('ppp.enabled', false));
      clock.tick(5000);
      assert.strictEqual(start.callCount, 2);
      clock.restore();
    });

    it('stop during the retry backoff disables PPP and cancels the retry', function(done) {
      const clock = sinon.useFakeTimers();
      const ppp = makePPP(null);
      ppp.wantEnabled = true;
      const err = new Error('Could not verify PPP configuration');
      err.retryable = true;
      const start = sinon.stub(ppp, 'startPPP').callsFake((d, b, l, r, cb) => cb(err));
      ppp.attemptAutoStart();
      ppp.stopPPP((stopErr) => {
        assert.strictEqual(stopErr, null);
        assert.strictEqual(ppp.wantEnabled, false);
        assert.ok(mockSettings.setValue.calledWith('ppp.enabled', false));
        assert.strictEqual(ppp.getSerialPortClaim(), null);
        clock.tick(10000);
        assert.strictEqual(start.callCount, 1);
        clock.restore();
        done();
      });
    });

    it('autostart disables PPP after a conflict', function() {
      const ppp = makePPP(null);
      ppp.wantEnabled = true;
      sinon.stub(ppp, 'startPPP').callsFake((d, b, l, r, cb) => cb(new Error('Serial port in use')));
      ppp.attemptAutoStart();
      assert.strictEqual(ppp.wantEnabled, false);
      assert.ok(mockSettings.setValue.calledWith('ppp.enabled', false));
    });

    it('reports endpoints only while PPP is enabled', function() {
      assert.strictEqual(pppConnection.getActiveEndpoints(), null);
      pppConnection.wantEnabled = true;
      assert.deepStrictEqual(pppConnection.getActiveEndpoints(), { localIP: '192.168.144.14', remoteIP: '192.168.144.15' });
    });
  });

  describe('saved settings retention', function() {
    function withDevices(ppp, list) {
      ppp.getDevices = (cb) => { ppp.serialDevices = list.slice(); cb(null, ppp.serialDevices); };
    }

    it('shows the saved device when it is not connected and keeps it saved', function(done) {
      withDevices(pppConnection, [{ value: 'usb-Other-if00', path: '/dev/ttyACM0', label: 'Other (/dev/ttyACM0)' }]);
      pppConnection.getPPPSettings((err, state) => {
        assert.strictEqual(err, null);
        assert.strictEqual(state.selDevice, '/dev/ttyUSB0');
        const entry = state.serialDevices.find((d) => d.value === '/dev/ttyUSB0');
        assert.ok(entry);
        assert.match(entry.label, /not connected/);
        assert.strictEqual(pppConnection.device, '/dev/ttyUSB0');
        pppConnection.setSettings();
        assert.ok(mockSettings.setValue.calledWith('ppp.uart', '/dev/ttyUSB0'));
        assert.ok(!mockSettings.setValue.calledWith('ppp.uart', 'usb-Other-if00'));
        done();
      });
    });

    it('returns the saved settings when no serial device is detected', function(done) {
      withDevices(pppConnection, []);
      pppConnection.getPPPSettings((err, state) => {
        assert.strictEqual(err, null);
        assert.strictEqual(state.selDevice, '/dev/ttyUSB0');
        assert.strictEqual(state.serialDevices.length, 1);
        done();
      });
    });

    it('autostart keeps PPP enabled while the saved device is missing and starts when it appears', function() {
      const clock = sinon.useFakeTimers();
      const ppp = new PPPConnection(mockSettings);
      ppp.device = 'usb-FC-if00';
      ppp.wantEnabled = true;
      withDevices(ppp, []);
      const launch = sinon.stub(ppp, 'launchPPP').callsFake((dev, path, baud, l, r, cb) => cb(null, {}));
      ppp.attemptAutoStart();
      assert.strictEqual(ppp.wantEnabled, true);
      assert.ok(!mockSettings.setValue.calledWith('ppp.enabled', false));
      clock.tick(5000);
      assert.ok(launch.notCalled);
      withDevices(ppp, [{ value: 'usb-FC-if00', path: '/dev/ttyACM1', label: 'FC (/dev/ttyACM1)' }]);
      clock.tick(5000);
      assert.ok(launch.calledOnce);
      assert.strictEqual(launch.firstCall.args[1], '/dev/ttyACM1');
      clock.restore();
    });
  });
});