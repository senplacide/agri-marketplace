const http = require('http');
const assert = require('assert');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const ENV_KEYS = [
    'NODE_ENV', 'MONGO_URI', 'JWT_SECRET', 'BREVO_API_KEY',
    'EMAIL_SERVICE_USER', 'EMAIL_SERVICE_PASS', 'SENDER_EMAIL',
    'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'
];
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

const TEST_DB = 'agri-session-test-' + Date.now() + '-' + process.pid;
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/' + TEST_DB;
const TEST_JWT_SECRET = 'session-revocation-test-secret';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = TEST_MONGO_URI;
process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.BREVO_API_KEY = '';
process.env.EMAIL_SERVICE_USER = '';
process.env.EMAIL_SERVICE_PASS = '';
process.env.SENDER_EMAIL = '';
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.CLOUDINARY_API_KEY = '';
process.env.CLOUDINARY_API_SECRET = '';

let app;
let User;
let JWT_SECRET;
let createToken;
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
    }
}

function makeRequest(path, method = 'GET', body, token) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : undefined;
        const headers = {};
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch (e) { /* ignore */ }
                resolve({ statusCode: res.statusCode, body: json, raw: data });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function signToken(user, overrides) {
    return jwt.sign(
        Object.assign({ id: user._id, email: user.email, tokenVersion: user.tokenVersion || 0 }, overrides || {}),
        JWT_SECRET,
        { expiresIn: '7d' }
    );
}

function signLegacyToken(user) {
    return jwt.sign({ id: user._id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}

async function createUser(role, label, overrides) {
    return User.create(Object.assign({
        name: label,
        email: label + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '@example.com',
        passwordHash: await bcrypt.hash('SessionTest!123', 10),
        role: role,
        isVerified: true
    }, overrides || {}));
}

function closeServer(srv) {
    return new Promise((resolve) => {
        if (!srv) return resolve();
        try { srv.close(() => resolve()); } catch (e) { resolve(); }
    });
}

(async () => {
    let exitCode = 0;
    try {
        app = require('../server');
        User = require('../models/User');
        JWT_SECRET = require('../middleware/auth').JWT_SECRET;
        createToken = require('../routes/auth').createToken;

        await mongoose.connect(TEST_MONGO_URI, { serverSelectionTimeoutMS: 5000 });
        assert.strictEqual(mongoose.connection.name, TEST_DB, 'must connect only to disposable test DB');
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        port = server.address().port;
        console.log('[setup] Isolated test DB: ' + TEST_DB);

        const buyer = await createUser('buyer', 'buyer');
        const farmer = await createUser('farmer', 'farmer');
        const admin = await createUser('admin', 'admin');
        const other = await createUser('buyer', 'other');

        // 1. New tokens contain tokenVersion
        const loginRes = await makeRequest('/api/auth/login', 'POST', { email: buyer.email, password: 'SessionTest!123' });
        check('Login succeeds (200)', loginRes.statusCode === 200, 'status=' + loginRes.statusCode);
        const decodedLogin = jwt.verify(loginRes.body.token, JWT_SECRET);
        check('Login token contains tokenVersion 0', decodedLogin.tokenVersion === 0, 'tokenVersion=' + decodedLogin.tokenVersion);
        check('Login token preserves id and email claims', decodedLogin.id === buyer._id.toString() && decodedLogin.email === buyer.email);
        check('Login token has expiration', typeof decodedLogin.exp === 'number');

        const unverified = await createUser('farmer', 'unverified', {
            isVerified: false,
            verificationCode: '123456',
            verificationCodeExpires: new Date(Date.now() + 15 * 60 * 1000)
        });
        const verifyRes = await makeRequest('/api/auth/verify-email', 'POST', { email: unverified.email, code: '123456' });
        check('Verify email succeeds (200)', verifyRes.statusCode === 200, 'status=' + verifyRes.statusCode);
        const decodedVerify = jwt.verify(verifyRes.body.token, JWT_SECRET);
        check('Verify-email token contains tokenVersion 0', decodedVerify.tokenVersion === 0, 'tokenVersion=' + decodedVerify.tokenVersion);
        check('createToken includes tokenVersion', jwt.verify(createToken(buyer), JWT_SECRET).tokenVersion === 0);

        // 2. Legacy token without tokenVersion authenticates when database version is 0
        const legacyToken = signLegacyToken(buyer);
        let res = await makeRequest('/api/auth/me', 'GET', undefined, legacyToken);
        check('Legacy token authenticates at version 0', res.statusCode === 200, 'status=' + res.statusCode);

        // 4. Valid current token authenticates protected routes across all middleware
        const buyerToken = loginRes.body.token;
        const farmerToken = createToken(farmer);
        const adminToken = createToken(admin);
        const otherToken = createToken(other);

        res = await makeRequest('/api/auth/me', 'GET', undefined, buyerToken);
        check('Current token authenticates requireAuth (/api/auth/me)', res.statusCode === 200, 'status=' + res.statusCode);
        res = await makeRequest('/api/orders', 'GET', undefined, buyerToken);
        check('Current token authenticates requireAuthWithUser (/api/orders)', res.statusCode === 200, 'status=' + res.statusCode);
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, farmerToken);
        check('Current token authenticates requireFarmer (/api/farmer/dashboard)', res.statusCode === 200, 'status=' + res.statusCode);
        res = await makeRequest('/api/admin/dashboard', 'GET', undefined, adminToken);
        check('Current token authenticates requireAdmin (/api/admin/dashboard)', res.statusCode === 200, 'status=' + res.statusCode);

        // 5-7. Logout increments tokenVersion, invalidates old token, new token works
        res = await makeRequest('/api/auth/logout', 'POST', { userId: other._id.toString() }, buyerToken);
        check('Logout succeeds (200)', res.statusCode === 200 && res.body.success === true, 'status=' + res.statusCode);
        const buyerAfterLogout = await User.findById(buyer._id);
        check('Logout increments tokenVersion to 1', buyerAfterLogout.tokenVersion === 1, 'tokenVersion=' + buyerAfterLogout.tokenVersion);
        const otherAfterLogout = await User.findById(other._id);
        check('Logout ignores userId in request body', otherAfterLogout.tokenVersion === 0, 'tokenVersion=' + otherAfterLogout.tokenVersion);

        res = await makeRequest('/api/auth/logout', 'POST');
        check('Logout requires authentication (401)', res.statusCode === 401, 'status=' + res.statusCode);

        res = await makeRequest('/api/auth/me', 'GET', undefined, buyerToken);
        check('Old token rejected immediately after logout (401)', res.statusCode === 401, 'status=' + res.statusCode);
        check('Invalidated session response message is consistent', res.body && res.body.message === 'Session invalidated.');
        check('Legacy token rejected after version increments (401)', (await makeRequest('/api/auth/me', 'GET', undefined, legacyToken)).statusCode === 401);
        check('Old token rejected by requireAuthWithUser (401)', (await makeRequest('/api/orders', 'GET', undefined, buyerToken)).statusCode === 401);

        const reloginRes = await makeRequest('/api/auth/login', 'POST', { email: buyer.email, password: 'SessionTest!123' });
        check('Re-login after logout succeeds (200)', reloginRes.statusCode === 200, 'status=' + reloginRes.statusCode);
        const newBuyerToken = reloginRes.body.token;
        check('New token after logout has tokenVersion 1', jwt.verify(newBuyerToken, JWT_SECRET).tokenVersion === 1);
        res = await makeRequest('/api/auth/me', 'GET', undefined, newBuyerToken);
        check('Newly issued token works after logout', res.statusCode === 200, 'status=' + res.statusCode);

        // 10. Failed password change does not invalidate sessions
        res = await makeRequest('/api/auth/change-password', 'PUT', {
            currentPassword: 'WrongPassword!123',
            newPassword: 'NewSessionTest!456',
            confirmPassword: 'NewSessionTest!456'
        }, newBuyerToken);
        check('Failed password change returns 400', res.statusCode === 400, 'status=' + res.statusCode);
        check('Token still valid after failed password change', (await makeRequest('/api/auth/me', 'GET', undefined, newBuyerToken)).statusCode === 200);
        check('tokenVersion unchanged after failed password change', (await User.findById(buyer._id)).tokenVersion === 1);

        // 8. Password change invalidates previously issued tokens
        res = await makeRequest('/api/auth/change-password', 'PUT', {
            currentPassword: 'SessionTest!123',
            newPassword: 'NewSessionTest!456',
            confirmPassword: 'NewSessionTest!456'
        }, newBuyerToken);
        check('Password change succeeds (200)', res.statusCode === 200, 'status=' + res.statusCode);
        check('Password change increments tokenVersion to 2', (await User.findById(buyer._id)).tokenVersion === 2);
        check('LastPasswordChange updated', (await User.findById(buyer._id)).lastPasswordChange instanceof Date);
        check('Old token rejected after password change (401)', (await makeRequest('/api/auth/me', 'GET', undefined, newBuyerToken)).statusCode === 401);

        // Login with the new password to continue reset checks
        const changedLogin = await makeRequest('/api/auth/login', 'POST', { email: buyer.email, password: 'NewSessionTest!456' });
        check('Login with changed password succeeds (200)', changedLogin.statusCode === 200, 'status=' + changedLogin.statusCode);
        const buyerTokenV2 = changedLogin.body.token;

        // 11. Failed reset does not invalidate sessions
        // Set the reset code directly in the isolated DB to avoid contacting Brevo.
        await User.updateOne(
            { _id: buyer._id },
            { $set: { resetPasswordCode: '654321', resetPasswordExpires: new Date(Date.now() + 15 * 60 * 1000) } }
        );
        res = await makeRequest('/api/auth/reset-password', 'POST', {
            email: buyer.email,
            code: '000000',
            password: 'ResetSession!789'
        });
        check('Failed reset returns 400', res.statusCode === 400, 'status=' + res.statusCode);
        check('Token still valid after failed reset', (await makeRequest('/api/auth/me', 'GET', undefined, buyerTokenV2)).statusCode === 200);
        check('tokenVersion unchanged after failed reset', (await User.findById(buyer._id)).tokenVersion === 2);

        // 9. Password reset invalidates previously issued tokens
        res = await makeRequest('/api/auth/reset-password', 'POST', {
            email: buyer.email,
            code: '654321',
            password: 'ResetSession!789'
        });
        check('Password reset succeeds (200)', res.statusCode === 200, 'status=' + res.statusCode);
        const afterReset = await User.findById(buyer._id);
        check('Reset increments tokenVersion to 3', afterReset.tokenVersion === 3, 'tokenVersion=' + afterReset.tokenVersion);
        check('Reset clears reset-password fields', afterReset.resetPasswordCode === null && afterReset.resetPasswordExpires === null);
        check('Old token rejected after password reset (401)', (await makeRequest('/api/auth/me', 'GET', undefined, buyerTokenV2)).statusCode === 401);

        // 11b. Expired reset code is rejected and does not mutate password/session state
        const buyerBeforeExpiredReset = await User.findById(buyer._id);
        await User.updateOne(
            { _id: buyer._id },
            { $set: { resetPasswordCode: '777777', resetPasswordExpires: new Date(Date.now() - 60 * 1000) } }
        );
        res = await makeRequest('/api/auth/reset-password', 'POST', {
            email: buyer.email,
            code: '777777',
            password: 'ExpiredResetShouldNotApply!123'
        });
        check('Expired reset code returns 400', res.statusCode === 400, 'status=' + res.statusCode);
        const buyerAfterExpiredReset = await User.findById(buyer._id);
        check('tokenVersion unchanged after expired reset code', buyerAfterExpiredReset.tokenVersion === buyerBeforeExpiredReset.tokenVersion, 'tokenVersion=' + buyerAfterExpiredReset.tokenVersion);
        check('Expired reset code remains stored (not accepted/cleared)', buyerAfterExpiredReset.resetPasswordCode === '777777');
        check('Reset expiry remains in the past after rejected attempt', buyerAfterExpiredReset.resetPasswordExpires instanceof Date && buyerAfterExpiredReset.resetPasswordExpires.getTime() < Date.now());
        const loginAfterExpiredReset = await makeRequest('/api/auth/login', 'POST', { email: buyer.email, password: 'ResetSession!789' });
        check('Original password still works after expired reset attempt', loginAfterExpiredReset.statusCode === 200, 'status=' + loginAfterExpiredReset.statusCode);
        const rejectedNewPasswordLogin = await makeRequest('/api/auth/login', 'POST', { email: buyer.email, password: 'ExpiredResetShouldNotApply!123' });
        check('Expired reset attempt did not change password', rejectedNewPasswordLogin.statusCode === 401, 'status=' + rejectedNewPasswordLogin.statusCode);

        // 12. Suspended and deleted users remain blocked
        await User.updateOne({ _id: farmer._id }, { $set: { isSuspended: true } });
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, farmerToken);
        check('Suspended user blocked with 403', res.statusCode === 403, 'status=' + res.statusCode);
        await User.updateOne({ _id: farmer._id }, { $set: { isSuspended: false } });

        await User.deleteOne({ _id: other._id });
        res = await makeRequest('/api/auth/me', 'GET', undefined, otherToken);
        check('Deleted user blocked with 401', res.statusCode === 401, 'status=' + res.statusCode);

        // 13. Buyer, farmer and admin authorization rules remain intact
        res = await makeRequest('/api/admin/dashboard', 'GET', undefined, createToken(farmer));
        check('Farmer denied admin route (403)', res.statusCode === 403, 'status=' + res.statusCode);
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, createToken(await User.findById(buyer._id)));
        check('Buyer denied farmer route (403)', res.statusCode === 403, 'status=' + res.statusCode);
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, adminToken);
        check('Admin denied farmer route (403)', res.statusCode === 403, 'status=' + res.statusCode);

        // 13b. Role-protected routes reject old tokens after version increment
        const adminBeforeBump = await User.findById(admin._id);
        await User.updateOne({ _id: admin._id }, { $inc: { tokenVersion: 1 } });
        res = await makeRequest('/api/admin/dashboard', 'GET', undefined, adminToken);
        check('Old admin token rejected by admin-protected route after version increment (401)', res.statusCode === 401, 'status=' + res.statusCode);
        const adminAfterBump = await User.findById(admin._id);
        check('Admin tokenVersion incremented for revocation test', adminAfterBump.tokenVersion === (adminBeforeBump.tokenVersion || 0) + 1, 'tokenVersion=' + adminAfterBump.tokenVersion);

        const farmerBeforeBump = await User.findById(farmer._id);
        await User.updateOne({ _id: farmer._id }, { $inc: { tokenVersion: 1 } });
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, farmerToken);
        check('Old farmer token rejected by farmer-protected route after version increment (401)', res.statusCode === 401, 'status=' + res.statusCode);
        const farmerAfterBump = await User.findById(farmer._id);
        check('Farmer tokenVersion incremented for revocation test', farmerAfterBump.tokenVersion === (farmerBeforeBump.tokenVersion || 0) + 1, 'tokenVersion=' + farmerAfterBump.tokenVersion);

        // 14. Invalid, malformed and expired tokens remain rejected
        res = await makeRequest('/api/auth/me', 'GET', undefined, 'not-a-jwt');
        check('Malformed token rejected (401)', res.statusCode === 401, 'status=' + res.statusCode);
        res = await makeRequest('/api/auth/me', 'GET', undefined, jwt.sign({ id: buyer._id }, 'wrong-secret'));
        check('Wrong-signature token rejected (401)', res.statusCode === 401, 'status=' + res.statusCode);
        const expiredToken = jwt.sign(
            { id: buyer._id, email: buyer.email, tokenVersion: 0 },
            JWT_SECRET,
            { expiresIn: -10 }
        );
        res = await makeRequest('/api/auth/me', 'GET', undefined, expiredToken);
        check('Expired token rejected (401)', res.statusCode === 401, 'status=' + res.statusCode);
        res = await makeRequest('/api/admin/dashboard', 'GET', undefined, 'not-a-jwt');
        check('Malformed token rejected by requireAdmin (401)', res.statusCode === 401, 'status=' + res.statusCode);
        res = await makeRequest('/api/farmer/dashboard', 'GET', undefined, 'not-a-jwt');
        check('Malformed token rejected by requireFarmer (401)', res.statusCode === 401, 'status=' + res.statusCode);

        console.log('\n[session-revocation] passed=' + passed + ' failed=' + failed);
        if (failed > 0) exitCode = 1;
    } catch (err) {
        failed++;
        console.error('[session-revocation] ERROR:', err && err.message);
        exitCode = 1;
    } finally {
        try {
            await closeServer(server);
        } catch (e) { /* ignore */ }
        try {
            if (mongoose.connection.readyState !== 0 && mongoose.connection.name === TEST_DB) {
                await mongoose.connection.dropDatabase();
                console.log('[cleanup] Dropped disposable test DB: ' + TEST_DB);
            }
        } catch (e) {
            console.error('[cleanup] dropDatabase error:', e.message);
            exitCode = 1;
        }
        try {
            if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
        } catch (e) { /* ignore */ }
        restoreEnv();
    }
    process.exit(exitCode);
})();
