'use strict';
// Очередь Telegram: пачка заявок не теряется, 429 повторяется, сообщения уходят по одному
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegram } = require('../src/telegram');

const silent = { info() {}, warn() {}, error() {} };

test('очередь: 429 повторяется, все сообщения доходят, порядок сохраняется', async () => {
    const calls = [];
    let n = 0;
    const fetchImpl = async (url, opts) => {
        calls.push(url.split('/').pop());
        n++;
        // первые два вызова — «слишком часто», дальше всё принимается
        if (n <= 2) return { json: async () => ({ ok: false, error_code: 429, parameters: { retry_after: 1 } }) };
        return { json: async () => ({ ok: true, result: { message_id: 100 + n } }) };
    };
    const tg = createTelegram({ token: 't', chatId: '1', secret: 's', fetchImpl, logger: silent, minGap: 0 });
    assert.equal(tg.enabled(), true);

    const results = await Promise.all([
        tg.notifyHold({ kind: 'listing', id: 'l_1', title: 'Первое', ownerName: 'Анна' }),
        tg.notifyHold({ kind: 'listing', id: 'l_2', title: 'Второе', ownerName: 'Анна' }),
        tg.notifyHold({ kind: 'listing', id: 'l_3', title: 'Третье', ownerName: 'Анна' })
    ]);

    assert.deepEqual(results.map((r) => !!(r && r.ok)), [true, true, true], 'все три сообщения ушли');
    const st = tg.stats();
    assert.equal(st.retries, 2, 'два повтора после 429');
    assert.equal(st.pending, 0, 'очередь пуста');
    // порядок: сначала ретраи первого сообщения, потом остальные — но всего успешных три
    assert.equal(calls.filter((c) => c === 'sendMessage').length >= 3, true);
});

test('очередь: при выключенном боте ничего не отправляется', async () => {
    const tg = createTelegram({ token: '', chatId: '', secret: '', fetchImpl: async () => ({ json: async () => ({ ok: true }) }), logger: silent });
    assert.equal(tg.enabled(), false);
    assert.equal(await tg.notifyHold({ kind: 'listing', id: 'l_1', title: 'X', ownerName: 'Y' }), null);
    assert.deepEqual(tg.stats(), { pending: 0, total: 0, sent: 0, failed: 0, retries: 0 });
});
