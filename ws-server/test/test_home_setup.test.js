/**
 * @file test/test_home_setup.test.js
 * @brief Tests for creating a home and adding its bridge in the Setup Portal, without the tado import.
 */

import { describe, it, expect, afterAll } from 'vitest';
require('./test_config');
const db = require('../lib/db');
const {
    createHome, setHomeLocation, validLocation, addBridge, validBridgeSerial, SetupError, LOCAL_HOME_ID_MIN
} = require('../lib/home-setup');

const LOC = { latitude: 51.274, longitude: 3.231 };

describe('validBridgeSerial', () => {
    it('accepts IB and 10 digits, in any case and with spaces around', () => {
        expect(validBridgeSerial('IB0123456789')).toBe('IB0123456789');
        expect(validBridgeSerial(' ib0123456789 ')).toBe('IB0123456789');
    });

    it('refuses other prefixes, lengths and a number above 32 bits', () => {
        expect(validBridgeSerial('VA0123456789')).toBe(null);
        expect(validBridgeSerial('IB012345678')).toBe(null);
        expect(validBridgeSerial('IB01234567890')).toBe(null);
        expect(validBridgeSerial('IB4294967296')).toBe(null);
        expect(validBridgeSerial(null)).toBe(null);
    });
});

describe('addBridge with an empty whitelist', () => {
    it('leaves the whitelist empty, so every other bridge stays allowed', async () => {
        const calls = [];
        const fake = {
            async execute(sql, params) {
                calls.push(sql);
                if (sql.startsWith('SELECT id FROM homes')) return [[{ id: 7 }]];
                if (sql.startsWith('SELECT home_id FROM devices')) return [[]];
                if (sql.startsWith('SELECT serial_no FROM devices')) return [[]];
                if (sql.includes('INSERT INTO devices')) return [{ affectedRows: 1 }];
                if (sql.startsWith('SELECT COUNT(*) AS c FROM websocket_whitelist')) return [[{ c: 0 }]];
                throw new Error(`unexpected SQL: ${sql}`);
            }
        };
        const r = await addBridge(fake, 7, 'IB0000000042');
        expect(r).toEqual({ serial: 'IB0000000042', homeId: 7, whitelisted: false });
        expect(calls.some(s => s.includes('INTO websocket_whitelist'))).toBe(false);
    });
});

/* A database for the tests below: test homes and devices are removed afterwards. */
const SERIAL = 'IB4199999901';
const SERIAL2 = 'IB4199999902';
const made = [];

async function pool() {
    return db.getPool();
}

afterAll(async () => {
    const p = await pool();
    await p.execute('DELETE FROM devices WHERE serial_no IN (?, ?)', [SERIAL, SERIAL2]);
    await p.execute("DELETE FROM websocket_whitelist WHERE value IN (?, ?) OR value = 'home-setup-test'", [SERIAL, SERIAL2]);
    for (const id of made) {
        await p.execute("DELETE FROM websocket_whitelist WHERE type = 'home' AND value = ?", [String(id)]);
        await p.execute('DELETE FROM homes WHERE id = ?', [id]);
    }
});

describe('createHome', () => {
    it('creates an empty home with an id from the local range', async () => {
        const p = await pool();
        const home = await createHome(p, { name: '  Test Home Setup  ', ...LOC });
        made.push(home.id);
        expect(home.name).toBe('Test Home Setup');
        expect(home.id).toBeGreaterThanOrEqual(LOCAL_HOME_ID_MIN);
        const [rows] = await p.execute('SELECT * FROM homes WHERE id = ?', [home.id]);
        expect(rows[0].name).toBe('Test Home Setup');
        expect(rows[0].date_time_zone).toBe('Europe/Brussels');
        expect(rows[0].language).toBe('en');
        expect(rows[0].temperature_unit).toBe('CELSIUS');
        expect(rows[0].presence).toBe('HOME');
        expect(rows[0].is_proxied).toBe(0);
        expect(Number(rows[0].latitude)).toBe(51.274);
        expect(Number(rows[0].longitude)).toBe(3.231);

        const second = await createHome(p, { name: 'Second', timezone: 'Europe/Amsterdam', language: 'nl', latitude: '52.37', longitude: '4.89' });
        made.push(second.id);
        expect(second.id).toBe(home.id + 1);
    });

    it('refuses an empty name, an unknown time zone and an unknown language', async () => {
        const p = await pool();
        await expect(createHome(p, { name: '   ', ...LOC })).rejects.toMatchObject({ status: 400, code: 'invalid_name' });
        await expect(createHome(p, { name: 'x', timezone: 'Mars/Olympus', ...LOC })).rejects.toMatchObject({ code: 'invalid_timezone' });
        await expect(createHome(p, { name: 'x', language: 'xx', ...LOC })).rejects.toBeInstanceOf(SetupError);
    });

    it('refuses a home without coordinates, at 0/0 or out of range', async () => {
        const p = await pool();
        await expect(createHome(p, { name: 'x' })).rejects.toMatchObject({ status: 400, code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: 0, longitude: 0 })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: '0', longitude: '0.0' })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: 91, longitude: 3 })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: 51, longitude: -181 })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: '', longitude: '3' })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(createHome(p, { name: 'x', latitude: 'abc', longitude: 3 })).rejects.toMatchObject({ code: 'invalid_location' });
    });
});

describe('validLocation', () => {
    it('accepts numbers and numeric strings, rounded to the column\'s 7 decimals', () => {
        expect(validLocation('51.2740', ' 3.231 ')).toEqual({ latitude: 51.274, longitude: 3.231 });
        expect(validLocation(-33.123456789, 151.2)).toEqual({ latitude: -33.1234568, longitude: 151.2 });
        expect(validLocation(0, 3.2)).toEqual({ latitude: 0, longitude: 3.2 });
    });
});

describe('setHomeLocation', () => {
    it('sets the coordinates of a home, and refuses 0/0 and an unknown home', async () => {
        const p = await pool();
        const homeId = made[0];
        const r = await setHomeLocation(p, homeId, { latitude: '50.85', longitude: '4.35' });
        expect(r).toEqual({ id: homeId, latitude: 50.85, longitude: 4.35 });
        const [rows] = await p.execute('SELECT latitude, longitude FROM homes WHERE id = ?', [homeId]);
        expect(Number(rows[0].latitude)).toBe(50.85);
        expect(Number(rows[0].longitude)).toBe(4.35);
        await expect(setHomeLocation(p, homeId, { latitude: 0, longitude: 0 })).rejects.toMatchObject({ code: 'invalid_location' });
        await expect(setHomeLocation(p, 'abc', LOC)).rejects.toMatchObject({ status: 400, code: 'invalid_home' });
        await expect(setHomeLocation(p, 1999999999, LOC)).rejects.toMatchObject({ status: 404, code: 'invalid_home' });
    });
});

describe('addBridge', () => {
    it('adds a bridge the auth handlers then find, and refuses a second one', async () => {
        const p = await pool();
        const homeId = made[0];
        const r = await addBridge(p, homeId, SERIAL.toLowerCase());
        expect(r).toMatchObject({ serial: SERIAL, homeId });

        const dev = await db.getDeviceByFullSerial(SERIAL);
        expect(dev).toBeTruthy();
        expect(dev.device_type).toBe('IB01');
        expect(Number(dev.home_id)).toBe(homeId);

        await expect(addBridge(p, homeId, SERIAL)).rejects.toMatchObject({ status: 409, code: 'device_exists' });
        await expect(addBridge(p, homeId, SERIAL2)).rejects.toMatchObject({ status: 409, code: 'home_has_bridge' });
        await expect(addBridge(p, made[1], SERIAL)).rejects.toMatchObject({ status: 409, code: 'device_exists' });
    });

    it('refuses a bad serial and a home that does not exist', async () => {
        const p = await pool();
        await expect(addBridge(p, made[1], 'VA0123456789')).rejects.toMatchObject({ status: 400, code: 'invalid_serial' });
        await expect(addBridge(p, 'abc', SERIAL2)).rejects.toMatchObject({ status: 400, code: 'invalid_home' });
        await expect(addBridge(p, LOCAL_HOME_ID_MIN - 1, SERIAL2)).rejects.toMatchObject({ status: 404 });
    });

    it('whitelists the bridge and its home only when the whitelist is in use', async () => {
        const p = await pool();
        const [before] = await p.execute('SELECT COUNT(*) AS c FROM websocket_whitelist');
        if (before[0].c === 0) {
            /* Put the whitelist in use for this test with an entry of its own. */
            await p.execute("INSERT INTO websocket_whitelist (type, value) VALUES ('device', 'home-setup-test')");
        }
        const r = await addBridge(p, made[1], SERIAL2);
        expect(r.whitelisted).toBe(true);
        expect(await db.checkWhitelist('device', SERIAL2)).toBe(true);
        expect(await db.checkWhitelist('home', String(made[1]))).toBe(true);
    });
});
