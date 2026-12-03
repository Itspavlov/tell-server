'use strict';
// Друзья: заявка → принятие → друзья; отказ, удаление и диалог с другом.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore, nameKey } = require('../src/accounts');
const { FriendStore, RETRY_MS } = require('../src/friends');
const { DmStore } = require('../src/dm');
const { InviteStore } = require('../src/invites');
const { createLimits } = require('../src/limits');
const { ListingStore } = require('../src/listings');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const PW = 'correct horse 9';
let ipN = 40;

const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await accounts.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, now, logger: silent }); await friends.init();
    const dms = new DmStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, friends, media: { check: () => ({ ok: true, dur: 3 }) }, now, logger: silent }); await dms.init();
    const invites = new InviteStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await invites.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await listings.init();
    const limits = createLimits({ accounts, now, logger: silent });
    const store = await makeStore(cfg);
    const io = makeIo();
    const sent = [];
    const notifier = { notify: (ids, p) => sent.push({ ids, p }) };
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, invites, limits, friends, dms, limiters: limiters(cfg), io, notifier, logger: silent });
    const reg = async (n) => {
        const r = res(); await h.register(req({ ip: '7.7.8.' + (++ipN), body: { name: n, password: PW } }), r);
        assert.equal(r.code, 201, n);
        return { id: r.body.user.id, name: n, token: r.body.token, hdr: { authorization: 'Bearer ' + r.body.token }, user: r.body.user };
    };
    return { cfg, clock, now, accounts, friends, dms, invites, limits, listings, store, h, reg, sent };
}

const friendOf = (list, id) => list.friends.some(f => f.id === id);

test('друзья: заявка → принятие; у обоих одна и та же связь', async () => {
    const { friends, reg, store, sent } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const r = await friends.request(a.id, b.id);
    assert.equal(r.ok, true); assert.equal(r.status, 'pending');
    assert.equal(friends.areFriends(a.id, b.id), false);
    assert.equal(friends.list(b.id).incoming.length, 1);
    assert.equal(friends.list(a.id).outgoing.length, 1);
    const acc = await friends.accept(b.id, r.requestId);
    assert.equal(acc.ok, true);
    assert.equal(friends.areFriends(a.id, b.id), true);
    assert.equal(friends.areFriends(b.id, a.id), true);
    assert.ok(friendOf(friends.list(a.id), b.id));
    assert.ok(friendOf(friends.list(b.id), a.id));
    await store.close();
});

test('друзья: взаимные заявки сразу дают дружбу; свою заявку принять нельзя', async () => {
    const { friends, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const first = await friends.request(a.id, b.id);
    assert.equal((await friends.accept(a.id, first.requestId)).code, 'OWN_REQUEST');
    const back = await friends.request(b.id, a.id);       // Борис добавляет в ответ
    assert.equal(back.ok, true); assert.equal(back.status, 'accepted');
    assert.equal(friends.areFriends(a.id, b.id), true);
    await store.close();
});

test('друзья: отказ, недельная пауза и повторная заявка после неё', async () => {
    const { friends, reg, clock, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const r = await friends.request(a.id, b.id);
    assert.equal((await friends.decline(b.id, r.requestId)).ok, true);
    assert.equal(friends.areFriends(a.id, b.id), false);
    const again = await friends.request(a.id, b.id);
    assert.equal(again.code, 'REQUEST_COOLDOWN'); assert.ok(again.waitMs > 0);
    clock.t += RETRY_MS + 1000;
    const later = await friends.request(a.id, b.id);
    assert.equal(later.ok, true); assert.equal(later.status, 'pending');
    await store.close();
});

test('друзья: чужую заявку принять нельзя, себя добавить нельзя', async () => {
    const { friends, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис'), c = await reg('Вера');
    const r = await friends.request(a.id, b.id);
    assert.equal((await friends.accept(c.id, r.requestId)).code, 'REQUEST_NOT_FOUND');
    assert.equal((await friends.request(a.id, a.id)).code, 'FRIENDS_SELF');
    assert.equal((await friends.request(a.id, 'u_нет')).code, 'USER_NOT_FOUND');
    await store.close();
});

test('друзья: удаление убирает связь у обоих, диалог остаётся', async () => {
    const { friends, dms, accounts, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const r = await friends.request(a.id, b.id);
    await friends.accept(b.id, r.requestId);
    const ua = accounts.byId(a.id), ub = accounts.byId(b.id);
    const conv = await dms.openPeer(ua, b.id);
    assert.equal(conv.ok, true);
    assert.equal((await friends.remove(a.id, b.id)).ok, true);
    assert.equal(friends.areFriends(a.id, b.id), false);
    assert.equal(friends.list(b.id).friends.length, 0);
    // диалог не удаляется: переписка остаётся
    assert.ok(dms.data.convs[conv.conv.id]);
    // повторное удаление — уже не друг
    assert.equal((await friends.remove(a.id, b.id)).code, 'NOT_FRIENDS');
    await store.close();
});

test('диалог с другом: один на двоих, доступен с обеих сторон, без объявления', async () => {
    const { dms, accounts, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис'), c = await reg('Вера');
    const ua = accounts.byId(a.id), ub = accounts.byId(b.id), uc = accounts.byId(c.id);
    const first = await dms.openPeer(ua, b.id);
    assert.equal(first.ok, true); assert.equal(first.created, true);
    const second = await dms.openPeer(ub, a.id);                 // с другой стороны — тот же диалог
    assert.equal(second.ok, true); assert.equal(second.created, false);
    assert.equal(second.conv.id, first.conv.id);
    assert.equal((await dms.openPeer(ua, a.id)).code, 'SELF_DM');
    assert.equal((await dms.openPeer(ua, 'u_нет')).code, 'USER_NOT_FOUND');
    const blk = await dms.block(ub, second.conv.id, true);      // Борис заблокировал Анну (по диалогу)
    assert.equal(blk.ok, true);
    assert.equal((await dms.openPeer(ua, b.id)).code, 'BLOCKED');
    assert.equal((await dms.openPeer(uc, b.id)).ok, true);       // остальным можно
    await store.close();
});

test('HTTP: добавить друга по номеру аккаунта, принять и удалить', async () => {
    const { h, reg, accounts, store, sent } = await setup();
    const a = await reg('Анна'), b = await reg('Борис'), c = await reg('Чужой');
    const codeB = await accounts.ensureCode(b.id);
    let r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { code: codeB } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending');
    const requestId = r.body.requestId;
    assert.ok(sent.some(x => x.ids.includes(b.id) && x.p.kind === 'friend'));

    r = res(); await h.friendsMe(req({ headers: b.hdr }), r);
    assert.equal(r.body.incoming.length, 1);
    assert.equal(r.body.incoming[0].from.id, a.id);

    r = res(); await h.friendsAccept(req({ headers: b.hdr, params: { id: requestId } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.list.friends.length, 1);

    r = res(); await h.friendsMe(req({ headers: a.hdr }), r);
    assert.equal(r.body.friends[0].id, b.id);
    assert.match(String(r.body.code), /^\d{5}$/);

    r = res(); await h.friendsRequest(req({ headers: c.hdr, body: { code: '00000' } }), r);
    assert.equal(r.code, 404);

    r = res(); await h.friendRemove(req({ headers: a.hdr, params: { id: b.id } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.list.friends.length, 0);
    await store.close();
});

test('HTTP: заявку можно отклонить, чужие заявки не видны', async () => {
    const { h, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис'), c = await reg('Вера');
    let r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { id: b.id } }), r);
    const requestId = r.body.requestId;
    r = res(); await h.friendsMe(req({ headers: c.hdr }), r);
    assert.equal(r.body.incoming.length, 0);
    r = res(); await h.friendsDecline(req({ headers: b.hdr, params: { id: requestId } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.friendsMe(req({ headers: b.hdr }), r);
    assert.equal(r.body.incoming.length, 0);
    assert.equal(r.body.friends.length, 0);
    await store.close();
});
test('друзья: найти человека по имени, ID и телефону и получить заявку', async () => {
    const { h, reg, accounts, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    await accounts.setPhone(b.id, '+7 (900) 123-45-67');
    assert.equal(accounts.phoneOf(b.id), '9001234567');            // храним последние 10 цифр

    // по имени (точное совпадение, регистр не важен)
    let r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: 'борис' } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.requestId, [a.id, b.id].sort().join('|'));
    // повторно — та же заявка, без дублей
    r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { id: b.id } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending');
    await store.close();
});

test('друзья: поиск по телефону и ID чужого человека', async () => {
    const { h, reg, accounts, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис'), c = await reg('Вера');
    await accounts.setPhone(b.id, '8 900 555-11-22');
    await accounts.setPhone(c.id, '+7 900 777-33-44');

    let r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: '89005551122' } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: '+7 900 777 33 44' } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: c.id } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));

    r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: '89990000000' } }), r);
    assert.equal(r.code, 404);                                     // такого телефона нет
    r = res(); await h.friendsRequest(req({ headers: a.hdr, body: { q: 'Нет такого' } }), r);
    assert.equal(r.code, 404);
    await store.close();
});

test('видеокружки в личных сообщениях: только между друзьями', async () => {
    const { dms, friends, accounts, reg, store } = await setup();
    const a = await reg('Анна'), b = await reg('Борис');
    const ua = accounts.byId(a.id), ub = accounts.byId(b.id);
    const conv = (await dms.openPeer(ua, b.id)).conv;
    const video = { id: 'vm_' + 'a'.repeat(32) };

    let r = await dms.send(ua, conv.id, '', null, video);
    assert.equal(r.code, 'VIDEO_FRIENDS_ONLY');                    // не друзья — нельзя
    const rel = await friends.request(a.id, b.id);
    await friends.accept(b.id, rel.requestId);
    r = await dms.send(ua, conv.id, '', null, video);
    assert.equal(r.ok, true, JSON.stringify(r));                   // стали друзьями — можно
    assert.equal(dms.history(ua, conv.id).conv.friend, true);
    await store.close();
});

