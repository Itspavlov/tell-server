'use strict';
// Лимиты, дубли и поднятия в топ: кулдаун 2 часа, 20 карточек, 5 друзей — поднятие.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore, nameKey } = require('../src/accounts');
const { ListingStore } = require('../src/listings');
const { RequestStore } = require('../src/requests');
const { ServiceStore } = require('../src/services');
const { InviteStore, MAX_CARDS, COOLDOWN_MS } = require('../src/invites');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
const HOUR = 3600 * 1000;
let ipN = 0;

const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });
const AD = (n, extra = {}) => ({ ad: { type: 'rent', title: 'Студия ' + n, priceNum: 3000, price: '3 000', location: 'Адлер, ул. Ленина, ' + n, description: 'x', photos: [PNG], thumb: PNG, category: 'apartment', ...extra }, profile: { phone: '', about: '' } });
const CARD = (n, extra = {}) => ({ section: 'work', kind: 'offer', title: 'Грузчик ' + n, city: 'Адлер', ...extra });
const SVC = (n, extra = {}) => ({ title: 'Прогулка ' + n, tag: 'sea', price: 1500, unit: 'person', city: 'Адлер', ...extra });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await listings.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await requests.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, logger: silent }); await services.init();
    const invites = new InviteStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await invites.init();
    const store = await makeStore(cfg);
    const io = makeIo();
    const sent = [];
    const notifier = { notify: (ids, p) => sent.push({ ids, p }) };
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, requests, services, invites, limiters: limiters(cfg), io, notifier, logger: silent });
    const reg = async (n) => {
        const r = res(); await h.register(req({ ip: '7.7.7.' + (++ipN), body: { name: n, password: PW } }), r);
        assert.equal(r.code, 201, n);
        return { id: r.body.user.id, name: n, token: r.body.token, hdr: { authorization: 'Bearer ' + r.body.token } };
    };
    const cards = (u) => invites.countCards(u.id, { listings, requests, services });
    return { cfg, clock, now, accounts, listings, requests, services, invites, store, h, reg, sent, cards };
}


test('приглашения: код один на человека, ссылка не привязывается к себе и повторно', async () => {
    const { invites, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const code = await invites.ensureCode(a.id);
    assert.equal(code, await invites.ensureCode(a.id));
    assert.equal(await invites.attach(a.id, code), false);        // себя пригласить нельзя
    assert.equal(await invites.attach(b.id, code), true);
    assert.equal(await invites.attach(b.id, code), false);        // повторно — нет
    assert.equal(invites.friendsOf(a.id).length, 1);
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
    const { h, reg, clock, listings, store, cards } = await setup();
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


test('шкала друзей: 5 друзей → поднятие, 6-й → 1/5, 10-й → второе; больше 3 не копится', async () => {
    const { invites, accounts, reg, store } = await setup();
    const inviter = await reg('Хозяин');
    assert.equal(accounts.bumpCount(inviter.id), 1);                 // приветственное
    assert.equal(accounts.welcomeAvailable(inviter.id), true);
    const code = await invites.ensureCode(inviter.id);
    const addFriend = async (i) => {
        const f = await reg('Друг' + i);
        assert.equal(await invites.attach(f.id, code), true);
        return invites.qualify(f.id);
    };
    for (let i = 1; i <= 4; i++) { const q = await addFriend(i); assert.equal(q.bump, false); assert.equal(q.scale, i); }
    let q = await addFriend(5);
    assert.equal(q.bump, true); assert.equal(q.scale, 0);            // 5-й друг — поднятие, шкала сброшена
    assert.equal(accounts.bumpCount(inviter.id), 2);                 // приветственное + за друга
    q = await addFriend(6);
    assert.equal(q.bump, false); assert.equal(q.scale, 1);           // 6-й — 1/5
    for (let i = 7; i <= 10; i++) q = await addFriend(i);
    assert.equal(q.bump, true); assert.equal(q.scale, 0);            // 10-й — второе поднятие
    assert.equal(accounts.bumpCount(inviter.id), 3);                 // 3 — это предел
    for (let i = 11; i <= 15; i++) q = await addFriend(i);
    assert.equal(q.bump, false);                                     // 4-е не появляется
    assert.equal(accounts.bumpCount(inviter.id), 3);
    assert.equal(accounts.friendScaleOf(inviter.id), 5);              // копим 5/5
    await store.close();
});

test('после траты накопленное 5/5 выдаётся сразу', async () => {
    const { invites, accounts, reg, store } = await setup();
    const inviter = await reg('Хозяин2');
    const code = await invites.ensureCode(inviter.id);
    for (let i = 1; i <= 15; i++) {
        const f = await reg('Гость' + i);
        await invites.attach(f.id, code);
        await invites.qualify(f.id);
    }
    assert.equal(accounts.bumpCount(inviter.id), 3);
    assert.equal(accounts.friendScaleOf(inviter.id), 5);
    const spent = await invites.spendBump(inviter.id);
    assert.ok(spent.spent);
    assert.ok(spent.granted);                                        // накопленное выдано сразу
    assert.equal(accounts.bumpCount(inviter.id), 3);
    assert.equal(accounts.friendScaleOf(inviter.id), 0);
    await store.close();
});

test('поднятие в топ: 6-я позиция, выше не поднимает, снятую нельзя, аудит пишется', async () => {
    const fs = require('fs'), path = require('path');
    const { h, reg, clock, accounts, cfg, listings, store } = await setup();
    const put = async (hdr, ad) => { const r = res(); await h.listingSave(req({ headers: hdr, body: ad }), r); assert.equal(r.code, 200, JSON.stringify(r.body)); return r.body.listing.id; };
    const me = await reg('Топик');
    const mine = await put(me.hdr, AD(50));                    // моя карточка — самая старая, внизу ленты
    clock.t += 1000;
    for (let i = 1; i <= 8; i++) { const o = await reg('Владелец' + i); await put(o.hdr, AD(i)); clock.t += 1000; }
    let page = listings.page({ limit: 20 }).listings.map(l => l.id);
    assert.equal(page.indexOf(mine), 8);                       // в самом низу
    let r = res(); await h.listingTop(req({ headers: me.hdr, params: { id: mine } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.state.bumpsLeft, 0);                   // приветственное потрачено
    page = listings.page({ limit: 20 }).listings.map(l => l.id);
    assert.equal(page.indexOf(mine), 5);                       // встала на 6-ю позицию
    // аудит: top <user> <listing> welcome - <time>
    const log = fs.readFileSync(path.join(cfg.dataDir, 'audit.log'), 'utf-8');
    assert.match(log, new RegExp('^top ' + me.id + ' ' + mine + ' welcome - ', 'm'));
    // поднятий больше нет
    r = res(); await h.listingTop(req({ headers: me.hdr, params: { id: mine } }), r);
    assert.equal(r.code, 409); assert.equal(r.body.code, 'NO_BUMPS');
    // чужая карточка — нельзя, своя выше 6-го — поднятие тратится, позиция та же
    await accounts.addBump(me.id, { source: 'friend' });
    r = res(); await h.listingTop(req({ headers: me.hdr, params: { id: page[0] } }), r);
    assert.equal(r.code, 409);
    clock.t += COOLDOWN_MS + 1000;
    const fresh = await put(me.hdr, AD(51));                   // новая карточка уже первая
    r = res(); await h.listingTop(req({ headers: me.hdr, params: { id: fresh } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.state.bumpsLeft, 0);
    page = listings.page({ limit: 30 }).listings.map(l => l.id);
    assert.equal(page.indexOf(fresh), 0);                      // осталась на месте
    // снятую (по сроку) поднимать нельзя
    clock.t += 10 * 24 * HOUR;
    await accounts.addBump(me.id, { source: 'friend' });
    r = res(); await h.listingTop(req({ headers: me.hdr, params: { id: mine } }), r);
    assert.equal(r.code, 409); assert.match(String(r.body.message), /в ленту/i);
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
    const same = { location: 'Адлер, ул. Ленина, 1', priceNum: 3100, price: '3 100' };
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

test('HTTP: /api/invites/me отдаёт шкалу, поднятия, кулдаун и сколько карточек занято', async () => {
    const { h, reg, store } = await setup();
    const a = await reg('Профиль');
    let r = res(); await h.invitesMe(req({ headers: a.hdr }), r);
    assert.equal(r.code, 200);
    assert.equal(r.body.welcomeBump, true);
    assert.equal(r.body.bumpsLeft, 1);
    assert.equal(r.body.friendScale, 0);
    assert.equal(r.body.cardsCount, 0);
    assert.equal(r.body.maxCards, 20);
    assert.equal(r.body.cooldownMs, 0);
    r = res(); await h.listingSave(req({ headers: a.hdr, body: AD(1) }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.invitesMe(req({ headers: a.hdr }), r);
    assert.equal(r.body.cardsCount, 1);
    assert.ok(r.body.cooldownMs > 0);
    await store.close();
});

test('приветственный бонус: один, только новым аккаунтам, тратится один раз', async () => {
    const { invites, accounts, reg, store } = await setup();
    const u = await reg('Новичок');
    assert.equal(accounts.welcomeAvailable(u.id), true);
    assert.equal(accounts.bumpCount(u.id), 1);
    const r = await invites.spendBump(u.id);
    assert.equal(r.spent.source, 'welcome');
    assert.equal(accounts.bumpCount(u.id), 0);
    assert.equal(accounts.welcomeAvailable(u.id), false);
    assert.equal(await invites.spendBump(u.id), null);               // второго нет
    await store.close();
});
