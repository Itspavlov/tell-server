'use strict';
// Модератору в Telegram приходит не только главная карточка, но и остальные варианты жилья: с фото, ценой и описанием.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegram } = require('../src/telegram');
const { PNG } = require('./helpers');

function fake() {
    const calls = [];
    const fetchImpl = async (url, o) => {
        const method = url.split('/').pop();
        const body = typeof o.body === 'string' ? JSON.parse(o.body) : o.body;
        calls.push({ method, body });
        return { json: async () => ({ ok: true }) };
    };
    return { calls, tg: createTelegram({ token: 't', chatId: '1', secret: 's', fetchImpl, logger: { warn() {} }, siteUrl: 'https://yugiyugi.ru' }) };
}
const V = (extra = {}) => ({ name: 'Комната на двоих', price: '2 000 ₽/сут', guests: '2', rooms: '1 комната', description: 'Вид на море', amenities: ['Wi-Fi', 'Кухня'], busyCount: 3, photos: [], ...extra });

test('Telegram: главная карточка со ссылкой на сайт и пометкой «Вариантов: N», затем каждый вариант отдельно', async () => {
    const { tg, calls } = fake();
    await tg.notifyHold({ kind: 'listing', id: 'l_abc', title: 'Дом Волна', price: '3 000 ₽/сут', text: 'Уютно', ownerName: 'Тарас', photo: PNG,
        variants: [V({ photos: [PNG, PNG, PNG] }), V({ name: 'Домик', photos: [PNG] }), V({ name: 'Студия', photos: [] })] });
    assert.deepEqual(calls.map(c => c.method), ['sendPhoto', 'sendMediaGroup', 'sendPhoto', 'sendMessage']);
    const main = calls[0].body;
    assert.match(main.get('caption'), /Вариантов: 4/);
    const kb = JSON.parse(main.get('reply_markup')).inline_keyboard;
    assert.equal(kb[0][0].url, 'https://yugiyugi.ru/?open=listing%3Al_abc');
    assert.ok(kb.flat().some(b => /hok:l:l_abc/.test(b.callback_data || '')), 'кнопки одобрения остались');
    const album = JSON.parse(calls[1].body.get('media'));
    assert.equal(album.length, 3);
    assert.match(album[0].caption, /Вариант 2: «Комната на двоих»/);
    assert.match(album[0].caption, /Wi-Fi, Кухня/);
    assert.equal(album[1].caption, undefined);
    assert.match(calls[2].body.get('caption'), /Вариант 3: «Домик»/);
    assert.match(calls[3].body.text, /Вариант 4: «Студия»/);
    assert.match(calls[3].body.text, /Смотреть на сайте/);
});

test('Telegram: без вариантов приходит только главная карточка; сбой отправки варианта ничего не ломает', async () => {
    const a = fake();
    await a.tg.notifyHold({ kind: 'listing', id: 'l_1', title: 'Студия', ownerName: 'Тарас', photo: '' });
    assert.deepEqual(a.calls.map(c => c.method), ['sendMessage']);
    assert.ok(!/Вариантов/.test(a.calls[0].body.text));
    const calls = [];
    const tg = createTelegram({ token: 't', chatId: '1', secret: 's', fetchImpl: async (url) => { calls.push(url.split('/').pop()); if (calls.length > 1) throw new Error('net'); return { json: async () => ({ ok: true }) }; }, logger: { warn() {} } });
    await assert.doesNotReject(tg.notifyHold({ kind: 'listing', id: 'l_2', title: 'Дом', ownerName: 'Т', variants: [V()] }));
});

test('Telegram: для услуг и запросов вариантов и ссылки на объявление нет', async () => {
    const { tg, calls } = fake();
    await tg.notifyHold({ kind: 'service', id: 's_1', title: 'Прогулка', ownerName: 'Т', variants: [V()] });
    const kb = calls[0].body.reply_markup.inline_keyboard;
    assert.ok(!kb.flat().some(b => b.url));
    assert.equal(calls.length, 1, 'вариантов у услуги нет');
});
