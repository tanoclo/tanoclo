'use strict';

const path = require('path');
const { fork } = require('child_process');

const { ingestHvac, clearStaleHomes, STALE_CLEAR } = require('../lib/mqtt-hvac');
const hvac = require('../lib/hvac-source');

const now = Date.parse('2026-12-10T12:00:00Z');
let values, heating, circuits, measurements, db, publishHvacTelemetry;

beforeEach(() => {
    hvac.resetCache();
    values = new Map([['hvac_source_1', 'mqtt']]);
    heating = new Map();
    circuits = new Map([[1, [1]]]);
    measurements = [];
    publishHvacTelemetry = vi.fn(async () => {});
    const execute = vi.fn(async (sql, params) => {
        if (sql.includes('FROM homes')) return [params[0] === 1 ? [{ id: 1 }] : []];
        if (sql.includes('FROM server_settings') && sql.includes('LIKE')) {
            return [[...values.entries()].filter(([k,v]) => k.startsWith('hvac_source_') && v === 'mqtt').map(([k,v]) => ({ key: k, value: v }))];
        }
        if (sql.startsWith('SELECT value')) return [values.has(params[0]) ? [{ value: values.get(params[0]) }] : []];
        if (sql.startsWith('INSERT INTO server_settings')) { values.set(params[0], params[1]); return [{}]; }
        if (sql.includes('FROM heating_circuits')) return [(circuits.get(params[0]) || [1]).map(n => ({ number: n }))];
        if (sql.includes('FROM heating_systems') && sql.includes('field_0457')) {
            const row = heating.get(params[0]);
            return [row ? [row] : []];
        }
        if (sql.includes('FROM heating_systems')) return [[]];
        if (sql.includes('FROM devices') || sql.includes('FROM energy_settings')) return [[]];
        throw new Error(sql);
    });
    db = {
        getPool: () => ({ execute }),
        sanitizeHvacFields: (fields) => ({ ...fields }),
        upsertHeatingSystem: vi.fn(async (homeId, fields) => {
            const prev = heating.get(homeId) || {};
            const next = { ...prev };
            for (const [k, v] of Object.entries(fields)) {
                const col = k.startsWith('0x') ? `field_${k.slice(2)}` : k;
                next[col] = v;
            }
            heating.set(homeId, next);
        }),
        insertCircuitMeasurement: vi.fn(async (homeId, circuitNumber, _c, hvacFields) => {
            measurements.push({ homeId, circuitNumber, ...hvacFields });
        })
    };
});

test('MQTT HVAC ingest stores live fields and publishes when source is mqtt', async () => {
    const payload = JSON.stringify({
        flow_temperature: 54.5,
        return_temperature: 49.5,
        modulation: 19,
        flame: true,
        water_pressure: 1.7,
        observed_at: '2026-12-10T11:59:00Z'
    });
    expect(await ingestHvac(db, { publishHvacTelemetry }, 'tado/tanoclo/h/1/hvac/telemetry', payload, now)).toBe(true);
    expect(db.upsertHeatingSystem).toHaveBeenCalled();
    expect(db.insertCircuitMeasurement).toHaveBeenCalled();
    expect(publishHvacTelemetry).toHaveBeenCalledWith(1, expect.objectContaining({
        '0x044c': 54.5, '0x044d': 49.5, '0x0452': 19, '0x0457': 1, '0x0462': 1.7
    }));
    expect(JSON.parse(values.get('mqtt_hvac_1')).observed_at).toBe('2026-12-10T11:59:00.000Z');
});

test('device source and invalid payloads are ignored', async () => {
    values.set('hvac_source_1', 'device');
    expect(await ingestHvac(db, { publishHvacTelemetry }, 'tado/tanoclo/h/1/hvac/telemetry', '{"flame":true}', now)).toBe(false);
    values.set('hvac_source_1', 'mqtt');
    hvac.resetCache();
    expect(await ingestHvac(db, null, 'tado/tanoclo/h/1/hvac/telemetry', '{"flame":"yes"}', now)).toBe(false);
    expect(await ingestHvac(db, null, 'tado/tanoclo/h/1/boiler/telemetry', '{"flame":true}', now)).toBe(false);
    expect(await ingestHvac(db, null, 'tado/tanoclo/h/1/hvac/telemetry', '{"modulation":150}', now)).toBe(false);
    expect(db.upsertHeatingSystem).not.toHaveBeenCalled();
});

test('subscriber reaches ingest through mqtt-commands', async () => {
    const subscribers = new Map();
    require('../lib/mqtt-commands').init({
        subscribe: (topic, callback) => subscribers.set(topic, callback)
    }, db, null, { publishHvacTelemetry }, null, null);
    const receive = subscribers.get('tado/tanoclo/h/+/hvac/telemetry');
    expect(receive).toBeTypeOf('function');
    await receive('tado/tanoclo/h/1/hvac/telemetry', Buffer.from(JSON.stringify({ flame: false, modulation: 0 })));
    expect(db.upsertHeatingSystem).toHaveBeenCalled();
});

test('stale clear zeros flame once after silence', async () => {
    values.set('mqtt_hvac_1', JSON.stringify({ observed_at: new Date(now - 6 * 60 * 1000).toISOString() }));
    heating.set(1, { field_0457: 1, field_0452: 40 });
    await clearStaleHomes(db, { publishHvacTelemetry }, now);
    expect(db.upsertHeatingSystem).toHaveBeenCalledWith(1, STALE_CLEAR);
    heating.set(1, { field_0457: 0, field_0452: null });
    db.upsertHeatingSystem.mockClear();
    await clearStaleHomes(db, { publishHvacTelemetry }, now);
    expect(db.upsertHeatingSystem).not.toHaveBeenCalled();
});

test('stripLiveFields keeps config-only FIDs', () => {
    const stripped = hvac.stripLiveFields({ '0x044c': 50, '0x0450': 42, '0x044f': 6, '0x045b': 45, '0x015d': 2, '0x046f': 75 });
    expect(stripped).toEqual({ '0x045b': 45, '0x015d': 2, '0x046f': 75 });
    expect(hvac.LIVE_FIDS.includes('0x2040')).toBe(false);
});

test('an out-of-range field is logged and drops the whole message', async () => {
    const lines = [];
    const original = console.log;
    console.log = line => lines.push(String(line));
    try {
        const ok = await ingestHvac(db, null, 'tado/tanoclo/h/1/hvac/telemetry', JSON.stringify({ flame: true, modulation: 150 }), now);
        expect(ok).toBe(false);
        expect(db.upsertHeatingSystem).not.toHaveBeenCalled();
        expect(lines.some(line => line.includes('[WARN]') && line.includes('modulation'))).toBe(true);
    } finally {
        console.log = original;
    }
});

test('stale clear also drops a leftover flow temperature', async () => {
    values.set('mqtt_hvac_1', JSON.stringify({ observed_at: new Date(now - 6 * 60 * 1000).toISOString() }));
    heating.set(1, { field_0457: 0, field_0452: null, field_044c: 48.2 });
    await clearStaleHomes(db, { publishHvacTelemetry }, now);
    expect(db.upsertHeatingSystem).toHaveBeenCalledWith(1, STALE_CLEAR);
    expect(STALE_CLEAR['0x0450']).toBeUndefined();
});

test('getSource reuses a reading until setSource replaces it', async () => {
    const reads = () => db.getPool().execute.mock.calls.filter(call => String(call[0]).startsWith('SELECT value')).length;
    const before = reads();
    expect(await hvac.getSource(db, 1)).toBe('mqtt');
    expect(await hvac.getSource(db, 1)).toBe('mqtt');
    expect(reads() - before).toBe(1);
    await hvac.setSource(db, 1, 'device');
    expect(await hvac.getSource(db, 1)).toBe('device');
});

test('stale clear skips a home whose source just went back to device', async () => {
    // Warm the cached home list while the home is on mqtt, then switch it in
    // the database only (as the API child process does).
    expect(await hvac.mqttHomeIds(db, now)).toEqual([1]);
    values.set('hvac_source_1', 'device');
    values.set('mqtt_hvac_1', JSON.stringify({ observed_at: new Date(now - 6 * 60 * 1000).toISOString() }));
    heating.set(1, { field_0457: 1, field_0452: 40, field_044c: 55 });
    await clearStaleHomes(db, { publishHvacTelemetry }, now + 1000);
    expect(db.upsertHeatingSystem).not.toHaveBeenCalled();
    expect(publishHvacTelemetry).not.toHaveBeenCalled();
});

test('a source change in the forked API process reaches the parent', async () => {
    expect(await hvac.getSource(db, 1)).toBe('mqtt');
    expect(await hvac.mqttHomeIds(db, Date.now())).toEqual([1]);
    const child = fork(path.join(__dirname, 'fixtures', 'set_hvac_source_child.js'), ['device'], {
        env: { ...process.env, IS_CHILD_PROCESS: 'true' },
        stdio: 'ignore',
    });
    const msg = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', code => code && reject(new Error(`child exited ${code}`)));
    });
    child.kill();
    expect(msg).toEqual({ type: 'HVAC_SOURCE_CHANGED', homeId: '1', source: 'device' });
    // The parent's caches still say mqtt until it handles the message ...
    expect(await hvac.getSource(db, 1)).toBe('mqtt');
    // ... which server.js does like this:
    hvac.rememberSource(msg.homeId, msg.source);
    expect(await hvac.getSource(db, 1)).toBe('device');
    values.set('hvac_source_1', 'device');
    expect(await hvac.mqttHomeIds(db, Date.now())).toEqual([]);
});

test('server.js handles HVAC_SOURCE_CHANGED', () => {
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(src).toMatch(/case 'HVAC_SOURCE_CHANGED':[\s\S]{0,200}rememberSource\(msg\.homeId, msg\.source\)/);
});
