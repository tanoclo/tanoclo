/**
 * @file lib/handlers.js
 * @brief Gateway handler router for parsing incoming CoAP frames.
 */

'use strict';
/**
 * handlers.js — CoAP message handlers extracted from server.js (I15).
 *
 * Delegates processing to submodules:
 *  - path-classifier.js (path classification)
 *  - coap-helpers.js (CoAP helpers)
 *  - device-handlers.js (device config, locks, firmware)
 *  - telemetry-handlers.js (sensor data, HVAC config)
 *  - zone-handlers.js (zone state, overlays, schedules)
 *
 * Dependencies are injected via init() to avoid circular requires.
 */

const crypto = require('crypto');
const { getLogger } = require('./logger');
const log = getLogger();

const pathClassifier = require('./handlers/path-classifier');
const coapHelpers = require('./handlers/coap-helpers');
const deviceHandlers = require('./handlers/device-handlers');
const telemetryHandlers = require('./handlers/telemetry-handlers');
const zoneHandlers = require('./handlers/zone-handlers');
const { JoinerRegistry, registerJoiner, serialFromPath } = require('./joiner-registry');

// Joiners reported by bridges with POST found, until their first message with a serial (joiner-registry.js).
const joiners = new JoinerRegistry();

// Injected dependencies (set by init())
let db, coap, tlv, wsBridge, battery, messageCache, configCapture, config, metrics, ZS_SCHEMA, mqttPublisher, workerPool;
// Injected shared state
let clients, proxyConnections, ipv6ToDevice, deviceSessions, downlinkBlockSessions, wsToBridgeId;
// Injected functions
let extractShortSerial, nextMid, onClientConnect, onStateChange;

/**
 * Initialize handler module with dependencies from server.js.
 * Must be called once at startup before any handler is invoked.
 */
function init(containerOrDeps) {
    let deps;
    if (containerOrDeps && typeof containerOrDeps.resolve === 'function') {
        const c = containerOrDeps;
        deps = {
            db: c.resolve('db'),
            coap: c.resolve('coap'),
            tlv: c.resolve('tlv'),
            wsBridge: c.resolve('wsBridge'),
            battery: c.resolve('battery'),
            messageCache: c.resolve('messageCache'),
            configCapture: c.resolve('configCapture'),
            config: c.resolve('config'),
            metrics: c.resolve('metrics'),
            ZS_SCHEMA: c.resolve('ZS_SCHEMA'),
            mqttPublisher: c.resolve('mqttPublisher'),
            workerPool: c.resolve('workerPool'),
            clients: c.resolve('clients'),
            proxyConnections: c.resolve('proxyConnections'),
            ipv6ToDevice: c.resolve('ipv6ToDevice'),
            deviceSessions: c.resolve('deviceSessions'),
            downlinkBlockSessions: c.resolve('downlinkBlockSessions'),
            wsToBridgeId: c.resolve('wsToBridgeId'),
            extractShortSerial: c.resolve('extractShortSerial'),
            nextMid: c.resolve('nextMid'),
            onClientConnect: c.resolve('onClientConnect'),
            onStateChange: c.resolve('onStateChange')
        };
    } else {
        deps = containerOrDeps || {};
    }

    db = deps.db;
    coap = deps.coap;
    tlv = deps.tlv;
    wsBridge = deps.wsBridge;
    battery = deps.battery;
    messageCache = deps.messageCache;
    configCapture = deps.configCapture;
    config = deps.config;
    metrics = deps.metrics;
    ZS_SCHEMA = deps.ZS_SCHEMA;
    mqttPublisher = deps.mqttPublisher;
    workerPool = deps.workerPool;

    clients = deps.clients;
    proxyConnections = deps.proxyConnections;
    ipv6ToDevice = deps.ipv6ToDevice;
    deviceSessions = deps.deviceSessions;
    downlinkBlockSessions = deps.downlinkBlockSessions;
    wsToBridgeId = deps.wsToBridgeId;

    extractShortSerial = deps.extractShortSerial;
    nextMid = deps.nextMid;
    onClientConnect = deps.onClientConnect;
    onStateChange = deps.onStateChange;

    // Initialize submodules
    pathClassifier.init(deps);
    coapHelpers.init(deps);
    deviceHandlers.init(deps);
    telemetryHandlers.init(deps);
    zoneHandlers.init(deps);
}

const classifyPath = pathClassifier.classifyPath;
const populateIpv6Map = pathClassifier.populateIpv6Map;

/**
 * A message whose serial has no devices row: register the device if the
 * bridge it came through reported it as a joiner (POST found,
 * joiner-registry.js). Returns the new row, re-read from the database, or
 * null (handled as before).
 */
async function registerReportedJoiner(ws, serial, ipv6, what) {
    if (!serial) return null;
    const bridgeId = wsToBridgeId ? wsToBridgeId.get(ws) : null;
    let r;
    try {
        r = await registerJoiner(db.getPool(), joiners, { serial, ipv6, bridgeId });
    } catch (e) {
        log('error', `PAIR_FOUND: registering ${serial} failed: ${e.message}`);
        return null;
    }
    if (!r.registered) {
        if (r.reason !== 'no_report') {
            log('warn', `PAIR_FOUND: ${what} from ${serial} at ${ipv6} not registered: ${r.reason}`);
        }
        return null;
    }
    log('info', `PAIR_FOUND: registered ${serial} (${r.deviceType}, home ${r.homeId}, no zone) at ${ipv6} from ${what}, reported by bridge ${bridgeId}`);
    try {
        return await db.getDeviceByFullSerial(serial);
    } catch (e) {
        log('error', `PAIR_FOUND: re-reading ${serial} failed: ${e.message}`);
        return null;
    }
}

/**
 * Any uplink request other than auth/key and auth/token (those register
 * from their TLV 0x0260 in their handlers): a device that was in this
 * network before re-pairs and goes straight to telemetry, without an auth
 * request. If the bridge reported a joiner at ipv6 and the request path
 * carries a full serial (`d/<serial>`) without a devices row, register it.
 * Returns the registered device's serial (the caller then handles the
 * message as for a known device), or null.
 *
 * Ordinary traffic costs one in-memory lookup: without a live report for
 * the address nothing else is done.
 */
async function registerJoinerAtUplink(ws, uriPath, ipv6) {
    if (!ipv6 || !joiners.get(ipv6)) return null;
    const serial = serialFromPath(uriPath);
    if (!serial) return null; /* no full serial in this message: leave the report for a later one */
    try {
        if (await db.getDeviceByFullSerial(serial)) return null; /* never overwrite a row */
    } catch (e) {
        log('error', `PAIR_FOUND: looking up ${serial} failed: ${e.message}`);
        return null;
    }
    const row = await registerReportedJoiner(ws, serial, ipv6, `/${uriPath}`);
    return row ? row.serial_no : null;
}

async function handleTimeSync(ws, frame, coapMsg, decoded, peerInfo) {
    const nowSec = Math.floor(Date.now() / 1000);
    const timePayload = coap.encodeTimeProtobuf(nowSec);

    const ackBytes = coap.buildAckWithPayload(coapMsg, coap.CODE_CONTENT, timePayload);
    coapHelpers.sendWrappedCoAP(ws, ackBytes, peerInfo, wsBridge.DIR_SERVER_TO_CLIENT);
    log('debug', `TIME_SYNC: Sent ${nowSec}`);
}

async function handleAuthKey(ws, frame, coapMsg, decoded, peerInfo, rawData) {
    let deviceId = null;
    if (decoded && decoded.fields) {
        deviceId = decoded.fields['0x0260'] || null;
    }
    if (!deviceId) {
        deviceId = ipv6ToDevice.get(peerInfo.ipv6);
    }

    log('debug', `AUTH_KEY: device=${deviceId} ipv6=${peerInfo.ipv6}`);

    let dbDev = deviceId ? await db.getDeviceByFullSerial(deviceId) : null;
    if (!dbDev) {
        dbDev = await registerReportedJoiner(ws, decoded && decoded.fields ? decoded.fields['0x0260'] : null, peerInfo.ipv6, 'auth/key');
    }
    if (!dbDev) {
        log('warn', `AUTH_KEY REJECTED: Device ${deviceId || 'unknown'} is not a known device in standalone mode.`);
        return;
    }

    // Generate a cryptographically secure random 16-byte ephemeral challenge key for the session
    const serverKey = crypto.randomBytes(16);

    let keyPayload = serverKey;
    if (dbDev.factory_key && dbDev.factory_key.length === 32) {
        try {
            const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(dbDev.factory_key, 'hex'), null);
            cipher.setAutoPadding(false);
            keyPayload = Buffer.concat([cipher.update(serverKey), cipher.final()]);
        } catch (e) {
            log('warn', `Failed to encrypt server challenge key with factory_key: ${e.message}`);
        }
    }

    const responsePayload = tlv.encode([
        { fid: 0x0260, value: Buffer.from(deviceId || 'IB0000000000', 'utf8') },
        { fid: 0x0261, value: keyPayload },
    ]);

    const ackBytes = coap.buildAckWithPayload(coapMsg, coap.CODE_CONTENT, responsePayload);
    coapHelpers.sendWrappedCoAP(ws, ackBytes, peerInfo, wsBridge.DIR_SERVER_TO_CLIENT);
}

async function handlePairFound(ws, frame, coapMsg, decoded, peerInfo, rawData) {
    // Disabled pairing socket drop/block
    /*
    const { isBridgeBlocked } = require('./device-manager');
    const bridgeId = wsToBridgeId ? wsToBridgeId.get(ws) : null;
    if (isBridgeBlocked(bridgeId)) {
        log('info', `[PAIRING_BLOCK] Dropping PAIR_FOUND & terminating socket for isolated Bridge (${bridgeId || 'unknown'})`);
        try { ws.close(); } catch(e) {}
        try { ws.end(); } catch(e) {}
        return;
    }
    */

    log('info', `PAIR_FOUND received from Bridge: ipv6=${peerInfo.ipv6} payloadHex=${coapMsg.payload ? coapMsg.payload.toString('hex') : 'empty'}`);

    let targetIpv6 = null;
    let targetDevice = null;
    let factoryKey = null;

    if (coapMsg.payload && coapMsg.payload.length >= 18) {
        for (let i = 0; i + 17 < coapMsg.payload.length; i++) {
            if (coapMsg.payload[i] === 0x05 && coapMsg.payload[i + 1] === 0x10) {
                const ipBuf = coapMsg.payload.subarray(i + 2, i + 18);
                targetIpv6 = wsBridge.ipv6FromBytes(ipBuf);
                break;
            }
        }
    }

    log('info', `PAIR_FOUND: Discovered device target IPv6 = ${targetIpv6}`);

    // Before any await: the joiner's own auth/token may follow right behind.
    const reportingBridge = wsToBridgeId ? wsToBridgeId.get(ws) : null;
    if (targetIpv6 && reportingBridge && joiners.note(targetIpv6, reportingBridge)) {
        log('info', `PAIR_FOUND: joiner at ${targetIpv6} noted for bridge ${reportingBridge}: registered at its first message with a serial if it has no device row`);
    }

    if (targetIpv6) {
        const pool = db.getPool();
        const [rows] = await pool.execute('SELECT serial_no, factory_key FROM devices WHERE ipv6_address = ? LIMIT 1', [targetIpv6]);
        if (rows && rows.length > 0) {
            targetDevice = rows[0];
        }
    }

    let responsePayload = null;
    if (targetDevice && targetDevice.factory_key) {
        log('info', `PAIR_FOUND: Supplying factory key for device ${targetDevice.serial_no} to Bridge`);
        responsePayload = Buffer.concat([
            Buffer.from([0x06, 0x10]),
            Buffer.from(targetDevice.factory_key, 'hex')
        ]);
    } else {
        log('info', `PAIR_FOUND: Device at ${targetIpv6 || 'unknown'} has no custom factory key; Bridge using default pairing key.`);
    }

    const ackBytes = responsePayload
        ? coap.buildAckWithPayload(coapMsg, coap.CODE_CONTENT, responsePayload)
        : coap.buildAck(coapMsg, coap.CODE_VALID);
    coapHelpers.sendWrappedCoAP(ws, ackBytes, peerInfo, wsBridge.DIR_SERVER_TO_CLIENT);
}

async function handleAuthToken(ws, frame, coapMsg, decoded, peerInfo, rawData) {
    let deviceId = null;
    let homeId = null;

    if (decoded && decoded.fields) {
        deviceId = decoded.fields['0x0260'] || null;
    }

    if (!deviceId) {
        deviceId = ipv6ToDevice.get(peerInfo.ipv6);
    }

    log('debug', `AUTH: device=${deviceId} ipv6=${peerInfo.ipv6}`);

    let dbDev = deviceId ? await db.getDeviceByFullSerial(deviceId) : null;
    if (!dbDev) {
        dbDev = await registerReportedJoiner(ws, decoded && decoded.fields ? decoded.fields['0x0260'] : null, peerInfo.ipv6, 'auth/token');
    }
    if (!dbDev) {
        log('warn', `AUTH REJECTED: Device ${deviceId || 'unknown'} is not a known device in standalone mode.`);
        return;
    }

    const sessionToken = crypto.randomBytes(8);
    const validityMinutes = 1440;

    if (deviceId) {
        const shortSerial2 = extractShortSerial(deviceId);
        if (shortSerial2) {
            homeId = await db.getHomeForDevice(shortSerial2);
        }

        const isDeviceAllowed = await db.checkWhitelist('device', deviceId);
        const isHomeAllowed = homeId ? await db.checkWhitelist('home', homeId.toString()) : false;

        if (!isDeviceAllowed && !isHomeAllowed) {
            log('warn', `AUTH REJECTED: Device ${deviceId} (Home ${homeId}) not in whitelist.`);
            const rejectBytes = coap.buildAckWithPayload(coapMsg, 0x81, Buffer.alloc(0));
            coapHelpers.sendWrappedCoAP(ws, rejectBytes, peerInfo, wsBridge.DIR_SERVER_TO_CLIENT);
            return;
        }
    }

    const responsePayload = tlv.encode([
        { fid: 0x025E, value: sessionToken },
        { fid: 0x025F, value: tlv.encodeValue(validityMinutes, 'u16be') },
    ]);

    if (deviceId) {
        const { isBridgeBlocked } = require('./device-manager');
        if (isBridgeBlocked(deviceId)) {
            log('info', `[PAIRING_BLOCK] Rejecting handleAuthToken & closing socket for isolated Bridge ${deviceId}`);
            try { ws.close(); } catch (e) { }
            try { ws.end(); } catch (e) { }
            return;
        }

        deviceSessions.set(deviceId, sessionToken);
        ipv6ToDevice.set(peerInfo.ipv6, deviceId);

        // Only update IPv6 in database if currently empty/unset
        if (peerInfo.ipv6 && (!dbDev.ipv6_address || dbDev.ipv6_address.trim() === '') && typeof db.updateDeviceIPv6 === 'function') {
            db.updateDeviceIPv6(deviceId, peerInfo.ipv6).catch(err => {
                log('error', `Failed to persist initial IPv6 for ${deviceId}: ${err.message}`);
            });
        }

        db.updateDeviceSessionToken(deviceId, sessionToken).catch(err => {
            log('error', `Failed to persist session token for ${deviceId}: ${err.message}`);
        });

        const existing = clients.get(deviceId);
        if (existing && existing.ws !== ws) {
            log('warn', `Reconnection for ${deviceId}: Cleaning up stale session.`);
            wsToBridgeId.delete(existing.ws);
            try { existing.ws.end(); } catch (e) { log('debug', `Stale socket end error: ${e.message}`); }
        }

        clients.set(deviceId, {
            ws,
            ipv6: peerInfo.ipv6,
            fieldA: peerInfo.fieldA,
            fieldB: peerInfo.fieldB,
            udpPort: peerInfo.udpPort,
            fieldC: peerInfo.fieldC,
            session2048: sessionToken,
            homeId: homeId,
            connectedAt: new Date().toISOString(),
            lastMessageAt: new Date().toISOString(),
            lastDbUpdate: Date.now()
        });
        wsToBridgeId.set(ws, deviceId);

        if (typeof onClientConnect === 'function') {
            onClientConnect(deviceId, clients.get(deviceId));
        }
    }

    const ackBytes = coap.buildAckWithPayload(coapMsg, coap.CODE_CONTENT, responsePayload);
    coapHelpers.sendWrappedCoAP(ws, ackBytes, peerInfo, wsBridge.DIR_SERVER_TO_CLIENT);

    if (deviceId) {
        const shortSerial = extractShortSerial(deviceId);

        if (shortSerial) {
            await db.updateDeviceConnectionState(shortSerial, true);
            if (mqttPublisher) {
                mqttPublisher.publishDeviceAvailability(shortSerial, true).catch(e => log('debug', `[MQTT] Availability publish failed for ${shortSerial}: ${e.message}`));
            }
            if (decoded && decoded.fields && decoded.fields['0x0007']) {
                db.updateDeviceClientNonce(shortSerial, decoded.fields['0x0007']).catch(err => {
                    log('error', `Failed to persist client nonce for ${shortSerial}: ${err.message}`);
                });
            }
        }

        const client = clients.get(deviceId);
        if (client) client.homeId = homeId;

        log('debug', `AUTH OK: ${deviceId} registered, homeId=${homeId}`);
    }
}

module.exports = {
    init,
    classifyPath,
    handleTimeSync,
    handleAuthKey,
    handleAuthToken,
    handlePairFound,
    registerJoinerAtUplink,
    handleDeviceInfo: deviceHandlers.handleDeviceInfo,
    handleZoneExtui: zoneHandlers.handleZoneExtui,
    handleSensorData: telemetryHandlers.handleSensorData,
    handleDeviceActuator: deviceHandlers.handleDeviceActuator,
    handleDeviceConfig: deviceHandlers.handleDeviceConfig,
    handleDeviceMount: deviceHandlers.handleDeviceMount,
    handleHvacConfig: telemetryHandlers.handleHvacConfig,
    handleDeviceLock: deviceHandlers.handleDeviceLock,
    handleDeviceError: deviceHandlers.handleDeviceError,
    handleDeviceSelftest: deviceHandlers.handleDeviceSelftest,
    handleDeviceRfKey: deviceHandlers.handleDeviceRfKey,
    handleHvac: telemetryHandlers.handleHvac,
    handleHvacGet: telemetryHandlers.handleHvacGet,
    handleDeviceFirmware: deviceHandlers.handleDeviceFirmware,
    handleDeviceNeighbors: deviceHandlers.handleDeviceNeighbors,
    handleZoneActuator: zoneHandlers.handleZoneActuator,
    handleZoneFallback: zoneHandlers.handleZoneFallback,
    handleDeviceFallback: deviceHandlers.handleDeviceFallback,
    handleZoneOpenWindow: zoneHandlers.handleZoneOpenWindow,
    handleZoneConfig: zoneHandlers.handleZoneConfig,
    handleCircuitActuator: zoneHandlers.handleCircuitActuator,
    handleCircuitConfig: zoneHandlers.handleCircuitConfig,
    handleZoneState: zoneHandlers.handleZoneState,
    handleZoneParams: zoneHandlers.handleZoneParams,
    sendCoAPAck: coapHelpers.sendCoAPAck,
    sendCoAPWithBlock2: coapHelpers.sendCoAPWithBlock2,
    sendWrappedCoAP: coapHelpers.sendWrappedCoAP,
};