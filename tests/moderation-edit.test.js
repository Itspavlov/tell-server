'use strict';
// Правка карточки, которая ждёт модератора, не должна публиковать её автоматически
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { ReportStore } = require('../src/reports');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const res = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '3.3.3.3', params: {}, query: {}, headers: {}, body: {}, ...o });

const AD = (extra = {}) => ({
    type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, ул. Ленина 5',
    description: 'Уютно', photos: [PNG, PNG], thumb: PNG, facts: [], amenities: ['wifi'], terms: [], rules: [],
    coords: [44.89, 37.31], busy: [], form: { guests: '3', rooms: '1 комната' }, ...extra
});

async function setup() {
    const cfg = makeCfg({ env: { MODERATION_ALL: 'on' } });   // все новые карточки — на модерацию
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await listings.init();
    const reports = new ReportStore({ dataDir: cfg.dataDir, logger: silent, hideAt: 3 }); await reports.init();
    const store = await makeStore(cfg);
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, reports, limiters: limiters(cfg), io: makeIo(), logger: silent });
    const u = await accounts.register('Хозяйка', PW);
    await accounts.setVerified(nameKey('Хозяйка'), true);      // даже проверенный автор: MODERATION_ALL включён
    return { cfg, accounts, listings, reports, store, h, u };
}

test('правка карточки на модерации не публикует её', async () => {
    const { h, reports, store, u } = await setup();
    const hdr = { authorization: 'Bearer ' + u.token };
    let r = res();
    await h.listingSave(req({ headers: hdr, body: { ad: AD(), profile: {} } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true, 'новая карточка ждёт модератора');
    const id = r.body.listing.id;
    assert.equal(reports.isHeld('listing', id), true);

    // автор правит карточку, пока она на модерации
    r = res();
    await h.listingSave(req({ headers: hdr, body: { id, ad: AD({ title: 'Студия у моря, обновлено' }), profile: {} } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true, 'после правки карточка по-прежнему на модерации');
    assert.equal(r.body.listing.pending, true);
    assert.equal(reports.isHeld('listing', id), true);

    // модератор одобрил — дальнейшая правка уже не скрывает карточку
    await reports.release('listing', id);
    r = res();
    await h.listingSave(req({ headers: hdr, body: { id, ad: AD({ title: 'Студия у моря, ещё раз' }), profile: {} } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(!!r.body.held, false, 'одобренная карточка после правки остаётся в ленте');
    await store.close();
});
