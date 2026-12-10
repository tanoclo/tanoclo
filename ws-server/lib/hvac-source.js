'use strict';

const STALE_MS = 5 * 60 * 1000;
const key = homeId => `hvac_source_${homeId}`;
const readingKey = homeId => `mqtt_hvac_${homeId}`;

const LIVE_FIDS = [
    '0x044c', '0x044d', '0x044e', '0x044f', '0x0450', '0x0452', '0x0457', '0x0458',
    '0x045a', '0x045e', '0x0460', '0x0462', '0x0463', '0x0464', '0x0465', '0x0466',
    '0x0467', '0x0468'
];

const LIVE_COLUMNS = LIVE_FIDS.map(fid => `field_${fid.slice(2)}`);

async function getSource(db, homeId) {
    const [rows] = await db.getPool().execute('SELECT value FROM server_settings WHERE `key` = ?', [key(homeId)]);
    return rows[0]?.value === 'mqtt' ? 'mqtt' : 'device';
}

async function setSource(db, homeId, source) {
    if (!['device', 'mqtt'].includes(source)) throw new Error('Invalid HVAC source');
    await db.getPool().execute(
        'INSERT INTO server_settings (`key`, value, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)',
        [key(homeId), source, new Date().toISOString()]
    );
}

async function getLastMqttAt(db, homeId) {
    const [rows] = await db.getPool().execute('SELECT value FROM server_settings WHERE `key` = ?', [readingKey(homeId)]);
    if (!rows[0]?.value) return null;
    try {
        const parsed = JSON.parse(rows[0].value);
        const ts = Date.parse(parsed.observed_at);
        return Number.isFinite(ts) ? ts : null;
    } catch {
        return null;
    }
}

async function touchMqtt(db, homeId, observedAt, now = Date.now()) {
    const reading = { observed_at: new Date(observedAt).toISOString() };
    await db.getPool().execute(
        'INSERT INTO server_settings (`key`, value, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)',
        [readingKey(homeId), JSON.stringify(reading), new Date(now).toISOString()]
    );
}

function stripLiveFields(fields) {
    if (!fields) return fields;
    const out = { ...fields };
    for (const fid of LIVE_FIDS) {
        delete out[fid];
        delete out[`field_${fid.slice(2)}`];
    }
    return out;
}

function isStale(lastMqttAt, now = Date.now()) {
    return !Number.isFinite(lastMqttAt) || now - lastMqttAt > STALE_MS;
}

module.exports = {
    getSource,
    setSource,
    getLastMqttAt,
    touchMqtt,
    stripLiveFields,
    isStale,
    LIVE_FIDS,
    LIVE_COLUMNS,
    STALE_MS,
    readingKey
};
