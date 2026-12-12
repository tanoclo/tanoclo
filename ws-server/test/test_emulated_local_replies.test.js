/**
 * @file test/test_emulated_local_replies.test.js
 * @brief Emulated uplinks stay on TaNoClo when the bridge is proxied.
 */
'use strict';

const {
    remember,
    consume,
    expandIpv6,
    matchesEmulatedUplink,
    loadEmulatedDevices,
    invalidateEmulatedDevices,
    PENDING_TTL_MS,
} = require('../lib/emulated-local-replies');

const EMU = {
    serial_no: 'RU2400000001',
    ipv6_address: 'fe80::21b:c507:3107:7adb',
};

describe('emulated local replies on a proxied home', () => {
    test('compressed and expanded IPv6 compare equal', () => {
        expect(expandIpv6('fe80::21b:c507:3107:7adb'))
            .toBe(expandIpv6('fe80:0:0:0:21b:c507:3107:7adb'));
    });

    test('a device URI, source address, or PAIR_FOUND payload matches', () => {
        const ip = Buffer.from(expandIpv6(EMU.ipv6_address).split(':').map(p => parseInt(p, 16)).flatMap(n => [(n >> 8) & 0xff, n & 0xff]));
        expect(matchesEmulatedUplink({
            uri: 'd/RU2400000001/sen',
            sourceIpv6: 'fe80::1',
            payload: Buffer.alloc(0),
            devices: [EMU],
        })).toBe(true);
        expect(matchesEmulatedUplink({
            uri: 'auth/token',
            sourceIpv6: 'fe80:0:0:0:21b:c507:3107:7adb',
            payload: Buffer.alloc(0),
            devices: [EMU],
        })).toBe(true);
        expect(matchesEmulatedUplink({
            uri: 'PAIR_FOUND',
            sourceIpv6: 'fe80::bridge',
            payload: Buffer.concat([Buffer.from([0x05, 0x10]), ip]),
            devices: [EMU],
        })).toBe(true);
    });

    test('a real device uplink is not kept local', () => {
        expect(matchesEmulatedUplink({
            uri: 'd/VA3770180864/sen',
            sourceIpv6: 'fe80::99',
            payload: Buffer.from('kitchen'),
            devices: [EMU],
        })).toBe(false);
    });

    test('a neighbour list that contains the emulated IPv6 stays proxied', () => {
        const ip = Buffer.from(expandIpv6(EMU.ipv6_address).split(':').map(p => parseInt(p, 16)).flatMap(n => [(n >> 8) & 0xff, n & 0xff]));
        expect(matchesEmulatedUplink({
            uri: 'd/IB0774640640/neighbors',
            sourceIpv6: 'fe80::bridge',
            payload: Buffer.concat([Buffer.from([0x01, 0xd2]), ip]),
            devices: [EMU],
        })).toBe(false);
    });

    test('a remembered reply is consumed once for the same socket', () => {
        const token = Buffer.from([0xab, 0xcd]);
        const ws = {};
        remember(ws, 'fe80::bridge', 42, token);
        expect(consume({}, 'fe80::bridge', 42, token)).toBe(false);
        expect(consume(ws, 'fe80::other', 42, token)).toBe(false);
        expect(consume(ws, 'fe80::bridge', 42, token)).toBe(true);
        expect(consume(ws, 'fe80::bridge', 42, token)).toBe(false);
        expect(consume(ws, 'fe80::bridge', 43, token)).toBe(false);
    });

    test('a remembered reply expires', () => {
        const token = Buffer.from([0x01]);
        const ws = {};
        const at = 1_700_000_000_000;
        remember(ws, 'fe80::bridge', 7, token, at);
        expect(consume(ws, 'fe80::bridge', 7, token, at + PENDING_TTL_MS - 1)).toBe(true);
        remember(ws, 'fe80::bridge', 7, token, at);
        expect(consume(ws, 'fe80::bridge', 7, token, at + PENDING_TTL_MS)).toBe(false);
    });

    test('the emulated device list is cached until it is invalidated', async () => {
        invalidateEmulatedDevices();
        const execute = vi.fn(async () => [[{ serial_no: 'RU1', ipv6_address: 'fe80::1' }]]);
        const db = { getPool: () => ({ execute }) };
        const at = 1_700_000_000_000;
        await loadEmulatedDevices(db, () => {}, at);
        await loadEmulatedDevices(db, () => {}, at + 1000);
        expect(execute).toHaveBeenCalledTimes(1);
        invalidateEmulatedDevices();
        await loadEmulatedDevices(db, () => {}, at + 1000);
        expect(execute).toHaveBeenCalledTimes(2);
    });
});
