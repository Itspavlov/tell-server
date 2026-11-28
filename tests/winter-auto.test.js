'use strict';
// Автопродление на зиму: 1 октября — 30 апреля объявление продлевается само,
// раз в 30 дней спрашиваем «цены и даты актуальны?», без ответа 3 дня — скрываем.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ListingStore, inWinter } = require('../src/listings');
const { makeCfg, silent, PNG } = require('./helpers');

const H = 3600e3, D = 24 * H;
const T0 = Date.UTC(2026, 10, 1, 9, 0, 0);          // 1 ноября 2026
const AD = (extra = {}) => ({
    type: 'rent', title: 'Студия у моря', priceNum: 3000, price: '3 000 ₽/сут', location: 'Анапа, Набережная 1',
    description: 'Уютно', photos: [PNG], thumb: PNG, facts: [], amenities: [], terms: [], rules: [], busy: [], since: 2024, form: {}, ...extra
});
function mk(t0 = T0) {
    const cfg = makeCfg();
    const clock = { t: t0 };
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts: { byId: () => null }, limits: { ...cfg.limits, dailyListings: 1000 }, logger: silent, now: () => clock.t });
    return { clock, listings };
}
const u = { id: 'u_1', name: 'Хозяин' };
// прокручиваем время вперёд, раз в 6 часов запуская проверку; собираем всё, о чём надо сообщить
async function run(listings, clock, days) {
    const all = { warn: [], expired: [], ask: [], askRemind: [], hidden: [] };
    const end = clock.t + days * D;
    while (clock.t < end) {
        clock.t += 6 * H;
        const r = await listings.sweep();
        for (const k of Object.keys(all)) all[k].push(...(r[k] || []));
    }
    return all;
}

test('окно зимы: с 1 октября по 30 апреля', () => {
    const d = (m, day) => Date.UTC(2026, m - 1, day, 12);
    assert.equal(inWinter(d(9, 30), 'Europe/Moscow'), false);
    assert.equal(inWinter(d(10, 1), 'Europe/Moscow'), true);
    assert.equal(inWinter(d(12, 31), 'Europe/Moscow'), true);
    assert.equal(inWinter(d(4, 30), 'Europe/Moscow'), true);
    assert.equal(inWinter(d(5, 1), 'Europe/Moscow'), false);
    assert.equal(inWinter(d(7, 15), 'Europe/Moscow'), false);
});

test('галочка включается только зимой, выключить можно всегда', async () => {
    const summer = mk(Date.UTC(2026, 6, 10, 9));
    await summer.listings.init();
    let r = await summer.listings.save(u, { ad: AD(), profile: {}, autoWinter: true });
    assert.equal(r.listing.autoWinter, false, 'летом галочка не включается');

    const { listings } = mk(); await listings.init();
    r = await listings.save(u, { ad: AD(), profile: {}, autoWinter: true });
    assert.equal(r.listing.autoWinter, true);
    const id = r.listing.id;
    r = await listings.save(u, { id, ad: AD(), profile: {} });                  // старый клиент без поля — флаг не трогаем
    assert.equal(r.listing.autoWinter, true);
    r = await listings.save(u, { id, ad: AD(), profile: {}, autoWinter: false });
    assert.equal(r.listing.autoWinter, false);
});

test('без галочки объявление снимается через 7 дней как раньше', async () => {
    const { listings, clock } = mk(); await listings.init();
    await listings.save(u, { ad: AD(), profile: {} });
    const out = await run(listings, clock, 9);
    assert.equal(out.expired.length, 1);
    assert.equal(listings.raws().length, 0);
});

test('с галочкой объявление само продлевается и не присылает «скоро уйдёт из ленты»', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    const out = await run(listings, clock, 20);
    assert.equal(listings.get(id, false).status, 'active');
    assert.equal(out.warn.length, 0); assert.equal(out.expired.length, 0);
    assert.equal(out.ask.length, 0, 'за 20 дней вопроса ещё нет');
});

test('раз в 30 дней вопрос; на 2-й день напоминание; «Да, актуально» закрывает вопрос и сбрасывает отсчёт', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    let out = await run(listings, clock, 31);
    assert.equal(out.ask.length, 1);
    assert.equal(out.ask[0].id, id);
    assert.equal(listings.get(id, false).winterAsk > 0, true);
    assert.equal(out.askRemind.length, 0);
    out = await run(listings, clock, 1.5);                                      // прошло ~2,5 суток после вопроса
    assert.equal(out.askRemind.length, 1);
    assert.equal(listings.get(id, false).status, 'active');
    const c = await listings.confirm(u, id);
    assert.equal(c.ok, true);
    assert.equal(c.listing.winterAsk, 0);
    out = await run(listings, clock, 10);
    assert.equal(out.ask.length + out.hidden.length, 0, 'после ответа тихо');
    out = await run(listings, clock, 25);
    assert.equal(out.ask.length, 1, 'через ~30 дней снова спрашиваем');
});

test('без ответа 3 дня объявление скрывается, «Опубликовать снова» возвращает его и закрывает вопрос', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    await run(listings, clock, 31);                                              // вопрос задан
    const out = await run(listings, clock, 4);
    assert.equal(out.hidden.length, 1);
    assert.equal(out.expired.length, 0, 'отдельное «снято» не шлём: хозяин получит «скрыто»');
    const mine = listings.get(id, false, u.id);
    assert.equal(mine.status, 'archived');
    assert.equal(mine.hiddenAt > 0, true);
    assert.equal(listings.raws().length, 0);
    assert.equal((await listings.confirm(u, id)).ok, false, 'скрытое подтверждать нельзя, оно публикуется снова');
    const r = await listings.republish(u, id);
    assert.equal(r.ok, true);
    assert.equal(r.listing.status, 'active');
    assert.equal(r.listing.hiddenAt, 0);
    assert.equal(r.listing.winterAsk, 0);
});

test('правка цен или календаря — это тоже ответ «актуально»', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    await run(listings, clock, 31);
    assert.equal(listings.get(id, false).winterAsk > 0, true);
    await listings.setBusy(u, id, '', ['2027-01-10']);
    assert.equal(listings.get(id, false).winterAsk, 0);
    await run(listings, clock, 31);
    assert.equal(listings.get(id, false).winterAsk > 0, true);
    await listings.save(u, { id, ad: AD({ priceNum: 3500, price: '3 500 ₽/сут' }), profile: {} });
    assert.equal(listings.get(id, false).winterAsk, 0);
});

test('после 30 апреля продление и вопросы прекращаются: объявление снимается как обычное', async () => {
    const { listings, clock } = mk(Date.UTC(2027, 3, 20, 9));                    // 20 апреля 2027
    await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    assert.equal(listings.get(id, false).autoWinter, true);
    const out = await run(listings, clock, 20);                                  // до 10 мая
    assert.equal(out.ask.length, 0); assert.equal(out.hidden.length, 0);
    assert.equal(out.expired.length, 1, 'летом хозяин обновляет вручную');
    assert.equal(listings.get(id, false, u.id).status, 'archived');
});

test('чужое объявление подтвердить нельзя', async () => {
    const { listings } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {}, autoWinter: true })).listing.id;
    assert.equal((await listings.confirm({ id: 'u_2', name: 'Чужой' }, id)).ok, false);
});

test('переключатель в «Моих публикациях»: включить зимой, выключить всегда; поле в ad тоже работает; летом включить нельзя', async () => {
    const { listings, clock } = mk(); await listings.init();
    const id = (await listings.save(u, { ad: AD(), profile: {} })).listing.id;
    assert.equal(listings.get(id, false).autoWinter, false);
    let r = await listings.setAutoWinter(u, id, true);
    assert.equal(r.listing.autoWinter, true);
    r = await listings.setAutoWinter(u, id, false);
    assert.equal(r.listing.autoWinter, false);
    assert.equal((await listings.setAutoWinter({ id: 'u_2', name: 'Чужой' }, id, true)).ok, false);
    const r2 = await listings.save(u, { id, ad: AD({ autoWinter: true }), profile: {} });      // так шлёт сайт: флаг внутри ad
    assert.equal(r2.listing.autoWinter, true);
    clock.t = Date.UTC(2027, 5, 1, 9);                                                          // июнь
    const off = await listings.setAutoWinter(u, id, false);
    assert.equal(off.ok, true);
    const on = await listings.setAutoWinter(u, id, true);
    assert.equal(on.ok, false); assert.equal(on.code, 'NOT_WINTER');
});
