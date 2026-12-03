'use strict';
// Проверка фото на оружие (YOLOv8n-OIV7): порог, отказ, отсутствие модели → pending
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWeaponChecker, decide: _d, WEAPON_WORDS } = require('../src/weapons');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { ReportStore } = require('../src/reports');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { createNsfwChecker } = require('../src/nsfw');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });
const auth = (t) => ({ authorization: 'Bearer ' + t });
const AD = (extra = {}) => ({ ad: { type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, Набережная 1', description: 'Уютно, до моря 5 минут', photos: [PNG, PNG], thumb: PNG, form: { rooms: '1', guests: '3' }, ...extra }, profile: {} });

const GUN = [{ cls: 'Handgun', score: 0.88 }];
const CLEAN = [{ cls: 'Person', score: 0.9 }, { cls: 'Knife', score: 0.2 }];

test('оружие: порог и классы', () => {
    const c = createWeaponChecker({ detect: async () => GUN, logger: silent });
    assert.equal(c.decide(GUN).verdict, 'blocked');
    assert.equal(c.decide(CLEAN).verdict, 'ok');                 // нож ниже порога 0.35
    assert.equal(c.decide([{ cls: 'Knife', score: 0.5 }]).verdict, 'blocked');
    assert.equal(c.decide([{ cls: 'Rifle', score: 0.4 }]).verdict, 'blocked');
    assert.equal(c.decide([{ cls: 'Person', score: 0.99 }]).verdict, 'ok');
    assert.match('Handgun', WEAPON_WORDS);
});

test('оружие: check с подставным детектором; без модели — pending', async () => {
    const gun = createWeaponChecker({ detect: async () => GUN, logger: silent });
    assert.equal((await gun.check(Buffer.from('img'))).verdict, 'blocked');
    const clean = createWeaponChecker({ detect: async () => CLEAN, logger: silent });
    assert.equal((await clean.check(Buffer.from('img'))).verdict, 'ok');
    const none = createWeaponChecker({ logger: silent });
    const r = await none.check(Buffer.from('img'));
    assert.equal(r.verdict, 'pending'); assert.equal(r.reason, 'no_model');
    const slow = createWeaponChecker({ detect: () => new Promise(r => setTimeout(() => r(GUN), 300)), timeoutMs: 40, logger: silent });
    const t = await slow.check(Buffer.from('img'));
    assert.equal(t.verdict, 'pending'); assert.equal(t.reason, 'timeout');
});

test('HTTP: фото с оружием отклоняется, чистое — публикуется на модерацию', async () => {
    const mk = async (boxes) => {
        const cfg = Object.assign({}, makeCfg());
        cfg.moderationAll = true;
        const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
        const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await listings.init();
        const reports = new ReportStore({ dataDir: cfg.dataDir, logger: silent, hideAt: 3 }); await reports.init();
        const store = await makeStore(cfg);
        const nsfw = createNsfwChecker({ classify: async () => [{ className: 'Neutral', probability: 0.9 }], logger: silent });
        const weapons = createWeaponChecker({ detect: async () => boxes, logger: silent });
        const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
        const h = createHandlers({ cfg, store, admin, accounts, listings, reports, nsfw, weapons, limiters: limiters(cfg), io: makeIo(), logger: silent });
        const r0 = await accounts.register('Хозяйка', PW);
        await accounts.setVerified(nameKey('Хозяйка'), true);
        return { h, store, u: { ...accounts.authenticate(r0.token), token: r0.token } };
    };
    let env = await mk(GUN);
    let r = res(); await env.h.listingSave(req({ headers: auth(env.u.token), body: AD() }), r);
    assert.equal(r.code, 400); assert.equal(r.body.code, 'PHOTO_REJECTED');
    assert.match(r.body.message, /оружие/);
    await env.store.close();

    env = await mk(CLEAN);
    r = res(); await env.h.listingSave(req({ headers: auth(env.u.token), body: AD() }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.held, true, 'уходит на ручную модерацию');
    await env.store.close();
});
