/**
 * @file lib/bridge-fw-update.js
 * @brief Firmware update of an Internet Bridge running the tado-bridge-firmware.
 *
 * Port of tools/update/upload.py of the firmware repository
 * (https://github.com/aavdiere/tado-bridge-firmware). Checks that a file is an
 * application image of that firmware, then sends it to the bridge as CoAP
 * Block1 blocks of 1024 bytes (POST b/fw) over the bridge's WebSocket session
 * and waits for the bridge's answer to every block.
 *
 * Block 0 is the 64-byte slot header (magic TFW1, SHA-256, CRC-32) padded with
 * zeros; blocks 1.. are the image. The bridge answers 2.31 for each block in
 * flash and 2.04 for the last one (verified, boot state PENDING), then
 * restarts; its bootloader installs the image. Images are not signed: whoever
 * can reach this API can install firmware, so the route is admin-only.
 */

const crypto = require('crypto');
const { getLogger } = require('./logger');

const _log = getLogger('bridge-fw');

// Firmware repository: src/fwimg.h
const APP_BASE = 0x08010000;
const APP_MAX = 448 * 1024;
const RAM_BASE = 0x20000000;
const RAM_SIZE = 128 * 1024;
const DESC_OFFSET = 0x200;
const DESC_MAGIC = 0x31445442; // "BTD1" little endian
const DESC_VERSION = 1;
const DESC_LEN = 32;
const HEAD_LEN = DESC_OFFSET + DESC_LEN;
const HDR_MAGIC = 0x31574654; // "TFW1"
const HDR_VERSION = 1;
const HDR_LEN = 64;
const ID_LEN = 16;
// src/fwupd.h
const BLOCK = 1024;
const SZX = 6;

// CoAP (RFC 7252, RFC 7959)
const CON = 0;
const POST = 0x02;
const GET = 0x01;
const OPT_URI_PATH = 11;
const OPT_BLOCK1 = 27;
// Below tanoclo's own range (0x7000-0xFFFF, coap-transport getNextMid), so an
// ACK of ours never cancels one of its retries.
const MID_LO = 0x0100;
const MID_HI = 0x6fff;

class FwUpdateError extends Error {
    constructor(message, status = 400, code = 'invalid_image') {
        super(message);
        this.name = 'FwUpdateError';
        this.status = status;
        this.code = code;
    }
}

function crc32(buf) {
    let c;
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = (crc ^ buf[i]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * The bridge's own check (fwimg_app_check()), on the whole file. Throws a
 * FwUpdateError saying what is wrong, so a PDF or the bootloader is refused
 * with a reason. Returns {size, fwVersion}.
 */
function checkImage(img) {
    if (!Buffer.isBuffer(img)) throw new FwUpdateError('No file received');
    const n = img.length;
    if (n <= HEAD_LEN || n > APP_MAX || n % 4) {
        throw new FwUpdateError(`File size ${n} bytes: a firmware image is ${HEAD_LEN + 4} to ${APP_MAX} bytes and a multiple of 4`);
    }
    const magic = img.readUInt32LE(DESC_OFFSET);
    const version = img.readUInt16LE(DESC_OFFSET + 4);
    const dlen = img.readUInt16LE(DESC_OFFSET + 6);
    const end = img.readUInt32LE(DESC_OFFSET + 8);
    const fwVersion = img.readUInt32LE(DESC_OFFSET + 12);
    if (magic !== DESC_MAGIC || version !== DESC_VERSION || dlen !== DESC_LEN) {
        throw new FwUpdateError('Not a bridge firmware image: the descriptor at 0x200 is missing');
    }
    if (end !== APP_BASE + n) {
        throw new FwUpdateError(`The image's own length (end 0x${end.toString(16)}) does not match the file; it is cut short or has extra data`);
    }
    const sp = img.readUInt32LE(0);
    const pc = img.readUInt32LE(4);
    if (!(sp > RAM_BASE && sp <= RAM_BASE + RAM_SIZE) || sp % 4) {
        throw new FwUpdateError('Not a bridge firmware image: the initial stack pointer is not in RAM');
    }
    const entry = pc & ~1;
    if (!(pc & 1) || entry < APP_BASE + HEAD_LEN || entry >= end) {
        throw new FwUpdateError('Not a bridge firmware image: the reset vector is not in the image');
    }
    return { size: n, fwVersion };
}

function slotHeader(img, fwVersion) {
    const sha = crypto.createHash('sha256').update(img).digest();
    const raw = Buffer.alloc(HDR_LEN);
    raw.writeUInt32LE(HDR_MAGIC, 0);
    raw.writeUInt16LE(HDR_VERSION, 4);
    raw.writeUInt16LE(HDR_LEN, 6);
    raw.writeUInt32LE(img.length, 8);
    raw.writeUInt32LE(fwVersion, 12);
    raw.writeUInt32LE(APP_BASE, 16);
    sha.copy(raw, 20); // 20..51; 52..59 reserved zeros
    raw.writeUInt32LE(crc32(raw.subarray(0, 60)), 60);
    return { header: raw, sha };
}

/** Checks img and returns {blocks, id, sha256, size, fwVersion}. */
function prepare(img) {
    const { size, fwVersion } = checkImage(img);
    const { header, sha } = slotHeader(img, fwVersion);
    const blocks = [Buffer.concat([header, Buffer.alloc(BLOCK - HDR_LEN)])];
    for (let i = 0; i < img.length; i += BLOCK) blocks.push(img.subarray(i, i + BLOCK));
    return { blocks, id: sha.subarray(0, ID_LEN).toString('hex'), sha256: sha.toString('hex'), size, fwVersion };
}

// --- CoAP and the bridge frame ------------------------------------------------
function optNibble(v) {
    if (v < 13) return [v, Buffer.alloc(0)];
    if (v < 269) return [13, Buffer.from([v - 13])];
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v - 269);
    return [14, b];
}

function buildCoap(type, code, mid, token, options, payload) {
    const head = Buffer.alloc(4);
    head[0] = 0x40 | (type << 4) | token.length;
    head[1] = code;
    head.writeUInt16BE(mid, 2);
    const parts = [head, token];
    let last = 0;
    for (const [num, val] of options) { // ascending
        const [d, de] = optNibble(num - last);
        const [l, le] = optNibble(val.length);
        parts.push(Buffer.from([(d << 4) | l]), de, le, val);
        last = num;
    }
    if (payload && payload.length) parts.push(Buffer.from([0xff]), payload);
    return Buffer.concat(parts);
}

function block1Value(num, more) {
    const v = (num << 4) | (more ? 8 : 0) | SZX;
    if (v === 0) return Buffer.alloc(0);
    const n = v < 0x100 ? 1 : v < 0x10000 ? 2 : 3;
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++) b[n - 1 - i] = (v >>> (8 * i)) & 0xff;
    return b;
}

function ipv6Bytes(addr) {
    let a = String(addr).replace(/^\[|\]$/g, '').split('%')[0];
    const dbl = a.indexOf('::');
    let head = dbl < 0 ? a : a.slice(0, dbl);
    let tail = dbl < 0 ? '' : a.slice(dbl + 2);
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    if (dbl < 0 ? h.length !== 8 : h.length + t.length > 7) throw new Error(`bad IPv6 address ${addr}`);
    const groups = [...h, ...Array(dbl < 0 ? 0 : 8 - h.length - t.length).fill('0'), ...t];
    const out = Buffer.alloc(16);
    groups.forEach((g, i) => {
        if (!/^[0-9a-fA-F]{1,4}$/.test(g)) throw new Error(`bad IPv6 address ${addr}`);
        out.writeUInt16BE(parseInt(g, 16), i * 2);
    });
    return out;
}

/** The 28-byte bridge frame (lib/ws-bridge.js), server to bridge, addressed to the bridge itself. */
function bridgeFrame(ipv6, coapBytes) {
    const head = Buffer.alloc(28);
    head.writeUInt16BE(0x0002, 0);
    head[2] = 16;
    ipv6Bytes(ipv6).copy(head, 3);
    head.writeUInt16BE(0, 19);
    head[21] = 0;
    head.writeUInt16BE(5683, 22);
    head.writeUInt16BE(0, 24);
    head.writeUInt16BE(coapBytes.length, 26);
    return Buffer.concat([head, coapBytes]);
}

function fwOptions(num, more) {
    const o = [[OPT_URI_PATH, Buffer.from('b')], [OPT_URI_PATH, Buffer.from('fw')]];
    if (num !== undefined) o.push([OPT_BLOCK1, block1Value(num, more)]);
    return o;
}

// --- The update job --------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const _jobs = new Map(); // serial -> job

function getJob(serial) {
    return _jobs.get(serial) || null;
}

function snapshot(job) {
    return {
        serial: job.serial,
        state: job.state, // running | restarting | done | failed
        phase: job.phase,
        block: job.block,
        blocks: job.blocks,
        imageId: job.id,
        fwVersion: job.fwVersion,
        size: job.size,
        message: job.message,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || null,
    };
}

/**
 * Starts the update of a connected bridge. deps:
 *   getClient(serial) -> {ipv6, connectedAt} | null    (the bridge's live session)
 *   sendAndWait(serial, frameBuf, timeoutMs) -> Promise<{code: 'c.dd', payload: Buffer}>
 * Throws FwUpdateError at once for a bad image, an unknown bridge or a running
 * update; otherwise returns the job snapshot and goes on in the background.
 */
function startUpdate(serial, img, deps, opts = {}) {
    const prep = prepare(img);
    const client = deps.getClient(serial);
    if (!client) throw new FwUpdateError(`Bridge ${serial} is not connected`, 409, 'bridge_offline');
    const old = _jobs.get(serial);
    if (old && (old.state === 'running' || old.state === 'restarting')) {
        throw new FwUpdateError(`An update of ${serial} is already running`, 409, 'busy');
    }
    const job = {
        serial, state: 'running', phase: 'sending', block: 0, blocks: prep.blocks.length,
        id: prep.id, fwVersion: prep.fwVersion, size: prep.size, message: 'Sending',
        startedAt: Date.now(),
    };
    _jobs.set(serial, job);
    _log('info', `[fw-update] ${serial}: image ${prep.id} (${prep.size} bytes, ${prep.blocks.length} blocks) started`);
    run(job, prep, client, deps, opts).catch((err) => {
        job.state = 'failed';
        job.message = err.message;
        job.finishedAt = Date.now();
        _log('warn', `[fw-update] ${serial}: failed: ${err.message}`);
    });
    return snapshot(job);
}

async function run(job, prep, client, deps, opts) {
    const serial = job.serial;
    const restartWaitMs = opts.restartWaitMs ?? 180000;
    const pollMs = opts.pollMs ?? 3000;
    let mid = MID_LO + crypto.randomInt(MID_HI - MID_LO);
    let link = client;

    async function request(code, options, payload, timeoutMs, tries = 5) {
        mid = mid >= MID_HI ? MID_LO : mid + 1;
        const buf = bridgeFrame(link.ipv6, buildCoap(CON, code, mid, crypto.randomBytes(4), options, payload));
        for (let attempt = 0; attempt < tries; attempt++) {
            try {
                return await deps.sendAndWait(serial, buf, timeoutMs);
            } catch (err) {
                if (!/Timeout/i.test(err.message)) throw err;
                _log('debug', `[fw-update] ${serial}: mid ${mid} no answer, sending again (${attempt + 1})`);
            }
        }
        throw new Error(`no answer from the bridge after ${tries} tries`);
    }

    for (let n = 0; n < prep.blocks.length; n++) {
        const last = n === prep.blocks.length - 1;
        // Block 0 may first save the running image (about 100 s at the datasheet
        // maxima); the last one hashes both slots.
        const timeout = n === 0 || last ? 180000 : 35000;
        let r;
        for (;;) {
            r = await request(POST, fwOptions(n, !last), prep.blocks[n], timeout);
            if (r.code !== '5.03') break;
            await sleep(opts.busyMs ?? 1000); // the bridge is still writing the block before
        }
        const want = last ? '2.04' : '2.31';
        if (r.code !== want) {
            throw new Error(`Block ${n}: the bridge answered ${r.code} ${(r.payload || Buffer.alloc(0)).toString().trim()}`);
        }
        job.block = n + 1;
    }

    job.state = 'restarting';
    job.phase = 'restarting';
    job.message = 'Image verified by the bridge; it restarts and installs it';
    const t0 = Date.now();
    let seenGone = false;
    for (;;) {
        if (Date.now() - t0 > restartWaitMs) throw new Error('The bridge did not reconnect within 3 minutes');
        await sleep(pollMs);
        const c = deps.getClient(serial);
        if (!c) { seenGone = true; continue; }
        if (seenGone || c.connectedAt !== client.connectedAt) { link = c; break; }
    }

    job.phase = 'confirming';
    job.message = 'Reconnected; waiting for the bridge to confirm the new image';
    // Under test: confirmed after 60 s healthy, or rolled back after 3 restarts
    // without a confirmation.
    const watchMs = opts.watchMs ?? 2400000;
    const t1 = Date.now();
    while (Date.now() - t1 < watchMs) {
        await sleep(opts.watchPollMs ?? 10000);
        let st;
        try {
            const c = deps.getClient(serial);
            if (!c) continue;
            link = c;
            const r = await request(GET, fwOptions(), Buffer.alloc(0), 10000, 2);
            st = r.payload.toString();
        } catch (err) {
            continue;
        }
        job.message = st;
        if (st.startsWith(`run ${prep.id}`) && / boot confirmed /.test(st)) {
            job.state = 'done';
            job.phase = 'done';
            job.message = 'The new image runs and is confirmed';
            job.finishedAt = Date.now();
            _log('info', `[fw-update] ${serial}: confirmed ${prep.id}`);
            return;
        }
        if (/ boot (rolled_back|rejected|no_rollback) /.test(st)) {
            throw new Error(`Not installed: ${st}`);
        }
    }
    throw new Error('The bridge did not confirm the new image in time; it may still be under test');
}

function _reset() {
    _jobs.clear();
}

module.exports = {
    FwUpdateError, checkImage, prepare, startUpdate, getJob, snapshot,
    // exported for tests
    buildCoap, bridgeFrame, block1Value, ipv6Bytes, crc32, fwOptions, _reset,
    BLOCK, APP_BASE, APP_MAX, DESC_OFFSET,
};
