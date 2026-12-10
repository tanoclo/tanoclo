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

    test('a remembered mid and token is consumed once', () => {
        const token = Buffer.from([0xab, 0xcd]);
        remember(42, token);
        expect(consume(42, token)).toBe(true);
        expect(consume(42, token)).toBe(false);
        expect(consume(43, token)).toBe(false);
    });
});
