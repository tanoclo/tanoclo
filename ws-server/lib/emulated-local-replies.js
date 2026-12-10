/**
 * @file lib/emulated-local-replies.js
 * @brief Keep CoAP for emulated devices on TaNoClo when the bridge socket is proxied.
 *
 * A proxied socket forwards uplink to the real Tado cloud and drops TaNoClo's
 * reply (except reboot). Emulated devices are not known to that cloud, so the
 * bridge would only ever see the cloud's error. These helpers recognise an
 * uplink that belongs to a row in emulated_devices and let the matching local
 * reply through.
 */

'use strict';

const pending = new Set();
const MAX_PENDING = 256;

function tokenHex(token) {
    if (!token) return '';
    if (Buffer.isBuffer(token)) return token.toString('hex');
    return String(token);
}

function keyFor(mid, token) {
    return `${mid}:${tokenHex(token)}`;
}

function remember(mid, token) {
    const key = keyFor(mid, token);
    pending.add(key);
    while (pending.size > MAX_PENDING) {
        const oldest = pending.values().next().value;
        pending.delete(oldest);
    }
}

function consume(mid, token) {
    const key = keyFor(mid, token);
    if (!pending.has(key)) return false;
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

/**
 * True when this uplink is from, or about, an emulated device.
 * PAIR_FOUND is sent by the bridge, so the device is identified by the
 * 16-byte IPv6 inside the payload. Later requests come from the device
 * itself (source address) or name it in the URI.
 */
function matchesEmulatedUplink({ uri, sourceIpv6, payload, devices }) {
    const path = uri || '';
    let src = '';
    try {
        src = expandIpv6(sourceIpv6);
    } catch (e) {
        src = '';
    }
    const body = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0);
    for (const dev of devices || []) {
        if (dev.serial_no && path.includes(dev.serial_no)) return true;
        let ip = '';
        try {
            ip = expandIpv6(dev.ipv6_address);
        } catch (e) {
            continue;
        }
        if (!ip) continue;
        if (src && src === ip) return true;
        if (body.includes(ipv6ToBytes(ip))) return true;
    }
    return false;
}

module.exports = {
    remember,
    consume,
    expandIpv6,
    matchesEmulatedUplink,
};
