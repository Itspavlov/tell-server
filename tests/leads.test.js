'use strict';
// «Поделиться клиентом»: предложение другу, взятие в работу (карточка от B), отказ и истечение.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts');
const { FriendStore } = require('../src/friends');
const { LeadStore, EXPIRE_MS } = require('../src/leads');
const { RequestStore } = require('../src/requests');
const { InviteStore } = require('../src/invites');
const { createLimits } = require('../src/limits');
const { ListingStore } = require('../src/listings');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent } = require('./helpers');

const PW = 'correct horse 9';
let ipN = 70;

const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });

const LEAD = (extra = {}) => ({ section: 'trips', title: 'Джипинг на 4 человека', text: 'Семья, 2 взрослых и 2 детей', dates: '12–19 июля', guests: 4, budget: 6000, contact: '+7 900 111-22-33', ...extra });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') };
    const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await accounts.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, now, logger: silent }); await friends.init();
    const leads = new LeadStore({ dataDir: cfg.dataDir, accounts, friends, now, logger: silent }); await leads.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await requests.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await listings.init();
    const invites = new InviteStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await invites.init();
    const limits = createLimits({ accounts, now, logger: silent });
    const store = await makeStore(cfg);
    const io = makeIo();
    const sent = [];
    const notifier = { notify: (ids, p) => sent.push({ ids, p }) };
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, requests, invites, limits, friends, leads, limiters: limiters(cfg), io, notifier, logger: silent });
    const reg = async (n) => {
        const r = res(); await h.register(req({ ip: '7.7.9.' + (++ipN), body: { name: n, password: PW } }), r);
        assert.equal(r.code, 201, n);
        return { id: r.body.user.id, name: n, token: r.body.token, hdr: { authorization: 'Bearer ' + r.body.token } };
    };
    const befriend = async (a, b) => { const r = await friends.request(a.id, b.id); await friends.accept(b.id, r.requestId); };
    return { cfg, clock, now, accounts, friends, leads, requests, listings, invites, limits, store, h, reg, befriend, sent };
}

test('клиент: предложить можно только другу и не себе', async () => {
    const { leads, reg, befriend, store } = await setup();
    const a = await reg('Аня'), b = await reg('Боря'), c = await reg('Вера');
    assert.equal((await leads.offer(a.id, b.id, LEAD())).code, 'NOT_FRIENDS');
    assert.equal((await leads.offer(a.id, a.id, LEAD())).code, 'LEAD_SELF');
    await befriend(a, b);
    const r = await leads.offer(a.id, b.id, LEAD());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.lead.status, 'offered');
    assert.equal(r.lead.fromUserId, a.id); assert.equal(r.lead.toUserId, b.id);
    assert.equal(r.lead.contact, '+7 900 111-22-33');
    // дубль в те же сутки не создаётся
    assert.equal((await leads.offer(a.id, b.id, LEAD())).code, 'LEAD_DUPLICATE');
    // чужой не друг — нельзя
    assert.equal((await leads.offer(c.id, b.id, LEAD())).code, 'NOT_FRIENDS');
    await store.close();
});


test('клиент: «взять» создаёт карточку от B с данными клиента', async () => {
    const { h, reg, befriend, requests, store, sent } = await setup();
    const a = await reg('Аня'), b = await reg('Боря');
    await befriend(a, b);
    let r = res(); await h.leadOffer(req({ headers: a.hdr, body: { toId: b.id, ...LEAD() } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const leadId = r.body.lead.id;
    assert.ok(sent.some(x => x.ids.includes(b.id) && x.p.kind === 'lead'));

    // чужой взять не может
    const c = await reg('Вера');
    r = res(); await h.leadAccept(req({ headers: c.hdr, params: { id: leadId } }), r);
    assert.equal(r.code, 404);

    r = res(); await h.leadAccept(req({ headers: b.hdr, params: { id: leadId } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.lead.status, 'accepted');
    assert.ok(r.body.cardId, 'карточка создана');
    const card = requests.get(r.body.cardId);
    assert.ok(card, 'карточка лежит в запросах');
    assert.equal(card.ownerId, b.id);
    assert.equal(card.section, 'trips');
    assert.equal(card.title, 'Джипинг на 4 человека');
    assert.match(card.text, /12–19 июля/);
    assert.match(card.text, /\+7 900 111-22-33/);
    // повторное «взять» — идемпотентно
    r = res(); await h.leadAccept(req({ headers: b.hdr, params: { id: leadId } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.cardId, card.id);
    await store.close();
});

test('клиент: отказ и истечение через 24 часа', async () => {
    const { leads, reg, befriend, clock, store } = await setup();
    const a = await reg('Аня'), b = await reg('Боря'), c = await reg('Вера');
    await befriend(a, b); await befriend(a, c);
    const one = await leads.offer(a.id, b.id, LEAD({ title: 'Лодка на день' }));
    assert.equal((await leads.decline(b.id, one.lead.id)).ok, true);
    assert.equal((await leads.list(a.id)).outgoing.find(x => x.id === one.lead.id).status, 'declined');
    assert.equal((await leads.accept(b.id, one.lead.id, null)).code, 'LEAD_NOT_AVAILABLE');

    const two = await leads.offer(a.id, c.id, LEAD({ title: 'Домик у моря', section: 'housing' }));
    clock.t += EXPIRE_MS + 1000;
    assert.ok(await leads.expire() >= 1);
    assert.equal((await leads.list(c.id)).incoming.find(x => x.id === two.lead.id).status, 'expired');
    assert.equal((await leads.accept(c.id, two.lead.id, null)).code, 'LEAD_NOT_AVAILABLE');
    await store.close();
});

test('клиент: список входящих и исходящих, чужие не видны', async () => {
    const { leads, reg, befriend, store } = await setup();
    const a = await reg('Аня'), b = await reg('Боря'), c = await reg('Вера');
    await befriend(a, b);
    const r = await leads.offer(a.id, b.id, LEAD());
    assert.equal(r.ok, true);
    assert.equal(leads.list(b.id).incoming.length, 1);
    assert.equal(leads.list(a.id).outgoing.length, 1);
    assert.equal(leads.list(b.id).outgoing.length, 0);
    assert.equal(leads.list(c.id).incoming.length, 0);
    assert.equal(leads.list(c.id).outgoing.length, 0);
    await store.close();
});

test('клиент: HTTP только друзьям, без входа не работает', async () => {
    const { h, reg, befriend, store } = await setup();
    const a = await reg('Аня'), b = await reg('Боря'), c = await reg('Вера');
    let r = res(); await h.leadOffer(req({ headers: a.hdr, body: { toId: b.id, ...LEAD() } }), r);
    assert.equal(r.code, 403);                                   // ещё не друзья
    await befriend(a, b);
    r = res(); await h.leadOffer(req({ headers: a.hdr, body: { toId: b.id, ...LEAD() } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const id = r.body.lead.id;
    r = res(); await h.leadsList(req({ headers: c.hdr }), r);
    assert.equal(r.body.incoming.length, 0);
    r = res(); await h.leadDecline(req({ headers: c.hdr, params: { id } }), r);
    assert.equal(r.code, 404);
    r = res(); await h.leadsList(req(), r);
    assert.equal(r.code, 401);
    r = res(); await h.leadDecline(req({ headers: b.hdr, params: { id } }), r);
    assert.equal(r.code, 200, JSON.stringify(r.body));
    await store.close();
});
