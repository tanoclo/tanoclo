/**
 * @file lib/home-setup.js
 * @brief Creates an empty home and adds an Internet Bridge to it, for the Setup Portal.
 */

'use strict';
/**
 * Without the tado cloud import (performSeeding() in
 * api/routes/setup/system.js) there is no way to get a home and its bridge
 * into the database. A bridge is only accepted at auth/key and auth/token
 * when its serial has a `devices` row (handlers.js), and the devices it
 * pairs afterwards are registered in the bridge's home (joiner-registry.js).
 * So the admin creates the home here, then adds the bridge by serial.
 *
 * Home ids: the import keeps tado's own home id, a sequential number that
 * is in the low millions today. A home made here takes its id from a range
 * that starts at LOCAL_HOME_ID_MIN (2,000,000,000) and ends at the largest
 * value of the signed int(11) column, so a later import of a tado home can
 * never land on a home made here. Within the range the next id is the
 * largest one in use plus one.
 */

const LOCAL_HOME_ID_MIN = 2000000000;
const LOCAL_HOME_ID_MAX = 2147483647;
const NAME_MAX = 255;
const DEFAULT_TIMEZONE = 'Europe/Brussels'; /* the homes.date_time_zone column default */
const LANGUAGES = ['en', 'de', 'nl', 'fr', 'es', 'it'];
const MAX_ID_ATTEMPTS = 5;

/* As createDevice() in api/routes/devices.js, for the IB prefix only. */
const BRIDGE_SERIAL_RE = /^IB(\d{10})$/;

class SetupError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

/** The serial in upper case if it is a valid bridge serial, else null. */
function validBridgeSerial(s) {
    if (typeof s !== 'string') return null;
    const up = s.trim().toUpperCase();
    const m = BRIDGE_SERIAL_RE.exec(up);
    if (!m || Number(m[1]) > 4294967295) return null;
    return up;
}

function validTimezone(tz) {
    if (typeof tz !== 'string' || !tz) return false;
    try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * The home's coordinates as numbers, or a SetupError. The weather (outdoor
 * temperature, solar intensity, air quality) and geofencing read
 * homes.latitude/longitude, and the column cannot be empty, so a home needs
 * real coordinates: 0/0 (a point in the Gulf of Guinea) is refused, as are
 * values out of range.
 */
function validLocation(latitude, longitude) {
    const toNum = v => (typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN));
    const lat = toNum(latitude);
    const lon = toNum(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        throw new SetupError(400, 'invalid_location', 'A latitude from -90 to 90 and a longitude from -180 to 180 are required');
    }
    if (lat === 0 && lon === 0) throw new SetupError(400, 'invalid_location', 'Latitude 0, longitude 0 is not a home location');
    /* homes.latitude is decimal(10,7): keep 7 decimals. */
    return { latitude: Math.round(lat * 1e7) / 1e7, longitude: Math.round(lon * 1e7) / 1e7 };
}

/** Sets the coordinates of an existing home. Returns { id, latitude, longitude }. */
async function setHomeLocation(pool, homeId, { latitude, longitude } = {}) {
    const id = Number(homeId);
    if (!Number.isInteger(id)) throw new SetupError(400, 'invalid_home', 'Unknown home');
    const loc = validLocation(latitude, longitude);
    const [r] = await pool.execute('UPDATE homes SET latitude = ?, longitude = ? WHERE id = ?', [loc.latitude, loc.longitude, id]);
    if (!r || r.affectedRows === 0) throw new SetupError(404, 'invalid_home', 'Unknown home');
    return { id, ...loc };
}

/**
 * Creates an empty home: no zones, no devices, no users. The columns are
 * the ones the import sets, with the values a new home would have, and the
 * coordinates given (required, see validLocation()).
 * Returns { id, name }.
 */
async function createHome(pool, { name, timezone, language, latitude, longitude } = {}) {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!n || n.length > NAME_MAX) throw new SetupError(400, 'invalid_name', `A name of 1 to ${NAME_MAX} characters is required`);
    const tz = timezone ? String(timezone).trim() : DEFAULT_TIMEZONE;
    if (!validTimezone(tz)) throw new SetupError(400, 'invalid_timezone', 'Unknown time zone');
    const lang = language ? String(language).trim().toLowerCase() : 'en';
    if (!LANGUAGES.includes(lang)) throw new SetupError(400, 'invalid_language', `Language must be one of ${LANGUAGES.join(', ')}`);
    const loc = validLocation(latitude, longitude);

    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
        const [rows] = await pool.execute(
            'SELECT MAX(id) AS m FROM homes WHERE id >= ? AND id <= ?',
            [LOCAL_HOME_ID_MIN, LOCAL_HOME_ID_MAX]
        );
        const max = rows[0] && rows[0].m != null ? Number(rows[0].m) : null;
        const id = max === null ? LOCAL_HOME_ID_MIN : max + 1;
        if (id > LOCAL_HOME_ID_MAX) throw new SetupError(409, 'no_home_id', 'No free home id left');
        try {
            await pool.execute(`
                INSERT INTO homes (
                    id, name, date_created, temperature_unit, installation_completed, simple_smart_schedule_enabled,
                    away_radius_in_meters, installation_method, incident_detection_enabled, latitude, longitude,
                    presence, presence_locked, generation, zones_count, language, date_time_zone
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                id, n, new Date().toISOString().slice(0, 19).replace('T', ' '), 'CELSIUS', 1, 1,
                400, 'MANUAL', 0, loc.latitude, loc.longitude,
                'HOME', 0, 'PRE_LINE_X', 0, lang, tz
            ]);
            return { id, name: n };
        } catch (err) {
            /* Another request took the same id between the SELECT and the INSERT: try the next one. */
            if (err && err.code === 'ER_DUP_ENTRY') continue;
            throw err;
        }
    }
    throw new SetupError(409, 'no_home_id', 'Could not pick a free home id, try again');
}

/**
 * Adds an Internet Bridge to a home by serial, with the columns
 * createDevice() in api/routes/devices.js sets for a bridge. A home holds
 * one bridge. When the websocket whitelist is in use (not empty), the
 * bridge and its home are added to it, as the import does; an empty
 * whitelist allows every device (checkWhitelist() in db-auth.js), and
 * adding to it would lock out every other bridge, so it is left empty.
 * Returns { serial, homeId, whitelisted }.
 */
async function addBridge(pool, homeId, serial) {
    const id = Number(homeId);
    if (!Number.isInteger(id) || id <= 0) throw new SetupError(400, 'invalid_home', 'Invalid home id');
    const s = validBridgeSerial(serial);
    if (!s) throw new SetupError(400, 'invalid_serial', 'A bridge serial is IB followed by 10 digits (at most 4294967295)');

    const [homes] = await pool.execute('SELECT id FROM homes WHERE id = ?', [id]);
    if (homes.length === 0) throw new SetupError(404, 'home_not_found', 'Home not found');

    const [existing] = await pool.execute('SELECT home_id FROM devices WHERE serial_no = ?', [s]);
    if (existing.length > 0) throw new SetupError(409, 'device_exists', `${s} is already registered in home ${existing[0].home_id}`);

    const [bridges] = await pool.execute("SELECT serial_no FROM devices WHERE home_id = ? AND device_type LIKE 'IB%' LIMIT 1", [id]);
    if (bridges.length > 0) throw new SetupError(409, 'home_has_bridge', `Home already has bridge ${bridges[0].serial_no}`);

    try {
        await pool.execute(
            `INSERT INTO devices (
                serial_no, home_id, zone_id, current_fw_version,
                connection_state, battery_state, device_type, in_pairing_mode,
                cap_inside_temp_measurement, cap_identify, cap_radio_encryption_key_access,
                field_0140, connection_state_timestamp
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                s, id, null, '54.2',
                1, 'NORMAL', 'IB01', 0,
                0, 0, 1,
                0.0, new Date().toISOString()
            ]
        );
    } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') throw new SetupError(409, 'device_exists', `${s} is already registered`);
        throw err;
    }

    const [counts] = await pool.execute('SELECT COUNT(*) AS c FROM websocket_whitelist');
    const whitelisted = counts[0].c > 0;
    if (whitelisted) {
        await pool.execute("INSERT IGNORE INTO websocket_whitelist (type, value) VALUES ('device', ?)", [s]);
        await pool.execute("INSERT IGNORE INTO websocket_whitelist (type, value) VALUES ('home', ?)", [String(id)]);
    }
    return { serial: s, homeId: id, whitelisted };
}

module.exports = {
    createHome,
    setHomeLocation,
    validLocation,
    addBridge,
    validBridgeSerial,
    SetupError,
    LOCAL_HOME_ID_MIN,
    LOCAL_HOME_ID_MAX
};
