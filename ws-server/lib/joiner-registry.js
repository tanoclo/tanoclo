/**
 * @file lib/joiner-registry.js
 * @brief Registers a device that a bridge has just paired, from the bridge's `found` report.
 */

'use strict';
/**
 * A bridge that pairs a device on its own (a self-hosted bridge firmware
 * handing over the network key in plaintext, TLV 0x12 of d/pair) reports
 * the joiner with CON POST `found`, payload `05 10 <the device's IPv6
 * address, 16 bytes>` (handlePairFound() in handlers.js). The bridge knows
 * the device's radio address but not its serial. The serial arrives with
 * the device's own first messages, relayed by the same bridge: a new
 * device sends POST auth/token (serial in TLV 0x0260), a device that was
 * in this network before may go straight to telemetry, whose path carries
 * the serial (`h/<home>/d/<serial>/sen`). Without a `devices` row an auth
 * request is refused ("not a known device in standalone mode") and
 * telemetry lands nowhere, so the device stays unusable.
 *
 * So the report is remembered here for JOINER_TTL_MS, by the device's
 * IPv6 address, together with the bridge that sent it. When the first
 * message that carries a full serial without a `devices` row comes from
 * that address over that same bridge's connection within that time, the
 * device gets its `devices` row in the bridge's home (no zone, type from
 * the serial's prefix, as createDevice() in api/routes/devices.js derives
 * it), and the message is handled as for any known device. The serial is
 * taken from TLV 0x0260 of an auth request, or from the `d/<serial>`
 * segment of any other request's path (serialFromPath()); a message that
 * carries neither (time, found, pair, identify, zone, circuit, hvac and
 * home paths, and every response) registers nothing and leaves the report
 * for a later message. Nothing else changes: a serial that already has a
 * row is never overwritten, an address that already belongs to another
 * row registers nothing, and without a report an unknown serial is
 * handled (refused) as before.
 *
 * The reports are kept in memory only. A restart of the server forgets
 * them; the device is then registered by hand, as before.
 */

const JOINER_TTL_MS = 15 * 60 * 1000;
const JOINERS_MAX = 32;
const MAX_HEATING_DEVICES = 25; /* as createDevice() */

/* createDevice() in api/routes/devices.js; IB is left out: a bridge never joins by radio. */
const SERIAL_RE = /^(VA|RU|BU|WR|SU|BP|BR)(\d{10})$/;

/** The serial, if s is one a radio device can register with, else null. */
function validSerial(s) {
    if (typeof s !== 'string') return null;
    const m = SERIAL_RE.exec(s);
    if (!m || Number(m[2]) > 4294967295) return null;
    return s;
}

/**
 * The full serial in a request path's `d/<serial>` segment
 * (`h/<home>/d/<serial>/sen`, `d/<serial>/info`, ...), or null when the
 * path has no such segment or it holds no valid radio-device serial
 * (`d/lock`, an IB serial, ...).
 */
function serialFromPath(uriPath) {
    if (typeof uriPath !== 'string') return null;
    const parts = uriPath.split('/').filter(p => p.length > 0);
    const d = parts.indexOf('d');
    if (d < 0 || d + 1 >= parts.length) return null;
    return validSerial(parts[d + 1]);
}

function deviceTypeFor(prefix) {
    if (prefix === 'VA') return 'VA02';
    if (prefix === 'BU') return 'BU01';
    return 'RU02'; /* RU, WR, SU, BP, BR, as createDevice() */
}

class JoinerRegistry {
    constructor({ ttlMs = JOINER_TTL_MS, max = JOINERS_MAX, now = Date.now } = {}) {
        this.ttlMs = ttlMs;
        this.max = max;
        this.now = now;
        this.map = new Map();
    }

    prune() {
        const t = this.now();
        for (const [ipv6, e] of this.map) {
            if (t - e.at > this.ttlMs) this.map.delete(ipv6);
        }
    }

    /** A bridge reported a joiner at ipv6. A new report for the same address replaces the old one. */
    note(ipv6, bridgeId) {
        if (!ipv6 || !bridgeId) return false;
        this.prune();
        this.map.delete(ipv6);
        if (this.map.size >= this.max) {
            this.map.delete(this.map.keys().next().value); /* the oldest */
        }
        this.map.set(ipv6, { bridgeId, at: this.now() });
        return true;
    }

    /** The live report for ipv6, or null. */
    get(ipv6) {
        this.prune();
        return this.map.get(ipv6) || null;
    }

    remove(ipv6) {
        this.map.delete(ipv6);
    }
}

/**
 * A message carrying serial (TLV 0x0260 of an auth request, or the path's
 * `d/<serial>`) that has no `devices` row came from ipv6 over the
 * connection of bridgeId. Registers the device if that bridge reported a
 * joiner at ipv6 within the registry's time.
 *
 * Returns { registered: true, homeId, deviceType } or
 * { registered: false, reason }, reason one of: 'no_report' (nothing was
 * reported for this address: handled as before), 'other_bridge',
 * 'serial', 'ipv6_taken' (another row already has this address),
 * 'bridge_unknown', 'home_full', 'exists'.
 */
async function registerJoiner(pool, registry, { serial, ipv6, bridgeId }) {
    const entry = ipv6 ? registry.get(ipv6) : null;
    if (!entry) return { registered: false, reason: 'no_report' };
    if (!bridgeId || entry.bridgeId !== bridgeId) return { registered: false, reason: 'other_bridge' };

    const s = validSerial(serial);
    if (!s) return { registered: false, reason: 'serial' };
    const m = SERIAL_RE.exec(s);

    /* One radio address, one device: never give a second row the address of another. */
    const [ipv6Rows] = await pool.execute('SELECT serial_no FROM devices WHERE ipv6_address = ? LIMIT 1', [ipv6]);
    if (ipv6Rows && ipv6Rows.length > 0) return { registered: false, reason: 'ipv6_taken' };

    const [bridgeRows] = await pool.execute('SELECT home_id FROM devices WHERE serial_no = ? LIMIT 1', [bridgeId]);
    if (!bridgeRows || bridgeRows.length === 0) return { registered: false, reason: 'bridge_unknown' };
    const homeId = bridgeRows[0].home_id;

    const [countRows] = await pool.execute(
        "SELECT COUNT(*) as c FROM devices WHERE home_id = ? AND device_type NOT LIKE 'IB%' AND device_type NOT LIKE 'GW%' AND device_type != 'BRIDGE'",
        [homeId]
    );
    if (countRows[0].c >= MAX_HEATING_DEVICES) return { registered: false, reason: 'home_full' };

    const deviceType = deviceTypeFor(m[1]);
    /* The columns createDevice() sets, plus the address; INSERT IGNORE: two
     * auth requests of the device racing each other register it once. */
    const [res] = await pool.execute(
        `INSERT IGNORE INTO devices (
            serial_no, home_id, zone_id, current_fw_version,
            connection_state, battery_state, device_type, in_pairing_mode,
            cap_inside_temp_measurement, cap_identify, cap_radio_encryption_key_access,
            field_0140, connection_state_timestamp, ipv6_address
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            s, homeId, null, '54.2',
            1, 'NORMAL', deviceType, 0,
            1, 1, 1,
            0.0, new Date().toISOString(), ipv6
        ]
    );
    registry.remove(ipv6);
    if (!res || res.affectedRows !== 1) return { registered: false, reason: 'exists' };
    return { registered: true, homeId, deviceType };
}

module.exports = { JoinerRegistry, registerJoiner, serialFromPath, deviceTypeFor, JOINER_TTL_MS, JOINERS_MAX };
