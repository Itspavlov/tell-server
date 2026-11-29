'use strict';
// Телефоны видят только вошедшие: гостю номер не отдаётся, но приходит отметка, что он есть
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts');
const { RequestStore } = require('../src/requests');
const { ServiceStore } = require('../src/services');
const { makeCfg, silent, PNG } = require('./helpers');

async function setup() {
    const cfg = makeCfg();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await requests.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger: silent }); await services.init();
    const reg = async (n) => { const r = await accounts.register(n, 'correct horse 9'); return { id: r.user.id, name: n }; };
    return { requests, services, reg };
}

test('развлечения: гость не получает номер, вошедший получает; скрытый номер видит только автор', async () => {
    const s = await setup(); const owner = await s.reg('Капитан'), other = await s.reg('Гость');
    const a = (await s.services.save(owner, { title: 'Катер', tag: 'sea', text: '', city: '', price: 1500, phone: '+7 900 123-45-67', photos: [PNG] })).service;
    const b = (await s.services.save(owner, { title: 'Яхта', tag: 'sea', text: '', city: '', price: 9000, phone: '+7 900 123-45-67', hidePhone: true, photos: [PNG] })).service;
    const guest = s.services.get(a.id, null);
    assert.equal(guest.phone, ''); assert.equal(guest.phoneLocked, true);
    assert.equal(s.services.list().find(x => x.id === a.id).phone, '');
    const logged = s.services.get(a.id, other.id);
    assert.equal(logged.phone, '+79001234567'); assert.equal(logged.phoneLocked, false);
    // скрытый автором номер: никому, и «замка» нет — кнопки «Позвонить» быть не должно
    assert.equal(s.services.get(b.id, null).phone, ''); assert.equal(s.services.get(b.id, null).phoneLocked, false);
    assert.equal(s.services.get(b.id, other.id).phone, '');
    assert.equal(s.services.get(b.id, owner.id).phone, '+79001234567');
});

test('работа и поездки: то же правило для карточек', async () => {
    const s = await setup(); const owner = await s.reg('Шеф'), other = await s.reg('Гость');
    const c = (await s.requests.create(owner, { section: 'work', kind: 'offer', title: 'Нужен повар', city: 'Архипо-Осиповка', phone: '+7 900 123-45-67' })).request;
    assert.equal(c.phone, '+79001234567');                                               // автор видит свой номер
    const guest = s.requests.get(c.id, null);
    assert.equal(guest.phone, ''); assert.equal(guest.phoneLocked, true);
    assert.equal(s.requests.list({ section: 'work' })[0].phone, '');
    assert.equal(s.requests.get(c.id, other.id).phone, '+79001234567');
    assert.equal(s.requests.list({ section: 'work', viewerId: other.id })[0].phone, '+79001234567');
});
