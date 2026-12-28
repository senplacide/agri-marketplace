const http = require('http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const ENV_KEYS = ['NODE_ENV', 'MONGO_URI', 'JWT_SECRET', 'BREVO_API_KEY'];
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

const TEST_DB = 'agri-product-ownership-test-' + Date.now() + '-' + process.pid;
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/' + TEST_DB;

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = TEST_MONGO_URI;
process.env.JWT_SECRET = 'product-ownership-test-secret';
process.env.BREVO_API_KEY = '';

let app;
let User;
let Product;
let JWT_SECRET;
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

function makeRequest(path, method, body, token) {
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
            res.on('data', (c) => { data += c; });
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

function signToken(user) {
    return jwt.sign({ id: user._id, email: user.email, tokenVersion: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: '1h' });
}

async function createUser(role, label) {
    return User.create({
        name: label,
        email: label + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '@example.com',
        passwordHash: await bcrypt.hash('Ownership!Test123', 10),
        role: role,
        isVerified: true
    });
}

function productPayload(overrides) {
    return Object.assign({
        name: 'Ownership Test Maize',
        price: 1000,
        category: 'Grains',
        description: 'Test product',
        contact: '+250700000001',
        quantity: 10,
        paymentMethods: ['Mobile Money (MoMo)']
    }, overrides || {});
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
        Product = require('../models/Product');
        JWT_SECRET = require('../middleware/auth').JWT_SECRET;

        await mongoose.connect(TEST_MONGO_URI, { serverSelectionTimeoutMS: 5000 });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        port = server.address().port;

        const farmerA = await createUser('farmer', 'farmerA');
        const farmerB = await createUser('farmer', 'farmerB');
        const admin = await createUser('admin', 'admin');
        const tokenA = signToken(farmerA);
        const tokenB = signToken(farmerB);
        const adminToken = signToken(admin);

        let res = await makeRequest('/api/products', 'POST', productPayload(), tokenA);
        check('Farmer A creates product (201)', res.statusCode === 201, 'status=' + res.statusCode);
        check('Created owner equals authenticated farmer A', res.body && res.body.data && res.body.data.owner === farmerA._id.toString(), 'owner=' + (res.body && res.body.data && res.body.data.owner));
        check('Created status is pending', res.body && res.body.data && res.body.data.status === 'pending', 'status=' + (res.body && res.body.data && res.body.data.status));

        const productId = res.body.data._id;
        const createdAt = res.body.data.createdAt;

        res = await makeRequest('/api/products', 'POST', productPayload({
            owner: farmerB._id.toString(),
            farmerId: farmerB._id.toString(),
            sellerId: farmerB._id.toString(),
            ownerId: farmerB._id.toString(),
            status: 'approved'
        }), tokenA);
        check('Owner injection on create ignored (201)', res.statusCode === 201, 'status=' + res.statusCode);
        check('Created owner still equals farmer A', res.body && res.body.data && res.body.data.owner === farmerA._id.toString(), 'owner=' + (res.body && res.body.data && res.body.data.owner));
        check('Created status still pending despite injected status', res.body && res.body.data && res.body.data.status === 'pending', 'status=' + (res.body && res.body.data && res.body.data.status));

        res = await makeRequest('/api/products/' + productId, 'PUT', {
            price: 1500,
            owner: farmerB._id.toString(),
            status: 'approved',
            createdAt: '2000-01-01T00:00:00.000Z',
            cloudinaryId: 'injected-cloudinary-id'
        }, tokenA);
        check('Farmer A normal update with injected fields succeeds', res.statusCode === 200, 'status=' + res.statusCode);
        check('Price updated on own product', res.body && res.body.data && res.body.data.price === 1500, 'price=' + (res.body && res.body.data && res.body.data.price));
        check('Owner not changed by PUT body', res.body && res.body.data && res.body.data.owner === farmerA._id.toString(), 'owner=' + (res.body && res.body.data && res.body.data.owner));
        check('Status not changed by PUT body', res.body && res.body.data && res.body.data.status === 'pending', 'status=' + (res.body && res.body.data && res.body.data.status));
        check('createdAt not changed by PUT body', res.body && res.body.data && res.body.data.createdAt === createdAt, 'createdAt=' + (res.body && res.body.data && res.body.data.createdAt));
        check('cloudinaryId not injected by PUT body', !res.body.data.cloudinaryId, 'cloudinaryId=' + res.body.data.cloudinaryId);

        let dbProduct = await Product.findById(productId);
        check('Database owner remains farmer A', dbProduct.owner.toString() === farmerA._id.toString(), 'owner=' + dbProduct.owner.toString());
        check('Database status remains pending', dbProduct.status === 'pending', 'status=' + dbProduct.status);

        res = await makeRequest('/api/products/' + productId, 'PUT', { price: 9999, owner: farmerB._id.toString() }, tokenB);
        check('Farmer B cannot update Farmer A product (403)', res.statusCode === 403, 'status=' + res.statusCode);
        dbProduct = await Product.findById(productId);
        check('Farmer B update left price unchanged', dbProduct.price === 1500, 'price=' + dbProduct.price);
        check('Farmer B update left owner unchanged', dbProduct.owner.toString() === farmerA._id.toString(), 'owner=' + dbProduct.owner.toString());

        res = await makeRequest('/api/products/' + productId, 'DELETE', null, tokenB);
        check('Farmer B cannot delete Farmer A product (403)', res.statusCode === 403, 'status=' + res.statusCode);
        dbProduct = await Product.findById(productId);
        check('Product still exists after Farmer B delete attempt', !!dbProduct, 'exists=' + !!dbProduct);

        res = await makeRequest('/api/products/' + productId, 'PUT', { status: 'approved' }, tokenA);
        check('Farmer cannot self-approve product via PUT', res.statusCode === 200 && res.body.data.status === 'pending', 'status=' + (res.body && res.body.data && res.body.data.status));

        res = await makeRequest('/api/admin/products/' + productId + '/status', 'PUT', { status: 'approved' }, adminToken);
        check('Admin approval workflow works (200)', res.statusCode === 200, 'status=' + res.statusCode);
        check('Admin approval sets status approved', res.body && res.body.data && res.body.data.status === 'approved', 'status=' + (res.body && res.body.data && res.body.data.status));
        var approvedOwnerId = res.body && res.body.data && res.body.data.owner
            ? (res.body.data.owner._id ? res.body.data.owner._id.toString() : res.body.data.owner.toString())
            : null;
        check('Admin approval leaves owner unchanged', approvedOwnerId === farmerA._id.toString(), 'owner=' + approvedOwnerId);

        res = await makeRequest('/api/products/' + productId, 'PUT', { name: 'Updated Maize', quantity: 8 }, tokenA);
        check('Farmer A normal update still works', res.statusCode === 200 && res.body.data.name === 'Updated Maize' && res.body.data.quantity === 8, 'status=' + res.statusCode);

        res = await makeRequest('/api/products/' + productId, 'DELETE', null, tokenA);
        check('Farmer A can delete own product', res.statusCode === 200, 'status=' + res.statusCode);
        dbProduct = await Product.findById(productId);
        check('Product removed from database', !dbProduct, 'exists=' + !!dbProduct);

        const cloudinary = require('../config/cloudinary');
        const originalDestroy = cloudinary.uploader.destroy;
        const originalDeleteOne = Product.deleteOne;
        let events = [];
        let destroyIds = [];
        let destroyShouldFail = false;

        try {
            cloudinary.uploader.destroy = async function (publicId) {
                events.push('cloudinary-destroy');
                destroyIds.push(publicId);
                if (destroyShouldFail) throw new Error('Simulated Cloudinary failure');
                return { result: 'ok' };
            };

            Product.deleteOne = async function () {
                events.push('db-delete');
                return { deletedCount: 0 };
            };

            const noDeleteProduct = await Product.create(Object.assign(productPayload(), {
                owner: farmerA._id,
                cloudinaryId: 'no-delete-public-id',
                imageUrl: 'https://example.com/no-delete.png'
            }));
            res = await makeRequest('/api/products/' + noDeleteProduct._id.toString(), 'DELETE', null, tokenA);
            check('deletedCount 0 returns 404', res.statusCode === 404, 'status=' + res.statusCode);
            check('deletedCount 0 does not call Cloudinary cleanup', destroyIds.length === 0, 'destroyIds=' + destroyIds.length);
            check('deletedCount 0 only attempts db-delete, no Cloudinary', events.join(',') === 'db-delete', 'events=' + events.join(','));

            events = [];
            res = await makeRequest('/api/products/' + noDeleteProduct._id.toString(), 'DELETE', null, tokenB);
            check('Unauthorized delete (403) does not call Cloudinary cleanup', res.statusCode === 403 && destroyIds.length === 0, 'status=' + res.statusCode + ', destroyIds=' + destroyIds.length);

            events = [];
            Product.deleteOne = async function (query) {
                events.push('db-delete');
                return originalDeleteOne.call(Product, query);
            };
            res = await makeRequest('/api/products/' + noDeleteProduct._id.toString(), 'DELETE', null, tokenA);
            check('Successful owner-scoped delete returns 200', res.statusCode === 200, 'status=' + res.statusCode);
            check('Database deleted before Cloudinary cleanup', events.join(',') === 'db-delete,cloudinary-destroy', 'events=' + events.join(','));
            check('Cloudinary cleanup uses saved public ID', destroyIds[0] === 'no-delete-public-id', 'publicId=' + destroyIds[0]);
            check('Product removed from database after successful delete', !(await Product.findById(noDeleteProduct._id)), 'exists=' + !!(await Product.findById(noDeleteProduct._id)));

            const failCleanupProduct = await Product.create(Object.assign(productPayload(), {
                owner: farmerA._id,
                cloudinaryId: 'cleanup-fail-public-id',
                imageUrl: 'https://example.com/cleanup-fail.png'
            }));
            events = [];
            destroyIds = [];
            destroyShouldFail = true;
            res = await makeRequest('/api/products/' + failCleanupProduct._id.toString(), 'DELETE', null, tokenA);
            check('Cloudinary failure after DB delete still returns success', res.statusCode === 200 && res.body && res.body.success === true, 'status=' + res.statusCode);
            check('Cloudinary cleanup attempted on failure path', destroyIds.length === 1 && destroyIds[0] === 'cleanup-fail-public-id', 'destroyIds=' + destroyIds.join(','));
            check('Database deletion succeeded despite Cloudinary failure', !(await Product.findById(failCleanupProduct._id)), 'exists=' + !!(await Product.findById(failCleanupProduct._id)));
        } finally {
            cloudinary.uploader.destroy = originalDestroy;
            Product.deleteOne = originalDeleteOne;
        }

        console.log('');
        console.log('Product ownership tests: ' + passed + ' passed, ' + failed + ' failed');
    } catch (err) {
        exitCode = 1;
        console.error(err && err.stack ? err.stack : err);
        console.log('');
        console.log('Product ownership tests: ' + passed + ' passed, ' + (failed || 1) + ' failed (aborted)');
    } finally {
        await closeServer(server);
        try {
            if (mongoose.connection.name === TEST_DB) {
                await mongoose.connection.dropDatabase();
            }
            await mongoose.disconnect();
        } catch (e) { /* ignore */ }
        restoreEnv();
        process.exit(exitCode);
    }
})();
