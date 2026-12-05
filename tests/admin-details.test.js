'use strict';
// Просмотр карточек в админке: детали объявления, карточки и услуги + доступ только админу
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { RequestStore } = require('../src/requests');
const { ServiceStore } = require('../src/services');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const TOKEN = 'admin-token-123';
const ADM = { authorization: 'Bearer ' + TOKEN };

async function setup() {
    const cfg = makeCfg();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await listings.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await requests.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, logger: silent }); await services.init();
    const store = await makeStore(cfg);
    const admin = createAdmin({ token: TOKEN, dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, requests, services, limiters: limiters(cfg), io: makeIo(), logger: silent });
    const reg = async (n) => { const u = await accounts.register(n, PW); await accounts.setVerified(nameKey(n), true); return u; };
    return { cfg, accounts, listings, requests, services, store, h, reg };
}
const res = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });

const AD = {
    type: 'rent', title: 'Студия у моря для админки', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, Набережная 1',
    description: 'Уютная студия с видом', photos: [PNG, PNG], thumb: PNG, facts: [], amenities: ['wifi'], terms: [], rules: [],
    coords: [44.9, 37.3], busy: ['2027-08-01'], form: { guests: '3', rooms: '1 комната' },
    units: [{ id: 'u1', name: 'Номер 2', priceNum: 2500, price: '2 500 ₽/сут', guests: '2', rooms: '1 комната', description: 'Второй номер', amenities: ['wifi'], busy: [], photos: [PNG] }]
};

test('админка: объявление открывается целиком — фото, адрес, описание, варианты', async () => {
    const { h, reg, store } = await setup();
    const u = await reg('Хозяйка');
    const hdr = { authorization: 'Bearer ' + u.token };
    let r = res(); await h.listingSave(req({ headers: hdr, body: { ad: AD, profile: {} } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const id = r.body.listing.id;

    r = res(); await h.adminListingDetail(req({ headers: ADM, params: { id } }), r);
    assert.equal(r.code, 200);
    const l = r.body.listing;
    assert.equal(l.title, 'Студия у моря для админки');
    assert.equal(l.location, 'Анапа, Набережная 1');
    assert.equal(l.description, 'Уютная студия с видом');
    assert.equal(l.priceNum, 2500);   // цена «от» — минимум по вариантам
    assert.equal(l.ownerName, 'Хозяйка');
    assert.equal(l.status, 'active');
    assert.deepEqual(l.busy, []);   // при вариантах общая занятость пустая — считаются варианты
    assert.equal(l.units.length, 1);
    assert.equal(l.units[0].name, 'Номер 2');
    assert.ok(Array.isArray(l.photos));

    // без токена и с чужим токеном — нельзя
    r = res(); await h.adminListingDetail(req({ params: { id } }), r); assert.notEqual(r.code, 200);
    r = res(); await h.adminListingDetail(req({ headers: { authorization: 'Bearer wrong' }, params: { id } }), r); assert.notEqual(r.code, 200);
    // несуществующее объявление
    r = res(); await h.adminListingDetail(req({ headers: ADM, params: { id: 'l_none' } }), r); assert.equal(r.code, 404);
    await store.close();
});

test('админка: карточка «Ищу/Предлагаю» и услуга открываются целиком', async () => {
    const { h, reg, store } = await setup();
    const u = await reg('Анна');
    const hdr = { authorization: 'Bearer ' + u.token };

    let r = res();
    await h.requestCreate(req({ headers: hdr, body: { section: 'trips', kind: 'offer', title: 'Трансфер в Адлер', city: 'Анапа', dateFrom: '2027-07-01', guests: '3', budget: 2500, text: 'Выезд в 8:00' } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const rid = r.body.request.id;
    r = res(); await h.adminRequestDetail(req({ headers: ADM, params: { id: rid } }), r);
    assert.equal(r.code, 200);
    assert.equal(r.body.request.title, 'Трансфер в Адлер');
    assert.equal(r.body.request.section, 'trips');
    assert.equal(r.body.request.city, 'Анапа');
    assert.ok(Array.isArray(r.body.request.photos));

    r = res();
    await h.serviceSave(req({ headers: hdr, body: { id: null, title: 'Морская прогулка', tag: 'tours', text: 'Дельфины', city: 'Анапа', price: 1500, photos: [PNG, PNG] } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const sid = r.body.service.id;
    r = res(); await h.adminServiceDetail(req({ headers: ADM, params: { id: sid } }), r);
    assert.equal(r.code, 200);
    assert.equal(r.body.service.title, 'Морская прогулка');
    assert.equal(r.body.service.city, 'Анапа');
    assert.ok(Array.isArray(r.body.service.photos));
    await store.close();
});
