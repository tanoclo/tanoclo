'use strict';

const hvac = require('../lib/hvac-source');
const coapHelpers = require('../lib/handlers/coap-helpers');
const { init, handleHvac } = require('../lib/handlers/telemetry-handlers');

let values, db;

beforeEach(() => {
    hvac.resetCache();
    vi.spyOn(coapHelpers, 'sendCoAPAck').mockResolvedValue(undefined);
    values = new Map([['hvac_source_1', 'mqtt']]);
    const execute = vi.fn(async (sql, params) => {
        if (String(sql).startsWith('SELECT value')) return [values.has(params[0]) ? [{ value: values.get(params[0]) }] : []];
        if (String(sql).includes('FROM heating_circuits')) return [[{ number: 1 }]];
        return [[]];
    });
    db = {
        getPool: () => ({ execute }),
        sanitizeHvacFields: fields => ({ ...fields }),
        upsertHeatingSystem: vi.fn(async () => {}),
        insertCircuitMeasurement: vi.fn(async () => {})
    };
    init({
        db,
        coap: {},
        battery: null,
        mqttPublisher: null,
        clients: new Map(),
        ipv6ToDevice: new Map(),
        extractShortSerial: serial => serial,
        onStateChange: null
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

test('a device HVAC report in mqtt mode keeps settings and drops live readings', async () => {
    await handleHvac({}, {}, {}, {
        fields: { '0x044c': 50, '0x0450': 40, '0x044f': 6, '0x045b': 45 }
    }, {}, { homeId: 1 });
    expect(db.upsertHeatingSystem).toHaveBeenCalledWith(1, { '0x045b': 45 });
});

test('a device HVAC report in device mode keeps live readings', async () => {
    values.set('hvac_source_1', 'device');
    await handleHvac({}, {}, {}, {
        fields: { '0x044c': 50, '0x045b': 45 }
    }, {}, { homeId: 1 });
    expect(db.upsertHeatingSystem).toHaveBeenCalledWith(1, { '0x044c': 50, '0x045b': 45 });
});
