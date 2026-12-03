'use strict';
// Этап 2: проверка фото (NSFW.js) и «все карточки на модерацию»
const test = require('node:test');
const assert = require('node:assert/strict');
const { decide, createNsfwChecker, BLOCK_SCORE, SOFT_SCORE } = require('../src/nsfw');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { ReportStore } = require('../src/reports');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });
const auth = (t) => ({ authorization: 'Bearer ' + t });
const AD = (extra = {}) => ({ ad: { type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, Набережная 1', description: 'Уютно, до моря 5 минут', photos: [PNG, PNG], thumb: PNG, form: { rooms: '1', guests: '3' }, ...extra }, profile: {} });

const CLOTHES = [{ className: 'Neutral', probability: 0.9 }, { className: 'Porn', probability: 0.02 }, { className: 'Hentai', probability: 0.01 }, { className: 'Sexy', probability: 0.05 }];
const NUDE = [{ className: 'Porn', probability: 0.93 }, { className: 'Neutral', probability: 0.05 }, { className: 'Hentai', probability: 0.01 }, { className: 'Sexy', probability: 0.01 }];
const SPICY = [{ className: 'Sexy', probability: 0.52 }, { className: 'Porn', probability: 0.2 }, { className: 'Neutral', probability: 0.25 }, { className: 'Hentai', probability: 0.03 }];

async function setup(scores) {
    const cfg = Object.assign({}, makeCfg());      // конфиг заморожен: берём копию, чтобы менять флаги
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await listings.init();
    const reports = new ReportStore({ dataDir: cfg.dataDir, logger: silent, hideAt: 3 }); await reports.init();
    const store = await makeStore(cfg);
    const nsfw = createNsfwChecker({ classify: async () => scores, logger: silent });
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, reports, nsfw, limiters: limiters(cfg), io: makeIo(), logger: silent });
    const reg = async (n, verified) => {
        const r = await accounts.register(n, PW);
        if (verified) await accounts.setVerified(nameKey(n), true);
        return { ...accounts.authenticate(r.token), token: r.token };
    };
    return { cfg, clock, accounts, listings, reports, nsfw, store, h, reg };
}


test('порог: 0.93 Porn — блок, 0.52 Sexy — pending, чистое — ok', () => {
    assert.equal(decide(NUDE).verdict, 'blocked');
    assert.equal(decide(SPICY).verdict, 'pending');
    assert.equal(decide(CLOTHES).verdict, 'ok');
    assert.equal(decide([{ className: 'Porn', probability: BLOCK_SCORE - 0.01 }]).verdict, 'pending');
    assert.equal(decide([{ className: 'Hentai', probability: BLOCK_SCORE + 0.01 }]).verdict, 'blocked');
    assert.equal(decide([{ className: 'Sexy', probability: SOFT_SCORE }]).verdict, 'pending');
});

test('проверка: подставной классификатор, таймаут и совокупный итог', async () => {
    const ok = createNsfwChecker({ classify: async () => CLOTHES, logger: silent });
    assert.equal((await ok.check(Buffer.from('img'))).verdict, 'ok');
    const blocked = createNsfwChecker({ classify: async () => NUDE, logger: silent });
    assert.equal((await blocked.check(Buffer.from('img'))).verdict, 'blocked');
    const slow = createNsfwChecker({ classify: () => new Promise(r => setTimeout(() => r(CLOTHES), 300)), timeoutMs: 40, logger: silent });
    const t = await slow.check(Buffer.from('img'));
    assert.equal(t.verdict, 'pending'); assert.equal(t.reason, 'timeout');
    assert.equal(ok.aggregate([{ verdict: 'ok', score: 0.1 }, { verdict: 'pending', score: 0.4 }]).verdict, 'pending');
    assert.equal(ok.aggregate([{ verdict: 'ok' }, { verdict: 'blocked', score: 0.9 }]).verdict, 'blocked');
    assert.equal(ok.aggregate([{ verdict: 'ok' }, { verdict: 'ok' }]).verdict, 'ok');
});

test('HTTP: фото с обнажёнкой не публикуется', async () => {
    const { h, reg, listings, store } = await setup(NUDE);
    const u = await reg('Хозяйка', true);
    const r = res(); await h.listingSave(req({ headers: auth(u.token), body: AD() }), r);
    assert.equal(r.code, 400); assert.equal(r.body.code, 'PHOTO_REJECTED');
    assert.match(r.body.message, /Фото отклонено/);
    assert.equal(listings.raws().length, 0);
    await store.close();
});

test('HTTP: проверенный автор + чистое фото — публикуется сразу', async () => {
    const cfg = Object.assign({}, makeCfg());
    cfg.moderationAll = false;                                  // Этап 3: проверенный и чистое фото — без модерации
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await listings.init();
    const reports = new ReportStore({ dataDir: cfg.dataDir, logger: silent, hideAt: 3 }); await reports.init();
    const store = await makeStore(cfg);
    const nsfw = createNsfwChecker({ classify: async () => CLOTHES, logger: silent });
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, reports, nsfw, limiters: limiters(cfg), io: makeIo(), logger: silent });
    const r0 = await accounts.register('Хозяйка', PW);
    await accounts.setVerified(nameKey('Хозяйка'), true);
    const u = { ...accounts.authenticate(r0.token), token: r0.token };
    let r = res(); await h.listingSave(req({ headers: auth(u.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, undefined, 'не на модерации');
    r = res(); h.listingsList(req(), r);
    assert.equal(r.body.listings.length, 1, 'гость видит карточку');
    await store.close();
});

test('HTTP: непроверенный автор + чистое фото — pending, другие не видят', async () => {
    const { h, reg, store } = await setup(CLOTHES);
    const u = await reg('Новичок', false);
    const b = await reg('Гость', true);
    let r = res(); await h.listingSave(req({ headers: auth(u.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true, 'ждёт модератора');
    r = res(); h.listingsList(req({ headers: auth(b.token) }), r);
    assert.equal(r.body.listings.length, 0, 'B не видит pending A');
    r = res(); h.listingsMine(req({ headers: auth(u.token) }), r);
    assert.equal(r.body.listings.length, 1, 'автор видит свою');
    await store.close();
});

test('HTTP: AI не успел за 20 секунд — pending, не публикуем', async () => {
    const cfgSlow = Object.assign({}, makeCfg());
    cfgSlow.moderationAll = false;
    const { createHandlers: ch } = require('../src/http');
    const { AccountStore: AS, nameKey: nk } = require('../src/accounts');
    const reports = new ReportStore({ dataDir: cfgSlow.dataDir, logger: silent, hideAt: 3 }); await reports.init();
    const accounts = new AS({ dataDir: cfgSlow.dataDir, limits: cfgSlow.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfgSlow.dataDir, accounts, limits: cfgSlow.limits, logger: silent }); await listings.init();
    const slow = createNsfwChecker({ classify: () => new Promise(r => setTimeout(() => r(CLOTHES), 300)), timeoutMs: 40, logger: silent });
    const admin = createAdmin({ token: '', dataDir: cfgSlow.dataDir, logger: silent });
    const store = await makeStore(cfgSlow);
    const h = ch({ cfg: cfgSlow, store, admin, accounts, listings, reports, nsfw: slow, limiters: limiters(cfgSlow), io: makeIo(), logger: silent });
    const r0 = await accounts.register('Хозяйка', PW);
    await accounts.setVerified(nk('Хозяйка'), true);
    const u = { ...accounts.authenticate(r0.token), token: r0.token };
    const r = res(); await h.listingSave(req({ headers: auth(u.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true, 'не успели — на модерацию');
    await store.close();
});

test('HTTP: спорное фото (0.5) у проверенного — pending', async () => {
    const { h, reg, store } = await setup(SPICY);
    const u = await reg('Хозяйка', true);
    const r = res(); await h.listingSave(req({ headers: auth(u.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true);
    await store.close();
});

test('pending-карточка автора сверху у него, другие её не видят', async () => {
    const { h, reg, store } = await setup(CLOTHES);
    const a = await reg('Новичок', false);          // непроверенный → pending
    const b = await reg('Хозяйка', true);          // проверенная → сразу в ленте
    let r = res(); await h.listingSave(req({ headers: auth(a.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true);
    r = res(); await h.listingSave(req({ headers: auth(b.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, undefined);
    // A: своя pending-карточка сверху и с пометкой
    r = res(); await h.listingsList(req({ headers: auth(a.token) }), r);
    assert.equal(r.body.listings[0].pending, true, 'своя — первой');
    // B: pending A не видит
    r = res(); await h.listingsList(req({ headers: auth(b.token) }), r);
    assert.equal(r.body.listings.some(x => x.pending), false);
    assert.equal(r.body.listings.length, 1);
    await store.close();
});
