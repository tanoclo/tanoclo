'use strict';
// Security headers must not push plain-HTTP LAN clients to https:// (ERR_SSL_PROTOCOL_ERROR on :3111).
const assert = require('assert');
const http = require('http');
const express = require('express');
const helmet = require('helmet');
const { securityHeaders } = require('../api/security-headers');

function get(port, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/', headers }, res => {
            res.resume();
            res.on('end', () => resolve(res.headers));
        }).on('error', reject);
    });
}

describe('securityHeaders', () => {
    let server;
    let port;
    beforeAll(async () => {
        const app = express();
        app.set('trust proxy', 1);
        app.use(securityHeaders(helmet, { ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'img-src': ["'self'", 'data:'] }));
        app.get('/', (req, res) => res.send('ok'));
        server = http.createServer(app);
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        port = server.address().port;
    });
    afterAll(() => new Promise(r => server.close(r)));

    it('omits HSTS and upgrade-insecure-requests over plain HTTP', async () => {
        const h = await get(port);
        assert.strictEqual(h['strict-transport-security'], undefined);
        assert.ok(h['content-security-policy'], 'CSP still sent');
        assert.ok(!h['content-security-policy'].includes('upgrade-insecure-requests'));
        assert.ok(h['content-security-policy'].includes("img-src 'self' data:"), 'custom directives kept');
        assert.ok(h['x-content-type-options'], 'other helmet headers kept');
    });

    it('sends HSTS and upgrade-insecure-requests behind the HTTPS proxy', async () => {
        const h = await get(port, { 'X-Forwarded-Proto': 'https' });
        assert.ok(h['strict-transport-security']);
        assert.ok(h['content-security-policy'].includes('upgrade-insecure-requests'));
    });
});
