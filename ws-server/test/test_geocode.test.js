/**
 * @file test/test_geocode.test.js
 * @brief Tests for the Setup Portal's address search (lib/geocode.js), with a fake Nominatim.
 */

import { describe, it, expect, beforeEach } from 'vitest';
const { searchAddress, GeocodeError, MIN_INTERVAL_MS, _reset } = require('../lib/geocode');

function fakeFetch(body, { status = 200 } = {}) {
    const calls = [];
    const impl = async (url, opts) => {
        calls.push({ url, opts, at: Date.now() });
        return { ok: status >= 200 && status < 300, status, json: async () => body };
    };
    return { impl, calls };
}

const DUDZELE = [
    { display_name: 'Dudzele, Brugge, West-Vlaanderen, België', lat: '51.2740', lon: '3.2310' },
    { display_name: 'Dudzele (bad row)', lat: 'x', lon: '3' }
];

describe('searchAddress', () => {
    beforeEach(() => _reset());

    it('maps Nominatim answers and drops rows without coordinates', async () => {
        const f = fakeFetch(DUDZELE);
        const r = await searchAddress('  Dudzele, Belgium ', { language: 'nl', fetchImpl: f.impl });
        expect(r).toEqual([{ label: 'Dudzele, Brugge, West-Vlaanderen, België', latitude: 51.274, longitude: 3.231 }]);
        const u = new URL(f.calls[0].url);
        expect(u.origin + u.pathname).toBe('https://nominatim.openstreetmap.org/search');
        expect(u.searchParams.get('q')).toBe('Dudzele, Belgium');
        expect(u.searchParams.get('format')).toBe('jsonv2');
        expect(f.calls[0].opts.headers['User-Agent']).toMatch(/^tanoclo/);
        expect(f.calls[0].opts.headers['Accept-Language']).toBe('nl');
    });

    it('answers a repeated query from the cache', async () => {
        const f = fakeFetch(DUDZELE);
        await searchAddress('Dudzele', { fetchImpl: f.impl });
        await searchAddress('dudzele', { fetchImpl: f.impl });
        expect(f.calls.length).toBe(1);
    });

    it('spaces requests at least MIN_INTERVAL_MS apart', async () => {
        const f = fakeFetch([]);
        await Promise.all([
            searchAddress('a', { fetchImpl: f.impl }),
            searchAddress('b', { fetchImpl: f.impl })
        ]);
        expect(f.calls.length).toBe(2);
        expect(f.calls[1].at - f.calls[0].at).toBeGreaterThanOrEqual(MIN_INTERVAL_MS - 5);
    });

    it('refuses an empty or too long query without a request', async () => {
        const f = fakeFetch([]);
        await expect(searchAddress('   ', { fetchImpl: f.impl })).rejects.toMatchObject({ status: 400, code: 'invalid_query' });
        await expect(searchAddress('x'.repeat(301), { fetchImpl: f.impl })).rejects.toBeInstanceOf(GeocodeError);
        expect(f.calls.length).toBe(0);
    });

    it('reports a Nominatim error or an unreachable server as 502', async () => {
        await expect(searchAddress('a', { fetchImpl: fakeFetch(null, { status: 429 }).impl }))
            .rejects.toMatchObject({ status: 502, code: 'geocoder_error' });
        _reset();
        await expect(searchAddress('b', { fetchImpl: async () => { throw new Error('ENOTFOUND'); } }))
            .rejects.toMatchObject({ status: 502, code: 'geocoder_unreachable' });
    });
});
