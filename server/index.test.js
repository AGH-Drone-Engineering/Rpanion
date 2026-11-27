// Import dependencies
const assert = require('assert');
const { describe, it, before, after, afterEach } = require('mocha');
const http = require('http');
const os = require('os');

// Import the Express app
const app = require('./index');

let server;

// Start the server before all tests
before(function(done) {
  // The app should export the Express app, not start the server directly
  // random port: the live rpanion-server service holds 3001
  server = app.listen(0, () => {
    console.log(`Test server started on port ${server.address().port}`);
    done();
  });
});

// Close the server after all tests
after(function(done) {
  server.close(() => {
    console.log('Test server closed');
    done();
  });
});

// Helper function to make requests using Node's built-in http
function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'localhost',
      port: server.address().port,
      path: path,
      method: method,
      headers: {
        'Accept': 'application/json',
        ...headers
      }
    };
    
    if (body) {
      const bodyData = JSON.stringify(body);
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(bodyData);
    }
    
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      
      res.on('end', () => {
        res.body = data;
        try {
          res.json = JSON.parse(data);
        } catch (e) {
          res.json = null;
        }
        resolve(res);
      });
    });
    
    req.on('error', (error) => {
      reject(error);
    });
    
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

describe('Express server', function () {
  // Test the GET / endpoint
  describe('GET /', function () {
    it('should return a 200 status code', async function () {
      const response = await request('GET', '/');
      assert.equal(response.statusCode, 200);  // Changed from status to statusCode
    });
  });

  // Test that unauthorized users cannot access the /users endpoint
  // In dev mode, will return a 200 status code. In prod mode, will return a 401 status code
  describe('GET /users nonauth', function () {
    it('should return a 200 status code', async function () {
      const response = await request('GET', '/api/users');
      assert.equal(response.statusCode, 200);  // Changed from status to statusCode
    });
  });

  describe('GET /api/systemstats', function () {
    it('should return the monitor history', async function () {
      const response = await request('GET', '/api/systemstats');
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.capacity, 150);
      assert.ok(Array.isArray(response.json.samples));
      assert.ok(response.json.samples.length >= 1);
      assert.ok(response.json.latest);
    });
  });

  describe('with authentication enforced', function () {
    let savedEnv;
    before(function () {
      savedEnv = { NODE_ENV: process.env.NODE_ENV, DISABLE_AUTH: process.env.DISABLE_AUTH };
      process.env.NODE_ENV = 'production';
      delete process.env.DISABLE_AUTH;
    });
    after(function () {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it('GET /api/devicename returns the hostname without a token', async function () {
      const response = await request('GET', '/api/devicename');
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json, { hostname: os.hostname() });
    });

    for (const [method, path] of [
      ['GET', '/api/system/identity'],
      ['GET', '/api/networkstatus'],
      ['GET', '/api/ipaddresses'],
      ['GET', '/api/FCDetails'],
      ['POST', '/api/FCModify'],
      ['POST', '/api/camera/startsaved'],
      ['POST', '/api/camera/stop']
    ]) {
      it(`${method} ${path} needs a token`, async function () {
        const response = await request(method, path, method === 'POST' ? {} : undefined);
        assert.equal(response.statusCode, 401);
      });
    }

    it('rejects an invalid token on /api/camera/startsaved', async function () {
      const response = await request('POST', '/api/camera/startsaved', {}, { Authorization: 'Bearer invalid' });
      assert.equal(response.statusCode, 403);
    });
  });

  // vManager.startWithSavedSettings is replaced so no camera starts
  describe('POST /api/camera/startsaved', function () {
    const VideoStream = require('./videostream');
    const original = VideoStream.prototype.startWithSavedSettings;
    afterEach(function () {
      VideoStream.prototype.startWithSavedSettings = original;
    });

    it('starts the camera with the saved settings and returns its result', async function () {
      let calls = 0;
      VideoStream.prototype.startWithSavedSettings = function (callback) {
        calls++;
        callback(null, { active: true, addresses: ['rtsp://10.0.0.5:8554/video'] });
      };
      const response = await request('POST', '/api/camera/startsaved', {});
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json, { active: true, addresses: ['rtsp://10.0.0.5:8554/video'], error: null });
      assert.equal(calls, 1);
    });

    it('returns 500 with the error message when the start fails', async function () {
      VideoStream.prototype.startWithSavedSettings = function (callback) {
        callback(new Error('No camera found'));
      };
      const response = await request('POST', '/api/camera/startsaved', {});
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json, { error: 'No camera found' });
    });
  });

  // Test that login works
  describe('POST /login', function () {
    it('should return a 200 status code', async function () {
      const response = await request('POST', '/api/login', { 
        username: 'admin', 
        password: 'admin' 
      });
      assert.equal(response.statusCode, 200);  // Changed from status to statusCode
    });
  });
});
