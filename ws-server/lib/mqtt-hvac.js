'use strict';

const hvacSource = require('./hvac-source');
const { getLogger } = require('./logger');
const log = getLogger('mqtt-hvac');

const STALE_CLEAR = {
    '0x0457': 0,
    '0x0452': null,
    '0x044c': null,
    '0x044d': null,
    '0x0462': null,
    '0x0460': null
};

const FIELD_MAP = {
    flow_temperature: { fid: '0x044c', min: 0, max: 120 },
    return_temperature: { fid: '0x044d', min: 0, max: 120 },
    control_setpoint: { fid: '0x0450', min: 0, max: 120 },
    modulation: { fid: '0x0452', min: 0, max: 100, int: true },
    flame: { fid: '0x0457', bool: true },
    water_pressure: { fid: '0x0462', min: 0, max: 10 },
    water_pressure_mbar: { fid: '0x0460', min: 0, max: 10000, int: true },
    exhaust_temperature: { fid: '0x044e', min: -40, max: 200 },
    outside_temperature: { fid: '0x044f', min: -90, max: 60 },
    dhw_temperature: { fid: '0x045a', min: 0, max: 120 },
    dhw_flow_rate: { fid: '0x045e', min: 0, max: 50 },
    burner_starts: { fid: '0x0463', min: 0, max: 1e9, int: true },
    dhw_burner_starts: { fid: '0x0464', min: 0, max: 1e9, int: true },
    ch_burner_starts: { fid: '0x0465', min: 0, max: 1e9, int: true },
    burner_hours: { fid: '0x0466', min: 0, max: 1e7, int: true },
    burner_hours_ch: { fid: '0x0467', min: 0, max: 1e7, int: true },
    burner_hours_dhw: { fid: '0x0468', min: 0, max: 1e7, int: true },
    flame_current_ua: { fid: '0x0458', min: 0, max: 1000 }
};

function numeric(value, min, max, asInt) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value < min || value > max) return null;
    return asInt ? Math.round(value) : value;
}

function reject(level, homeId, reason) {
    const where = homeId ? ` home ${homeId}` : '';
    log(level, `HVAC MQTT rejected${where}: ${reason}`);
    return false;
}

async function ingestHvac(db, publisher, topic, payload, now = Date.now()) {
    const match = /^tado\/tanoclo\/h\/([1-9]\d*)\/hvac\/telemetry$/.exec(topic);
    if (!match) return reject('debug', null, 'topic is not HVAC telemetry');

    let data;
    try { data = JSON.parse(String(payload)); } catch { return reject('warn', null, 'payload is not JSON'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return reject('warn', null, 'payload is not an object');

    const homeId = Number(match[1]);
    if (!Number.isSafeInteger(homeId)) return reject('warn', null, 'home id is not a safe integer');
    if (await hvacSource.getSource(db, homeId) !== 'mqtt') return reject('debug', homeId, 'HVAC source is device');

    const [homes] = await db.getPool().execute('SELECT id FROM homes WHERE id = ?', [homeId]);
    if (!homes.length) return reject('warn', homeId, 'home does not exist');

    const observedAt = data.observed_at === undefined
        ? now
        : typeof data.observed_at === 'string' ? Date.parse(data.observed_at) : NaN;
    const MAX_OBSERVED_AGE_MS = 2 * 60 * 60 * 1000;
    if (!Number.isFinite(observedAt)) return reject('warn', homeId, 'observed_at is not a timestamp');
    if (observedAt > now + 60000) return reject('warn', homeId, 'observed_at is more than a minute in the future');
    if (now - observedAt > MAX_OBSERVED_AGE_MS) return reject('warn', homeId, 'observed_at is older than two hours');

    const previousAt = await hvacSource.getLastMqttAt(db, homeId);
    if (previousAt && observedAt <= previousAt) return reject('debug', homeId, 'observed_at is not newer than the last accepted reading');

    const fields = {};
    let any = false;
    for (const [key, rule] of Object.entries(FIELD_MAP)) {
        if (data[key] === undefined) continue;
        if (rule.bool) {
            if (typeof data[key] === 'boolean') {
                fields[rule.fid] = data[key] ? 1 : 0;
                any = true;
            } else if (data[key] === 0 || data[key] === 1) {
                fields[rule.fid] = data[key];
                any = true;
            } else {
                return reject('warn', homeId, `${key} is not a boolean or 0/1; the whole message was dropped`);
            }
            continue;
        }
        const value = numeric(data[key], rule.min, rule.max, rule.int);
        if (value === null) return reject('warn', homeId, `${key} is out of range or not a number; the whole message was dropped`);
        fields[rule.fid] = value;
        any = true;
    }
    if (!any) return reject('warn', homeId, 'payload has no HVAC fields');

    // Prefer bar when both pressure forms are present.
    if (fields['0x0462'] !== undefined && fields['0x0460'] === undefined) {
        fields['0x0460'] = Math.round(fields['0x0462'] * 1000);
    }

    const sanitized = db.sanitizeHvacFields(fields);
    await db.upsertHeatingSystem(homeId, sanitized);
    await hvacSource.touchMqtt(db, homeId, observedAt, now);

    try {
        const [cRows] = await db.getPool().execute('SELECT number FROM heating_circuits WHERE home_id = ?', [homeId]);
        const cNums = cRows.length > 0 ? cRows.map(r => r.number) : [1];
        for (const cNum of cNums) {
            await db.insertCircuitMeasurement(homeId, cNum, {}, sanitized);
        }
    } catch (_) {}

    if (publisher?.publishHvacTelemetry) {
        await publisher.publishHvacTelemetry(homeId, sanitized);
    }
    return true;
}

function liveAlreadyClear(hs) {
    if (!hs) return true;
    const blank = value => value === null || value === undefined;
    const modulationClear = blank(hs.field_0452) || Number(hs.field_0452) === 0;
    return !Number(hs.field_0457)
        && modulationClear
        && blank(hs.field_044c)
        && blank(hs.field_044d)
        && blank(hs.field_0462)
        && blank(hs.field_0460);
}

async function clearStaleHomes(db, publisher, now = Date.now()) {
    const pool = db.getPool();
    const homeIds = await hvacSource.mqttHomeIds(db, now);
    for (const homeId of homeIds) {
        const lastAt = await hvacSource.getLastMqttAt(db, homeId);
        if (!hvacSource.isStale(lastAt, now)) continue;
        // The clear overwrites live boiler data. Re-read the source without the
        // cache first, so a home just switched back to device is never wiped.
        if (await hvacSource.getSource(db, homeId, { fresh: true }) !== 'mqtt') continue;

        const [hsRows] = await pool.execute(
            'SELECT field_0457, field_0452, field_044c, field_044d, field_0462, field_0460 FROM heating_systems WHERE home_id = ? LIMIT 1',
            [homeId]
        );
        const hs = hsRows[0];
        if (liveAlreadyClear(hs)) continue;

        log('info', `HVAC MQTT stale for home ${homeId}; clearing flame, modulation, flow, return, and pressure`);
        const clear = { ...STALE_CLEAR };
        await db.upsertHeatingSystem(homeId, clear);
        try {
            const [cRows] = await pool.execute('SELECT number FROM heating_circuits WHERE home_id = ?', [homeId]);
            const cNums = cRows.length > 0 ? cRows.map(r => r.number) : [1];
            for (const cNum of cNums) {
                await db.insertCircuitMeasurement(homeId, cNum, {}, clear);
            }
        } catch (_) {}
        if (publisher?.publishHvacTelemetry) {
            await publisher.publishHvacTelemetry(homeId, clear).catch(() => {});
        }
    }
}

module.exports = { ingestHvac, clearStaleHomes, FIELD_MAP, STALE_CLEAR };
