const http = require('http');
const { spawnSync } = require('child_process');
const path = require('path');

const ENV_KEYS = ['NODE_ENV', 'MONGO_URI', 'JWT_SECRET', 'CLIENT_URL', 'RENDER_EXTERNAL_URL'];
const originalEnv = {};
ENV_KEYS.forEach((key) => {
    originalEnv[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
});

function restoreEnv() {
    ENV_KEYS.forEach((key) => {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    });
}

function applyEnv(overrides) {
    Object.keys(overrides).forEach((key) => {
        const value = overrides[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    });
}

applyEnv({
    NODE_ENV: 'test',
    MONGO_URI: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/agri-cors-test',
    JWT_SECRET: process.env.JWT_SECRET || 'cors-test-secret',
    CLIENT_URL: 'https://agriconnect.rw,https://www.agriconnect.rw',
    RENDER_EXTERNAL_URL: undefined
});

const app = require('../server');

let server;
let port;
let passed = 0;
let failed = 0;

function check(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : ''));
    } else {
        failed++;
        console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : ''));
        throw new Error('Assertion failed: ' + name);
    }
}

function request(options, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(Object.assign({ hostname: '127.0.0.1', port }, options), (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

function closeServer(srv) {
    return new Promise((resolve) => {
        if (!srv) return resolve();
        try {
            srv.close(() => resolve());
        } catch (e) {
            resolve();
        }
    });
}

(async () => {
    let exitCode = 0;
    try {
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        port = server.address().port;

        let res = await request({ path: '/health', method: 'GET', headers: { Origin: 'https://agriconnect.rw' } });
        check('Approved configured origin allowed (GET)', res.statusCode === 200, 'status=' + res.statusCode);
        check('Approved origin gets ACAO echo', res.headers['access-control-allow-origin'] === 'https://agriconnect.rw', 'acao=' + res.headers['access-control-allow-origin']);
        check('Approved origin gets credentials header', res.headers['access-control-allow-credentials'] === 'true', 'acc=' + res.headers['access-control-allow-credentials']);

        res = await request({ path: '/health', method: 'GET', headers: { Origin: 'https://www.agriconnect.rw' } });
        check('Second configured CLIENT_URL origin allowed', res.statusCode === 200 && res.headers['access-control-allow-origin'] === 'https://www.agriconnect.rw', 'status=' + res.statusCode + ', acao=' + res.headers['access-control-allow-origin']);

        res = await request({ path: '/health', method: 'GET', headers: { Origin: 'http://localhost:3000' } });
        check('Approved local dev origin allowed', res.statusCode === 200 && res.headers['access-control-allow-origin'] === 'http://localhost:3000', 'status=' + res.statusCode + ', acao=' + res.headers['access-control-allow-origin']);

        res = await request({ path: '/health', method: 'GET', headers: { Origin: 'http://127.0.0.1:5000' } });
        check('Approved 127.0.0.1 dev origin allowed', res.statusCode === 200 && res.headers['access-control-allow-origin'] === 'http://127.0.0.1:5000', 'status=' + res.statusCode + ', acao=' + res.headers['access-control-allow-origin']);

        res = await request({ path: '/health', method: 'GET', headers: { Origin: 'https://evil.example' } });
        check('Unapproved origin request still processed (no CORS allow)', res.statusCode === 200, 'status=' + res.statusCode);
        check('Unapproved origin does not receive ACAO', !res.headers['access-control-allow-origin'], 'acao=' + res.headers['access-control-allow-origin']);
        check('Unapproved origin does not receive credentials header', !res.headers['access-control-allow-credentials'], 'acc=' + res.headers['access-control-allow-credentials']);

        res = await request({ path: '/health', method: 'GET', headers: {} });
        check('Missing Origin header request works', res.statusCode === 200, 'status=' + res.statusCode);
        check('Missing Origin has no ACAO', !res.headers['access-control-allow-origin'], 'acao=' + res.headers['access-control-allow-origin']);

        res = await request({
            path: '/api/auth/login',
            method: 'OPTIONS',
            headers: {
                Origin: 'https://www.agriconnect.rw',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'Content-Type,Authorization'
            }
        });
        check('Preflight approved origin returns 204', res.statusCode === 204, 'status=' + res.statusCode);
        check('Preflight approved origin gets ACAO', res.headers['access-control-allow-origin'] === 'https://www.agriconnect.rw', 'acao=' + res.headers['access-control-allow-origin']);
        check('Preflight approved origin allows methods', (res.headers['access-control-allow-methods'] || '').includes('POST'), 'methods=' + res.headers['access-control-allow-methods']);
        check('Preflight approved origin allows headers', (res.headers['access-control-allow-headers'] || '').toLowerCase().includes('authorization'), 'allow-headers=' + res.headers['access-control-allow-headers']);
        check('Preflight approved origin gets credentials', res.headers['access-control-allow-credentials'] === 'true', 'acc=' + res.headers['access-control-allow-credentials']);

        res = await request({
            path: '/api/auth/login',
            method: 'OPTIONS',
            headers: {
                Origin: 'https://evil.example',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'Content-Type,Authorization'
            }
        });
        check('Preflight unapproved origin has no ACAO', !res.headers['access-control-allow-origin'], 'acao=' + res.headers['access-control-allow-origin'] + ', status=' + res.statusCode);
        check('Preflight unapproved origin has no credentials', !res.headers['access-control-allow-credentials'], 'acc=' + res.headers['access-control-allow-credentials']);

        // Isolated child process: verifies actual CORS HTTP response for RENDER_EXTERNAL_URL origin (no DB connect).
        const childScript = `
const http = require('http');
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/agri-cors-test';
process.env.JWT_SECRET = 'cors-test-secret';
process.env.CLIENT_URL = 'https://agriconnect.rw';
process.env.RENDER_EXTERNAL_URL = 'https://agri-marketplace-api.onrender.com';
const app = require('./server');
const server = app.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const opts = { hostname: '127.0.0.1', port, path: '/health', method: 'GET', headers: { Origin: 'https://agri-marketplace-api.onrender.com' } };
  const req = http.request(opts, (res) => {
    let body = '';
    res.on('data', (c) => body += c);
    res.on('end', () => {
      console.log(JSON.stringify({
        statusCode: res.statusCode,
        acao: res.headers['access-control-allow-origin'] || null,
        acc: res.headers['access-control-allow-credentials'] || null
      }));
      server.close(() => process.exit(0));
    });
  });
  req.on('error', (e) => { console.error(e.message); server.close(() => process.exit(2)); });
  req.end();
});
server.on('error', (e) => { console.error(e.message); process.exit(3); });
setTimeout(() => { console.error('timeout'); process.exit(4); }, 10000).unref();
`;
        const child = spawnSync(process.execPath, ['-e', childScript], {
            cwd: path.resolve(__dirname, '..'),
            encoding: 'utf8',
            timeout: 20000
        });
        if (child.error) throw child.error;
        if (child.status !== 0) {
            throw new Error('Child process failed (status=' + child.status + '): ' + (child.stderr || child.stdout || '').trim());
        }
        const lines = (child.stdout || '').trim().split(/\r?\n/).filter(Boolean);
        const payload = JSON.parse(lines[lines.length - 1] || '{}');
        check('RENDER_EXTERNAL_URL origin gets ACAO (actual HTTP)', payload.acao === 'https://agri-marketplace-api.onrender.com', 'acao=' + payload.acao);
        check('RENDER_EXTERNAL_URL origin gets credentials (actual HTTP)', payload.acc === 'true', 'acc=' + payload.acc);
        check('RENDER_EXTERNAL_URL request succeeds (actual HTTP)', payload.statusCode === 200, 'status=' + payload.statusCode);

        console.log('');
        console.log('CORS tests: ' + passed + ' passed, ' + failed + ' failed');
    } catch (err) {
        exitCode = 1;
        console.error(err && err.stack ? err.stack : err);
        console.log('');
        console.log('CORS tests: ' + passed + ' passed, ' + (failed || 1) + ' failed (aborted)');
    } finally {
        await closeServer(server);
        restoreEnv();
        process.exit(exitCode);
    }
})();
