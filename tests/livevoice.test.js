'use strict';
// Онлайн-диалог (речь в текст): только друзьям, с приглашением; в переписку ничего не пишется
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts');
const { DmStore } = require('../src/dm');
const { FriendStore } = require('../src/friends');
const { GroupStore, AdReactions } = require('../src/groups');
const { createSocketLayer } = require('../src/sockets');
const { makeCfg, makeStore, makeIo, makeSocket, limiters, silent } = require('./helpers');

const PW = 'correct horse 9';

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, logger: silent }); await friends.init();
    const dms = new DmStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, friends, logger: silent }); await dms.init();
    const groups = new GroupStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, friends, logger: silent }); await groups.init();
    const adReacts = new AdReactions({ dataDir: cfg.dataDir, logger: silent }); await adReacts.init();
    const store = await makeStore(cfg);
    const io = makeIo();
    const lim = limiters(cfg);
    const layer = createSocketLayer({ io, cfg, store, accounts, dms, groups, adReacts, limiters: lim, logger: silent, now });
    const connect = (token) => { const s = makeSocket({}); s.handshake.auth = token ? { token } : {}; layer.onConnection(s); return s; };
    const created = [];
    const user = async (name) => {
        const r = await accounts.register(name, PW);
        const u = { token: r.token, id: r.user.id, sock: connect(r.token), name };
        for (const p of created) { const q = await friends.request(p.id, u.id); if (q.ok && q.status === 'pending') await friends.accept(u.id, q.requestId); }
        created.push(u);
        return u;
    };
    const stranger = async (name) => { const r = await accounts.register(name, PW); return { token: r.token, id: r.user.id, sock: connect(r.token), name }; };
    return { cfg, clock, accounts, friends, dms, store, io, connect, user, stranger };
}

const call = (s, ev, data) => new Promise((r) => (data === undefined ? s.fire(ev, r) : s.fire(ev, data, r)));
const sent = (io, ev) => io.emitted.filter((e) => e.ev === ev);

async function pair(env, close) {
    const a = await env.user('Анна');
    const b = close ? await env.user('Борис') : await env.stranger('Борис');
    const conv = await call(a.sock, 'dm-open', { ownerName: 'Борис', adId: 'l_1', adTitle: 'Студия' });
    assert.equal(conv.ok, true, JSON.stringify(conv));
    return { a, b, convId: conv.conv.id };
}

test('онлайн-диалог: приглашение → подтверждение → текст у обоих, в переписку не пишется', async () => {
    const env = await setup();
    const { a, b, convId } = await pair(env, true);

    let r = await call(a.sock, 'lt-invite', { convId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(sent(env.io, 'lt-invite').some((e) => e.room === 'user:' + b.id && e.payload.convId === convId), 'собеседник получил приглашение');

    r = await call(b.sock, 'lt-accept', { convId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(sent(env.io, 'lt-accept').some((e) => e.room === 'user:' + a.id && e.payload.convId === convId), 'автор узнал о подтверждении');

    a.sock.fire('lt-part', { convId, text: 'Привет, есть свободные даты' }, () => {});
    assert.ok(sent(env.io, 'lt-part').some((e) => e.room === 'user:' + b.id && e.payload.text.includes('свободные даты')), 'Анна→Борис');
    b.sock.fire('lt-part', { convId, text: 'Да, с пятницы' }, () => {});
    assert.ok(sent(env.io, 'lt-part').some((e) => e.room === 'user:' + a.id && e.payload.text.includes('с пятницы')), 'Борис→Анна');

    const hist = env.dms.history(a, convId, { limit: 20 });
    assert.equal(hist.messages.length, 0, 'онлайн-диалог не пишется в историю');

    r = await call(a.sock, 'lt-stop', { convId });
    assert.equal(r.ok, true);
    assert.ok(sent(env.io, 'lt-stop').some((e) => e.room === 'user:' + b.id), 'собеседник видит завершение');
    b.sock.fire('lt-part', { convId, text: 'ещё слово' }, () => {});
    assert.equal(sent(env.io, 'lt-part').some((e) => e.payload.text === 'ещё слово'), false, 'после завершения текст не идёт');
    assert.equal(a.sock.disconnected, false, 'сервер не отключает за события онлайн-диалога');
    await env.store.close();
});

test('онлайн-диалог: не друзьям недоступен', async () => {
    const env = await setup();
    const { a, convId } = await pair(env, false);
    const r = await call(a.sock, 'lt-invite', { convId });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'FRIENDS_ONLY');
    const acc = await call(a.sock, 'lt-accept', { convId });
    assert.equal(acc.ok, false);
    await env.store.close();
});

test('онлайн-диалог: приглашение отменяют и отклоняют, повтор — не чаще раза в 3 секунды', async () => {
    const env = await setup();
    const { a, b, convId } = await pair(env, true);

    // отмена: у собеседника плашка гаснет, принять отменённое нельзя
    assert.equal((await call(a.sock, 'lt-invite', { convId })).ok, true);
    assert.equal((await call(a.sock, 'lt-invite', { convId })).code, 'RATE_LIMITED', 'спам приглашениями отсекается');
    assert.equal((await call(a.sock, 'lt-cancel', { convId })).ok, true);
    assert.ok(sent(env.io, 'lt-decline').some((e) => e.room === 'user:' + b.id && e.payload.convId === convId));
    assert.equal((await call(b.sock, 'lt-accept', { convId })).code, 'NO_INVITE');

    // отказ: автор узнаёт, что собеседник не хочет
    env.clock.t += 5000;
    assert.equal((await call(a.sock, 'lt-invite', { convId })).ok, true);
    assert.equal((await call(b.sock, 'lt-decline', { convId })).ok, true);
    assert.ok(sent(env.io, 'lt-decline').some((e) => e.room === 'user:' + a.id && e.payload.convId === convId));
    assert.equal((await call(b.sock, 'lt-accept', { convId })).code, 'NO_INVITE');
    await env.store.close();
});

test('онлайн-диалог: сессия общая для всех устройств пользователя', async () => {
    const env = await setup();
    const { a, b, convId } = await pair(env, true);
    assert.equal((await call(a.sock, 'lt-invite', { convId })).ok, true);
    assert.equal((await call(b.sock, 'lt-accept', { convId })).ok, true);

    const b2 = env.connect(b.token);                       // второй телефон Бориса
    const before = sent(env.io, 'lt-part').length;
    b2.fire('lt-part', { convId, text: 'со второго устройства' }, () => {});
    const got = sent(env.io, 'lt-part').slice(before);
    assert.ok(got.some((e) => e.room === 'user:' + a.id && e.payload.text.includes('второго устройства')));

    const r = await call(a.sock, 'lt-invite', { convId });
    assert.equal(r.code, 'ALREADY_LIVE', 'пока диалог открыт, второе приглашение не нужно');
    await env.store.close();
});
