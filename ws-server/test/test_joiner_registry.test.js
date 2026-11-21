/**
 * @file test/test_joiner_registry.test.js
 * @brief Unit tests for the registration of a joiner a bridge reported with POST found.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
const { JoinerRegistry, registerJoiner, serialFromPath, deviceTypeFor } = require('../lib/joiner-registry');

const IPV6 = 'fe80:0:0:0:21b:c500:1:2';
const BRIDGE = 'IB0000000001';

/* A pool that answers the four statements registerJoiner() runs. */
function fakePool({ bridgeHome = 1, heating = 0, insertAffected = 1, ipv6Owner = null } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (sql.startsWith('SELECT serial_no FROM devices WHERE ipv6_address')) {
                return [ipv6Owner === null ? [] : [{ serial_no: ipv6Owner }]];
            }
            if (sql.startsWith('SELECT home_id')) {
                return [bridgeHome === null ? [] : [{ home_id: bridgeHome }]];
            }
            if (sql.startsWith('SELECT COUNT')) return [[{ c: heating }]];
            if (sql.includes('INSERT IGNORE INTO devices')) return [{ affectedRows: insertAffected }];
            throw new Error(`unexpected SQL: ${sql}`);
        }
    };
}

describe('JoinerRegistry', () => {
    let t;
    let reg;
    beforeEach(() => {
        t = 1000;
        reg = new JoinerRegistry({ ttlMs: 60000, max: 2, now: () => t });
    });

    it('keeps a report for its time, then forgets it', () => {
        expect(reg.note(IPV6, BRIDGE)).toBe(true);
        t += 60000;
        expect(reg.get(IPV6)).toEqual({ bridgeId: BRIDGE, at: 1000 });
        t += 1;
        expect(reg.get(IPV6)).toBe(null);
    });

    it('refuses a report without address or bridge', () => {
        expect(reg.note(null, BRIDGE)).toBe(false);
        expect(reg.note(IPV6, null)).toBe(false);
        expect(reg.get(IPV6)).toBe(null);
    });

    it('drops the oldest report when full, and a new report restarts the time', () => {
        reg.note('a', BRIDGE);
        reg.note('b', BRIDGE);
        reg.note('a', BRIDGE); /* a is now the newest */
        reg.note('c', BRIDGE);
        expect(reg.get('b')).toBe(null);
        expect(reg.get('a')).not.toBe(null);
        expect(reg.get('c')).not.toBe(null);
    });
});

describe('registerJoiner', () => {
    let reg;
    beforeEach(() => {
        reg = new JoinerRegistry();
    });

    it('registers a reported joiner in the bridge home, without a zone', async () => {
        reg.note(IPV6, BRIDGE);
        const pool = fakePool({ bridgeHome: 7 });
        const r = await registerJoiner(pool, reg, { serial: 'VA1234567890', ipv6: IPV6, bridgeId: BRIDGE });
        expect(r).toEqual({ registered: true, homeId: 7, deviceType: 'VA02' });
        const ins = pool.calls.find(c => c.sql.includes('INSERT IGNORE'));
        expect(ins.params[0]).toBe('VA1234567890');
        expect(ins.params[1]).toBe(7);
        expect(ins.params[2]).toBe(null);
        expect(ins.params[6]).toBe('VA02');
        expect(ins.params[13]).toBe(IPV6);
        expect(reg.get(IPV6)).toBe(null); /* used once */
    });

    it('does nothing without a report for the address', async () => {
        const pool = fakePool();
        const r = await registerJoiner(pool, reg, { serial: 'VA1234567890', ipv6: IPV6, bridgeId: BRIDGE });
        expect(r).toEqual({ registered: false, reason: 'no_report' });
        expect(pool.calls.length).toBe(0);
    });

    it('does nothing for a request over another bridge', async () => {
        reg.note(IPV6, BRIDGE);
        const pool = fakePool();
        const r = await registerJoiner(pool, reg, { serial: 'VA1234567890', ipv6: IPV6, bridgeId: 'IB0000000002' });
        expect(r.reason).toBe('other_bridge');
        expect(pool.calls.length).toBe(0);
        expect(reg.get(IPV6)).not.toBe(null);
    });

    it('refuses malformed serials and bridges', async () => {
        reg.note(IPV6, BRIDGE);
        const pool = fakePool();
        for (const serial of ['IB1234567890', 'va1234567890', 'VA123', 'VA4294967296', null]) {
            const r = await registerJoiner(pool, reg, { serial, ipv6: IPV6, bridgeId: BRIDGE });
            expect(r.reason).toBe('serial');
        }
        expect(pool.calls.length).toBe(0);
    });

    it('refuses when the bridge has no row or the home is full', async () => {
        reg.note(IPV6, BRIDGE);
        expect((await registerJoiner(fakePool({ bridgeHome: null }), reg,
            { serial: 'RU1234567890', ipv6: IPV6, bridgeId: BRIDGE })).reason).toBe('bridge_unknown');
        expect((await registerJoiner(fakePool({ heating: 25 }), reg,
            { serial: 'RU1234567890', ipv6: IPV6, bridgeId: BRIDGE })).reason).toBe('home_full');
    });

    it('refuses an address that another row already has', async () => {
        reg.note(IPV6, BRIDGE);
        const pool = fakePool({ ipv6Owner: 'VA0000000001' });
        const r = await registerJoiner(pool, reg, { serial: 'VA1234567890', ipv6: IPV6, bridgeId: BRIDGE });
        expect(r).toEqual({ registered: false, reason: 'ipv6_taken' });
        expect(pool.calls.some(c => c.sql.includes('INSERT'))).toBe(false);
    });

    it('reports a row that appeared meanwhile', async () => {
        reg.note(IPV6, BRIDGE);
        const r = await registerJoiner(fakePool({ insertAffected: 0 }), reg,
            { serial: 'RU1234567890', ipv6: IPV6, bridgeId: BRIDGE });
        expect(r).toEqual({ registered: false, reason: 'exists' });
    });

    it('takes the serial from a path only from its d/<serial> segment', () => {
        expect(serialFromPath('h/7/d/VA1234567890/sen')).toBe('VA1234567890');
        expect(serialFromPath('/d/RU1234567890/info')).toBe('RU1234567890');
        expect(serialFromPath('d/VA1234567890')).toBe('VA1234567890');
        for (const p of ['time', 'found', 'h/7/z/1/s', 'z/s', 'h/7/c/1/act', 'h/7/hvac/mon', 'd/lock', 'd',
            'h/7/d/IB1234567890/sen', 'd/VA123/sen', 'd/VA4294967296/sen', 'd/va1234567890/sen', '', null, undefined]) {
            expect(serialFromPath(p)).toBe(null);
        }
    });

    it('derives the type as createDevice does', () => {
        expect(deviceTypeFor('VA')).toBe('VA02');
        expect(deviceTypeFor('RU')).toBe('RU02');
        expect(deviceTypeFor('WR')).toBe('RU02');
        expect(deviceTypeFor('BU')).toBe('BU01');
    });
});

/*
 * handlers.js end to end, with an in-memory devices table: POST found from
 * the bridge, then the joiner's first message. The router
 * (message-router/index.js) calls registerJoinerAtUplink() for every
 * uplink request except auth/key and auth/token, and classifies the path
 * again when it returns a serial.
 */
describe('handlers: a reported joiner registers at its first message with a serial', () => {
    const coap = require('../lib/coap');
    const tlv = require('../lib/tlv');
    const wsBridge = require('../lib/ws-bridge');
    const handlers = require('../lib/handlers');

    const BRIDGE_IP = 'fe80:0:0:0:21b:c500:0:1';
    let ip;          /* a fresh joiner address per test: the registry lives in the module */
    let n = 0x10;
    let rows;
    let calls;
    let bridgeWs;
    let otherWs;

    function fakeDb() {
        return {
            getPool: () => ({
                async execute(sql, params) {
                    calls.push(sql);
                    if (sql.startsWith('SELECT serial_no, factory_key FROM devices WHERE ipv6_address')) {
                        return [rows.filter(r => r.ipv6_address === params[0]).slice(0, 1)];
                    }
                    if (sql.startsWith('SELECT serial_no FROM devices WHERE ipv6_address')) {
                        return [rows.filter(r => r.ipv6_address === params[0]).slice(0, 1)];
                    }
                    if (sql.startsWith('SELECT home_id FROM devices WHERE serial_no')) {
                        return [rows.filter(r => r.serial_no === params[0]).slice(0, 1)];
                    }
                    if (sql.startsWith('SELECT COUNT')) {
                        return [[{ c: rows.filter(r => r.home_id === params[0] && !r.device_type.startsWith('IB')).length }]];
                    }
                    if (sql.includes('INSERT IGNORE INTO devices')) {
                        if (rows.some(r => r.serial_no === params[0])) return [{ affectedRows: 0 }];
                        rows.push({ serial_no: params[0], home_id: params[1], zone_id: params[2],
                            device_type: params[6], ipv6_address: params[13] });
                        return [{ affectedRows: 1 }];
                    }
                    throw new Error(`unexpected SQL: ${sql}`);
                }
            }),
            async getDeviceByFullSerial(serial) {
                calls.push('getDeviceByFullSerial');
                return rows.find(r => r.serial_no === serial) || null;
            }
        };
    }

    function found(ws, joinerIp) {
        const coapMsg = {
            type: coap.TYPE_CON, code: coap.CODE_POST, mid: 1, token: Buffer.alloc(0), options: [],
            payload: Buffer.concat([Buffer.from([0x05, 0x10]), wsBridge.ipv6ToBytes(joinerIp)])
        };
        return handlers.handlePairFound(ws, {}, coapMsg, null, { ipv6: BRIDGE_IP, udpPort: 0, fieldA: 0, fieldB: 0, fieldC: 0 });
    }

    beforeEach(() => {
        ip = `fe80:0:0:0:21b:c500:${(n++).toString(16)}:2`;
        rows = [{ serial_no: BRIDGE, home_id: 7, zone_id: null, device_type: 'IB01', ipv6_address: BRIDGE_IP }];
        calls = [];
        bridgeWs = { send: vi.fn() };
        otherWs = { send: vi.fn() };
        handlers.init({
            db: fakeDb(), coap, tlv, wsBridge,
            config: { logLevel: 'info' },
            messageCache: { cacheMessage() {} },
            clients: new Map(), proxyConnections: new Map(), ipv6ToDevice: new Map(),
            deviceSessions: new Map(), downlinkBlockSessions: new Map(),
            wsToBridgeId: new Map([[bridgeWs, BRIDGE], [otherWs, 'IB0000000002']]),
            extractShortSerial: s => s
        });
    });

    it('registers from the serial in a telemetry path, in the bridge home, and the row is then there', async () => {
        await found(bridgeWs, ip);
        expect(bridgeWs.send).toHaveBeenCalled();
        /* the path's home 99 is the device's old home: the row goes to the bridge's home */
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/99/d/VA1234567890/sen', ip)).toBe('VA1234567890');
        const row = rows.find(r => r.serial_no === 'VA1234567890');
        expect(row).toMatchObject({ home_id: 7, zone_id: null, device_type: 'VA02', ipv6_address: ip });
        /* the report is used up: the next message registers nothing more */
        calls = [];
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/99/d/VA1234567890/sen', ip)).toBe(null);
        expect(calls).toEqual([]);
    });

    it('waits through messages without a full serial', async () => {
        await found(bridgeWs, ip);
        for (const p of ['time', 'h/7/z/1/s', 'd/lock', 'h/7/d/IB1234567890/sen']) {
            expect(await handlers.registerJoinerAtUplink(bridgeWs, p, ip)).toBe(null);
        }
        expect(rows.length).toBe(1);
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'd/RU1234567890/info', ip)).toBe('RU1234567890');
        expect(rows.find(r => r.serial_no === 'RU1234567890').device_type).toBe('RU02');
    });

    it('costs no database access without a report', async () => {
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/7/d/VA1234567890/sen', ip)).toBe(null);
        expect(calls).toEqual([]);
        expect(rows.length).toBe(1);
    });

    it('never overwrites an existing row', async () => {
        rows.push({ serial_no: 'VA1234567890', home_id: 3, zone_id: 5, device_type: 'VA02', ipv6_address: null });
        await found(bridgeWs, ip);
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/3/d/VA1234567890/sen', ip)).toBe(null);
        expect(rows.filter(r => r.serial_no === 'VA1234567890')).toEqual([
            { serial_no: 'VA1234567890', home_id: 3, zone_id: 5, device_type: 'VA02', ipv6_address: null }
        ]);
        expect(calls.some(c => c.includes('INSERT'))).toBe(false);
    });

    it('registers nothing for a message over another bridge', async () => {
        await found(bridgeWs, ip);
        expect(await handlers.registerJoinerAtUplink(otherWs, 'h/7/d/VA1234567890/sen', ip)).toBe(null);
        expect(rows.length).toBe(1);
        /* the report stays for its own bridge */
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/7/d/VA1234567890/sen', ip)).toBe('VA1234567890');
    });

    it('registers nothing from another address than the reported one', async () => {
        await found(bridgeWs, ip);
        const other = 'fe80:0:0:0:21b:c500:ffff:2';
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/7/d/VA1234567890/sen', other)).toBe(null);
        expect(rows.length).toBe(1);
    });

    it('registers nothing when another row has the address', async () => {
        rows.push({ serial_no: 'VA0000000001', home_id: 7, zone_id: 1, device_type: 'VA02', ipv6_address: ip });
        await found(bridgeWs, ip);
        expect(await handlers.registerJoinerAtUplink(bridgeWs, 'h/7/d/VA1234567890/sen', ip)).toBe(null);
        expect(rows.some(r => r.serial_no === 'VA1234567890')).toBe(false);
    });

    it('a database error registers nothing and does not throw', async () => {
        await found(bridgeWs, ip);
        handlers.init({
            db: { ...fakeDb(), async getDeviceByFullSerial() { throw new Error('db down'); } },
            coap, tlv, wsBridge, config: { logLevel: 'info' }, messageCache: { cacheMessage() {} },
            clients: new Map(), proxyConnections: new Map(), ipv6ToDevice: new Map(),
            wsToBridgeId: new Map([[bridgeWs, BRIDGE]]), extractShortSerial: s => s
        });
        await expect(handlers.registerJoinerAtUplink(bridgeWs, 'h/7/d/VA1234567890/sen', ip)).resolves.toBe(null);
        expect(rows.length).toBe(1);
    });

    it('still registers at auth/key, from TLV 0x0260', async () => {
        await found(bridgeWs, ip);
        const ws = bridgeWs;
        ws.send.mockClear();
        const coapMsg = { type: coap.TYPE_CON, code: coap.CODE_POST, mid: 2, token: Buffer.alloc(0), options: [], payload: Buffer.alloc(0) };
        const decoded = { ok: true, fields: { '0x0260': 'BU1234567890' } };
        await handlers.handleAuthKey(ws, {}, coapMsg, decoded, { ipv6: ip, udpPort: 0, fieldA: 0, fieldB: 0, fieldC: 0 });
        expect(rows.find(r => r.serial_no === 'BU1234567890')).toMatchObject({ home_id: 7, device_type: 'BU01', ipv6_address: ip });
        expect(ws.send).toHaveBeenCalledTimes(1); /* answered as a known device */
    });
});
