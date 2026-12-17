/**
 * @file test/test_send_raw_wait_ack.test.js
 * @brief Unit tests for POST /api/send-raw with the optional waitAck/timeoutMs.
 *
 * No database: the device connection and sendToDevice are mocks. The ACK is
 * delivered through the real coap-transport (handleAckReceived), from inside
 * the mocked send, so a waiter that is not registered before the frame is sent
 * would miss it.
 */

'use strict';

require('./test_config');
const assert = require('assert');
const commandApi = require('../lib/command-api');

const BRIDGE = 'IB0000000001';

/** 28-byte bridge header (with bytes that must not be read as the MID), then a CoAP header with this MID. */
function frame(mid, extra = 0) {
    const buf = Buffer.alloc(32 + extra, 0xAA);
    buf[28] = 0x40; // CON, TKL 0
    buf[29] = 0x02; // POST
    buf.writeUInt16BE(mid, 30);
    return buf;
}

function mockRes() {
    const res = {
        status: null,
        body: null,
        writeHead(code) { res.status = code; },
        end(data) { res.body = JSON.parse(data); },
    };
    return res;
}

let sent;
let onSend;

function setup() {
    sent = [];
    onSend = null;
    const clients = new Map([[BRIDGE, { ws: { send: () => { } }, ipv6: 'fd00::1', homeId: 100 }]]);
    commandApi.initialize({
        clients,
        sendToDevice: (deviceId, buf) => {
            sent.push({ deviceId, buf });
            if (onSend) onSend(buf);
        },
        broadcastTime: () => { },
        db: { isOffline: () => false },
    });
    commandApi.clearPendingRetries();
}

async function sendRaw(body) {
    const res = mockRes();
    await commandApi.handleSendRaw({ body }, res);
    return res;
}

describe('send-raw waitAck', () => {
    beforeEach(setup);
    afterEach(() => {
        vi.restoreAllMocks();
        commandApi.clearPendingRetries();
    });

    test('without waitAck: sends the frame as is and returns {ok:true} at once', async () => {
        const buf = frame(0x1201);
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: buf.toString('hex') });
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body, { ok: true });
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].deviceId, BRIDGE);
        assert.ok(sent[0].buf.equals(buf));
    });

    test('without waitAck: a frame under 32 bytes is still sent', async () => {
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: 'deadbeef' });
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body, { ok: true });
        assert.strictEqual(sent.length, 1);
    });

    test('with waitAck: returns the ACK as {ok, ack:{code "c.dd", mid, payloadHex}}', async () => {
        const mid = 0xBEEF;
        onSend = (buf) => {
            // MID from frame bytes 30-31; the ACK arrives before send returns.
            assert.strictEqual(buf.readUInt16BE(30), mid);
            commandApi.handleAckReceived(mid, { deviceId: BRIDGE, coapMsg: { code: 69, payload: Buffer.from([0x01, 0x02, 0xff]) } });
        };
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(mid, 4).toString('hex'), waitAck: true });
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body, { ok: true, ack: { code: '2.05', mid, payloadHex: '0102ff' } });
        assert.strictEqual(sent.length, 1);
    });

    test('with waitAck: an ACK without payload gives payloadHex null', async () => {
        const mid = 0x2345;
        onSend = () => commandApi.handleAckReceived(mid, { deviceId: BRIDGE, coapMsg: { code: 68 } });
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(mid).toString('hex'), waitAck: true });
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body, { ok: true, ack: { code: '2.04', mid, payloadHex: null } });
    });

    test('with waitAck: an ACK for another MID is not taken', async () => {
        const mid = 0x3456;
        onSend = () => commandApi.handleAckReceived(0xAAAA, { deviceId: BRIDGE, coapMsg: { code: 69 } });
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(mid).toString('hex'), waitAck: true, timeoutMs: 20 });
        assert.strictEqual(res.status, 504);
    });

    test('with waitAck: no ACK within timeoutMs gives 504', async () => {
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(0x4567).toString('hex'), waitAck: true, timeoutMs: 1 });
        assert.strictEqual(res.status, 504);
        assert.match(res.body.error, /Timeout/);
        assert.strictEqual(sent.length, 1);
    });

    test('with waitAck: a frame under 32 bytes gives 400 and sends nothing', async () => {
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(0x5678).subarray(0, 31).toString('hex'), waitAck: true });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(sent.length, 0);
    });

    test('with waitAck: a failing send gives 500', async () => {
        onSend = () => { throw new Error('socket closed'); };
        const res = await sendRaw({ deviceId: BRIDGE, wsHex: frame(0x6789).toString('hex'), waitAck: true, timeoutMs: 50 });
        assert.strictEqual(res.status, 500);
        assert.match(res.body.error, /socket closed/);
    });

    test('with waitAck: timeoutMs defaults to 35000 and is clamped to 1..300000', async () => {
        const cases = [
            [undefined, 35000],
            [0, 35000],
            ['abc', 35000],
            [-5, 1],
            [1500, 1500],
            [999999, 300000],
        ];
        let mid = 0x7000;
        for (const [timeoutMs, expected] of cases) {
            const spy = vi.spyOn(global, 'setTimeout');
            let delayAtSend = null;
            const thisMid = ++mid;
            onSend = () => {
                // The waiter's timer exists before the frame goes out.
                const last = spy.mock.calls[spy.mock.calls.length - 1];
                delayAtSend = last ? last[1] : null;
                commandApi.handleAckReceived(thisMid, { deviceId: BRIDGE, coapMsg: { code: 69 } });
            };
            const body = { deviceId: BRIDGE, wsHex: frame(thisMid).toString('hex'), waitAck: true };
            if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
            const res = await sendRaw(body);
            spy.mockRestore();
            assert.strictEqual(res.status, 200, `timeoutMs=${timeoutMs}`);
            assert.strictEqual(delayAtSend, expected, `timeoutMs=${timeoutMs}`);
        }
    });

    test('unknown device gives 404 with or without waitAck', async () => {
        for (const waitAck of [false, true]) {
            const res = await sendRaw({ deviceId: 'IB9999999999', wsHex: frame(0x1).toString('hex'), waitAck });
            assert.strictEqual(res.status, 404);
        }
        assert.strictEqual(sent.length, 0);
    });
});
