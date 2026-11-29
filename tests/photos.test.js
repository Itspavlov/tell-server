'use strict';
// Фото объявлений и развлечений лежат файлами (data/photos), в JSON — только ссылки
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AccountStore } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { ServiceStore } = require('../src/services');
const { PhotoStore } = require('../src/photos');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG, PNG_B64 } = require('./helpers');

const DAY = 86400000;
// второй настоящий PNG (другие байты), чтобы отличать снимки
const PNG2 = 'data:image/png;base64,' + Buffer.concat([Buffer.from(PNG_B64, 'base64'), Buffer.from([0])]).toString('base64');
const REF = /^\/api\/photo\/p_[0-9a-f]{32}\.png$/;
const AD = (extra = {}) => ({ type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Архипо-Осиповка', description: 'Тихо', photos: [PNG, PNG2], thumb: PNG, ...extra });
const SV = (extra = {}) => ({ title: 'Прогулка на катере', tag: 'sea', text: 'Час по морю', city: 'Архипо-Осиповка', price: 1500, unit: 'за человека', photos: [PNG, PNG2], thumb: PNG, ...extra });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-06-10T12:00:00Z') }; const now = () => clock.t;
    const photos = new PhotoStore({ dataDir: cfg.dataDir, logger: silent, now }); await photos.init();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent, now }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: { ...cfg.limits, dailyListings: 100 }, now, logger: silent, photos }); await listings.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent, photos }); await services.init();
    const r = await accounts.register('Хозяйка', 'correct horse 9');
    return { cfg, clock, now, photos, accounts, listings, services, u: { id: r.user.id, name: 'Хозяйка' } };
}
const files = (cfg) => fs.readdirSync(path.join(cfg.dataDir, 'photos')).filter(f => f.startsWith('p_'));

test('хранилище: одинаковый снимок хранится один раз, ссылка читается обратно, мусор и переполнение отклоняются', async () => {
    const cfg = makeCfg();
    const store = new PhotoStore({ dataDir: cfg.dataDir, logger: silent }); await store.init();
    const a = await store.put(PNG), again = await store.put(PNG), b = await store.put(PNG2);
    assert.match(a, REF); assert.equal(a, again); assert.notEqual(a, b);
    assert.equal(files(cfg).length, 2);
    assert.equal(store.has(a), true); assert.equal(store.has('/api/photo/p_' + '0'.repeat(32) + '.png'), false);
    assert.equal(await store.dataUrl(a), PNG);
    assert.equal(await store.put('data:image/png;base64,AAAA'), null);                 // не картинка
    assert.equal(await store.put('http://evil/x.png'), null);
    assert.equal(store.fileOf('../accounts.json'), null);                               // выйти из папки нельзя
    assert.equal(store.fileOf(a.split('/').pop()).mime, 'image/png');
    // после перезапуска файлы на месте
    const next = new PhotoStore({ dataDir: cfg.dataDir, logger: silent }); await next.init();
    assert.equal(next.has(a), true); assert.equal(next.bytes, store.bytes);
    // потолок
    const tiny = new PhotoStore({ dataDir: makeCfg().dataDir, maxBytes: 10, logger: silent }); await tiny.init();
    assert.equal(await tiny.put(PNG), null);
});

test('объявление: снимки уходят в файлы, в карточке и в listings.json остаются ссылки; правка не плодит файлы', async () => {
    const s = await setup();
    const r = await s.listings.save(s.u, { ad: AD({ units: [{ name: 'Домик', priceNum: 5000, photos: [PNG2] }] }), profile: {} });
    assert.equal(r.ok, true);
    const l = r.listing;
    assert.equal(l.photos.length, 2); l.photos.forEach(p => assert.match(p, REF));
    assert.match(l.thumb, REF); assert.equal(l.image, l.thumb);
    assert.match(l.units[0].photos[0], REF);
    assert.equal(l.photos[0], l.thumb);                                                 // тот же снимок — тот же файл
    assert.equal(files(s.cfg).length, 2);
    assert.equal(fs.readFileSync(path.join(s.cfg.dataDir, 'listings.json'), 'utf-8').includes('base64'), false);
    assert.equal(s.listings.list()[0].thumb, l.thumb);                                   // в ленте ссылка
    // правка: прежние фото приходят ссылками, одно новое — снимком
    const e = await s.listings.save(s.u, { id: l.id, ad: AD({ photos: [l.photos[1], l.photos[0]], thumb: l.photos[1], title: 'Студия у моря, 2 этаж' }), profile: {} });
    assert.equal(e.ok, true); assert.deepEqual(e.listing.photos, [l.photos[1], l.photos[0]]);
    assert.equal(files(s.cfg).length, 2);
    // выдуманную ссылку сервер не принимает
    const bad = await s.listings.save(s.u, { id: l.id, ad: AD({ photos: ['/api/photo/p_' + 'a'.repeat(32) + '.png'] }), profile: {} });
    assert.equal(bad.ok, false); assert.equal(bad.code, 'IMAGE_INVALID');
    assert.equal(s.listings.photoRefs().size, 2);
});

test('перенос: снимки из прежнего listings.json уходят в файлы, копия старого файла сохраняется', async () => {
    const cfg = makeCfg();
    const old = { listings: { l_0123456789abcdef: { id: 'l_0123456789abcdef', ownerId: 'u_1', ownerName: 'Хозяйка', created: 1, publishedAt: Date.now(), updated: 1,
        ad: { type: 'rent', category: 'apartment', title: 'Старая студия', priceNum: 3000, price: '3 000', location: 'Архипо-Осиповка', description: '', photos: [PNG, PNG2], thumb: PNG, facts: [], amenities: [], terms: [], main: { priceNum: 3000, price: '3 000', guests: '', rooms: '', busy: [] }, units: [{ id: 'u1', name: 'Домик', priceNum: 1, price: '1', photos: [PNG2], busy: [], amenities: [] }] },
        owner: { phone: '', about: '', avatar: '' } } }, quota: {} };
    fs.writeFileSync(path.join(cfg.dataDir, 'listings.json'), JSON.stringify(old));
    const photos = new PhotoStore({ dataDir: cfg.dataDir, logger: silent }); await photos.init();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent, photos }); await listings.init();
    const ad = listings.rawById('l_0123456789abcdef').ad;
    assert.match(ad.photos[0], REF); assert.match(ad.thumb, REF); assert.match(ad.units[0].photos[0], REF);
    assert.equal(await photos.dataUrl(ad.photos[0]), PNG); assert.equal(await photos.dataUrl(ad.photos[1]), PNG2);   // снимки те же
    assert.equal(fs.readFileSync(path.join(cfg.dataDir, 'listings.json'), 'utf-8').includes('base64'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'listings-before-photos.json'), 'utf-8')).listings.l_0123456789abcdef.ad.photos[0], PNG);
    assert.ok(listings.bytes < 2000);
    // второй запуск ничего не меняет
    const again = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent, photos }); await again.init();
    assert.deepEqual(again.rawById('l_0123456789abcdef').ad.photos, ad.photos);
});

test('развлечения: снимки в файлах, правка со ссылками, перенос старых карточек', async () => {
    const s = await setup();
    const r = await s.services.save(s.u, SV({ coords: [44.36, 38.53], mapPhoto: PNG2, thumbW: PNG }));
    assert.equal(r.ok, true);
    const sv = r.service;
    sv.photos.forEach(p => assert.match(p, REF)); assert.match(sv.thumb, REF); assert.match(sv.thumbW, REF); assert.match(sv.mapPhoto, REF);
    assert.equal(files(s.cfg).length, 2);
    assert.equal(fs.readFileSync(path.join(s.cfg.dataDir, 'services.json'), 'utf-8').includes('base64'), false);
    const e = await s.services.save(s.u, SV({ id: sv.id, photos: [sv.photos[1]], thumb: sv.thumb, title: 'Катер на закате' }));
    assert.equal(e.ok, true); assert.deepEqual(e.service.photos, [sv.photos[1]]);
    assert.equal((await s.services.save(s.u, SV({ id: sv.id, photos: ['/api/photo/p_' + 'b'.repeat(32) + '.png'] }))).code, 'IMAGE_INVALID');
    // перенос
    const cfg = makeCfg();
    fs.writeFileSync(path.join(cfg.dataDir, 'services.json'), JSON.stringify({ items: { s_old: { id: 's_old', ownerId: 'u_1', ownerName: 'Капитан', created: 1, updated: 1, publishedAt: Date.now(), title: 'Катер', text: '', city: '', tag: 'sea', unit: '', price: 0, photos: [PNG], thumb: PNG, thumbW: PNG2 } } }));
    const photos = new PhotoStore({ dataDir: cfg.dataDir, logger: silent }); await photos.init();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent, photos }); await services.init();
    const got = services.get('s_old');
    assert.match(got.photos[0], REF); assert.match(got.thumbW, REF);
    assert.ok(fs.existsSync(path.join(cfg.dataDir, 'services-before-photos.json')));
});

test('чистка: файлы удалённого объявления стираются не раньше чем через сутки, нужные остаются', async () => {
    const s = await setup();
    const a = (await s.listings.save(s.u, { ad: AD({ photos: [PNG], thumb: PNG }), profile: {} })).listing;
    const b = (await s.services.save(s.u, SV({ photos: [PNG2], thumb: PNG2 }))).service;
    assert.equal(files(s.cfg).length, 2);
    await s.listings.remove(s.u, a.id);
    const used = () => new Set([...s.listings.photoRefs(), ...s.services.photoRefs()]);
    assert.equal(await s.photos.sweep(used()), 0);                                       // свежие не трогаем
    s.clock.t += DAY + 1000;
    assert.equal(await s.photos.sweep(used()), 1);
    assert.equal(s.photos.has(a.photos[0]), false); assert.equal(s.photos.has(b.photos[0]), true);
    assert.equal(files(s.cfg).length, 1);
});

test('отдача по адресу /api/photo/…: файл, долгий кэш; чужое имя — 404', async () => {
    const s = await setup();
    const ref = await s.photos.put(PNG);
    const store = await makeStore(s.cfg);
    const h = createHandlers({ cfg: s.cfg, store, admin: createAdmin({ token: '', dataDir: s.cfg.dataDir, logger: silent }), accounts: s.accounts, listings: s.listings, photos: s.photos, limiters: limiters(s.cfg), io: makeIo(), logger: silent });
    const res = () => { const r = { code: 200, headers: {}, sent: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; }; r.sendFile = (p) => { r.sent = p; }; r.end = () => r; return r; };
    let r = res(); h.photoGet({ params: { name: ref.split('/').pop() } }, r);
    assert.equal(r.sent, path.join(s.cfg.dataDir, 'photos', ref.split('/').pop()));
    assert.equal(r.headers['Content-Type'], 'image/png'); assert.match(r.headers['Cache-Control'], /immutable/);
    r = res(); h.photoGet({ params: { name: '..%2Faccounts.json' } }, r); assert.equal(r.code, 404);
    r = res(); h.photoGet({ params: { name: 'p_' + '0'.repeat(32) + '.png' } }, r); assert.equal(r.code, 404);
    await store.close();
});
