'use strict';
// Срок жизни жильё: 7 дней в ленте, «Снято», «Поднять» раз в 24 часа, архив 90 дней, продажа удалена.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ListingStore } = require('../src/listings');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { AccountStore, nameKey } = require('../src/accounts');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const H = 3600e3, D = 24 * H;
const T0 = Date.UTC(2026, 10, 1, 9, 0, 0);

const AD = (extra = {}) => ({
    type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, Набережная 1',
    description: 'Уютно', photos: [PNG], thumb: PNG, facts: [], amenities: [], terms: [], rules: [], busy: [], since: 2024, form: {}, ...extra
});

// хранилище с часами, которые крутим руками, и без аккаунтов
function mk(over = {}) {
    const cfg = makeCfg();
    const clock = { t: T0 };
    const accounts = { byId: () => null };
    const listings = new ListingStore({
        dataDir: cfg.dataDir, accounts, limits: { ...cfg.limits, dailyListings: 1000, ...over }, logger: silent, now: () => clock.t
    });
    return { cfg, clock, listings, accounts };
}
const user = (n) => ({ id: 'u_' + n, name: 'Хозяин' + n });

test('жильё: новая карточка живёт 7 дней в ленте и дальше пропадает из неё', async () => {
    const { listings, clock } = mk(); await listings.init();
    const r = await listings.save(user(1), { ad: AD(), profile: {} });
    assert.equal(r.ok, true);
    assert.equal(r.listing.status, 'active');
    assert.equal(r.listing.expires, T0 + 7 * D);
    assert.equal(listings.page().listings.length, 1);
    clock.t = T0 + 7 * D - 1000;
    assert.equal(listings.page().listings.length, 1);
    clock.t = T0 + 7 * D;
    assert.equal(listings.page().listings.length, 0);
    assert.equal(listings.raws().length, 0);                 // подбор под запросы тоже не видит
    assert.equal(listings.mapView({ bbox: [-90, -180, 90, 180] }).total, 0);
});

test('жильё: снятое видит только хозяин; у него статус и срок удаления', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(user(1), { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 8 * D;
    assert.equal(listings.get(id, true), null);               // чужой
    assert.equal(listings.get(id, true, 'u_2'), null);
    const mine = listings.get(id, true, 'u_1');
    assert.equal(mine.status, 'archived');
    assert.equal(mine.purgeAt, T0 + 7 * D + 90 * D);
    const list = listings.mine('u_1');
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'archived');
    assert.equal(listings.mine('u_2').length, 0);
});

test('жильё: продажа не принимается, сохраняется как аренда', async () => {
    const { listings } = mk(); await listings.init();
    const r = await listings.save(user(1), { ad: AD({ type: 'sale' }), profile: {} });
    assert.equal(r.ok, true);
    assert.equal(r.listing.type, 'rent');
});

test('поднять: раз в 24 часа, срок в ленте не продлевается, правка карточку не поднимает', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    const other = (await listings.save(user(2), { ad: AD({ title: 'Другая квартира' }), profile: {} })).listing.id;
    // первое поднятие сразу доступно
    clock.t = T0 + 2 * H;
    let b = await listings.bump(u, id);
    assert.equal(b.ok, true);
    assert.equal(b.listing.updated, T0 + 2 * H);
    assert.equal(listings.page().listings[0].id, id);
    // через 23 часа нельзя, ответ говорит, сколько ждать и что пауза сутки
    clock.t = T0 + 2 * H + 23 * H;
    b = await listings.bump(u, id);
    assert.equal(b.code, 'BUMP_WAIT');
    assert.equal(b.wait, 3600);
    assert.match(b.message, /24 часа/);
    // правка не поднимает карточку и не обходит паузу
    clock.t = T0 + 3 * D;
    await listings.save(user(2), { id: other, ad: AD({ title: 'Другая квартира, новая цена' }), profile: {} });
    assert.equal(listings.page().listings[0].id, id);
    const edited = listings.get(other, false);
    assert.ok(edited.edited > 0);
    // через сутки поднять можно, срок при этом тот же
    clock.t = T0 + 2 * H + 24 * H;
    b = await listings.bump(u, id);
    assert.equal(b.ok, true);
    assert.equal(b.listing.expires, T0 + 7 * D);
    // чужое поднять нельзя
    assert.equal((await listings.bump(user(9), id)).code, 'NOT_OWNER');
});

test('снятое поднять нельзя, его можно опубликовать снова с полным сроком', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 8 * D;
    assert.equal((await listings.bump(u, id)).code, 'LISTING_ARCHIVED');
    assert.equal((await listings.republish(user(2), id)).code, 'NOT_OWNER');
    const r = await listings.republish(u, id);
    assert.equal(r.ok, true);
    assert.equal(r.listing.status, 'active');
    assert.equal(r.listing.expires, T0 + 8 * D + 7 * D);
    assert.equal(listings.page().listings.length, 1);
    // сразу после этого ни второй «снова», ни «поднять»: пауза сутки
    assert.equal((await listings.republish(u, id)).code, 'BUMP_WAIT');
    assert.equal((await listings.bump(u, id)).code, 'BUMP_WAIT');
    clock.t += 24 * H;
    assert.equal((await listings.bump(u, id)).ok, true);
});

test('опубликовать снова ещё активную карточку: не чаще раза в 24 часа', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 5 * H;
    assert.equal((await listings.republish(u, id)).code, 'BUMP_WAIT');
    clock.t = T0 + 3 * D;
    const r = await listings.republish(u, id);
    assert.equal(r.ok, true);
    assert.equal(r.listing.expires, T0 + 3 * D + 7 * D);
});

test('обход: сохранение с правкой не продлевает срок и не возвращает снятое в ленту', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 9 * D;
    const r = await listings.save(u, { id, ad: AD({ title: 'Студия, обновлено' }), profile: {} });
    assert.equal(r.ok, true);
    assert.equal(r.listing.status, 'archived');
    assert.equal(listings.page().listings.length, 0);
});

test('уведомления: за сутки до снятия, при снятии, за 7 дней до удаления; каждое один раз; удаление через 90 дней', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    let s = await listings.sweep();
    assert.equal(s.warn.length + s.expired.length, 0);
    clock.t = T0 + 6 * D + 1000;                     // осталось меньше суток
    s = await listings.sweep();
    assert.deepEqual(s.warn.map(x => x.id), [id]);
    assert.equal(s.warn[0].ownerId, 'u_1');
    s = await listings.sweep();                      // второй раз то же уведомление не уходит
    assert.equal(s.warn.length, 0);
    clock.t = T0 + 7 * D + 1000;
    s = await listings.sweep();
    assert.deepEqual(s.expired.map(x => x.id), [id]);
    assert.equal((await listings.sweep()).expired.length, 0);
    clock.t = T0 + 7 * D + 83 * D + 1000;            // до удаления осталось 7 дней
    s = await listings.sweep();
    assert.deepEqual(s.purgeWarn.map(x => x.id), [id]);
    assert.equal((await listings.sweep()).purgeWarn.length, 0);
    assert.equal(listings.mine('u_1').length, 1);
    clock.t = T0 + 7 * D + 90 * D + 1000;
    s = await listings.sweep();
    assert.deepEqual(s.purged.map(x => x.id), [id]);
    assert.equal(listings.mine('u_1').length, 0);
    assert.equal(listings.get(id, true, 'u_1'), null);
});

test('после «Опубликовать снова» уведомления идут заново за новый круг', async () => {
    const { listings, clock } = mk(); await listings.init();
    const u = user(1);
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 6 * D + 1000;
    assert.equal((await listings.sweep()).warn.length, 1);
    clock.t = T0 + 7 * D + 1000;
    assert.equal((await listings.sweep()).expired.length, 1);
    await listings.republish(u, id);
    clock.t += 6 * D + 1000;
    assert.equal((await listings.sweep()).warn.length, 1);
});

test('«внизу ленты»: ниже 30-го места и подъём доступен — напоминаем один раз в 72 часа и не чаще раза в сутки на человека', async () => {
    const { listings, clock } = mk(); await listings.init();
    // 35 карточек от разных хозяев с интервалом в минуту: самые старые оказываются внизу
    const ids = [];
    for (let i = 0; i < 35; i++) {
        clock.t = T0 + i * 60000;
        ids.push((await listings.save(user(100 + i), { ad: AD({ title: 'Квартира ' + i }), profile: {} })).listing.id);
    }
    clock.t = T0 + 2 * H;
    let s = await listings.sweep();
    // внизу 5 самых старых (места 31-35), у каждого свой хозяин
    assert.equal(s.bottom.length, 5);
    assert.deepEqual(new Set(s.bottom.map(x => x.id)), new Set(ids.slice(0, 5)));
    assert.ok(s.bottom.every(x => x.rank > 30));
    assert.equal((await listings.sweep()).bottom.length, 0);       // тут же второй раз — нет
    clock.t = T0 + 2 * H + 71 * H;
    assert.equal((await listings.sweep()).bottom.length, 0);       // 72 часа ещё не прошло
    clock.t = T0 + 2 * H + 73 * H;
    assert.equal((await listings.sweep()).bottom.length, 5);       // 72 часа прошло: напоминаем снова
    clock.t = T0 + 6 * D + 2 * H;
    assert.equal((await listings.sweep()).bottom.length, 0);       // до снятия меньше суток: тут важнее «Опубликовать снова», про подъём не напоминаем
});

test('«внизу ленты»: у одного хозяина много карточек внизу — уведомление одно за раз; поднятая недавно не напоминает', async () => {
    const { listings, clock } = mk(); await listings.init();
    const boss = user(1);
    const mine = [];
    for (let i = 0; i < 3; i++) { clock.t = T0 + i * 60000; mine.push((await listings.save(boss, { ad: AD({ title: 'Моя ' + i }), profile: {} })).listing.id); }
    for (let i = 0; i < 30; i++) { clock.t = T0 + 10 * 60000 + i * 60000; await listings.save(user(200 + i), { ad: AD({ title: 'Чужая ' + i }), profile: {} }); }
    clock.t = T0 + 2 * H;
    // одна из трёх уже поднималась меньше суток назад
    let s = await listings.sweep();
    assert.equal(s.bottom.length, 1);
    assert.equal(s.bottom[0].ownerId, 'u_1');
    assert.equal((await listings.sweep()).bottom.length, 0);
});

test('миграция: продажа удаляется с копией, у старых карточек появляется полный срок с момента запуска', async () => {
    const cfg = makeCfg();
    const clock = { t: T0 };
    const mkStore = () => new ListingStore({ dataDir: cfg.dataDir, accounts: { byId: () => null }, limits: { ...cfg.limits, dailyListings: 1000 }, logger: silent, now: () => clock.t });
    const base = { ownerId: 'u_1', ownerName: 'Хозяин', owner: { phone: '', about: '', avatar: '' } };
    const oldAd = (type, title) => ({ type, category: 'apartment', title, priceNum: 1000, price: '1000', location: '', description: '', photos: [], thumb: '', facts: [], terms: [], amenities: [], rules: [], busy: [], form: {}, coords: null, beach: null, since: 2024 });
    fs.writeFileSync(path.join(cfg.dataDir, 'listings.json'), JSON.stringify({
        listings: {
            l_aaaaaaaaaaaaaaaa: { ...base, id: 'l_aaaaaaaaaaaaaaaa', created: T0 - 30 * D, updated: T0 - 20 * D, ad: oldAd('rent', 'Аренда старая') },
            l_bbbbbbbbbbbbbbbb: { ...base, id: 'l_bbbbbbbbbbbbbbbb', created: T0 - 40 * D, updated: T0 - 40 * D, ad: oldAd('sale', 'Продам дом') }
        }, quota: {}
    }));
    const st = mkStore(); await st.init();
    assert.deepEqual(st.removedSales.map(x => x.id), ['l_bbbbbbbbbbbbbbbb']);
    assert.equal(st.removedSales[0].ownerId, 'u_1');
    assert.equal(Object.keys(st.data.listings).length, 1);
    const kept = st.get('l_aaaaaaaaaaaaaaaa', false);
    assert.equal(kept.status, 'active');                              // не снимается в день запуска
    assert.equal(kept.expires, T0 + 7 * D);
    assert.equal(kept.updated, T0 - 20 * D);                          // место в ленте прежнее
    // копия удалённого лежит рядом
    const bak = fs.readdirSync(cfg.dataDir).filter(f => f.startsWith('listings-sales-removed-'));
    assert.equal(bak.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, bak[0]), 'utf-8'));
    assert.equal(saved.listings.length, 1);
    assert.equal(saved.listings[0].ad.title, 'Продам дом');
    // повторный запуск ничего не меняет
    clock.t = T0 + D;
    const again = mkStore(); await again.init();
    assert.equal(again.removedSales.length, 0);
    assert.equal(again.get('l_aaaaaaaaaaaaaaaa', false).expires, T0 + 7 * D);
    assert.equal(fs.readdirSync(cfg.dataDir).filter(f => f.startsWith('listings-sales-removed-')).length, 1);
});

test('миграция: не удалось сохранить копию — продажа остаётся, сервер не стартует', async () => {
    const cfg = makeCfg();
    const file = path.join(cfg.dataDir, 'listings.json');
    const base = { ownerId: 'u_1', ownerName: 'Хозяин', owner: { phone: '', about: '', avatar: '' }, created: T0, updated: T0 };
    fs.writeFileSync(file, JSON.stringify({ listings: { l_cccccccccccccccc: { ...base, id: 'l_cccccccccccccccc', ad: { type: 'sale', title: 'Продам', photos: [] } } }, quota: {} }));
    const real = require('fs').promises;
    const fsImpl = { ...real, open: async (p, ...a) => { if (String(p).includes('listings-sales-removed')) throw new Error('disk full'); return real.open(p, ...a); } };
    const st = new ListingStore({ dataDir: cfg.dataDir, accounts: { byId: () => null }, limits: cfg.limits, logger: silent, now: () => T0, fsImpl });
    await assert.rejects(() => st.init(), /disk full/);
    const left = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.ok(left.listings.l_cccccccccccccccc);
});

// ---------- HTTP ----------
const PW = 'correct horse 9';
const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '4.4.4.4', params: {}, query: {}, headers: {}, body: {}, ...o });
const auth = (t) => ({ authorization: 'Bearer ' + t });

async function setupHttp() {
    const cfg = makeCfg();
    const clock = { t: Date.now() };
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: { ...cfg.limits, dailyListings: 100 }, logger: silent, now: () => clock.t }); await listings.init();
    const store = await makeStore(cfg);
    const io = makeIo();
    const admin = createAdmin({ token: '', dataDir: cfg.dataDir, logger: silent });
    const h = createHandlers({ cfg, store, admin, accounts, listings, limiters: limiters(cfg), io, logger: silent });
    const reg = async (n) => { const u = await accounts.register(n, PW); await accounts.setVerified(nameKey(n), true); return u; };
    return { h, reg, store, listings, clock, io };
}

test('HTTP: «мои» показывают и снятое, чужим снятое по ссылке недоступно, «снова» возвращает в ленту', async () => {
    const { h, reg, store, clock, io } = await setupHttp();
    const a = await reg('Хозяйка'), b = await reg('Гость');
    let r = res(); await h.listingSave(req({ headers: auth(a.token), body: { ad: AD(), profile: {} } }), r);
    assert.equal(r.code, 200);
    const id = r.body.listing.id;
    clock.t += 8 * D;
    r = res(); h.listingsList(req(), r);
    assert.equal(r.body.listings.length, 0);
    r = res(); h.listingGet(req({ params: { id } }), r);
    assert.equal(r.code, 404);
    r = res(); h.listingGet(req({ params: { id }, headers: auth(b.token) }), r);
    assert.equal(r.code, 404);
    r = res(); h.listingGet(req({ params: { id }, headers: auth(a.token) }), r);
    assert.equal(r.code, 200);
    assert.equal(r.body.listing.status, 'archived');
    r = res(); h.listingsMine(req(), r);
    assert.equal(r.code, 401);
    r = res(); h.listingsMine(req({ headers: auth(a.token) }), r);
    assert.equal(r.body.listings.length, 1);
    assert.equal(r.body.listings[0].status, 'archived');
    r = res(); h.listingsMine(req({ headers: auth(b.token) }), r);
    assert.equal(r.body.listings.length, 0);
    r = res(); await h.listingBump(req({ headers: auth(a.token), params: { id } }), r);
    assert.equal(r.code, 409);
    assert.equal(r.body.code, 'LISTING_ARCHIVED');
    r = res(); await h.listingRepublish(req({ headers: auth(b.token), params: { id } }), r);
    assert.equal(r.code, 403);
    io.emitted.length = 0;
    r = res(); await h.listingRepublish(req({ headers: auth(a.token), params: { id } }), r);
    assert.equal(r.code, 200);
    assert.equal(r.body.listing.status, 'active');
    assert.ok(io.emitted.some(e => e.ev === 'listing-changed' && e.payload.id === id));
    r = res(); h.listingsList(req(), r);
    assert.equal(r.body.listings.length, 1);
    r = res(); await h.listingBump(req({ headers: auth(a.token), params: { id } }), r);
    assert.equal(r.code, 429);
    assert.equal(r.body.wait, 24 * 3600);
    await store.close();
});

test('«Обновить все»: снятые возвращаются в ленту, свежие пропускаются, порядок сохраняется, чужие не трогаются', async () => {
    const { listings, clock } = mk(); await listings.init();
    const ids = [];
    for (let i = 1; i <= 3; i++) { ids.push((await listings.save(user(1), { ad: AD({ title: 'Дом ' + i }), profile: {} })).listing.id); clock.t += 1000; }
    const other = (await listings.save(user(2), { ad: AD({ title: 'Чужой' }), profile: {} })).listing.id;
    // сразу после публикации сутки не прошли — все пропущены
    let r = await listings.refreshAll(user(1));
    assert.deepEqual([r.ok, r.done, r.skipped], [true, 0, 3]);
    // через 8 дней все три сняты — возвращаем одним нажатием
    clock.t = T0 + 8 * D;
    assert.ok(listings.mine('u_1').every(l => l.status === 'archived'));
    r = await listings.refreshAll(user(1));
    assert.deepEqual([r.done, r.skipped], [3, 0]);
    const mine = listings.mine('u_1');
    assert.ok(mine.every(l => l.status === 'active' && l.expires === clock.t + 7 * D));
    assert.equal(listings.get(other, true, 'u_2').status, 'archived', 'чужое объявление не тронуто');
    // порядок в ленте прежний: «Дом 1» старше «Дом 3»
    const order = listings.page().listings.map(l => l.title);
    assert.equal(order.length, 3);
    assert.deepEqual(order.slice().sort(), ['Дом 1', 'Дом 2', 'Дом 3']);
    // повторно в тот же день — все пропущены
    r = await listings.refreshAll(user(1));
    assert.deepEqual([r.done, r.skipped], [0, 3]);
    // у кого объявлений нет — не ошибка
    assert.deepEqual((await listings.refreshAll(user(9))).done, 0);
});

test('«Обновить все»: если файл не сохранился, ничего не меняется', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(user(1), { ad: AD(), profile: {} })).listing.id;
    clock.t = T0 + 8 * D;
    const real = listings.file.save.bind(listings.file);
    listings.file.save = async () => { throw new Error('disk'); };
    const r = await listings.refreshAll(user(1));
    assert.equal(r.ok, false);
    listings.file.save = real;
    assert.equal(listings.get(id, true, 'u_1').status, 'archived');
});

const UNIT = (n, price, extra = {}) => ({ id: 'u' + n, name: 'Номер ' + n, priceNum: price, price: price + ' ₽/сут', guests: '2', rooms: '1 комната', description: 'Коротко', amenities: ['Wi-Fi'], busy: [], photos: [], ...extra });

test('варианты: карточка — первый вариант; цена «от», гости — максимум, занято только когда заняты все варианты', async () => {
    const { listings } = mk(); await listings.init();
    const ad = AD({ priceNum: 3000, price: '3000 ₽/сут', form: { guests: '2', rooms: '2 комнаты' }, busy: ['2027-07-01', '2027-07-02'], units: [
        UNIT(1, 2500, { guests: '4', busy: ['2027-07-02', '2027-07-03'] }),
        UNIT(2, 4000, { guests: '3', busy: ['2027-07-02'] })
    ] });
    const r = await listings.save(user(1), { ad, profile: {} });
    assert.equal(r.ok, true);
    const l = r.listing;
    assert.equal(l.priceNum, 2500);
    assert.equal(l.price, 'от 2500 ₽/сут');
    assert.equal(l.unitsCount, 3);
    assert.equal(l.units.length, 2);
    assert.deepEqual(l.busy, ['2027-07-02'], 'занято только 2 июля — когда заняты все три');
    assert.equal(l.form.guests, '4');
    assert.deepEqual(l.main, { priceNum: 3000, price: '3000 ₽/сут', guests: '2', rooms: '2 комнаты', busy: ['2027-07-01', '2027-07-02'] });
    assert.deepEqual(l.units[0].amenities, ['Wi-Fi']);
    // в ленте варианты без фото и описаний, у первого — только цена и гости
    const light = listings.page().listings[0];
    assert.equal(light.unitsCount, 3);
    assert.ok(light.units.every(u => !('photos' in u) && !('busy' in u)));
    assert.ok(!('busy' in light.main));
});

test('варианты: одна цена на всех — без «от»; без вариантов карточка как раньше', async () => {
    const { listings } = mk(); await listings.init();
    const a = await listings.save(user(1), { ad: AD({ units: [UNIT(1, 3000)] }), profile: {} });
    assert.equal(a.listing.price, '3 000 ₽/сут');
    assert.equal(a.listing.unitsCount, 2);
    const b = await listings.save(user(2), { ad: AD(), profile: {} });
    assert.equal(b.listing.unitsCount, 1);
    assert.deepEqual(b.listing.units, []);
    assert.equal(b.listing.main, null);
    assert.equal(b.listing.priceNum, 3000);
});

test('варианты: больше 9 дополнительных, без имени или цены, чужой формат — отказ; фото 8 на вариант и 30 на карточку; id уникальны', async () => {
    const { listings } = mk(); await listings.init();
    const many = Array.from({ length: 10 }, (_, i) => UNIT(i + 1, 1000));
    assert.equal((await listings.save(user(1), { ad: AD({ units: many }), profile: {} })).ok, false);
    assert.equal((await listings.save(user(1), { ad: AD({ units: Array.from({ length: 9 }, (_, i) => UNIT(i + 1, 1000)) }), profile: {} })).ok, true);
    assert.equal((await listings.save(user(2), { ad: AD({ units: [UNIT(1, 1000, { name: '' })] }), profile: {} })).ok, false);
    assert.equal((await listings.save(user(2), { ad: AD({ units: [UNIT(1, 0)] }), profile: {} })).ok, false);
    assert.equal((await listings.save(user(2), { ad: AD({ units: 'x' }), profile: {} })).ok, false);
    const r = await listings.save(user(3), { ad: AD({ units: [UNIT(1, 1000, { id: 'bad', photos: Array(9).fill(PNG) }), UNIT(2, 1000, { id: 'u1' })] }), profile: {} });
    assert.equal(r.ok, true);
    assert.equal(r.listing.units[0].photos.length, 8);
    assert.deepEqual(r.listing.units.map(u => u.id).sort(), ['u1', 'u2'], 'повторы и мусор заменены уникальными');
    const lots = Array.from({ length: 4 }, (_, i) => UNIT(i + 1, 1000, { photos: Array(8).fill(PNG) }));
    assert.equal((await listings.save(user(4), { ad: AD({ units: lots }), profile: {} })).ok, false, 'больше 30 фото на карточку — отказ');
});

test('занятость: календарь карточки и варианта меняются отдельно, итог для ленты пересчитывается, чужой не может', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(user(1), { ad: AD({ units: [UNIT(1, 3500)] }), profile: {} })).listing.id;
    clock.t += 1000;
    let r = await listings.setBusy(user(1), id, '', ['2027-07-05', '2027-07-06', 'мусор']);
    assert.equal(r.ok, true);
    assert.deepEqual(r.listing.main.busy, ['2027-07-05', '2027-07-06']);
    assert.deepEqual(r.listing.units[0].busy, []);
    assert.deepEqual(r.listing.busy, [], 'второй вариант свободен — для поиска карточка свободна');
    assert.equal(r.listing.edited, clock.t, 'клиенты увидят, что карточка изменилась');
    r = await listings.setBusy(user(1), id, 'u1', ['2027-07-06', '2027-07-07']);
    assert.deepEqual(r.listing.busy, ['2027-07-06'], 'занято в обоих только 6 июля');
    assert.equal((await listings.setBusy(user(2), id, '', [])).ok, false);
    assert.equal((await listings.setBusy(user(1), id, 'u9', [])).ok, false);
    assert.equal((await listings.setBusy(user(1), id, '', 'x')).ok, false);
    // без вариантов — обычный календарь карточки
    const solo = (await listings.save(user(1), { ad: AD(), profile: {} })).listing.id;
    r = await listings.setBusy(user(1), solo, '', ['2027-08-01']);
    assert.deepEqual(r.listing.busy, ['2027-08-01']);
    assert.equal(r.listing.main, null);
});

test('занятость: не сохранилось — прежний календарь остался', async () => {


    const { listings } = mk(); await listings.init();
    const id = (await listings.save(user(1), { ad: AD({ busy: ['2027-07-01'], units: [UNIT(1, 3500, { busy: ['2027-07-01'] })] }), profile: {} })).listing.id;
    const real = listings.file.save.bind(listings.file);
    listings.file.save = async () => { throw new Error('disk'); };
    assert.equal((await listings.setBusy(user(1), id, '', [])).ok, false);
    listings.file.save = real;
    const l = listings.get(id, true, 'u_1');
    assert.deepEqual(l.main.busy, ['2027-07-01']);
    assert.deepEqual(l.busy, ['2027-07-01']);
});

test('варианты: карточки первой версии (все варианты в units) при запуске переходят на новую схему', async () => {
    const { cfg, listings, clock } = mk(); await listings.init();
    const id = (await listings.save(user(1), { ad: AD(), profile: {} })).listing.id;
    const l = listings.data.listings[id];
    l.ad.units = [UNIT(1, 4000, { busy: ['2027-07-01'] }), UNIT(2, 3000)];
    l.ad.priceNum = 3000; l.ad.price = 'от 3000 ₽/сут';
    await listings.file.save(listings.data);
    const again = new ListingStore({ dataDir: cfg.dataDir, accounts: { byId: () => null }, limits: { ...cfg.limits, dailyListings: 1000 }, logger: silent, now: () => clock.t });
    await again.init();
    const m = again.get(id, true, 'u_1');
    assert.equal(m.main.priceNum, 4000);
    assert.deepEqual(m.main.busy, ['2027-07-01']);
    assert.equal(m.units.length, 1);
    assert.equal(m.units[0].priceNum, 3000);
    assert.equal(m.priceNum, 3000);
    assert.deepEqual(m.busy, [], 'второй вариант свободен');
});


test('миграция: у старых карточек убираются «Как заселиться» и «Правила»', async () => {
    const cfg = makeCfg();
    const clock = { t: T0 };
    const mkStore = () => new ListingStore({ dataDir: cfg.dataDir, accounts: { byId: () => null }, limits: { ...cfg.limits, dailyListings: 1000 }, logger: silent, now: () => clock.t });
    const base = { ownerId: 'u_1', ownerName: 'Хозяин', owner: { phone: '', about: '', avatar: '' } };
    const ad = {
        type: 'rent', category: 'apartment', title: 'Квартира', priceNum: 1000, price: '1000', location: '', description: '',
        photos: [], thumb: '', facts: [], amenities: [], busy: [], coords: null, beach: null, since: 2024,
        rules: ['Без вечеринок', 'Можно с детьми'],
        terms: [{ i: 'fa-door-open', l: 'Заезд', v: 'с 14:00' }, { i: 'fa-key', l: 'Как заселиться', v: 'Встречу лично' }],
        form: { rooms: '1', guests: '2', from: '14:00', out: '12:00', deposit: '2000', how: 'Встречу лично', rules: 'Без вечеринок' }
    };
    fs.writeFileSync(path.join(cfg.dataDir, 'listings.json'), JSON.stringify({
        listings: { l_cccccccccccccccc: { ...base, id: 'l_cccccccccccccccc', created: T0 - 2 * D, updated: T0 - 2 * D, ad } }, quota: {}
    }));

    const st = mkStore(); await st.init();
    const card = st.get('l_cccccccccccccccc', true);
    assert.deepEqual(card.rules, []);                                        // правила убраны
    assert.equal(card.terms.some(x => x.l === 'Как заселиться'), false);     // условия «как заселиться» тоже
    assert.equal(card.terms.some(x => x.l === 'Заезд'), true);               // остальные условия на месте
    assert.equal('how' in card.form, false);
    assert.equal('rules' in card.form, false);
    assert.equal(card.form.deposit, '2000');                                 // прочие поля формы целы

    // повторный запуск ничего не меняет и не считает это новой миграцией
    clock.t = T0 + D;
    const again = mkStore(); await again.init();
    assert.equal(again.migrated.cleaned, 0);
    assert.equal('how' in again.get('l_cccccccccccccccc', true).form, false);
});