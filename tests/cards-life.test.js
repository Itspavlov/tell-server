'use strict';
// Работа, поездки и развлечения живут по правилам жилья: 7 дней в ленте, «Поднять» раз в сутки, «Снято» 90 дней
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AccountStore } = require('../src/accounts');
const { RequestStore } = require('../src/requests');
const { ServiceStore } = require('../src/services');
const { FavoriteStore } = require('../src/favorites');
const { makeCfg, silent, PNG } = require('./helpers');

const DAY = 86400000, HOUR = 3600000;
const card = (extra = {}) => ({ section: 'work', kind: 'offer', title: 'Нужен повар', city: 'Архипо-Осиповка', salaryFrom: 60000, text: 'На лето', ...extra });
const SV = (extra = {}) => ({ title: 'Прогулка на катере', tag: 'sea', text: 'Час по морю', city: 'Архипо-Осиповка', price: 1500, unit: 'за человека', photos: [PNG], ...extra });

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-06-10T12:00:00Z') }; const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent, now }); await accounts.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await requests.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now, logger: silent }); await services.init();
    const reg = async (n) => { const r = await accounts.register(n, 'correct horse 9'); return { id: r.user.id, name: n }; };
    return { cfg, clock, now, accounts, requests, services, reg };
}

test('карточка работы: 7 дней в ленте, потом «Снято»; запрос на жильё по-прежнему 14 дней', async () => {
    const s = await setup(); const u = await s.reg('Шеф');
    const c = (await s.requests.create(u, card())).request;
    s.clock.t += 61000;
    const h = (await s.requests.create(u, { category: 'apartment', city: 'Адлер', dateFrom: '2027-07-15', dateTo: '2027-07-20', guests: 2, budget: 3500, text: 'Ищу квартиру' })).request;
    assert.equal(c.expires - c.created, 7 * DAY);
    assert.equal(h.expires - h.created, 14 * DAY);
    s.clock.t += 7 * DAY + 1000;
    assert.equal(s.requests.get(c.id, u.id).status, 'expired');
    assert.equal(s.requests.get(h.id, u.id).status, 'active');
    assert.equal(s.requests.list({ section: 'work' }).length, 0);                       // в ленте её больше нет
    assert.equal(s.requests.list({ viewerId: u.id, mine: true, status: 'all' }).length, 2);   // автор видит
    assert.equal(s.requests.get(c.id, u.id).purgeAt - c.expires, 90 * DAY);
});

test('«Поднять» раз в сутки ставит карточку наверх, срок не меняется; запрос на жильё поднять нельзя', async () => {
    const s = await setup(); const u = await s.reg('Шеф'), v = await s.reg('Другой');
    const a = (await s.requests.create(u, card())).request;
    s.clock.t += HOUR;
    const b = (await s.requests.create(v, card({ title: 'Нужен бармен' }))).request;
    assert.equal(s.requests.list({ section: 'work' })[0].id, b.id);
    assert.equal((await s.requests.bump(v, a.id)).code, 'NOT_OWNER');
    const r = await s.requests.bump(u, a.id);
    assert.equal(r.ok, true); assert.equal(r.request.expires, a.expires);
    assert.equal(s.requests.list({ section: 'work' })[0].id, a.id);
    const w = await s.requests.bump(u, a.id);
    assert.equal(w.code, 'BUMP_WAIT'); assert.ok(w.wait > 0);
    s.clock.t += 24 * HOUR;
    assert.equal((await s.requests.bump(u, a.id)).ok, true);
    s.clock.t += 61000;
    const h = (await s.requests.create(u, { category: 'apartment', city: 'Адлер', dateFrom: '2027-07-15', dateTo: '2027-07-20', guests: 2, budget: 3500 })).request;
    assert.equal((await s.requests.bump(u, h.id)).code, 'BAD_REQUEST');
    assert.equal((await s.requests.republish(u, h.id)).code, 'BAD_REQUEST');
});

test('«Опубликовать снова»: снятая карточка возвращается на 7 дней; активную — не чаще раза в сутки', async () => {
    const s = await setup(); const u = await s.reg('Шеф');
    const a = (await s.requests.create(u, card())).request;
    assert.equal((await s.requests.republish(u, a.id)).code, 'BUMP_WAIT');             // только что опубликована
    s.clock.t += 8 * DAY;
    assert.equal((await s.requests.bump(u, a.id)).code, 'REQUEST_CLOSED');             // снятую поднять нельзя
    const r = await s.requests.republish(u, a.id);
    assert.equal(r.ok, true); assert.equal(r.request.status, 'active');
    assert.equal(r.request.expires, s.clock.t + 7 * DAY);
    assert.equal(s.requests.list({ section: 'work' }).length, 1);
    // закрытую вручную тоже можно вернуть
    await s.requests.setStatus(u, a.id, 'closed');
    assert.equal(s.requests.list({ section: 'work' }).length, 0);
    assert.equal((await s.requests.republish(u, a.id)).ok, true);
    assert.equal(s.requests.get(a.id, u.id).status, 'active');
});

test('уведомления о сроках карточки: за сутки, «снята», за 7 дней до удаления; потом карточка удаляется', async () => {
    const s = await setup(); const u = await s.reg('Шеф');
    const a = (await s.requests.create(u, card())).request;
    assert.deepEqual(await s.requests.lifeDue(), { warn: [], expired: [], purgeWarn: [] });
    s.clock.t += 6 * DAY + HOUR;
    let d = await s.requests.lifeDue();
    assert.equal(d.warn.length, 1); assert.equal(d.warn[0].id, a.id); assert.equal(d.warn[0].section, 'work');
    assert.equal((await s.requests.lifeDue()).warn.length, 0);                          // один раз
    s.clock.t += DAY;
    d = await s.requests.lifeDue(); assert.equal(d.expired.length, 1);
    assert.equal((await s.requests.expireDue()).length, 0);                             // прежнее «срок запроса истёк» карточкам не шлём
    s.clock.t += 84 * DAY;
    d = await s.requests.lifeDue(); assert.equal(d.purgeWarn.length, 1); assert.equal(d.expired.length, 0);
    assert.equal(await s.requests.sweep(), 0);
    s.clock.t += 8 * DAY;
    assert.equal(await s.requests.sweep(), 1);
    assert.equal(s.requests.get(a.id, u.id), null);
});

test('переход: карточки, которые были в ленте по старому правилу (14 дней), получают новые 7 дней', async () => {
    const cfg = makeCfg();
    const t0 = Date.parse('2027-06-10T12:00:00Z');
    const old = (id, created, section) => ({ id, ownerId: 'u_1', ownerName: 'Шеф', created, updated: created, status: 'active', sig: id, notify: true, notified: [], section, kind: 'offer', title: 'Карточка ' + id, city: '' });
    fs.writeFileSync(path.join(cfg.dataDir, 'requests.json'), JSON.stringify({ requests: {
        r_a: old('r_a', t0 - 10 * DAY, 'work'),           // была в ленте (10 из 14 дней)
        r_b: old('r_b', t0 - 20 * DAY, 'trips'),          // уже снята
        r_c: { ...old('r_c', t0 - 10 * DAY, 'housing'), kind: 'seek' }
    }, lastPost: {}, offers: {} }));
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now: () => t0, logger: silent }); await requests.init();
    assert.equal(requests.get('r_a', 'u_1').status, 'active'); assert.equal(requests.get('r_a', 'u_1').expires, t0 + 7 * DAY);
    assert.equal(requests.get('r_b', 'u_1').status, 'expired');
    assert.equal(requests.get('r_c', 'u_1').expires, t0 + 4 * DAY);                      // запрос на жильё не тронут
    assert.equal((await requests.lifeDue()).expired.length, 0);                          // уже снятым повторно не сообщаем
    const again = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now: () => t0 + DAY, logger: silent }); await again.init();
    assert.equal(again.get('r_a', 'u_1').expires, t0 + 7 * DAY);                         // второй раз срок не сдвигается
});

test('развлечения: 7 дней в ленте, «Снято» видит только автор, поднять раз в сутки, опубликовать снова, удаление через 90 дней', async () => {
    const s = await setup(); const u = await s.reg('Капитан'), v = await s.reg('Гость');
    const a = (await s.services.save(u, SV())).service;
    assert.equal(a.status, 'active'); assert.equal(a.expires - a.publishedAt, 7 * DAY);
    s.clock.t += 6 * DAY + HOUR;
    let d = await s.services.sweep(); assert.equal(d.warn.length, 1);
    assert.equal((await s.services.sweep()).warn.length, 0);
    s.clock.t += DAY;
    d = await s.services.sweep(); assert.equal(d.expired.length, 1);
    assert.equal(s.services.list().length, 0);                                           // в ленте нет
    assert.equal(s.services.list({ ownerId: u.id, viewerId: v.id }).length, 0);          // в профиле для других нет
    assert.equal(s.services.list({ ownerId: u.id, viewerId: u.id }).length, 1);          // автор видит
    assert.equal(s.services.get(a.id, u.id).status, 'archived');
    assert.equal((await s.services.bump(u, a.id)).code, 'LISTING_ARCHIVED');
    assert.equal((await s.services.republish(v, a.id)).code, 'NOT_OWNER');
    const r = await s.services.republish(u, a.id);
    assert.equal(r.ok, true); assert.equal(r.service.status, 'active'); assert.equal(r.service.expires, s.clock.t + 7 * DAY);
    assert.equal(s.services.list().length, 1);
    assert.equal((await s.services.bump(u, a.id)).code, 'BUMP_WAIT');                    // после публикации «Поднять» через сутки
    s.clock.t += 24 * HOUR;
    assert.equal((await s.services.bump(u, a.id)).ok, true);
    // снятая карточка уходит из избранного у других
    const fav = new FavoriteStore({ dataDir: s.cfg.dataDir, logger: silent }); await fav.init();
    fav.data.users[v.id] = [a.id];
    assert.equal(fav.listServices(v.id, s.services, v.id).length, 1);
    s.clock.t += 8 * DAY;
    assert.equal(fav.listServices(v.id, s.services, v.id).length, 0);
    // через 90 дней после снятия: предупреждение за неделю и удаление
    s.clock.t += 82 * DAY;
    d = await s.services.sweep(); assert.equal(d.purgeWarn.length, 1);
    s.clock.t += 8 * DAY;
    d = await s.services.sweep(); assert.equal(d.purged.length, 1);
    assert.equal(s.services.get(a.id, u.id), null);
});

test('переход: старые карточки развлечений без даты публикации получают полные 7 дней', async () => {
    const cfg = makeCfg();
    const t0 = Date.parse('2027-06-10T12:00:00Z');
    fs.writeFileSync(path.join(cfg.dataDir, 'services.json'), JSON.stringify({ items: { s_old: { id: 's_old', ownerId: 'u_1', ownerName: 'Капитан', created: t0 - 100 * DAY, updated: t0 - 100 * DAY, title: 'Катер', text: '', city: '', tag: 'sea', unit: '', price: 0, photos: [] } } }));
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent, now: () => t0 }); await accounts.init();
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, now: () => t0, logger: silent }); await services.init();
    assert.equal(services.list().length, 1);
    assert.equal(services.get('s_old').expires, t0 + 7 * DAY);
});
