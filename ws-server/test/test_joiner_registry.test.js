/**
 * @file test/test_joiner_registry.test.js
 * @brief Unit tests for the registration of a joiner a bridge reported with POST found.
 */

import { describe, it, expect, beforeEach } from 'vitest';
const { JoinerRegistry, registerJoiner, deviceTypeFor } = require('../lib/joiner-registry');

const IPV6 = 'fe80:0:0:0:21b:c500:1:2';
const BRIDGE = 'IB0000000001';

/* A pool that answers the three statements registerJoiner() runs. */
function fakePool({ bridgeHome = 1, heating = 0, insertAffected = 1 } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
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

    it('reports a row that appeared meanwhile', async () => {
        reg.note(IPV6, BRIDGE);
        const r = await registerJoiner(fakePool({ insertAffected: 0 }), reg,
            { serial: 'RU1234567890', ipv6: IPV6, bridgeId: BRIDGE });
        expect(r).toEqual({ registered: false, reason: 'exists' });
    });

    it('derives the type as createDevice does', () => {
        expect(deviceTypeFor('VA')).toBe('VA02');
        expect(deviceTypeFor('RU')).toBe('RU02');
        expect(deviceTypeFor('WR')).toBe('RU02');
        expect(deviceTypeFor('BU')).toBe('BU01');
    });
});
