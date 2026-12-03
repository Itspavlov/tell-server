'use strict';
// Фото автомобиля общие у старой и заново опубликованной карточки: удаление одной не должно стирать фото другой
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts');
const { RequestStore } = require('../src/requests');
const { MediaStore } = require('../src/media');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { makeCfg, makeStore, makeIo, limiters, silent } = require('./helpers');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1500, 7)]);
const DAY = 86400000;
const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const rq = (tok, o = {}) => ({ ip: '6.6.6.6', params: {}, query: {}, headers: tok ? { authorization: 'Bearer ' + tok } : {}, body: {}, ...o });
const card = (extra = {}) => ({ section: 'trips', kind: 'offer', title: 'Еду в Краснодар', city: 'Архипо-Осиповка', guests: 3, budget: 1500, text: 'Мерседес', ...extra });
const tick = () => new Promise(r => setTimeout(r, 120));

async function setup() {
    const cfg = makeCfg();
    const clock = { t: Date.parse('2027-03-10T12:00:00Z') }; const now = () => clock.t;
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent, now }); await accounts.init();
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, now, logger: silent }); await requests.init();
    const media = new MediaStore({ dataDir: cfg.dataDir, logger: silent, now }); await media.init();
    media.inUse = (id) => requests.usesPhoto(id);
    const store = await makeStore(cfg);
    const admin = createAdmin({ token: 'c'.repeat(40), dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, requests, media, limiters: limiters(cfg, now), io: makeIo(), logger: silent });
    const r = await accounts.register('Водитель', 'correct horse 9');
    const u = { id: r.user.id, token: r.token };
    const photo = async () => (await media.save(u.id, JPG, 0, 'photo')).id;
    return { clock, requests, media, h, u, photo, store };
}

test('«Публиковать снова» и удаление старой карточки: фото остаются у новой', async () => {
    const s = await setup();
    const ids = [await s.photo(), await s.photo()];
    let a = res(); await s.h.requestCreate(rq(s.u.token, { body: card({ photos: ids }) }), a); assert.equal(a.code, 200);
    const oldId = a.body.request.id;
    s.clock.t += 15 * DAY;                                       // срок вышел, карточку публикуют заново с теми же фото
    a = res(); await s.h.requestCreate(rq(s.u.token, { body: card({ photos: ids }) }), a); assert.equal(a.code, 200);
    const newId = a.body.request.id;
    assert.deepEqual(a.body.request.photos, ids);
    a = res(); await s.h.requestDelete(rq(s.u.token, { params: { id: oldId } }), a); assert.equal(a.code, 200);
    await tick();
    assert.ok(s.media.info(ids[0]) && s.media.info(ids[1]), 'фото новой карточки на месте');
    // удалили и новую: теперь файлы никому не нужны и стираются
    a = res(); await s.h.requestDelete(rq(s.u.token, { params: { id: newId } }), a); assert.equal(a.code, 200);
    await tick();
    assert.equal(s.media.info(ids[0]), null); assert.equal(s.media.info(ids[1]), null);
    await s.store.close();
});

test('чистка по сроку (30 дней) не трогает фото живой карточки, а ничьи старые файлы удаляет', async () => {
    const s = await setup();
    const used = await s.photo(), loose = await s.photo();
    const a = res(); await s.h.requestCreate(rq(s.u.token, { body: card({ photos: [used] }) }), a); assert.equal(a.code, 200);
    s.clock.t += 31 * DAY;
    await s.media.sweep();
    assert.ok(s.media.info(used), 'фото из карточки осталось');
    assert.equal(s.media.info(loose), null);
    // карточка удалена по сроку хранения (7 дней в ленте + 90 дней «Снято»): при следующей чистке уходит и её фото
    s.clock.t += 70 * DAY;
    await s.requests.sweep();
    await s.media.sweep();
    assert.equal(s.media.info(used), null);
    await s.store.close();
});
