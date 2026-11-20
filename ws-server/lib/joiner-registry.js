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
 * the device's radio address but not its serial: the serial first arrives
 * in the device's own POST auth/token (TLV 0x0260), relayed by the same
 * bridge seconds later. Without a `devices` row that request is refused
 * ("not a known device in standalone mode") and the device stays unusable.
 *
 * So the report is remembered here for JOINER_TTL_MS, by the device's
 * IPv6 address, together with the bridge that sent it. When an auth
 * request with an unknown serial comes from that address over that same
 * bridge's connection within that time, the device gets its `devices` row
 * in the bridge's home (no zone, type from the serial's prefix, as
 * createDevice() in api/routes/devices.js derives it), and the request is
 * handled as for any known device. Nothing else changes: a report for a
 * device that already has a row registers nothing, and without a report
 * an unknown serial is refused as before.
 *
 * The reports are kept in memory only. A restart of the server forgets
 * them; the device is then registered by hand, as before.
 */

const JOINER_TTL_MS = 15 * 60 * 1000;
const JOINERS_MAX = 32;
const MAX_HEATING_DEVICES = 25; /* as createDevice() */

/* createDevice() in api/routes/devices.js; IB is left out: a bridge never joins by radio. */
const SERIAL_RE = /^(VA|RU|BU|WR|SU|BP|BR)(\d{10})$/;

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
 * An auth request with serial (TLV 0x0260) that has no `devices` row came
 * from ipv6 over the connection of bridgeId. Registers the device if that
 * bridge reported a joiner at ipv6 within the registry's time.
 *
 * Returns { registered: true, homeId, deviceType } or
 * { registered: false, reason }, reason one of: 'no_report' (nothing was
 * reported for this address: refused as before), 'other_bridge',
 * 'serial', 'bridge_unknown', 'home_full', 'exists'.
 */
async function registerJoiner(pool, registry, { serial, ipv6, bridgeId }) {
    const entry = ipv6 ? registry.get(ipv6) : null;
    if (!entry) return { registered: false, reason: 'no_report' };
    if (!bridgeId || entry.bridgeId !== bridgeId) return { registered: false, reason: 'other_bridge' };

    const s = typeof serial === 'string' ? serial : '';
    const m = SERIAL_RE.exec(s);
    if (!m || Number(m[2]) > 4294967295) return { registered: false, reason: 'serial' };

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

module.exports = { JoinerRegistry, registerJoiner, deviceTypeFor, JOINER_TTL_MS, JOINERS_MAX };
