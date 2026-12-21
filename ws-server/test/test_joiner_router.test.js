/**
 * @file test/test_joiner_router.test.js
 * @brief The uplink router registers a reported joiner at its first message with a serial.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const JOINER_IP = 'fe80:0:0:0:21b:c500:1:2';
const SERIAL = 'VA1234567890';

/**
 * Load the real router with fake handlers, database and worker pool. As in
 * test_config_block2.test.js: Vitest's module mocking does not intercept
 * CommonJS requires, and this suite runs with isolate:false, so a VM keeps
 * the fakes out of the modules other tests share.
 */
function routerFixture({ joined = SERIAL, proxied = false } = {}) {
    const filename = path.resolve(__dirname, '../lib/message-router/index.js');
    const realRequire = Module.createRequire(filename);
    const coap = realRequire('../coap');
    const wsBridge = realRequire('../ws-bridge');
    const { serialFromPath } = realRequire('../joiner-registry');

    const ws = { send: vi.fn() };
    const classified = [];
    const handled = [];
    const handlers = {
        async classifyPath(p, query, activeDeviceId) {
            classified.push({ p, activeDeviceId });
            if (p.includes('auth')) return { type: 'auth_token', deviceId: activeDeviceId, homeId: null };
            /* as path-classifier: the home falls back to the row's home once the device is known */
            return { type: 'device_sensor', deviceId: serialFromPath(p) || activeDeviceId, homeId: activeDeviceId ? '7' : null };
        },
        registerJoinerAtUplink: vi.fn(async () => joined),
        async handleSensorData(w, frame, coapMsg, decoded, peerInfo, pathInfo) { handled.push({ type: 'sen', pathInfo }); },
        async handleAuthToken() { handled.push({ type: 'auth' }); },
        sendCoAPAck() {},
        sendWrappedCoAP() {}
    };
    const noop = () => {};
    const mocks = {
        '../db': {
            isOffline: () => false,
            async getDeviceByIPv6() { return null; },
            async getDeviceByFullSerial() { return null; },
            async getDeviceBySerial() { return null; },
            async updateDeviceIPv6() {},
            async updateDeviceConfig() {},
            async getAllDevices() { return []; }
        },
        '../worker-pool': {
            async coapParse(data) { return coap.parse(data); },
            async tlvDecode() { return { ok: true, fields: {} }; }
        },
        '../device-manager': { isBridgeBlocked: () => false },
        '../proxy-manager': {
            init: noop,
            async ensureProxyConnection() {},
            async shouldBlockProxyMessage() { return false; },
            async logProxyMessage() {}
        },
        '../message-cache': { storeRequest: noop, getRequest: () => null, cacheMessage: noop },
        '../coap-dedup': { isDuplicate: () => false, record: noop },
        '../state-snapshot': { isCapturing: () => false },
        '../command-log': {},
        '../config-capture': {},
        './downlink': { init: noop },
        './uplink': { init: noop, async captureUplinkPutRequest() {} }
    };
    const context = {
        module: { exports: {} },
        Buffer,
        console,
        setInterval() { return { unref() {} }; },
        setTimeout,
        clearTimeout,
        require: name => Object.hasOwn(mocks, name) ? mocks[name] : realRequire(name)
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    const router = context.module.exports;
    const proxyConnections = new Map();
    if (proxied) proxyConnections.set(ws, { readyState: 1, send: vi.fn(), loggingEnabled: false });
    router.init({
        log: noop,
        config: { logLevel: 'info' },
        clients: new Map(),
        deviceSessions: new Map(),
        wsToBridgeId: new Map([[ws, 'IB0000000001']]),
        proxyConnections,
        proxyMidCache: new Map(),
        handlers,
        commandApi: { drainSleepyDownlink: noop, isSleepyDevice: () => false, isTaNoCloOriginatedMid: () => false },
        metrics: { inc: noop },
        extractShortSerial: s => s
    });

    function uplink(uriPath, { type = coap.TYPE_CON, code = coap.CODE_POST } = {}) {
        const options = uriPath.split('/').map(seg => ({ num: coap.OPT_URI_PATH, value: Buffer.from(seg) }));
        const coapBytes = coap.serialize({
            type, code, mid: 0x1234, token: Buffer.from([1, 2]),
            options: code === coap.CODE_POST ? options : [], payload: Buffer.from([0x01, 0x2d, 0x00])
        });
        const frame = wsBridge.build({ direction: 'client_to_server', ipv6: JOINER_IP, coapBytes, fieldA: 0, fieldB: 0, udpPort: 5683, fieldC: 0 });
        return router.handleMessage(ws, frame, true, false);
    }

    return { router, ws, handlers, classified, handled, uplink, coap };
}

describe('uplink router: a reported joiner without an auth request', () => {
    let fx;

    it('registers from the telemetry path and handles the message with the new row', async () => {
        fx = routerFixture();
        await fx.uplink(`h/1/d/${SERIAL}/sen`);
        expect(fx.handlers.registerJoinerAtUplink).toHaveBeenCalledTimes(1);
        expect(fx.handlers.registerJoinerAtUplink).toHaveBeenCalledWith(fx.ws, `h/1/d/${SERIAL}/sen`, JOINER_IP);
        /* classified again, now as a known device */
        expect(fx.classified.map(c => c.activeDeviceId)).toEqual([null, SERIAL]);
        expect(fx.handled).toEqual([{ type: 'sen', pathInfo: { type: 'device_sensor', deviceId: SERIAL, homeId: '7' } }]);
        expect(fx.router.ipv6ToDevice.get(JOINER_IP)).toBe(SERIAL);
    });

    it('handles the message as before when nothing was registered', async () => {
        fx = routerFixture({ joined: null });
        await fx.uplink(`h/1/d/${SERIAL}/sen`);
        expect(fx.handlers.registerJoinerAtUplink).toHaveBeenCalledTimes(1);
        expect(fx.classified.length).toBe(1);
        expect(fx.handled).toEqual([{ type: 'sen', pathInfo: { type: 'device_sensor', deviceId: SERIAL, homeId: null } }]);
        expect(fx.router.ipv6ToDevice.has(JOINER_IP)).toBe(false);
    });

    it('leaves auth requests to their handlers', async () => {
        fx = routerFixture();
        await fx.uplink('auth/token');
        expect(fx.handlers.registerJoinerAtUplink).not.toHaveBeenCalled();
        expect(fx.handled).toEqual([{ type: 'auth' }]);
    });

    it('does not register on a proxied connection', async () => {
        fx = routerFixture({ proxied: true });
        await fx.uplink(`h/1/d/${SERIAL}/sen`);
        expect(fx.handlers.registerJoinerAtUplink).not.toHaveBeenCalled();
    });

    it('does not register from a response', async () => {
        fx = routerFixture();
        await fx.uplink('', { type: fx.coap.TYPE_ACK, code: fx.coap.CODE_CHANGED });
        expect(fx.handlers.registerJoinerAtUplink).not.toHaveBeenCalled();
    });
});
