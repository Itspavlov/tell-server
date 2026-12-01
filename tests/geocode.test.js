'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Geocoder } = require('../src/geocode');

const yaBody = (lng, lat, name) => ({ response: { GeoObjectCollection: { featureMember: [{ GeoObject: { name, Point: { pos: lng + ' ' + lat } } }] } } });
const okFetch = (calls) => async (url) => { calls.push(url); return { ok: true, json: async () => yaBody(38.53, 44.36, 'улица Ленина, 1') }; };

test('находит адрес, прячет ключ на сервере, кэширует на 24 часа', async () => {
    const calls = []; let t = 1000;
    const g = new Geocoder({ apiKey: 'KEY', fetchImpl: okFetch(calls), now: () => t });
    const a = await g.find('  Ленина 1 ');
    assert.deepEqual(a, { ok: true, lat: 44.36, lng: 38.53, name: 'улица Ленина, 1' });
    assert.match(calls[0], /apikey=KEY/); assert.match(decodeURIComponent(calls[0]), /архипо-осиповка, ленина 1/);
    await g.find('ЛЕНИНА   1'); assert.equal(calls.length, 1);                 // тот же запрос после нормализации — из кэша
    t += 25 * 60 * 60 * 1000; await g.find('ленина 1'); assert.equal(calls.length, 2);   // кэш истёк
});

test('плохой запрос, выключенный геокодер, ошибки и таймаут', async () => {
    assert.equal((await new Geocoder({ apiKey: 'K', fetchImpl: okFetch([]) }).find('я')).code, 'BAD_QUERY');
    assert.equal((await new Geocoder({ apiKey: '', fetchImpl: okFetch([]) }).find('ленина')).code, 'GEOCODER_OFF');
    let n = 0;
    const bad = new Geocoder({ apiKey: 'K', logger: {}, fetchImpl: async () => { n++; return { ok: false, status: 403 }; } });
    assert.equal((await bad.find('ленина')).code, 'GEOCODER_FAILED');
    await bad.find('ленина'); assert.equal(n, 2);                               // ошибки не кэшируются
    const empty = new Geocoder({ apiKey: 'K', fetchImpl: async () => ({ ok: true, json: async () => ({ response: { GeoObjectCollection: { featureMember: [] } } }) }) });
    assert.equal((await empty.find('несуществующая')).code, 'NOT_FOUND');
    const slow = new Geocoder({ apiKey: 'K', timeoutMs: 20, fetchImpl: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => { const e = new Error('a'); e.name = 'AbortError'; rej(e); })) });
    assert.equal((await slow.find('ленина')).code, 'GEOCODER_TIMEOUT');
});


test('ключ, ограниченный по сайту: сервер шлёт Referer', async () => {
    let seen = null;
    const g = new Geocoder({ apiKey: 'K', referer: 'https://example.test/', fetchImpl: async (u, o) => { seen = o.headers; return { ok: true, json: async () => yaBody(38.5, 44.3, 'x') }; } });
    await g.find('ленина 1');
    assert.equal(seen.Referer, 'https://example.test/');
    seen = null;
    await new Geocoder({ apiKey: 'K', fetchImpl: async (u, o) => { seen = o.headers; return { ok: true, json: async () => yaBody(38.5, 44.3, 'x') }; } }).find('ленина 1');
    assert.equal('Referer' in seen, false);
});

// ---- HTTP-обработчик ----
const os = require('node:os'), path = require('node:path'), fs = require('node:fs');
const { createHandlers } = require('../src/http');
const { makeCfg, makeIo, limiters, silent } = require('./helpers');
const mkRes = () => ({ code: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

test('GET /api/geocode: ответ без ключа, лимит 10 в минуту на IP, выключенный геокодер — 404', async () => {
    const cfg = makeCfg();
    const geocoder = new Geocoder({ apiKey: 'SECRET-KEY', fetchImpl: okFetch([]) });
    const h = createHandlers({ cfg, store: {}, admin: {}, accounts: {}, listings: {}, geocoder, limiters: limiters(cfg), io: makeIo(), logger: silent });
    let r = mkRes(); await h.geocodeGet({ ip: '1.2.3.4', query: { q: 'ленина 1' } }, r);
    assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.equal(r.body.lat, 44.36);
    assert.equal(JSON.stringify(r.body).includes('SECRET'), false);
    r = mkRes(); await h.geocodeGet({ ip: '1.2.3.4', query: { q: 'я' } }, r); assert.equal(r.code, 400);
    for (let i = 0; i < 8; i++) { r = mkRes(); await h.geocodeGet({ ip: '1.2.3.4', query: { q: 'ленина 1' } }, r); }
    assert.equal(r.code, 200);


    r = mkRes(); await h.geocodeGet({ ip: '1.2.3.4', query: { q: 'ленина 1' } }, r); assert.equal(r.code, 429);
    r = mkRes(); await h.geocodeGet({ ip: '5.6.7.8', query: { q: 'ленина 1' } }, r); assert.equal(r.code, 200);   // другой IP — свой лимит
    r = mkRes(); await h.geocodeGet({ ip: '7.7.7.7', query: { q: 'колхозная 5', n: '3' } }, r);   // подсказки: отдаём список
    assert.equal(r.code, 200); assert.equal(Array.isArray(r.body.results), true); assert.equal(r.body.results.length > 0, true);
    const off = createHandlers({ cfg, store: {}, admin: {}, accounts: {}, listings: {}, geocoder: new Geocoder({ apiKey: '' }), limiters: limiters(cfg), io: makeIo(), logger: silent });
    r = mkRes(); await off.geocodeGet({ ip: '9.9.9.9', query: { q: 'ленина 1' } }, r); assert.equal(r.code, 404);
});


// ---- подсказки при вводе адреса ----
test('подсказки адреса: несколько вариантов, results=N, отдельный кэш', async () => {
    const calls = [];
    const many = (n) => ({ response: { GeoObjectCollection: { featureMember: Array.from({ length: n }, (_, i) => ({ GeoObject: { name: 'Колхозная, ' + (i + 5), Point: { pos: '38.53 44.36' } } })) } } });
    const g = new Geocoder({ apiKey: 'K', fetchImpl: async (u) => { calls.push(u); return { ok: true, json: async () => many(3) }; } });
    const s = await g.suggest('колхозная 5', 3);
    assert.equal(s.ok, true);
    assert.equal(s.results.length, 3);
    assert.deepEqual(s.results[0], { lat: 44.36, lng: 38.53, name: 'Колхозная, 5' });
    assert.match(calls[0], /results=3/);
    await g.suggest('колхозная 5', 3); assert.equal(calls.length, 1);     // тот же запрос — из кэша
    await g.find('колхозная 5'); assert.equal(calls.length, 2);           // одиночный поиск — своя запись в кэше
    assert.match(calls[1], /results=1/);
    assert.equal((await g.suggest('к', 3)).code, 'BAD_QUERY');            // слишком короткий запрос
    assert.equal((await new Geocoder({ apiKey: '' }).suggest('колхозная')).code, 'GEOCODER_OFF');
    assert.equal((await g.suggest('колхозная', 99)).results.length, 3);   // больше 10 не просим: Яндекс вернул 3
    assert.match(calls[2], /results=10/);
});
// ---- обратный геокодер: адрес по точке ----
test('обратный геокодер: адрес по точке, короткий вид, кэш', async () => {
    const calls = [];
    const body = { response: { GeoObjectCollection: { featureMember: [{ GeoObject: { name: 'Колхозная улица, 5',
        metaDataProperty: { GeocoderMetaData: { text: 'Россия, Краснодарский край, Архипо-Осиповка, Колхозная улица, 5' } } } }] } } };
    const g = new Geocoder({ apiKey: 'K', fetchImpl: async (u) => { calls.push(u); return { ok: true, json: async () => body }; } });
    const r = await g.reverse(44.375467, 38.537564);
    assert.deepEqual(r, { ok: true, name: 'Архипо-Осиповка, Колхозная улица, 5' });
    assert.match(decodeURIComponent(calls[0]), /sco=longlat/);
    assert.match(decodeURIComponent(calls[0]), /geocode=38\.53756,44\.37547/);   // сначала долгота
    await g.reverse(44.375467, 38.537564); assert.equal(calls.length, 1);           // из кэша
    assert.equal((await g.reverse(999, 0)).code, 'BAD_POINT');
    assert.equal((await new Geocoder({ apiKey: '' }).reverse(44, 38)).code, 'GEOCODER_OFF');
});

test('GET /api/geocode/reverse: адрес по точке, плохая точка — 400', async () => {
    const cfg = makeCfg();
    const body = { response: { GeoObjectCollection: { featureMember: [{ GeoObject: { name: 'x',
        metaDataProperty: { GeocoderMetaData: { text: 'Россия, Краснодарский край, Архипо-Осиповка, Морская улица, 3' } } } }] } } };
    const geocoder = new Geocoder({ apiKey: 'K', fetchImpl: async () => ({ ok: true, json: async () => body }) });
    const h = createHandlers({ cfg, store: {}, admin: {}, accounts: {}, listings: {}, geocoder, limiters: limiters(cfg), io: makeIo(), logger: silent });
    let r = mkRes(); await h.geocodeReverseGet({ ip: '3.3.3.3', query: { lat: '44.36', lng: '38.52' } }, r);
    assert.equal(r.code, 200); assert.equal(r.body.name, 'Архипо-Осиповка, Морская улица, 3');
    r = mkRes(); await h.geocodeReverseGet({ ip: '3.3.3.3', query: { lat: 'abc' } }, r); assert.equal(r.code, 400);
    const off = createHandlers({ cfg, store: {}, admin: {}, accounts: {}, listings: {}, geocoder: new Geocoder({ apiKey: '' }), limiters: limiters(cfg), io: makeIo(), logger: silent });
    r = mkRes(); await off.geocodeReverseGet({ ip: '4.4.4.4', query: { lat: '44.36', lng: '38.52' } }, r); assert.equal(r.code, 404);
});
test('обратный геокодер: убирает страну и администрацию', async () => {
    const body = { response: { GeoObjectCollection: { featureMember: [{ GeoObject: { name: 'x',
        metaDataProperty: { GeocoderMetaData: { text: 'Россия, Краснодарский край, городской округ Геленджик, село Архипо-Осиповка, Морская улица, 7' } } } }] } } };
    const g = new Geocoder({ apiKey: 'K', fetchImpl: async () => ({ ok: true, json: async () => body }) });
    const r = await g.reverse(44.3622, 38.5259);
    assert.equal(r.name, 'Архипо-Осиповка, Морская улица, 7');
});