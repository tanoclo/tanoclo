/**
 * @file lib/emulated-local-replies.js
 * @brief Keep CoAP for emulated devices on TaNoClo when the bridge socket is proxied.
 *
 * A proxied socket forwards uplink to the real Tado cloud and drops TaNoClo's
 * reply (except reboot). Emulated devices are not known to that cloud, so the
 * bridge would only ever see the cloud's error. These helpers recognise an
 * uplink that belongs to a row in emulated_devices and let the matching local
 * reply through.
 *
 * Limitation: only that matching reply is let through. A request TaNoClo
 * itself starts on a proxied socket (a command or a config push) is still
 * dropped in sendWrappedCoAP. A follow-up response with a new message id,
 * such as an empty ACK and then a separate payload, is dropped too. That is
 * enough for a sensor-only RU, which only answers the bridge.
 */

'use strict';

const pending = new Map();
const MAX_PENDING = 256;
const PENDING_TTL_MS = 30 * 1000;
const DEVICE_TTL_MS = 30 * 1000;
const socketIds = new WeakMap();
let nextSocketId = 1;
let cachedDevices = null;
let cachedAt = 0;

function tokenHex(token) {
    if (!token) return '';
    if (Buffer.isBuffer(token)) return token.toString('hex');
    return String(token);
}

function socketKey(ws) {
    if (!ws || typeof ws !== 'object') return '0';
    let id = socketIds.get(ws);
    if (!id) {
        id = String(nextSocketId++);
        socketIds.set(ws, id);
    }
    return id;
}

function keyFor(ws, ipv6, mid, token) {
    return `${socketKey(ws)}|${ipv6 || ''}|${mid}|${tokenHex(token)}`;
}

function prune(now) {
    for (const [key, expires] of pending) {
        if (expires <= now) pending.delete(key);
    }
}

function remember(ws, ipv6, mid, token, now = Date.now()) {
    prune(now);
    const key = keyFor(ws, ipv6, mid, token);
    pending.delete(key);
    pending.set(key, now + PENDING_TTL_MS);
    while (pending.size > MAX_PENDING) {
        const oldest = pending.keys().next().value;
        pending.delete(oldest);
    }
}

function consume(ws, ipv6, mid, token, now = Date.now()) {
    prune(now);
    const key = keyFor(ws, ipv6, mid, token);
    const expires = pending.get(key);
    if (!expires || expires <= now) {
        pending.delete(key);
        return false;
    }
    pending.delete(key);
    return true;
}

/**
 * Expand a compressed or already-expanded IPv6 address to eight groups.
 * Returns '' when the address cannot be expanded.
 */
function expandIpv6(addr) {
    try {
        if (!addr || typeof addr !== 'string') return '';
        const lower = addr.trim().toLowerCase();
        if (!lower || lower.includes('%')) return '';
        const double = lower.split('::');
        if (double.length > 2) return '';
        const head = double[0] ? double[0].split(':') : [];
        if (double.length === 1) {
            if (head.length !== 8) return '';
            return head.map(padGroup).join(':');
        }
        const tail = double[1] ? double[1].split(':') : [];
        const missing = 8 - head.length - tail.length;
        if (missing < 1) return '';
        return head.concat(Array(missing).fill('0'), tail).map(padGroup).join(':');
    } catch (e) {
        return '';
    }
}

function padGroup(part) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) {
        throw new Error('bad ipv6 group');
    }
    return part.padStart(4, '0');
}

function ipv6ToBytes(expanded) {
    const parts = expanded.split(':');
    const buf = Buffer.alloc(16);
    parts.forEach((part, i) => buf.writeUInt16BE(parseInt(part, 16), i * 2));
    return buf;
}

function isPairFoundPath(uri) {
    return String(uri || '').split('/').filter(Boolean)
        .some(part => part === 'found' || part === 'PAIR_FOUND');
}

/**
 * True when this uplink is from, or about, an emulated device.
 * PAIR_FOUND is sent by the bridge, so the device is identified by the
 * 16-byte IPv6 that follows the 0x05 0x10 tag. Later requests come from the
 * device itself (source address) or name it in the URI. Other payloads that
 * merely list child addresses, such as neighbour reports, stay proxied.
 */
function matchesEmulatedUplink({ uri, sourceIpv6, payload, devices }) {
    const path = uri || '';
    const src = expandIpv6(sourceIpv6);
    const body = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0);
    const pairFound = isPairFoundPath(path);
    for (const dev of devices || []) {
        if (dev.serial_no && path.includes(dev.serial_no)) return true;
        const ip = expandIpv6(dev.ipv6_address);
        if (!ip) continue;
        if (src && src === ip) return true;
        if (pairFound && body.includes(Buffer.concat([Buffer.from([0x05, 0x10]), ipv6ToBytes(ip)]))) return true;
    }
    return false;
}

// The REST API runs in a forked child process with its own copy of this
// module, while the message router uses the parent's. A create or delete in
// the API therefore also tells the parent to drop its cached list.
function invalidateEmulatedDevices({ notifyParent = true } = {}) {
    cachedDevices = null;
    cachedAt = 0;
    if (notifyParent && process.env.IS_CHILD_PROCESS === 'true' && typeof process.send === 'function') {
        try {
            process.send({ type: 'INVALIDATE_EMULATED_DEVICES' });
        } catch (_) { /* parent gone; its cache expires on its own */ }
    }
}

async function loadEmulatedDevices(db, log, now = Date.now()) {
    if (cachedDevices && now - cachedAt < DEVICE_TTL_MS) return cachedDevices;
    try {
        const [rows] = await db.getPool().execute(
            'SELECT serial_no, ipv6_address FROM emulated_devices'
        );
        cachedDevices = rows || [];
        cachedAt = now;
        return cachedDevices;
    } catch (e) {
        if (typeof log === 'function') log('debug', `Emulated device lookup failed: ${e.message}`);
        return [];
    }
}

module.exports = {
    remember,
    consume,
    expandIpv6,
    matchesEmulatedUplink,
    loadEmulatedDevices,
    invalidateEmulatedDevices,
    PENDING_TTL_MS,
    DEVICE_TTL_MS,
};
