'use strict';

// boiler_active is published only when the flame state is known. In mqtt
// mode the device handlers pass fields with flame stripped, and a missing
// value used to publish a retained OFF while the burner was on.
const mqttPublisher = require('../lib/mqtt-publisher');

function capture() {
    const published = [];
    mqttPublisher.init({ publish: (topic, payload) => published.push({ topic, payload }) },
        { getPool: () => ({ execute: async () => [[]] }) }, { logLevel: 'info' }, () => {});
    return published;
}
const flush = () => new Promise(resolve => process.nextTick(resolve));
const active = published => published.filter(m => m.topic === 'tado/tanoclo/h/1/boiler/boiler_active');

test('a report without flame does not publish boiler_active', async () => {
    const published = capture();
    await mqttPublisher.publishHvacTelemetry(1, { '0x045b': 45 });
    await mqttPublisher.publishHvacTelemetry(1, { field_0457: null, field_045b: 45 });
    await flush();
    expect(active(published)).toEqual([]);
});

test('a known flame state is still published', async () => {
    const published = capture();
    await mqttPublisher.publishHvacTelemetry(1, { '0x0457': 1 });
    await mqttPublisher.publishHvacTelemetry(1, { field_0457: 0 });
    await flush();
    expect(active(published).map(m => m.payload)).toEqual(['ON', 'OFF']);
});
