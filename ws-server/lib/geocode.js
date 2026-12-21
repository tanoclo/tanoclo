/**
 * @file lib/geocode.js
 * @brief Address search for the Setup Portal through OpenStreetMap's Nominatim.
 */

'use strict';
/**
 * The admin types an address when adding a home; this turns it into
 * coordinates. The search runs on the server, not in the browser, so the
 * portal's Content Security Policy stays as it is and every request carries
 * the identifying User-Agent that Nominatim's usage policy asks for
 * (https://operations.osmfoundation.org/policies/nominatim/). The same
 * policy allows at most one request per second and asks for caching, so
 * requests are spaced at least MIN_INTERVAL_MS apart and answers are kept
 * for CACHE_TTL_MS. Only the typed address is sent.
 */

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'tanoclo-setup-portal (+https://github.com/tanoclo/tanoclo)';
const MIN_INTERVAL_MS = 1100;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 100;
const QUERY_MAX = 300;
const RESULT_LIMIT = 5;
const TIMEOUT_MS = 10000;

const _cache = new Map(); /* key -> { ts, results } */
let _queue = Promise.resolve();
let _last = 0;

class GeocodeError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Runs fn after the previous request, at least MIN_INTERVAL_MS after it started. */
function throttled(fn) {
    const run = _queue.then(async () => {
        const wait = _last + MIN_INTERVAL_MS - Date.now();
        if (wait > 0) await sleep(wait);
        _last = Date.now();
        return fn();
    });
    _queue = run.catch(() => {});
    return run;
}

/**
 * Searches an address. Returns up to RESULT_LIMIT matches as
 * [{ label, latitude, longitude }], best first; an empty list when nothing
 * matches. Throws GeocodeError on a bad query or when Nominatim fails.
 */
async function searchAddress(query, { language = 'en', fetchImpl = fetch } = {}) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (!q || q.length > QUERY_MAX) throw new GeocodeError(400, 'invalid_query', `An address of 1 to ${QUERY_MAX} characters is required`);
    const lang = /^[a-z]{2}$/.test(String(language)) ? String(language) : 'en';
    const key = `${lang}|${q.toLowerCase()}`;
    const hit = _cache.get(key);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.results;

    const url = `${NOMINATIM_URL}?${new URLSearchParams({ q, format: 'jsonv2', limit: String(RESULT_LIMIT) })}`;
    const body = await throttled(async () => {
        let res;
        try {
            res = await fetchImpl(url, {
                headers: { 'User-Agent': USER_AGENT, 'Accept-Language': lang, Accept: 'application/json' },
                signal: AbortSignal.timeout(TIMEOUT_MS)
            });
        } catch (err) {
            throw new GeocodeError(502, 'geocoder_unreachable', `Address search failed: ${err.message}`);
        }
        if (!res.ok) throw new GeocodeError(502, 'geocoder_error', `Address search failed: HTTP ${res.status}`);
        return res.json();
    });

    const results = (Array.isArray(body) ? body : [])
        .map(r => ({ label: String(r.display_name || ''), latitude: Number(r.lat), longitude: Number(r.lon) }))
        .filter(r => r.label && Number.isFinite(r.latitude) && Number.isFinite(r.longitude));

    if (_cache.size >= CACHE_MAX) _cache.delete(_cache.keys().next().value);
    _cache.set(key, { ts: Date.now(), results });
    return results;
}

/** For tests: forget cached answers and the time of the last request. */
function _reset() {
    _cache.clear();
    _last = 0;
}

module.exports = { searchAddress, GeocodeError, MIN_INTERVAL_MS, _reset };
