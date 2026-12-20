/**
 * @file api/routes/setup/bridge-fw.js
 * @brief Admin route: firmware update of a bridge running tado-bridge-firmware.
 *
 * POST /setup/bridges/:serial/firmware  body: the .bin file (application/octet-stream)
 *   Checks that the file is a bridge firmware image (a PDF or the wrong binary is
 *   refused with the reason), then sends it to the connected bridge in the background.
 * GET  /setup/bridges/:serial/firmware  progress of the last update of that bridge.
 */

const express = require('express');
const adminAuth = require('../../middleware/admin-auth');
const commandApi = require('../../../lib/command-api');
const fwUpdate = require('../../../lib/bridge-fw-update');
const { getLogger } = require('../../../lib/logger');

const router = express.Router();
const _log = getLogger('setup-api');

const SERIAL_RE = /^IB\d{10}$/;

const deps = {
    getClient(serial) {
        const info = commandApi._clients && commandApi._clients.get(serial);
        return info && info.ipv6 ? { ipv6: info.ipv6, connectedAt: info.connectedAt } : null;
    },
    async sendAndWait(serial, frame, timeoutMs) {
        const mid = frame.readUInt16BE(30);
        const pending = commandApi.waitForAck(mid, timeoutMs);
        try {
            commandApi._sendFn(serial, frame);
        } catch (err) {
            pending.catch(() => {});
            throw err;
        }
        const ack = await pending;
        const code = typeof ack.code === 'number'
            ? `${ack.code >> 5}.${String(ack.code & 31).padStart(2, '0')}`
            : ack.code;
        return { code, payload: ack.payload || Buffer.alloc(0) };
    },
};

function checkSerial(req, res, next) {
    const serial = String(req.params.serial || '').toUpperCase();
    if (!SERIAL_RE.test(serial)) return res.status(400).json({ error: 'A bridge serial is IB followed by 10 digits.' });
    req.serial = serial;
    next();
}

router.post('/bridges/:serial/firmware',
    adminAuth, checkSerial,
    express.raw({ type: () => true, limit: '512kb' }),
    (req, res) => {
        try {
            const job = fwUpdate.startUpdate(req.serial, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), deps);
            _log('info', `Firmware update of ${req.serial} started by ${req.admin?.username || 'admin'}`);
            res.status(202).json(job);
        } catch (err) {
            if (err instanceof fwUpdate.FwUpdateError) return res.status(err.status).json({ error: err.message, code: err.code });
            _log('error', `Firmware update of ${req.serial} failed to start: ${err.message}`);
            res.status(500).json({ error: 'internal_error' });
        }
    });

router.get('/bridges/:serial/firmware', adminAuth, checkSerial, (req, res) => {
    const job = fwUpdate.getJob(req.serial);
    res.json(job ? fwUpdate.snapshot(job) : { state: 'idle' });
});

module.exports = router;
