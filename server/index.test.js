// Import dependencies
const assert = require('assert');
const { describe, it, before, after, afterEach } = require('mocha');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

// Import the Express app
const app = require('./index');
const logpaths = require('./paths');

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

  describe('log and media downloads', function () {
    const stamp = `authtest-${process.pid}`;
    const files = {
      tlog: { dir: logpaths.tlogDir, name: `${stamp}.tlog`, content: 'tlog-content' },
      bin: { dir: logpaths.binDir, name: `${stamp}.bin`, content: 'bin-content' },
      kmz: { dir: logpaths.kmzDir, name: `${stamp}.kmz`, content: 'kmz-content' },
      media: { dir: logpaths.mediaDir, name: `${stamp}.jpg`, content: 'media-content' },
      secret: { dir: logpaths.logsDir, name: `${stamp}-secret.txt`, content: 'secret-content' }
    };
    const urls = {
      tlog: `/logdownload/telemetry/${files.tlog.name}`,
      bin: `/logdownload/bin/${files.bin.name}`,
      kmz: `/logdownload/kmz/${files.kmz.name}`,
      media: `/media/${files.media.name}`
    };
    const created = [];
    let savedEnv;
    let token;
    let setCookie;

    before(async function () {
      for (const file of Object.values(files)) {
        const firstCreated = fs.mkdirSync(file.dir, { recursive: true });
        if (firstCreated) created.push(firstCreated);
        fs.writeFileSync(path.join(file.dir, file.name), file.content);
        created.push(path.join(file.dir, file.name));
      }
      savedEnv = { NODE_ENV: process.env.NODE_ENV, DISABLE_AUTH: process.env.DISABLE_AUTH };
      process.env.NODE_ENV = 'production';
      delete process.env.DISABLE_AUTH;
      const response = await request('POST', '/api/login', { username: 'admin', password: 'admin' });
      assert.equal(response.statusCode, 200);
      token = response.json.token;
      setCookie = [].concat(response.headers['set-cookie'] || []).find(c => c.startsWith('rpanion_token='));
    });
    after(function () {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const p of created.reverse()) fs.rmSync(p, { recursive: true, force: true });
    });

    for (const kind of Object.keys(urls)) {
      it(`GET ${kind} without login returns 401`, async function () {
        const response = await request('GET', urls[kind]);
        assert.equal(response.statusCode, 401);
        assert.ok(!response.body.includes(files[kind].content));
      });
    }

    for (const kind of ['tlog', 'media']) {
      it(`GET ${kind} with the Authorization header returns the file`, async function () {
        const response = await request('GET', urls[kind], undefined, { Authorization: `Bearer ${token}` });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, files[kind].content);
      });

      it(`GET ${kind} with the login cookie returns the file`, async function () {
        const response = await request('GET', urls[kind], undefined, { Cookie: `rpanion_token=${token}` });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, files[kind].content);
      });
    }

    it('login sets an HttpOnly SameSite=Strict cookie with the token', function () {
      assert.ok(setCookie, 'no rpanion_token cookie');
      assert.equal(setCookie.split(';')[0], `rpanion_token=${token}`);
      assert.match(setCookie, /; HttpOnly/i);
      assert.match(setCookie, /; SameSite=Strict/i);
      assert.match(setCookie, /; Path=\/(;|$)/);
      const expires = Date.parse(/; Expires=([^;]+)/i.exec(setCookie)[1]);
      const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp;
      assert.ok(Math.abs(expires - exp * 1000) < 1000);
    });

    it('rejects an invalid cookie', async function () {
      const response = await request('GET', urls.tlog, undefined, { Cookie: 'rpanion_token=invalid' });
      assert.equal(response.statusCode, 403);
      assert.ok(!response.body.includes(files.tlog.content));
    });

    it('does not accept the cookie on /api routes', async function () {
      const response = await request('GET', '/api/users', undefined, { Cookie: `rpanion_token=${token}` });
      assert.equal(response.statusCode, 401);
    });

    for (const url of [
      `/logdownload/telemetry/../${files.secret.name}`,
      `/logdownload/telemetry/..%2f${files.secret.name}`,
      `/logdownload/telemetry/%2e%2e/${files.secret.name}`,
      `/media/../${files.secret.name}`,
      `/media/..%2f${files.secret.name}`
    ]) {
      it(`blocks path traversal ${url}`, async function () {
        const response = await request('GET', url, undefined, { Authorization: `Bearer ${token}` });
        assert.ok(response.statusCode >= 400 && response.statusCode < 500, `status ${response.statusCode}`);
        assert.ok(!response.body.includes(files.secret.content));
      });
    }

    it('serves files without login when DISABLE_AUTH=1', async function () {
      process.env.DISABLE_AUTH = '1';
      try {
        for (const kind of Object.keys(urls)) {
          const response = await request('GET', urls[kind]);
          assert.equal(response.statusCode, 200);
          assert.equal(response.body, files[kind].content);
        }
      } finally {
        delete process.env.DISABLE_AUTH;
      }
    });

    it('POST /api/auth sets the cookie from the Authorization header', async function () {
      const response = await request('POST', '/api/auth', {}, { Authorization: `Bearer ${token}` });
      assert.equal(response.statusCode, 200);
      const cookie = [].concat(response.headers['set-cookie'] || []).find(c => c.startsWith('rpanion_token='));
      assert.ok(cookie, 'no rpanion_token cookie');
      assert.equal(cookie.split(';')[0], `rpanion_token=${token}`);
      assert.match(cookie, /; HttpOnly/i);
    });

    // Runs last: logout blacklists the token
    it('logout clears the cookie and revokes the cookie token', async function () {
      const response = await request('POST', '/api/logout', {}, { Authorization: `Bearer ${token}`, Cookie: `rpanion_token=${token}` });
      assert.equal(response.statusCode, 200);
      const cleared = [].concat(response.headers['set-cookie'] || []).find(c => c.startsWith('rpanion_token='));
      assert.ok(cleared, 'cookie not cleared');
      assert.ok(Date.parse(/; Expires=([^;]+)/i.exec(cleared)[1]) < Date.now());
      const after = await request('GET', urls.tlog, undefined, { Cookie: `rpanion_token=${token}` });
      assert.equal(after.statusCode, 401);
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

  // Ntrip.prototype.startStopNTRIP is replaced so no caster connection starts
  describe('POST /api/ntripmodify', function () {
    const Ntrip = require('./ntrip');
    const original = Ntrip.prototype.startStopNTRIP;
    let saved;

    // string fields are JSON-encoded by src/ntripcontroller.jsx
    const body = (fields) => {
      const b = { host: 'caster.example.com', port: 2101, mountpoint: 'MNT', username: '', password: '', useTLS: false, active: true, ...fields };
      for (const key of ['host', 'mountpoint', 'username', 'password']) {
        b[key] = JSON.stringify(b[key]);
      }
      b.port = JSON.stringify(Number(b.port));
      return b;
    };

    before(async function () {
      saved = (await request('GET', '/api/ntripconfig')).json;
      Ntrip.prototype.startStopNTRIP = function () {};
    });
    after(async function () {
      await request('POST', '/api/ntripmodify', body({ ...saved, active: false }));
      Ntrip.prototype.startStopNTRIP = original;
    });

    it('enables with empty username and password', async function () {
      const response = await request('POST', '/api/ntripmodify', body({}));
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.active, true);
      assert.equal(response.json.host, 'caster.example.com');
      assert.equal(response.json.port, 2101);
      assert.equal(response.json.username, '');
      assert.equal(response.json.password, '');
    });

    it('enables with short credentials', async function () {
      const response = await request('POST', '/api/ntripmodify', body({ host: '1.2.3.4', username: 'a', password: 'b' }));
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.username, 'a');
    });

    it('disables with empty fields', async function () {
      const response = await request('POST', '/api/ntripmodify', body({ host: '', port: 0, mountpoint: '', active: false }));
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.active, false);
    });

    for (const [name, fields] of [
      ['empty host', { host: '' }],
      ['empty mountpoint', { mountpoint: '' }],
      ['invalid port', { port: 70000 }],
      ['port 0', { port: 0 }],
      ['host over 253 characters', { host: 'a'.repeat(254) }],
      ['host with CRLF', { host: 'caster.example.com\r\nX-Evil: 1' }],
      ['username over 256 characters', { username: 'u'.repeat(257) }]
    ]) {
      it(`rejects enable with ${name}`, async function () {
        const response = await request('POST', '/api/ntripmodify', body(fields));
        assert.equal(response.statusCode, 422);
      });
    }

    it('rejects a non-JSON string field', async function () {
      const response = await request('POST', '/api/ntripmodify', { ...body({}), host: 'caster.example.com' });
      assert.equal(response.statusCode, 422);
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
