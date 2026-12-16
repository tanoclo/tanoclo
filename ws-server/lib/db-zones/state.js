/**
 * @file lib/db-zones/state.js
 * @brief Zone state, timetable schedule, and overlay database queries.
 *
 * @module db-zones/state
 *
 * Zone-related DB operations.
 * Handles zone configurations, states, timetable schedules, overlays, and circuit configurations.
 */

'use strict';
const { getPool, _log, safeJsonParse, generateEtag, cleanFriendlyConfig, tadoHashStep, getFieldVal, calculateVADeviceETag, tlvNameToHex, mapOrientation, assertAllowedColumns } = require('../db-base');
const { getDeviceByFullSerial, getDeviceBySerial } = require('../db-devices');
const tlv = require('../tlv');
const { getLocalParts, parseLocalTimeInTimezone } = require('../utils');
const { OVERLAY_MODE, overlayModeFor } = require('../overlay-codes');

const ALLOWED_ZONE_CONFIG_COLS = new Set(['config_etag', 'config_etag_real', 'dazzle_enabled', 'field_60a0', 'field_60c0', 'field_6080', 'field_6340']);
const ALLOWED_ZONE_DEVICE_CONFIG_COLS = new Set(['field_0140', 'field_0149', 'field_0158', 'field_015a', 'config_etag']);
const ALLOWED_CIRCUIT_STATE_COLS = new Set(['field_4040', 'field_4000', 'field_4080', 'field_2090']);
const ALLOWED_HEATING_SYSTEM_COLS = new Set([
    'home_id', 'hvac_updated_at', 'hvac_etag',
    'field_044c', 'field_044d', 'field_044e', 'field_044f', 'field_0450', 'field_0458', 'field_0457', 'field_0452',
    'field_045a', 'field_045e',
    'field_0460', 'field_0461', 'field_0462', 'field_0463', 'field_0464', 'field_0465',
    'field_0466', 'field_0467', 'field_0468', 'field_046c', 'field_046d', 'field_046f',
    'field_0471', 'field_0481', 'field_045b', 'field_015d',
    'boiler_present', 'boiler_id', 'boiler_found', 'underfloor_heating_present', 'boiler_capacity_kw'
]);

// ==========================================
// 1. Zone ETag and Liveness Checking
// ==========================================

const dbHomes = require('../db-homes');
const getHomeTimezone = dbHomes.getHomeTimezone;
const getHome = dbHomes.getHome;
const getHomeState = dbHomes.getHomeState;

const { getZoneScheduleState } = require('./schedule');

async function applyActiveOverlayToResult(homeId, zoneId, result, p) {
    try {
        const [ovRows] = await p.execute(
            'SELECT * FROM zone_overlays WHERE zone_id = ? AND home_id = ?',
            [zoneId, homeId]
        );
        if (ovRows.length > 0) {
            const ov = ovRows[0];
            const isExpired = ov.termination_expiry && new Date(ov.termination_expiry).getTime() <= Date.now();
            if (!isExpired) {
                if (ov.setting_power === 'ON') {
                    result['0x6240'] = overlayModeFor({ power: 'ON', terminationType: ov.termination_type });
                    result['0x6260'] = 1;
                    result['0x6280'] = ov.setting_temp_celsius != null ? parseFloat(ov.setting_temp_celsius) : (result['0x6200'] ?? 20);
                    if (ov.termination_type === 'TIMER') {
                        result['0x6440'] = 1;
                    }
                } else {
                    result['0x6240'] = OVERLAY_MODE.OFF;
                    result['0x6260'] = 0;
                    result['0x6280'] = null;
                }
                result.field_6240 = result['0x6240'];
                result.field_6260 = result['0x6260'];
                result.field_6280 = result['0x6280'];
                if (result['0x6440'] !== undefined) result.field_6440 = result['0x6440'];
            }
        }
    } catch (err) {
        _log('warn', `Failed to apply overlay to zone state for Z:${zoneId}: ${err.message}`);
    }
}

async function getZoneState(homeId, zoneId) {
    if (!homeId) throw new Error('homeId is required for getZoneState');
    const p = getPool();
    const [rows] = await p.execute(`SELECT * FROM zone_measurements WHERE zone_id = ? AND home_id = ? AND field_6240 IS NOT NULL ORDER BY timestamp DESC LIMIT 1`, [zoneId, homeId]);
    if (rows.length === 0) return null;
    const state = rows[0];

    // Use live home presence (not stale field_6160 from zone_measurements)
    const home = await getHome(homeId);
    const livePresence = home?.presence === 'AWAY' ? 2 : 1;
    const presenceMode = livePresence;
    const sched = await getZoneScheduleState(homeId, zoneId, presenceMode);

    // Remap to strict hex keys for wire compatibility
    const result = {
        '0x6160': livePresence,
        '0x61e0': sched.enabled,
        '0x6200': sched.targetTemp,
        '0x6020': state.field_6020 ?? 1,
        '0x6180': state.field_6180 ?? 0,
        '0x6240': state.field_6240 ?? 0,
        '0x6280': state.field_6280 ?? null,
        '0x6260': state.field_6260 ?? 0,
        '0x62e0': state.field_62e0 ?? 0,
        '0x6440': state.field_6440 ?? null,
        open_window_detected: state.open_window_detected ?? 0
    };

    // Add field_xxxx keys for compatibility with consumers expecting old schema format
    result.field_6160 = result['0x6160'];
    result.field_61e0 = result['0x61e0'];
    result.field_6200 = result['0x6200'];
    result.field_6020 = result['0x6020'];
    result.field_6180 = result['0x6180'];
    result.field_6240 = result['0x6240'];
    result.field_6280 = result['0x6280'];
    result.field_6260 = result['0x6260'];
    result.field_62e0 = result['0x62e0'];
    result.field_6440 = result['0x6440'];

    await applyActiveOverlayToResult(homeId, zoneId, result, p);

    return result;
}

async function getZoneStateFallback(homeId, zoneId) {
    if (!homeId) throw new Error('homeId is required for getZoneStateFallback');
    const p = getPool();
    const [rows] = await p.execute('SELECT * FROM zones WHERE id = ? AND home_id = ?', [zoneId, homeId]);
    if (rows.length === 0) return null;
    const zone = rows[0];
    const actualHomeId = zone.home_id;

    // Try without the field_6240 IS NOT NULL filter
    const [mRows] = await p.execute(
        'SELECT * FROM zone_measurements WHERE zone_id = ? AND home_id = ? ORDER BY timestamp DESC LIMIT 1',
        [zoneId, actualHomeId]
    );

    const isDhw = zone.type === 'HOT_WATER' || String(zoneId) === '0';

    if (mRows.length > 0) {
        const state = mRows[0];
        const home = await getHome(actualHomeId);
        const livePresence = home?.presence === 'AWAY' ? 2 : 1;
        const presenceMode = livePresence;
        const sched = await getZoneScheduleState(actualHomeId, zoneId, presenceMode);
        // Remap to match ZS_SCHEMA in server.js — keep numeric types for wire parity
        const result = {
            '0x6160': livePresence,
            '0x61e0': sched.enabled,
            '0x6200': sched.targetTemp,
            '0x6020': state.field_6020 ?? (isDhw ? 2 : 1),
            '0x6180': state.field_6180 ?? 0,
            '0x6240': state.field_6240 ?? 0,
            '0x6280': state.field_6280 ?? null,
            '0x6260': state.field_6260 ?? 0,
            '0x62e0': state.field_62e0 ?? 0
        };
        result.field_6160 = result['0x6160'];
        result.field_61e0 = result['0x61e0'];
        result.field_6200 = result['0x6200'];
        result.field_6020 = result['0x6020'];
        result.field_6180 = result['0x6180'];
        result.field_6240 = result['0x6240'];
        result.field_6280 = result['0x6280'];
        result.field_6260 = result['0x6260'];
        result.field_62e0 = result['0x62e0'];
        await applyActiveOverlayToResult(actualHomeId, zoneId, result, p);
        return result;
    }

    // Synthesize minimal state from zone metadata
    const result = {
        '0x6160': 1,
        '0x61e0': zone.heating_enabled ?? 1,
        '0x6200': isDhw ? null : 20,
        '0x6020': isDhw ? 2 : 1,
        '0x6180': 0,
        '0x6240': 0,
        '0x6280': null,
        '0x6260': 0,
        '0x62e0': 0,
    };
    result.field_6160 = result['0x6160'];
    result.field_61e0 = result['0x61e0'];
    result.field_6200 = result['0x6200'];
    result.field_6020 = result['0x6020'];
    result.field_6180 = result['0x6180'];
    result.field_6240 = result['0x6240'];
    result.field_6280 = result['0x6280'];
    result.field_6260 = result['0x6260'];
    result.field_62e0 = result['0x62e0'];
    await applyActiveOverlayToResult(actualHomeId, zoneId, result, p);
    return result;
}

async function getZonesForHome(homeId) {
    const p = getPool();
    const [rows] = await p.execute('SELECT id, name, type FROM zones WHERE home_id = ?', [homeId]);
    return rows;
}

async function insertZoneMeasurement(homeId, zoneId, tempCelsius, humidityPct, heatingPower, linkState = 'ONLINE', tadoMode = 'HOME') {
    const updates = {
        '0x012d': tempCelsius,
        '0x40a0': heatingPower,
        link_state: linkState,
        tado_mode: tadoMode
    };
    if (humidityPct !== undefined && humidityPct !== null) {
        updates['0x0135'] = humidityPct;
    }
    await insertMergedZoneMeasurement(homeId, zoneId, updates);
}

// Zone leaders refresh zone demand (0x40a0) at least every ~20 min. A demand value older than
// this is no longer carried forward into new rows (it would otherwise persist indefinitely).
const ZONE_DEMAND_STALE_MS = 45 * 60 * 1000;
const _lastZoneDemandTs = new Map();

async function insertMergedZoneMeasurement(homeId, zoneId, updates) {
    const p = getPool();
    const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    const etag = generateEtag();

    const [rows] = await p.execute(
        'SELECT * FROM zone_measurements WHERE zone_id = ? AND home_id = ? ORDER BY id DESC LIMIT 1',
        [zoneId, homeId]
    );

    const prev = rows.length > 0 ? rows[0] : {};

    const tempCelsius = (updates['0x012d'] !== undefined ? updates['0x012d'] : (updates.field_012d !== undefined ? updates.field_012d : prev.field_012d)) ?? null;
    const humidityPct = (updates['0x0135'] !== undefined ? updates['0x0135'] : (updates.field_0135 !== undefined ? updates.field_0135 : prev.field_0135)) ?? null;
    const demandKey = `${homeId}:${zoneId}`;
    const demandReported = updates['0x40a0'] !== undefined || updates.field_40a0 !== undefined;
    if (demandReported || !_lastZoneDemandTs.has(demandKey)) _lastZoneDemandTs.set(demandKey, Date.now());
    const demandStale = !demandReported && Date.now() - _lastZoneDemandTs.get(demandKey) > ZONE_DEMAND_STALE_MS;
    const heatingPower = demandStale
        ? null
        : ((updates['0x40a0'] !== undefined ? updates['0x40a0'] : (updates.field_40a0 !== undefined ? updates.field_40a0 : prev.field_40a0)) ?? null);
    const linkState = updates.link_state !== undefined ? updates.link_state : (prev.link_state ?? 'ONLINE');
    const tadoMode = updates.tado_mode !== undefined ? updates.tado_mode : (prev.tado_mode ?? 'HOME');
    const zoneEnabled = (updates['0x61e0'] !== undefined ? updates['0x61e0'] : (updates.field_61e0 !== undefined ? updates.field_61e0 : prev.field_61e0)) ?? 1;
    const homeAwayLiteral = (updates['0x6160'] !== undefined ? updates['0x6160'] : (updates.field_6160 !== undefined ? updates.field_6160 : prev.field_6160)) ?? 1;
    let homeAway = homeAwayLiteral;
    if (homeAway === 'HOME') homeAway = 1;
    else if (homeAway === 'AWAY') homeAway = 2;
    else homeAway = parseInt(homeAway) || 1;

    const overlayMode = (updates['0x6240'] !== undefined ? updates['0x6240'] : (updates.field_6240 !== undefined ? updates.field_6240 : prev.field_6240)) ?? null;
    const overlayTargetTemp = (updates['0x6280'] !== undefined ? updates['0x6280'] : (updates.field_6280 !== undefined ? updates.field_6280 : prev.field_6280)) ?? null;
    const scheduleTemp = (updates['0x6200'] !== undefined ? updates['0x6200'] : (updates.field_6200 !== undefined ? updates.field_6200 : prev.field_6200)) ?? null;
    const overlayHasSetpoint = (updates['0x6260'] !== undefined ? updates['0x6260'] : (updates.field_6260 !== undefined ? updates.field_6260 : prev.field_6260)) ?? null;
    const zoneServiceType = (updates['0x6020'] !== undefined ? updates['0x6020'] : (updates.field_6020 !== undefined ? updates.field_6020 : prev.field_6020)) ?? null;
    const zoneStateFlag = (updates['0x6180'] !== undefined ? updates['0x6180'] : (updates.field_6180 !== undefined ? updates.field_6180 : prev.field_6180)) ?? null;
    const overlayStateAux = (updates['0x62e0'] !== undefined ? updates['0x62e0'] : (updates.field_62e0 !== undefined ? updates.field_62e0 : prev.field_62e0)) ?? null;
    const resumeScheduleEvent = (updates['0x6440'] !== undefined ? updates['0x6440'] : (updates.field_6440 !== undefined ? updates.field_6440 : prev.field_6440)) ?? null;
    const openWindowDetected = updates.open_window_detected !== undefined ? updates.open_window_detected : (prev.open_window_detected ?? 0);

    // Deduplicate only complete identical sensor and control state within 15 seconds.
    if (rows.length > 0 && prev.timestamp) {
        const prevMs = new Date(prev.timestamp).getTime();
        const nowMs = new Date(now).getTime();
        if (Math.abs(nowMs - prevMs) <= 15000) {
            // Rows also carry control state. Comparing only sensor readings discards
            // immediate target corrections while the room temperature stays unchanged.
            const numericState = {
                field_012d: tempCelsius,
                field_0135: humidityPct,
                field_40a0: heatingPower,
                field_61e0: zoneEnabled,
                field_6160: homeAway,
                field_6240: overlayMode,
                field_6280: overlayTargetTemp,
                field_6200: scheduleTemp,
                field_6260: overlayHasSetpoint,
                field_6020: zoneServiceType,
                field_6180: zoneStateFlag,
                field_62e0: overlayStateAux,
                field_6440: resumeScheduleEvent,
                open_window_detected: openWindowDetected
            };
            const sameNumericState = Object.entries(numericState).every(([field, value]) => {
                const previous = prev[field];
                // SQL decimal strings and numbers are equivalent, but null is not zero.
                return (value == null || previous == null)
                    ? value == null && previous == null
                    : Number(value) === Number(previous);
            });

            if (sameNumericState &&
                linkState === (prev.link_state ?? 'ONLINE') &&
                tadoMode === (prev.tado_mode ?? 'HOME')) {
                return;
            }
        }
    }

    await p.execute(
        `INSERT INTO zone_measurements 
         (home_id, zone_id, timestamp, field_012d, field_0135, field_40a0, link_state, tado_mode,
          field_61e0, field_6160, field_6240, field_6280, field_6200, field_6260,
          field_6020, field_6180, field_62e0, field_6440, open_window_detected)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            homeId, zoneId, now, tempCelsius, humidityPct, heatingPower, linkState, tadoMode,
            zoneEnabled, homeAway, overlayMode, overlayTargetTemp, scheduleTemp, overlayHasSetpoint,
            zoneServiceType, zoneStateFlag, overlayStateAux, resumeScheduleEvent, openWindowDetected
        ]
    );

    // Update the zone state ETag on overlay/mode change
    if (updates['0x6240'] !== undefined || updates.tado_mode !== undefined) {
        await p.execute('UPDATE zones SET state_etag=? WHERE id=? AND home_id=?', [etag, zoneId, homeId]);
    }
    // Only log temp/humidity if they're present (DHW zones like zone 0 have no sensors)
    if (tempCelsius != null || humidityPct != null) {
        _log('debug', `zone_measurements: home=${homeId} zone=${zoneId} temp=${tempCelsius}°C hum=${humidityPct}% heat=${heatingPower ?? 0}% sch=${scheduleTemp} ovr=${overlayMode}`);
    } else {
        _log('debug', `zone_measurements: home=${homeId} zone=${zoneId} [DHW] sch=${scheduleTemp}°C ovr=${overlayMode} enabled=${zoneEnabled}`);
    }

    // Trigger debounced flow optimization
    try {
        const flowOptimizer = require('../flow-optimizer');
        if (typeof flowOptimizer.scheduleEvaluation === 'function') {
            flowOptimizer.scheduleEvaluation(homeId);
        }
    } catch (_) {}
}

async function insertDeviceMeasurement(serial, homeId, zoneId, fields) {
    const p = getPool();
    const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    const query = `
        INSERT INTO device_measurements 
        (device_serial, home_id, zone_id, timestamp, 
         field_012d, field_012e, field_01c8, field_0135, 
         field_0162, field_0136, field_027a, field_0137, 
         field_0161, field_0160)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const etag = generateEtag();
    await p.execute(query, [
        serial, homeId, zoneId, now,
        fields['0x012d'] ?? null,
        fields['0x012e'] ?? null,
        fields['0x01c8'] ?? null,
        fields['0x0135'] ?? null,
        fields['0x0162'] ?? null,
        fields['0x0136'] ?? null,
        fields['0x027a'] ?? null,
        fields['0x0137'] ?? null,
        fields['0x0161'] ?? null,
        fields['0x0160'] ?? null
    ]);
    await p.execute('UPDATE devices SET sen_etag=? WHERE serial_no=?', [etag, serial]);
}

async function insertZoneState(homeId, zoneId, fields) {
    await insertMergedZoneMeasurement(homeId, zoneId, {
        '0x61e0': fields['0x61e0'],
        '0x6160': fields['0x6160'],
        '0x6240': fields['0x6240'],
        '0x6260': fields['0x6260'],
        '0x6280': fields['0x6280'],
        '0x6200': fields['0x6200'],
        '0x6020': fields['0x6020'],
        '0x6180': fields['0x6180'],
        '0x62e0': fields['0x62e0'],
    });
}

async function insertZoneDemand(homeId, zoneId, demandPercent) {
    await insertMergedZoneMeasurement(homeId, zoneId, { '0x40a0': demandPercent });
}

async function getZoneMeasurementsForTimeRange(homeId, zoneId, startUtc, endUtc) {
    if (!homeId) throw new Error('homeId is required for getZoneMeasurementsForTimeRange');
    const p = getPool();
    const [rows] = await p.execute(`
        SELECT * FROM zone_measurements 
        WHERE zone_id = ? AND home_id = ?
          AND timestamp >= ? 
          AND timestamp <= ?
        ORDER BY timestamp ASC
    `, [zoneId, homeId, startUtc, endUtc]);
    return rows;
}

async function getZoneType(homeId, zoneId) {
    if (!homeId) throw new Error('homeId is required for getZoneType');
    const p = getPool();
    const [rows] = await p.execute('SELECT type FROM zones WHERE id = ? AND home_id = ?', [zoneId, homeId]);
    return rows.length > 0 ? rows[0].type : 'HEATING';
}

async function updateZoneFallback(homeId, zoneId, val) {
    if (!homeId) throw new Error('homeId is required for updateZoneFallback');
    const p = getPool();
    await p.execute('UPDATE zones SET fallback_value=? WHERE id=? AND home_id=?', [val, zoneId, homeId]);
}

async function updateZoneConfig(homeId, zoneId, fields) {
    if (!homeId) throw new Error('homeId is required for updateZoneConfig');
    const p = getPool();
    const sqlUpdates = [];
    const params = [];

    if (fields.dazzle_enabled !== undefined) {
        sqlUpdates.push('dazzle_enabled=?');
        params.push(fields.dazzle_enabled ? 1 : 0);
    }

    const tlvMappings = {
        '0x6080': ['field_6080', 'kp', 'zone_pid_kp'],
        '0x60a0': ['field_60a0', 'ki', 'zone_pid_ki'],
        '0x60c0': ['field_60c0', 'kd', 'zone_pid_kd'],
        '0x6340': ['field_6340', 'owd_nvm_state', 'owdNvmState']
    };

    for (const [hexId, keys] of Object.entries(tlvMappings)) {
        let val = fields[hexId];
        if (val === undefined) {
            for (const k of keys) {
                if (fields[k] !== undefined) {
                    val = fields[k];
                    break;
                }
            }
        }
        if (val !== undefined) {
            sqlUpdates.push(`${keys[0]}=?`);
            params.push(val);
        }
    }

    const etag = generateEtag();
    sqlUpdates.push('config_etag=?');
    params.push(etag);
    sqlUpdates.push('config_etag_real=?');
    params.push(null);

    params.push(zoneId);
    params.push(homeId);
    assertAllowedColumns(sqlUpdates, ALLOWED_ZONE_CONFIG_COLS);
    await p.execute(
        `UPDATE zones SET ${sqlUpdates.join(', ')} WHERE id=? AND home_id=?`,
        params
    );

    const dbUtils = require('../db-utils');
    if (typeof dbUtils.syncZoneConfig === 'function') {
        await dbUtils.syncZoneConfig(homeId, zoneId);
    }
}

async function mergeZoneMeasurement(homeId, zoneId, updates) {
    return insertMergedZoneMeasurement(homeId, zoneId, updates);
}

async function getLatestZoneMeasurement(homeId, zoneId) {
    if (!homeId) throw new Error('homeId is required for getLatestZoneMeasurement');
    const p = getPool();
    const [rows] = await p.execute('SELECT * FROM zone_measurements WHERE zone_id=? AND home_id=? ORDER BY timestamp DESC LIMIT 1', [zoneId, homeId]);
    return rows.length > 0 ? rows[0] : null;
}

async function updateLastConfigJsonFromLive(serial, decodedFields, etag) {
    const p = getPool();
    const dbDev = await getDeviceByFullSerial(serial);
    if (!dbDev) return;

    const tempOffset = decodedFields['0x0140'] ?? decodedFields.field_0140;
    const rawOrient = decodedFields['0x0149'] ?? decodedFields.config_field_0149 ?? decodedFields.va_orientation ?? decodedFields.field_0149;
    const uiFlags = decodedFields['0x0158'] ?? decodedFields.device_ui_flags_0158 ?? decodedFields.field_0158;
    const config15a = decodedFields['0x015a'] ?? decodedFields.actuator_config ?? decodedFields.field_015a;

    const updates = [];
    const params = [];

    if (tempOffset !== undefined && tempOffset !== null) {
        updates.push('field_0140=?');
        params.push(tempOffset);
    }
    if (rawOrient !== undefined && rawOrient !== null) {
        updates.push('field_0149=?');
        params.push(mapOrientation(rawOrient));
    }
    if (uiFlags !== undefined && uiFlags !== null) {
        updates.push('field_0158=?');
        params.push(uiFlags);
    }
    if (config15a !== undefined && config15a !== null) {
        updates.push('field_015a=?');
        params.push(typeof config15a === 'string' ? config15a : (Buffer.isBuffer(config15a) ? config15a.toString('hex') : String(config15a)));
    }
    if (etag !== undefined && etag !== null) {
        updates.push('config_etag=?');
        params.push(typeof etag === 'string' ? Buffer.from(etag, 'hex') : etag);
    }

    if (updates.length > 0) {
        params.push(serial);
        assertAllowedColumns(updates, ALLOWED_ZONE_DEVICE_CONFIG_COLS);
        await p.execute(`UPDATE devices SET ${updates.join(', ')} WHERE serial_no = ?`, params);
    }
}

async function hasValidConfigForResource(uriPath, homeId = null) {
    const p = getPool();
    let match = uriPath.match(/(?:h\/(\d+)\/)?z\/(\d+)\/config/);
    if (match) {
        const pathHomeId = match[1] ? parseInt(match[1], 10) : homeId;
        const zoneId = parseInt(match[2], 10);
        if (pathHomeId !== null) {
            const [rows] = await p.execute('SELECT id FROM zones WHERE id = ? AND home_id = ? LIMIT 1', [zoneId, pathHomeId]);
            return rows.length > 0;
        }
        const [rows] = await p.execute('SELECT id FROM zones WHERE id = ? LIMIT 1', [zoneId]);
        return rows.length > 0;
    }
    match = uriPath.match(/(?:h\/(\d+)\/)?c\/(\d+)\/config/);
    if (match) {
        const pathHomeId = match[1] ? parseInt(match[1], 10) : homeId;
        const circuitNo = parseInt(match[2], 10);
        let rows;
        if (pathHomeId !== null) {
            [rows] = await p.execute('SELECT id FROM heating_circuits WHERE home_id = ? AND number = ? LIMIT 1', [pathHomeId, circuitNo]);
        } else {
            [rows] = await p.execute('SELECT id FROM heating_circuits WHERE number = ? LIMIT 1', [circuitNo]);
        }
        return rows.length > 0;
    }
    return false;
}

async function getZoneBindingsForDevice(deviceId) {
    const p = getPool();
    const dbDev = await getDeviceByFullSerial(deviceId) || await getDeviceBySerial(deviceId);
    if (!dbDev) return [];

    const zoneId = dbDev.zone_id || 1;
    const isIB = deviceId.startsWith('IB');
    const isRU = deviceId.startsWith('RU') || deviceId.startsWith('WR') || deviceId.startsWith('SU') || deviceId.startsWith('BP') || deviceId.startsWith('BR');
    const isEmulated = Boolean(dbDev.is_emulated || dbDev.emulated_mode);
    const isWirelessSensor = isRU && (isEmulated || dbDev.field_015d === 200 || dbDev.field_015d === '200');
    const currentDeviceSerial = deviceId;
    const currentDeviceZoneId = dbDev.zone_id;

    if (isWirelessSensor) {
        if (currentDeviceZoneId) {
            const [zRows] = await p.execute(
                'SELECT measuring_device_serial FROM zones WHERE id = ? AND home_id = ?',
                [currentDeviceZoneId, dbDev.home_id]
            );
            const isLeader = zRows.length === 0 || zRows[0].measuring_device_serial === currentDeviceSerial;
            const prefix = isLeader ? '09' : '03';
            return [prefix + Number(currentDeviceZoneId).toString(16).padStart(2, '0')];
        }
        return [];
    }

    // Check if home has boiler/circuit controller (ignoring wireless sensors)
    const [boilerRows] = await p.execute(
        "SELECT serial_no FROM devices WHERE home_id = ? AND ((device_type LIKE 'RU%' AND (field_015d IS NULL OR field_015d != 200)) OR device_type LIKE 'BU%') LIMIT 1",
        [dbDev.home_id]
    );
    const homeHasBoiler = boilerRows.length > 0;

    const pairs = [];
    if (isRU || (isIB && homeHasBoiler)) {
        _log('info', `Fetching controlled zones for driver/bridge ${deviceId}...`);
        // Fetch zones controlled by this boiler/bridge
        const [boundZones] = await p.execute(`
            SELECT id, type, heating_circuit, measuring_device_serial FROM zones 
            WHERE home_id = ? 
            AND (type = 'HOT_WATER' OR heating_circuit IS NOT NULL)
            ORDER BY id ASC
        `, [dbDev.home_id]);

        // A wireless receiver may drive only a subset of the home's circuits.
        // Keep legacy discovery behaviour until the circuit mapping is available.
        let receiverCircuits = null;
        if (deviceId.startsWith('BP') || deviceId.startsWith('BR')) {
            const [circuits] = await p.execute(
                'SELECT number FROM heating_circuits WHERE home_id = ? AND driver_serial_no = ?',
                [dbDev.home_id, dbDev.serial_no]
            );
            if (circuits.length) receiverCircuits = new Set(circuits.map(c => Number(c.number)));
        }

        const pairObjs = [];
        for (const z of boundZones) {
            if (receiverCircuits && z.type === 'HEATING' && !receiverCircuits.has(Number(z.heating_circuit))) continue;
            const zoneId = Number(z.id);
            const isMeasuringLeader = (z.measuring_device_serial === currentDeviceSerial);
            const isHotWater = (z.type === 'HOT_WATER');

            let prefix = '02'; // Default: Remote VA leader

            if (isHotWater) {
                prefix = '0d'; // Bridge/Hot Water
            } else if (isMeasuringLeader) {
                prefix = '0b'; // RU is Leader & Controller
            } else {
                // RU is Controller but not leader. Check if RU is in that zone.
                if (currentDeviceZoneId === zoneId) {
                    prefix = '03'; // RU Follower in same room
                } else {
                    prefix = '02'; // RU Controller for room it's not in
                }
            }

            pairObjs.push({ prefix, zoneId, isLeader: isMeasuringLeader });
        }

        // Ensure the zone where this device IS the measuring leader comes first
        pairObjs.sort((a, b) => (b.isLeader - a.isLeader) || (a.zoneId - b.zoneId));

        for (const po of pairObjs) {
            pairs.push(po.prefix + po.zoneId.toString(16).padStart(2, '0'));
        }
    } else {
        _log('info', `Fetching driven circuits for device ${deviceId}...`);
        // For sub-devices (Valves), we find the zone(s) they are in
        const [zoneInfo] = await p.execute('SELECT id, measuring_device_serial FROM zones WHERE id = ? AND home_id = ?', [zoneId, dbDev.home_id]);

        if (zoneInfo.length > 0) {
            const z = zoneInfo[0];
            const isMeasuringLeader = (z.measuring_device_serial === currentDeviceSerial);

            const prefix = isMeasuringLeader ? '0d' : '05';
            pairs.push(prefix + Number(z.id).toString(16).padStart(2, '0'));
        }
    }
    return pairs;
}

async function purgeZone(homeId, zoneId) {
    if (!homeId) throw new Error('homeId is required for purgeZone');
    const pool = getPool();
    let conn;
    try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        // Get timetables
        const [timetables] = await conn.execute('SELECT id FROM zone_timetables WHERE zone_id = ? AND home_id = ?', [zoneId, homeId]);

        if (timetables.length > 0) {
            const ttIds = timetables.map(t => t.id);
            const placeholders = ttIds.map(() => '?').join(',');
            await conn.execute(`DELETE FROM schedule_blocks WHERE timetable_id IN (${placeholders})`, ttIds);
        }

        // Delete from other tables
        await conn.execute('DELETE FROM zone_timetables WHERE zone_id = ? AND home_id = ?', [zoneId, homeId]);
        await conn.execute('DELETE FROM away_configurations WHERE zone_id = ? AND home_id = ?', [zoneId, homeId]);
        await conn.execute('DELETE FROM zone_overlays WHERE zone_id = ? AND home_id = ?', [zoneId, homeId]);
        await conn.execute('DELETE FROM zone_measurements WHERE zone_id = ? AND home_id = ?', [zoneId, homeId]);
        await conn.execute('DELETE FROM zones WHERE id = ? AND home_id = ?', [zoneId, homeId]);

        await conn.commit();
        _log('info', `Purged zone ${zoneId} of home ${homeId} successfully`);
    } catch (err) {
        if (conn) await conn.rollback();
        _log('error', `Failed to purge zone ${zoneId}: ${err.message}`);
        throw err;
    } finally {
        if (conn) conn.release();
    }
}

async function getHeatingCircuit(homeId, circuitNumber) {
    const p = getPool();
    const [rows] = await p.execute('SELECT * FROM heating_circuits WHERE home_id = ? AND number = ? LIMIT 1', [homeId, circuitNumber]);
    return rows.length > 0 ? rows[0] : null;
}

async function upsertHeatingCircuit(homeId, number, fields = {}) {
    fields = fields || {};
    const p = getPool();
    const [rows] = await p.execute('SELECT id FROM heating_circuits WHERE home_id=? AND number=?', [homeId, number]);
    if (rows.length === 0) {
        await p.execute(
            `INSERT INTO heating_circuits (home_id, number, field_4040, field_4000, field_4080, field_2090)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [homeId, number, fields['0x4040'] ?? null, fields['0x4000'] ?? null, fields['0x4080'] ?? null, fields['0x2090'] ?? 1]
        );
    } else {
        const updates = [];
        const params = [];
        if (fields['0x4040'] !== undefined) { updates.push('field_4040=?'); params.push(fields['0x4040']); }
        if (fields['0x4000'] !== undefined) { updates.push('field_4000=?'); params.push(fields['0x4000']); }
        if (fields['0x4080'] !== undefined) { updates.push('field_4080=?'); params.push(fields['0x4080']); }
        if (fields['0x2090'] !== undefined) { updates.push('field_2090=?'); params.push(fields['0x2090']); }

        if (updates.length > 0) {
            params.push(homeId, number);
            assertAllowedColumns(updates, ALLOWED_CIRCUIT_STATE_COLS);
            await p.execute(`UPDATE heating_circuits SET ${updates.join(', ')} WHERE home_id=? AND number=?`, params);
        }
    }

    try {
        await insertCircuitMeasurement(homeId, number, fields, {});
    } catch (err) {
        _log('warn', `Failed to record circuit measurement for H:${homeId} C:${number}: ${err.message}`);
    }
}

async function insertCircuitMeasurement(homeId, circuitNumber, circuitFields = {}, hvacFields = {}) {
    circuitFields = circuitFields || {};
    hvacFields = hvacFields || {};
    const p = getPool();
    const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

    let prev = null;
    try {
        const [prevRows] = await p.execute(
            'SELECT * FROM circuit_measurements WHERE home_id=? AND circuit_number=? ORDER BY id DESC LIMIT 1',
            [homeId, circuitNumber]
        );
        if (prevRows.length > 0) prev = prevRows[0];
    } catch (e) {}

    let cRow = null;
    try {
        const [cRows] = await p.execute(
            'SELECT field_4000, field_4040, field_4080, field_2090, field_2040 FROM heating_circuits WHERE home_id=? AND number=? LIMIT 1',
            [homeId, circuitNumber]
        );
        if (cRows.length > 0) cRow = cRows[0];
    } catch (e) {}

    let hRow = null;
    try {
        const [hRows] = await p.execute(
            `SELECT field_044c, field_044d, field_044e, field_044f, field_0450, field_0452, field_0457, field_045a, field_045e, field_0460, field_0462,
                    field_0463, field_0464, field_0465, field_0466, field_0467, field_0468, field_0458, field_045b, field_0471, field_046f, field_046c, field_046d
             FROM heating_systems WHERE home_id=? LIMIT 1`,
            [homeId]
        );
        if (hRows.length > 0) hRow = hRows[0];
    } catch (e) {}

    const targetTemp = (circuitFields['0x4000'] !== undefined ? circuitFields['0x4000'] : (circuitFields.field_4000 !== undefined ? circuitFields.field_4000 : (prev?.field_4000 ?? cRow?.field_4000))) ?? null;
    const refTemp = (circuitFields['0x4040'] !== undefined ? circuitFields['0x4040'] : (circuitFields.field_4040 !== undefined ? circuitFields.field_4040 : (prev?.field_4040 ?? cRow?.field_4040))) ?? null;
    const demand = (circuitFields['0x4080'] !== undefined ? circuitFields['0x4080'] : (circuitFields.field_4080 !== undefined ? circuitFields.field_4080 : (prev?.field_4080 ?? cRow?.field_4080))) ?? null;
    const mode = (circuitFields['0x2090'] !== undefined ? circuitFields['0x2090'] : (circuitFields.field_2090 !== undefined ? circuitFields.field_2090 : (cRow?.field_2090 !== null && cRow?.field_2090 !== undefined ? cRow.field_2090 : prev?.field_2090))) ?? null;
    const dhwMaxFlow = (circuitFields['0x2040'] !== undefined ? circuitFields['0x2040'] : (circuitFields.field_2040 !== undefined ? circuitFields.field_2040 : (cRow?.field_2040 !== null && cRow?.field_2040 !== undefined ? cRow.field_2040 : prev?.field_2040))) ?? null;

    const chFlowTemp = (hvacFields['0x044c'] !== undefined ? hvacFields['0x044c'] : (hvacFields.field_044c !== undefined ? hvacFields.field_044c : (prev?.field_044c ?? hRow?.field_044c))) ?? null;
    const chReturnTemp = (hvacFields['0x044d'] !== undefined ? hvacFields['0x044d'] : (hvacFields.field_044d !== undefined ? hvacFields.field_044d : (prev?.field_044d ?? hRow?.field_044d))) ?? null;
    const setpoint = (hvacFields['0x0450'] !== undefined ? hvacFields['0x0450'] : (hvacFields.field_0450 !== undefined ? hvacFields.field_0450 : (prev?.field_0450 ?? hRow?.field_0450))) ?? null;
    const modulation = (hvacFields['0x0452'] !== undefined ? hvacFields['0x0452'] : (hvacFields.field_0452 !== undefined ? hvacFields.field_0452 : (prev?.field_0452 ?? hRow?.field_0452))) ?? null;
    const flameActive = (hvacFields['0x0457'] !== undefined ? hvacFields['0x0457'] : (hvacFields.field_0457 !== undefined ? hvacFields.field_0457 : (prev?.field_0457 ?? hRow?.field_0457))) ?? null;
    const waterPressure = (hvacFields['0x0460'] !== undefined ? hvacFields['0x0460'] : (hvacFields.field_0460 !== undefined ? hvacFields.field_0460 : (prev?.field_0460 ?? hRow?.field_0460))) ?? null;
    const exhaustTemp = (hvacFields['0x044e'] !== undefined ? hvacFields['0x044e'] : (hvacFields.field_044e !== undefined ? hvacFields.field_044e : (prev?.field_044e ?? hRow?.field_044e))) ?? null;
    const dhwTemp = (hvacFields['0x045a'] !== undefined ? hvacFields['0x045a'] : (hvacFields.field_045a !== undefined ? hvacFields.field_045a : (prev?.field_045a ?? hRow?.field_045a))) ?? null;
    const dhwFlowRate = (hvacFields['0x045e'] !== undefined ? hvacFields['0x045e'] : (hvacFields.field_045e !== undefined ? hvacFields.field_045e : (prev?.field_045e ?? hRow?.field_045e))) ?? null;
    const outsideTemp = (hvacFields['0x044f'] !== undefined ? hvacFields['0x044f'] : (hvacFields.field_044f !== undefined ? hvacFields.field_044f : (prev?.field_044f ?? hRow?.field_044f))) ?? null;
    const waterPressureBar = (hvacFields['0x0462'] !== undefined ? hvacFields['0x0462'] : (hvacFields.field_0462 !== undefined ? hvacFields.field_0462 : (prev?.field_0462 ?? hRow?.field_0462))) ?? null;

    const burnerStarts = (hvacFields['0x0463'] !== undefined ? hvacFields['0x0463'] : (hvacFields.field_0463 !== undefined ? hvacFields.field_0463 : (prev?.field_0463 ?? hRow?.field_0463))) ?? null;
    const dhwStarts = (hvacFields['0x0464'] !== undefined ? hvacFields['0x0464'] : (hvacFields.field_0464 !== undefined ? hvacFields.field_0464 : (prev?.field_0464 ?? hRow?.field_0464))) ?? null;
    const chStarts = (hvacFields['0x0465'] !== undefined ? hvacFields['0x0465'] : (hvacFields.field_0465 !== undefined ? hvacFields.field_0465 : (prev?.field_0465 ?? hRow?.field_0465))) ?? null;
    const burnerHours = (hvacFields['0x0466'] !== undefined ? hvacFields['0x0466'] : (hvacFields.field_0466 !== undefined ? hvacFields.field_0466 : (prev?.field_0466 ?? hRow?.field_0466))) ?? null;
    const chHours = (hvacFields['0x0467'] !== undefined ? hvacFields['0x0467'] : (hvacFields.field_0467 !== undefined ? hvacFields.field_0467 : (prev?.field_0467 ?? hRow?.field_0467))) ?? null;
    const dhwHours = (hvacFields['0x0468'] !== undefined ? hvacFields['0x0468'] : (hvacFields.field_0468 !== undefined ? hvacFields.field_0468 : (prev?.field_0468 ?? hRow?.field_0468))) ?? null;
    const flameCurrent = (hvacFields['0x0458'] !== undefined ? hvacFields['0x0458'] : (hvacFields.field_0458 !== undefined ? hvacFields.field_0458 : (prev?.field_0458 ?? hRow?.field_0458))) ?? null;
    const dhwTargetTemp = (hvacFields['0x045b'] !== undefined ? hvacFields['0x045b'] : (hvacFields.field_045b !== undefined ? hvacFields.field_045b : (prev?.field_045b ?? hRow?.field_045b))) ?? null;
    const dhwUpperBound = (hvacFields['0x0471'] !== undefined ? hvacFields['0x0471'] : (hvacFields.field_0471 !== undefined ? hvacFields.field_0471 : (prev?.field_0471 ?? hRow?.field_0471))) ?? null;
    const maxChFlow = (hvacFields['0x046f'] !== undefined ? hvacFields['0x046f'] : (hvacFields.field_046f !== undefined ? hvacFields.field_046f : (prev?.field_046f ?? hRow?.field_046f))) ?? null;
    const dhwTank = (hvacFields['0x046c'] !== undefined ? hvacFields['0x046c'] : (hvacFields.field_046c !== undefined ? hvacFields.field_046c : (prev?.field_046c ?? hRow?.field_046c))) ?? null;
    const dhwInstant = (hvacFields['0x046d'] !== undefined ? hvacFields['0x046d'] : (hvacFields.field_046d !== undefined ? hvacFields.field_046d : (prev?.field_046d ?? hRow?.field_046d))) ?? null;

    // Deduplication guard: ignore redundant insert if identical measurement within 15 seconds
    if (prev && prev.timestamp) {
        const prevMs = new Date(prev.timestamp).getTime();
        const nowMs = new Date(now).getTime();
        const numEq = (a, b) => (a === null || a === undefined) ? (b === null || b === undefined) : Number(a) === Number(b);
        if (Math.abs(nowMs - prevMs) <= 15000 &&
            numEq(targetTemp, prev.field_4000) &&
            numEq(refTemp, prev.field_4040) &&
            numEq(demand, prev.field_4080) &&
            numEq(mode, prev.field_2090) &&
            numEq(dhwMaxFlow, prev.field_2040) &&
            numEq(chFlowTemp, prev.field_044c) &&
            numEq(chReturnTemp, prev.field_044d) &&
            numEq(setpoint, prev.field_0450) &&
            numEq(modulation, prev.field_0452) &&
            Boolean(flameActive) === Boolean(prev.field_0457) &&
            numEq(waterPressure, prev.field_0460) &&
            numEq(exhaustTemp, prev.field_044e) &&
            numEq(dhwTemp, prev.field_045a) &&
            numEq(dhwFlowRate, prev.field_045e) &&
            numEq(outsideTemp, prev.field_044f) &&
            numEq(waterPressureBar, prev.field_0462) &&
            numEq(burnerStarts, prev.field_0463) &&
            numEq(chHours, prev.field_0467) &&
            numEq(dhwHours, prev.field_0468)) {
            return;
        }
    }

    await p.execute(
        `INSERT INTO circuit_measurements
         (home_id, circuit_number, timestamp,
          field_4000, field_4040, field_4080, field_2090, field_2040,
          field_044c, field_044d, field_0450, field_0452, field_0457, field_0460,
          field_044e, field_045a, field_045e, field_044f, field_0462,
          field_0463, field_0464, field_0465, field_0466, field_0467, field_0468,
          field_0458, field_045b, field_0471, field_046f, field_046c, field_046d)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            homeId, circuitNumber, now,
            targetTemp, refTemp, demand, mode, dhwMaxFlow,
            chFlowTemp, chReturnTemp, setpoint, modulation, flameActive, waterPressure,
            exhaustTemp, dhwTemp, dhwFlowRate, outsideTemp, waterPressureBar,
            burnerStarts, dhwStarts, chStarts, burnerHours, chHours, dhwHours,
            flameCurrent, dhwTargetTemp, dhwUpperBound, maxChFlow, dhwTank, dhwInstant
        ]
    );
    _log('debug', `circuit_measurements: home=${homeId} circuit=${circuitNumber} target=${targetTemp}°C ref=${refTemp}°C demand=${demand}% flow=${chFlowTemp}°C`);

    try {
        const boilerCycleTracker = require('../boiler-cycle-tracker');
        boilerCycleTracker.onMeasurement(homeId, circuitNumber, {
            timestamp: now,
            field_4080: demand,
            field_2090: mode,
            field_044c: chFlowTemp,
            field_044d: chReturnTemp,
            field_0452: modulation,
            field_0457: flameActive,
            field_045e: dhwFlowRate,
            field_0463: burnerStarts,
            field_0467: chHours,
            field_0468: dhwHours
        }).catch(() => {});
    } catch (_) {}
}

async function updateCircuitConfig(homeId, circuitNumber, fields) {
    const p = getPool();
    const val = fields['0x2040'] ?? fields.circuit_max_flow_temperature ?? fields.max_temp;
    const mode = fields['0x2090'] ?? fields.circuit_operating_mode ?? fields.field_2090;
    const etag = generateEtag();
    const [rows] = await p.execute('SELECT id, field_2040, field_2090 FROM heating_circuits WHERE home_id=? AND number=?', [homeId, circuitNumber]);

    const newFlow = val !== undefined ? val : (rows.length > 0 ? rows[0].field_2040 : null);
    const newMode = mode !== undefined ? (typeof mode === 'string' ? parseInt(mode, 10) : mode) : (rows.length > 0 && rows[0].field_2090 !== null ? rows[0].field_2090 : 1);

    if (rows.length > 0) {
        await p.execute(
            'UPDATE heating_circuits SET config_etag=?, config_etag_real=NULL, field_2040=?, field_2090=? WHERE home_id=? AND number=?',
            [etag, newFlow, newMode, homeId, circuitNumber]
        );
    } else {
        await p.execute(
            'INSERT INTO heating_circuits (home_id, number, config_etag, field_2040, field_2090) VALUES (?, ?, ?, ?, ?)',
            [homeId, circuitNumber, etag, newFlow, newMode]
        );
    }

    // Invalidate the circuit driver device's config ETag so its hourly poll receives 2.05 Content
    const [cDevRows] = await p.execute(
        'SELECT driver_serial_no FROM heating_circuits WHERE home_id=? AND number=? LIMIT 1',
        [homeId, circuitNumber]
    );
    if (cDevRows.length > 0 && cDevRows[0].driver_serial_no) {
        const devEtag = generateEtag();
        await p.execute(
            'UPDATE devices SET config_etag=?, config_etag_real=NULL WHERE serial_no=? AND home_id=?',
            [devEtag, cDevRows[0].driver_serial_no, homeId]
        );
    }

    try {
        await insertCircuitMeasurement(homeId, circuitNumber, { '0x2040': newFlow, '0x2090': newMode }, {});
    } catch (_) {}
}

async function upsertHeatingSystem(homeId, fields, fullConfigJson = null) {
    // Sanitize 65535 (0xFFFF) sentinel values
    fields = sanitizeHvacFields(fields);

    const p = getPool();
    const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

    const [hsRows] = await p.execute('SELECT id FROM heating_systems WHERE home_id=?', [homeId]);

    const mapping = {
        '0x044c': 'field_044c',
        '0x044d': 'field_044d',
        '0x044e': 'field_044e',
        '0x044f': 'field_044f',
        '0x0450': 'field_0450',
        '0x0458': 'field_0458',
        '0x0457': 'field_0457',
        '0x0452': 'field_0452',
        '0x045a': 'field_045a',
        '0x045e': 'field_045e',
        '0x0460': 'field_0460',
        '0x0462': 'field_0462',
        '0x015d': 'field_015d',
        '0x0471': 'field_0471',
        '0x046f': 'field_046f',
        '0x046c': 'field_046c',
        '0x046d': 'field_046d',
        '0x045b': 'field_045b',
        '0x0463': 'field_0463',
        '0x0466': 'field_0466',
        '0x0467': 'field_0467',
        '0x0468': 'field_0468',
        '0x0464': 'field_0464',
        '0x0465': 'field_0465',
        '0x0481': 'field_0481'
    };

    const etag = generateEtag();

    if (hsRows.length === 0) {
        const cols = ['home_id', 'hvac_updated_at', 'hvac_etag'];
        const vals = [homeId, now, etag];
        const placeholders = ['?', '?', '?'];

        for (const [tlv, col] of Object.entries(mapping)) {
            if (fields[tlv] !== undefined) {
                let val = fields[tlv];
                if (tlv === '0x0460' && val != null) {
                    if (Number(val) === 4294967295 || Number(val) === 65535) {
                        val = null;
                    } else {
                        val = Number(val);
                    }
                } else if (Number(val) >= 2000000000 && tlv !== '0x0460') {
                    val = null;
                }
                cols.push(col);
                vals.push(val);
                placeholders.push('?');
            }
        }
        assertAllowedColumns(cols, ALLOWED_HEATING_SYSTEM_COLS);
        await p.execute(`INSERT INTO heating_systems (${cols.join(',')}) VALUES (${placeholders.join(',')})`, vals);
    } else {
        const updates = ['hvac_updated_at=?', 'hvac_etag=?'];
        const params = [now, etag];
        for (const [tlv, col] of Object.entries(mapping)) {
            if (fields[tlv] !== undefined) {
                let val = fields[tlv];
                if (tlv === '0x0460' && val != null) {
                    if (Number(val) === 4294967295 || Number(val) === 65535) {
                        val = null;
                    } else {
                        val = Number(val);
                    }
                } else if (Number(val) >= 2000000000 && tlv !== '0x0460') {
                    val = null;
                }
                updates.push(`${col}=?`);
                params.push(val);
            }
        }
        params.push(homeId);
        assertAllowedColumns(updates, ALLOWED_HEATING_SYSTEM_COLS);
        await p.execute(`UPDATE heating_systems SET ${updates.join(', ')} WHERE home_id=?`, params);
    }
}

function sanitizeHvacFields(fields) {
    if (!fields) return fields;
    const sanitized = { ...fields };
    for (const [k, v] of Object.entries(sanitized)) {
        if (typeof v === 'number') {
            const isHvacKey = k.startsWith('0x04') || k.startsWith('ot_') || k.startsWith('hvac_') || k.startsWith('dhw_') || k.startsWith('field_04') || k.startsWith('field_015d');
            if (isHvacKey) {
                // Sanitize 16-bit and 32-bit sentinel values
                if (v === 65535 || v === 4294967295 || v === 4294901760 || v > 70000000) {
                    sanitized[k] = null;
                }
            }
        }
    }
    return sanitized;
}

module.exports = {
    getZoneState,
    getZoneStateFallback,
    getZonesForHome,
    insertZoneMeasurement,
    insertMergedZoneMeasurement,
    insertDeviceMeasurement,
    insertZoneState,
    insertZoneDemand,
    getZoneMeasurementsForTimeRange,
    getZoneType,
    updateZoneFallback,
    updateZoneConfig,
    mergeZoneMeasurement,
    getLatestZoneMeasurement,
    updateLastConfigJsonFromLive,
    hasValidConfigForResource,
    getZoneBindingsForDevice,
    purgeZone,
    getHeatingCircuit,
    upsertHeatingCircuit,
    insertCircuitMeasurement,
    updateCircuitConfig,
    upsertHeatingSystem,
    sanitizeHvacFields
};