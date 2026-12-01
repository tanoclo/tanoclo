'use strict';
const { ingestWeather } = require('../lib/mqtt-weather');
const weather = require('../lib/weather-source');
const now = Date.parse('2026-11-22T12:00:00Z');
let values, db, publishHomeTelemetry;
beforeEach(() => {
    values = new Map([['weather_source_1', 'mqtt']]);
    const execute = vi.fn(async (sql, params) => {
        if (sql.includes('FROM homes')) return [params[0] === 1 ? [{ id: 1 }] : []];
        if (sql.startsWith('SELECT value')) return [values.has(params[0]) ? [{ value: values.get(params[0]) }] : []];
        if (sql.startsWith('INSERT INTO server_settings')) { values.set(params[0], params[1]); return [{}]; }
        if (sql.includes('FROM home_weather')) return [[]];
        if (sql.includes('FROM devices') || sql.includes('FROM energy_settings')) return [[]];
        throw new Error(sql);
    });
    db = { getPool: () => ({ execute }) };
    publishHomeTelemetry = vi.fn(async () => {});
});
test('weather messages received through the MQTT subscriber reach storage and home telemetry', async () => {
    const subscribers = new Map();
    const publisher = { publishHomeTelemetry };
    require('../lib/mqtt-commands').init({
        subscribe: (topic, callback) => subscribers.set(topic, callback)
    }, db, null, publisher, null, null);
    const receive = subscribers.get('tado/tanoclo/h/+/weather/telemetry');
    expect(receive).toBeTypeOf('function');
    const topic = 'tado/tanoclo/h/1/weather/telemetry';
    await receive(topic, Buffer.from(JSON.stringify({ temperature: 5.2, condition: 'cloudy' })));
    expect((await weather.getReading(db, 1)).reading).toMatchObject({
        outside_temp_celsius: 5.2, weather_state: 'CLOUDY'
    });
    expect(publishHomeTelemetry).toHaveBeenCalledWith(1);
    await receive(topic, Buffer.from('not JSON'));
    values.set('weather_source_1', 'open_meteo');
    await receive(topic, Buffer.from('{"temperature":7}'));
    expect(JSON.parse(values.get('mqtt_weather_1')).outside_temp_celsius).toBe(5.2);
    expect(publishHomeTelemetry).toHaveBeenCalledTimes(1);
});
test('weather subscriber logs storage failures without rejecting the MQTT callback', async () => {
    const subscribers = new Map();
    const log = vi.fn();
    require('../lib/mqtt-commands').init({
        subscribe: (topic, callback) => subscribers.set(topic, callback)
    }, db, null, { publishHomeTelemetry }, log, null);
    const receive = subscribers.get('tado/tanoclo/h/+/weather/telemetry');
    expect(receive).toBeTypeOf('function');
    db.getPool().execute.mockRejectedValueOnce(new Error('weather storage unavailable'));
    await expect(receive('tado/tanoclo/h/1/weather/telemetry', Buffer.from('{"temperature":5}'))).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('weather storage unavailable'));
    await receive('tado/tanoclo/h/1/weather/telemetry', Buffer.from('{"temperature":6}'));
    expect((await weather.getReading(db, 1)).reading.outside_temp_celsius).toBe(6);
    expect(publishHomeTelemetry).toHaveBeenCalledWith(1);
});
test('selected MQTT input persists observation time and publishes the selected temperature', async () => {
    const payload = JSON.stringify({ temperature: 5.2, observed_at: '2026-11-22T11:30:00Z' });
    expect(await ingestWeather(db, { publishHomeTelemetry }, 'tado/tanoclo/h/1/weather/telemetry', payload, now)).toBe(true);
    const status = await weather.getReading(db, 1, now);
    expect(status).toMatchObject({ source: 'mqtt', stale: false, ageSeconds: 1800, reading: { outside_temp_celsius: 5.2 } });
    expect(publishHomeTelemetry).toHaveBeenCalledWith(1);
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/1/weather/telemetry', payload, now)).toBe(false);
    expect((await weather.getReading(db, 1, now + 3 * 3600000)).stale).toBe(true);
});
test('optional fields are normalized without inventing absent measurements', async () => {
    const payload = { temperature: 5, condition: 'cloudy', solar_radiation: 375, aqi: 42, pollen: { grass: 'LOW' }, forecast: [{ datetime: '2026-11-22T13:00:00Z', temperature: 6 }] };
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/1/weather/telemetry', JSON.stringify(payload), now)).toBe(true);
    const { reading } = await weather.getReading(db, 1, now);
    expect(reading).toMatchObject({ weather_state: 'CLOUDY', solar_intensity_percentage: 38, aqi: 42, pollen_grass: 'LOW', pollen_birch: null, forecast: [{ datetime: '2026-11-22T13:00:00.000Z', temperature: 6 }] });
});
test.each([{condition:'invalid'}, {solar_radiation:-1}, {aqi:501}, {pollen:{grass:'invalid'}}, {forecast:[{datetime:'bad',temperature:6}]}, {forecast:[{datetime:'2026-11-22T14:00:00Z',temperature:6},{datetime:'2026-11-22T13:00:00Z',temperature:5}]}])('rejects invalid optional data %j', async extra => {
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/1/weather/telemetry', JSON.stringify({temperature:5,...extra}), now)).toBe(false);
});
test.each(['bad', '{}', '{"temperature":null}', '{"temperature":"5"}', '{"temperature":100}', '{"temperature":5,"observed_at":"bad"}', '{"temperature":5,"observed_at":"2026-11-22T08:00:00Z"}'])('rejects invalid or stale payload %s', async payload => {
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/1/weather/telemetry', payload, now)).toBe(false);
    expect(values.has('mqtt_weather_1')).toBe(false);
});
test('Open-Meteo is default and unselected/unknown-home MQTT data is ignored', async () => {
    values.clear();
    expect(await weather.getSource(db, 1)).toBe('open_meteo');
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/1/weather/telemetry', '{"temperature":5}', now)).toBe(false);
    expect(await ingestWeather(db, null, 'tado/tanoclo/h/2/weather/telemetry', '{"temperature":5}', now)).toBe(false);
    await expect(weather.setSource(db, 1, 'invalid')).rejects.toThrow();
});
