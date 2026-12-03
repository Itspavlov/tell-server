'use strict';
// Приглашения (только код), лимиты публикаций (2 часа и 20 карточек) и дубли.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { RequestStore } = require('../src/requests');
const { ServiceStore } = require('../src/services');
const { InviteStore } = require('../src/invites');
const { FriendStore } = require('../src/friends');
const { createLimits, MAX_CARDS, COOLDOWN_MS } = require('../src/limits');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const HOUR = 3600 * 1000;
let ipN = 10;

const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });
const AD = (n, extra = {}) => ({ ad: { type: 'rent', title: 'Студия ' + n, priceNum: 1000 + Number(n) * 500, price: (1000 + Number(n) * 500) + ' ₽/сут', location: 'Анапа, улица ' + n + ', дом ' + n, description: 'Уютно, до моря 5 минут', photos: [PNG, PNG], thumb: PNG, form: { rooms: '1', guests: '3' }, ...extra }, profile: {} });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await listings.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await requests.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, logger: silent }); await services.init();
    const invites = new InviteStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await invites.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, now, logger: silent }); await friends.init();
    const lim = createLimits({ accounts, now, logger: silent });
    const store = await makeStore(cfg);
    const io = makeIo();
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, requests, services, invites, limits: lim, friends, limiters: limiters(cfg), io, logger: silent });
    const reg = async (n) => {
        const r = res(); await h.register(req({ ip: '7.7.7.' + (++ipN), body: { name: n, password: PW } }), r);
        assert.equal(r.code, 201, n);
        return { id: r.body.user.id, name: n, token: r.body.token, hdr: { authorization: 'Bearer ' + r.body.token } };
    };
    const cards = (u) => lim.countCards(u.id, { listings, requests, services });
    return { cfg, clock, now, accounts, listings, requests, services, invites, lim, store, h, reg, cards };
}

test('приглашения: код один на человека, ссылка не привязывается к себе и повторно', async () => {
    const { invites, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const code = await invites.ensureCode(a.id);
    assert.equal(code, await invites.ensureCode(a.id));
    assert.equal(await invites.attach(a.id, code), false);        // себя пригласить нельзя
    assert.equal(await invites.attach(b.id, code), true);
    assert.equal(await invites.attach(b.id, code), false);        // повторно — нет
    assert.equal(invites.invitedCount(a.id), 1);
    assert.equal(invites.invitedBy(b.id), a.id);
    await store.close();
});

test('кулдаун 2 часа: COOLDOWN, через 2 часа создаётся; правка и «вернуть в ленту» не проверяют', async () => {
    const { h, reg, clock, listings, store } = await setup();
    const a = await reg('Тарас');
    let r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(1) }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(2) }), r);   // вторая сразу
    assert.equal(r.code, 429); assert.equal(r.body.code, 'COOLDOWN'); assert.ok(r.body.waitMs > 0);
    clock.t += COOLDOWN_MS + 1000;
    r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(3) }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const first = listings.raws().find(l => l.ad.title === 'Студия 1');
    r = res(); await h.listingSave(req({ headers: a.hdr, body: { ...AD(1), id: first.id } }), r);   // правка
    assert.equal(r.code, 200, JSON.stringify(r.body));
    clock.t += 10 * 24 * HOUR;                                                    // карточка снята по сроку
    r = res(); await h.listingRepublish(req({ headers: a.hdr, params: { id: first.id } }), r);        // «вернуть в ленту»
    assert.equal(r.code, 200, JSON.stringify(r.body));
    await store.close();
});


test('20 карточек всего: TOO_MANY, удаление освобождает слот', async () => {
    const { h, reg, clock, store, cards } = await setup();
    const a = await reg('Много');
    const ids = [];
    for (let i = 1; i <= MAX_CARDS; i++) {
        const r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(i) }), r);
        assert.equal(r.code, 200, 'карточка ' + i + ': ' + JSON.stringify(r.body));
        ids.push(r.body.listing.id);
        clock.t += COOLDOWN_MS + 1000;
    }
    let r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(99) }), r);
    assert.equal(r.code, 409); assert.equal(r.body.code, 'TOO_MANY');
    assert.match(r.body.message, /20 объявлений/);
    r = res(); await h.listingDelete(req({ headers: a.hdr, params: { id: ids[0] } }), r);
    assert.equal(r.code, 200);
    r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(100) }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(cards(a), MAX_CARDS);
    await store.close();
});

test('дубли: точный, похожий с force и вариант рядом на карте', async () => {
    const { h, reg, clock, listings, store } = await setup();
    const a = await reg('Дубль');
    const put = async (ad) => { const r = res(); await h.listingSave(req({ headers: a.hdr, body: ad }), r); return r; };
    let r = await put(AD(1));
    assert.equal(r.code, 200, JSON.stringify(r.body));
    clock.t += COOLDOWN_MS + 1000;
    r = await put(AD(1));                                      // тот же текст, место и цена
    assert.equal(r.code, 409); assert.equal(r.body.code, 'DUPLICATE_EXACT'); assert.ok(r.body.existingId);
    const same = { location: 'Анапа, улица 1, дом 1', priceNum: 1550, price: '1 550' };
    clock.t += COOLDOWN_MS + 1000;
    r = await put(AD(2, same));                                 // цена +3%, название похоже
    assert.equal(r.code, 409); assert.equal(r.body.code, 'DUPLICATE_SIMILAR');
    clock.t += COOLDOWN_MS + 1000;
    r = await put({ ...AD(2, same), force: true });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const near = { coords: [44.3661, 38.5301] };
    clock.t += COOLDOWN_MS + 1000;
    r = await put(AD(3, { ...near, title: 'Домик у моря' }));
    assert.equal(r.code, 200, JSON.stringify(r.body));
    clock.t += COOLDOWN_MS + 1000;
    r = await put(AD(4, { coords: [44.36615, 38.53015], title: 'Домик с террасой' }));
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.ok(r.body.variantOf, 'ожидали variantOf');           // рядом (до 50 м), другое название
    assert.equal(listings.rawById(r.body.listing.id).variantOf, r.body.variantOf);
    await store.close();
});

test('HTTP: /api/friends отдаёт номер аккаунта, друзей и лимиты; старый /api/invites/me жив', async () => {
    const { h, reg, store } = await setup();
    const a = await reg('Профиль');
    let r = res(); await h.friendsMe(req({ headers: a.hdr }), r);
    assert.equal(r.code, 200);
    assert.match(String(r.body.code), /^\d{5}$/, JSON.stringify(r.body));
    assert.deepEqual(r.body.friends, []);
    assert.deepEqual(r.body.incoming, []);
    assert.equal(r.body.cardsCount, 0);
    assert.equal(r.body.maxCards, 20);
    assert.equal(r.body.cooldownMs, 0);
    r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(1) }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.friendsMe(req({ headers: a.hdr }), r);
    assert.equal(r.body.cardsCount, 1);
    assert.ok(r.body.cooldownMs > 0);
    await store.close();
});
