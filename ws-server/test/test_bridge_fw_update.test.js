/**
 * @file test/test_bridge_fw_update.test.js
 * @brief Image check and update job of lib/bridge-fw-update.js, against a fake bridge.
 */

import { describe, it, expect, beforeEach } from 'vitest';
const crypto = require('crypto');
const fw = require('../lib/bridge-fw-update');

const BASE = 0x08010000;

/** A minimal valid application image of n bytes (a multiple of 4). */
function image(n = 4096, fwVersion = 7) {
    const b = Buffer.alloc(n, 0xa5);
    b.fill(0, 0, 0x240);
    b.writeUInt32LE(0x20020000, 0); // initial SP: top of RAM
    b.writeUInt32LE((BASE + 0x240) | 1, 4); // reset vector, Thumb, after the descriptor
    b.writeUInt32LE(0x31445442, 0x200); // BTD1
    b.writeUInt16LE(1, 0x204);
    b.writeUInt16LE(32, 0x206);
    b.writeUInt32LE(BASE + n, 0x208);
    b.writeUInt32LE(fwVersion, 0x20c);
    return b;
}

describe('checkImage', () => {
    it('accepts a valid image and reads its fw_version', () => {
        expect(fw.checkImage(image(4096, 9))).toEqual({ size: 4096, fwVersion: 9 });
    });

    it('refuses a PDF, text and an empty body', () => {
        const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4999, 0x20)]);
        expect(() => fw.checkImage(pdf)).toThrow(/descriptor/);
        expect(() => fw.checkImage(Buffer.from('hello'))).toThrow(/size/);
        expect(() => fw.checkImage(Buffer.alloc(0))).toThrow(/size/);
        expect(() => fw.checkImage(null)).toThrow(/No file/);
    });

    it('refuses a size that is not a multiple of 4, and one above 448 KB', () => {
        expect(() => fw.checkImage(image(4098))).toThrow(/multiple of 4/);
        expect(() => fw.checkImage(Buffer.alloc(448 * 1024 + 4))).toThrow(/size/);
    });

    it('refuses an image cut short or with data appended', () => {
        expect(() => fw.checkImage(image(4096).subarray(0, 2048))).toThrow(/does not match/);
        expect(() => fw.checkImage(Buffer.concat([image(4096), Buffer.alloc(4)]))).toThrow(/does not match/);
    });

    it('refuses a bad stack pointer and reset vector', () => {
        const a = image(); a.writeUInt32LE(0x08000000, 0);
        expect(() => fw.checkImage(a)).toThrow(/stack pointer/);
        const b = image(); b.writeUInt32LE(BASE + 0x240, 4); // not Thumb
        expect(() => fw.checkImage(b)).toThrow(/reset vector/);
        const c = image(); c.writeUInt32LE((BASE + 0x100) | 1, 4); // inside the descriptor area
        expect(() => fw.checkImage(c)).toThrow(/reset vector/);
    });
});

describe('prepare', () => {
    it('makes a header block and the image blocks, with the header the bridge expects', () => {
        const img = image(2500 - (2500 % 4), 3);
        const p = fw.prepare(img);
        expect(p.blocks.length).toBe(1 + Math.ceil(img.length / 1024));
        expect(Buffer.concat(p.blocks.slice(1))).toEqual(img);
        const h = p.blocks[0];
        expect(h.length).toBe(1024);
        expect(h.readUInt32LE(0)).toBe(0x31574654); // TFW1
        expect(h.readUInt32LE(8)).toBe(img.length);
        expect(h.readUInt32LE(12)).toBe(3);
        expect(h.readUInt32LE(16)).toBe(BASE);
        const sha = crypto.createHash('sha256').update(img).digest();
        expect(h.subarray(20, 52)).toEqual(sha);
        expect(h.readUInt32LE(60)).toBe(fw.crc32(h.subarray(0, 60)));
        expect(p.id).toBe(sha.subarray(0, 16).toString('hex'));
    });

    it('crc32 is the zlib one', () => {
        expect(fw.crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    });
});

describe('frames', () => {
    it('encodes IPv6 and the Block1 option', () => {
        expect(fw.ipv6Bytes('fd00::1').toString('hex')).toBe('fd000000000000000000000000000001');
        expect(fw.ipv6Bytes('1:2:3:4:5:6:7:8').length).toBe(16);
        expect(fw.block1Value(0, true).toString('hex')).toBe('0e');
        expect(fw.block1Value(1, false).toString('hex')).toBe('16');
        expect(fw.block1Value(300, true).toString('hex')).toBe('12ce');
    });

    it('builds the 28-byte bridge frame and a CoAP request with the CoAP length', () => {
        const c = fw.buildCoap(0, 2, 0x1234, Buffer.from([1, 2, 3, 4]), fw.fwOptions(1, true), Buffer.from('xy'));
        const f = fw.bridgeFrame('fd00::2', c);
        expect(f.readUInt16BE(0)).toBe(2);
        expect(f[2]).toBe(16);
        expect(f.readUInt16BE(22)).toBe(5683);
        expect(f.readUInt16BE(26)).toBe(c.length);
        expect(f.readUInt16BE(30)).toBe(0x1234); // MID at byte 30, as send-raw waitAck reads it
        expect(f.subarray(28)).toEqual(c);
        // Uri-Path b, Uri-Path fw, Block1 (num 1, more, szx 6 = 0x1e), payload marker
        expect(c.subarray(8).toString('hex')).toBe('b162026677d1031eff7879');
        expect(c.includes(Buffer.from([0xff, 0x78, 0x79]))).toBe(true);
    });
});

/** A fake bridge: parses our frames as src/session.c does (enough) and answers per RFC 7959. */
function fakeBridge({ failAt = -1, busyOnce = false, dropFirst = false } = {}) {
    const state = { received: [], connectedAt: 1, online: true, ipv6: 'fd00::2', statusLine: '' };
    let busy = busyOnce, dropped = !dropFirst, restarted = false;
    const deps = {
        getClient: () => (state.online ? { ipv6: state.ipv6, connectedAt: state.connectedAt } : null),
        async sendAndWait(serial, frame) {
            const coapBuf = frame.subarray(28);
            const code = coapBuf[1];
            // options
            let i = 4 + (coapBuf[0] & 15), last = 0, block = null;
            while (i < coapBuf.length && coapBuf[i] !== 0xff) {
                let d = coapBuf[i] >> 4, l = coapBuf[i] & 15; i++;
                if (d === 13) d = coapBuf[i++] + 13; if (l === 13) l = coapBuf[i++] + 13;
                last += d;
                if (last === 27) { let v = 0; for (let k = 0; k < l; k++) v = v * 256 + coapBuf[i + k]; block = v; }
                i += l;
            }
            const payload = coapBuf[i] === 0xff ? coapBuf.subarray(i + 1) : Buffer.alloc(0);
            if (code === 1) return { code: '2.05', payload: Buffer.from(state.statusLine) };
            const num = block >> 4, more = !!(block & 8);
            if (!dropped) { dropped = true; throw new Error('Timeout waiting for device ACK'); }
            if (busy) { busy = false; return { code: '5.03', payload: Buffer.from('busy') }; }
            if (num === failAt) return { code: '4.00', payload: Buffer.from('bad block') };
            state.received[num] = Buffer.from(payload);
            if (more) return { code: '2.31', payload: Buffer.alloc(0) };
            // last block: restart, then confirmed
            setTimeout(() => { state.online = false; setTimeout(() => { state.online = true; state.connectedAt = 2; restarted = true; }, 15); }, 5);
            return { code: '2.04', payload: Buffer.alloc(0) };
        },
    };
    return { state, deps, wasRestarted: () => restarted };
}

const FAST = { pollMs: 5, watchPollMs: 5, busyMs: 1, restartWaitMs: 2000, watchMs: 2000 };
async function finish(serial) {
    for (let i = 0; i < 400; i++) {
        const j = fw.getJob(serial);
        if (j.state === 'done' || j.state === 'failed') return j;
        await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('job did not finish');
}

describe('startUpdate', () => {
    beforeEach(() => fw._reset());

    it('sends every block, survives a lost answer and a busy answer, and ends confirmed', async () => {
        const img = image(5000 - (5000 % 4));
        const p = fw.prepare(img);
        const b = fakeBridge({ busyOnce: true, dropFirst: true });
        b.state.statusLine = `run ${p.id} boot confirmed tries 0 healthy 61`;
        const snap = fw.startUpdate('IB0000000001', img, b.deps, FAST);
        expect(snap.state).toBe('running');
        const job = await finish('IB0000000001');
        expect(job.message).toMatch(/confirmed/);
        expect(job.state).toBe('done');
        expect(b.state.received.length).toBe(p.blocks.length);
        p.blocks.forEach((blk, n) => expect(b.state.received[n]).toEqual(blk));
        expect(b.wasRestarted()).toBe(true);
    });

    it("fails with the bridge's answer when a block is refused", async () => {
        const b = fakeBridge({ failAt: 2 });
        fw.startUpdate('IB0000000001', image(), b.deps, FAST);
        const job = await finish('IB0000000001');
        expect(job.state).toBe('failed');
        expect(job.message).toMatch(/Block 2: the bridge answered 4.00 bad block/);
    });

    it('reports a rollback', async () => {
        const b = fakeBridge();
        b.state.statusLine = 'run 00 boot rolled_back tries 3';
        fw.startUpdate('IB0000000001', image(), b.deps, FAST);
        const job = await finish('IB0000000001');
        expect(job.state).toBe('failed');
        expect(job.message).toMatch(/Not installed/);
    });

    it('refuses a bad image, an offline bridge and a second update at once', () => {
        const b = fakeBridge();
        expect(() => fw.startUpdate('IB0000000001', Buffer.from('%PDF-1.4'), b.deps, FAST)).toThrow(fw.FwUpdateError);
        b.state.online = false;
        expect(() => fw.startUpdate('IB0000000001', image(), b.deps, FAST)).toThrow(/not connected/);
        b.state.online = true;
        fw.startUpdate('IB0000000001', image(), b.deps, FAST);
        expect(() => fw.startUpdate('IB0000000001', image(), b.deps, FAST)).toThrow(/already running/);
    });
});
