'use strict';
// Чат поддержки (DeepSeek): ответ модели, отсутствие ключа, пустой ответ провайдера
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupport } = require('../src/support');

const silent = { info() {}, warn() {}, error() {} };

test('чат поддержки: без ключа подсказывает почту', async () => {
    const s = createSupport({ key: '', email: 'help@example.ru', logger: silent });
    assert.equal(s.enabled(), false);
    const r = await s.chat([{ role: 'user', content: 'Привет' }]);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NO_KEY');
    assert.match(r.message, /help@example\.ru/);
});

test('чат поддержки: с ключом возвращает ответ модели', async () => {
    let sent = null;
    const fetchImpl = async (url, opts) => {
        sent = { url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) };
        return { json: async () => ({ choices: [{ message: { content: '  Здравствуйте! Чем помочь?  ' } }] }) };
    };
    const s = createSupport({ key: 'sk-test', email: 'help@example.ru', fetchImpl, logger: silent });
    assert.equal(s.enabled(), true);
    const r = await s.chat([{ role: 'user', content: 'Как разместить жильё?' }]);
    assert.equal(r.ok, true);
    assert.equal(r.text, 'Здравствуйте! Чем помочь?');
    assert.equal(sent.auth, 'Bearer sk-test');
    assert.equal(sent.body.model, 'deepseek-chat');
    assert.equal(sent.body.messages[0].role, 'system');
    assert.equal(sent.body.messages[sent.body.messages.length - 1].content, 'Как разместить жильё?');
});

test('чат поддержки: пустой ответ провайдера — понятная ошибка с почтой', async () => {
    const s = createSupport({ key: 'sk-test', email: 'help@example.ru', fetchImpl: async () => ({ json: async () => ({}) }), logger: silent });
    const r = await s.chat([{ role: 'user', content: 'Вопрос' }]);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'UPSTREAM');
    assert.match(r.message, /help@example\.ru/);
});

test('чат поддержки: пустой запрос не уходит в модель', async () => {
    let called = false;
    const s = createSupport({ key: 'sk-test', fetchImpl: async () => { called = true; return { json: async () => ({}) }; }, logger: silent });
    const r = await s.chat([]);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'EMPTY');
    assert.equal(called, false);
});
