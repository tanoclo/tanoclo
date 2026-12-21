'use strict';

const express = require('express');
const hvac = require('../lib/hvac-source');
const router = require('../api/routes/homes/heating');

function listen(app) {
    return new Promise(resolve => {
        const server = app.listen(0, () => resolve(server));
    });
}

async function call(method, url, { user, body } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = user;
        next();
    });
    app.use(router);
    const server = await listen(app);
    try {
        const { port } = server.address();
        const response = await fetch(`http://127.0.0.1:${port}${url}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: response.status, json: await response.json() };
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

beforeEach(() => {
    vi.spyOn(hvac, 'getSource').mockResolvedValue('mqtt');
    vi.spyOn(hvac, 'getLastMqttAt').mockResolvedValue(null);
    vi.spyOn(hvac, 'setSource').mockResolvedValue(undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
});

test('GET hvac-source reports the selected source', async () => {
    const { status, json } = await call('GET', '/1/hvac-source', { user: { homes: ['1'] } });
    expect(status).toBe(200);
    expect(json.source).toBe('mqtt');
    expect(json.mqttTopic).toBe('tado/tanoclo/h/1/hvac/telemetry');
    expect(json.stale).toBe(true);
});

test('GET hvac-source rejects a home the caller cannot access', async () => {
    const { status, json } = await call('GET', '/1/hvac-source', { user: { homes: ['2'] } });
    expect(status).toBe(403);
    expect(json.error).toBe('forbidden');
});

test('PUT hvac-source rejects an unknown source', async () => {
    const { status, json } = await call('PUT', '/1/hvac-source', {
        user: { homes: ['1'] },
        body: { source: 'cloud' }
    });
    expect(status).toBe(400);
    expect(json.error).toBe('invalid_hvac_source');
    expect(hvac.setSource).not.toHaveBeenCalled();
});

test('PUT hvac-source stores mqtt', async () => {
    const { status, json } = await call('PUT', '/1/hvac-source', {
        user: { homes: ['1'] },
        body: { source: 'mqtt' }
    });
    expect(status).toBe(200);
    expect(json.source).toBe('mqtt');
    expect(hvac.setSource).toHaveBeenCalledWith(expect.anything(), '1', 'mqtt');
});
