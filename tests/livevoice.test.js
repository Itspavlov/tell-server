'use strict';
// Голосовой ввод в диалоге: только друзьям, частичные фразы транслируются, готовая — сохраняется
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
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, logger: silent }); await friends.init();
    const dms = new DmStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, friends, logger: silent }); await dms.init();
    const groups = new GroupStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, friends, logger: silent }); await groups.init();
    const adReacts = new AdReactions({ dataDir: cfg.dataDir, logger: silent }); await adReacts.init();
    const store = await makeStore(cfg);
    const io = makeIo();
    const lim = limiters(cfg);
    const layer = createSocketLayer({ io, cfg, store, accounts, dms, groups, adReacts, limiters: lim, logger: silent });
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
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
    return { cfg, accounts, friends, dms, store, io, user, stranger };
}

const call = (s, ev, data) => new Promise((r) => (data === undefined ? s.fire(ev, r) : s.fire(ev, data, r)));

async function pair(env, close) {
    const a = await env.user('Анна');
    const b = close ? await env.user('Борис') : await env.stranger('Борис');
    const conv = await call(a.sock, 'dm-open', { ownerName: 'Борис', adId: 'l_1', adTitle: 'Студия' });
    assert.equal(conv.ok, true, JSON.stringify(conv));
    return { a, b, convId: conv.conv.id };
}

test('голосовой ввод: частичные фразы доходят собеседнику, фраза сохраняется с пометкой «голосом»', async () => {
    const env = await setup();
    const { a, b, convId } = await pair(env, true);

    let r = await call(a.sock, 'lt-start', { convId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(env.io.emitted.some((e) => e.ev === 'lt-start' && e.room === 'user:' + b.id && e.payload.convId === convId), 'собеседник видит начало');

    r = await call(a.sock, 'lt-part', { convId, text: 'Здравствуйте, есть ' });
    assert.equal(r.ok, true);
    assert.ok(env.io.emitted.some((e) => e.ev === 'lt-part' && e.room === 'user:' + b.id && e.payload.text.includes('Здравствуйте')), 'частичная фраза доставлена');

    // троттлинг: вторая часть сразу — не пересылается
    const before = env.io.emitted.filter((e) => e.ev === 'lt-part').length;
    r = await call(a.sock, 'lt-part', { convId, text: 'Здравствуйте, есть свободные даты ' });
    assert.equal(r.ok, true);
    assert.equal(env.io.emitted.filter((e) => e.ev === 'lt-part').length, before, 'слишком частые части не спамят собеседника');

    r = await call(a.sock, 'lt-final', { convId, text: 'Здравствуйте, есть свободные даты?' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const hist = env.dms.history(a, convId, { limit: 20 });
    const msg = hist.messages.find((m) => m.text.includes('свободные даты'));
    assert.ok(msg, 'фраза сохранена в переписке');
    assert.equal(msg.via, 'voice', 'пометка «голосом» есть');
    assert.ok(env.io.emitted.some((e) => e.ev === 'dm-message' && e.payload.text.includes('свободные даты')), 'собеседник получил сообщение');

    // много частичных фраз: сервер не должен считать их «неизвестными событиями» и рвать связь\n    for (let i = 0; i < 12; i++) a.sock.fire('lt-part', { convId, text: 'часть ' + i }, () => {});\n    assert.equal(a.sock.disconnected, false, 'сервер не отключает за события голосового чата');
    r = await call(a.sock, 'lt-stop', { convId });
    assert.equal(r.ok, true);
    assert.ok(env.io.emitted.some((e) => e.ev === 'lt-stop' && e.payload.convId === convId), 'собеседник видит завершение');
    await env.store.close();
});

test('голосовой ввод: не друзьям недоступен', async () => {
    const env = await setup();
    const { a, convId } = await pair(env, false);      // Борис — не друг
    const r = await call(a.sock, 'lt-start', { convId });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'FRIENDS_ONLY');
    // и частичные фразы без старта не проходят
    // частичная фраза без старта молча игнорируется
    a.sock.fire('lt-part', { convId, text: 'привет' }, () => {});
    assert.equal(env.io.emitted.some((e) => e.ev === 'lt-part'), false, 'собеседник ничего не получил');
});
