'use strict';
// Проверка по фото: номер аккаунта (5 цифр) на листке, решение модератора, удаление фото
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts');
const { VerifyStore } = require('../src/verify');
const { ReportStore } = require('../src/reports');
const { createHandlers } = require('../src/http');
const { createAdmin } = require('../src/admin');
const { createTelegram } = require('../src/telegram');
const { makeCfg, makeStore, makeIo, limiters, silent, PNG } = require('./helpers');

const TOKEN = 'v'.repeat(40);
const res = () => { const r = { code: 200, body: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.set = () => r; return r; };
const req = (o = {}) => ({ ip: '7.7.7.7', params: {}, query: {}, headers: {}, body: {}, ...o });
const ADM = { authorization: 'Bearer ' + TOKEN };

async function setup({ tg = true } = {}) {
    const cfg = makeCfg();
    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger: silent }); await accounts.init();
    const verify = new VerifyStore({ dataDir: cfg.dataDir, logger: silent }); await verify.init();
    const reports = new ReportStore({ dataDir: cfg.dataDir, logger: silent, hideAt: 3 }); await reports.init();
    const store = await makeStore(cfg);
    const admin = createAdmin({ token: TOKEN, dataDir: cfg.dataDir, logger: silent });
    const sent = [];
    const fakeFetch = async (url, o) => { sent.push({ url, body: typeof o.body === 'string' ? JSON.parse(o.body) : null }); return { json: async () => ({ ok: true, result: { message_id: 55 } }) }; };
    const telegram = tg ? createTelegram({ token: 'T', chatId: '777', secret: 's', fetchImpl: fakeFetch, logger: silent }) : null;
    const notes = [];
    const h = createHandlers({ cfg, store, admin, accounts, verify, reports, telegram, notifier: { notify: (ids, p) => notes.push({ ids, p }) }, limiters: limiters(cfg), io: makeIo(), logger: silent });
    const r = res(); await h.register(req({ body: { name: 'Хозяйка', password: 'correct horse 9' } }), r);
    return { cfg, accounts, verify, store, h, sent, notes, hdr: { authorization: 'Bearer ' + r.body.token }, uid: r.body.user.id };
}

test('номер аккаунта: 5 цифр, выдаётся при регистрации, у прежних аккаунтов появляется при первом обращении', async () => {
    const s = await setup();
    const code = s.accounts.codeOf(s.uid);
    assert.match(code, /^[1-9]\d{4}$/);
    let r = res(); await s.h.verifyStatus(req({ headers: s.hdr }), r);
    assert.equal(r.code, 200); assert.equal(r.body.code, code);
    assert.deepEqual(r.body.requests, { housing: '', trips: '', services: '' });
    // прежний аккаунт без номера
    delete s.accounts.data.users[s.uid].code; s.accounts.codes.clear();
    r = res(); await s.h.verifyStatus(req({ headers: s.hdr }), r);
    assert.match(r.body.code, /^[1-9]\d{4}$/);
    assert.equal(s.accounts.codeOf(s.uid), r.body.code);
    // номера не повторяются
    const r2 = res(); await s.h.register(req({ ip: '7.7.7.8', body: { name: 'Сосед', password: 'correct horse 9' } }), r2);
    assert.notEqual(s.accounts.codeOf(r2.body.user.id), r.body.code);
    // без входа нельзя
    r = res(); await s.h.verifyStatus(req(), r); assert.equal(r.code, 401);
    await s.store.close();
});

test('заявка с фото: уходит модератору в Telegram, после подтверждения человек проверен, фото удалено', async () => {
    const s = await setup();
    let r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'boats', photo: PNG } }), r); assert.equal(r.code, 400);
    r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'housing', photo: 'не фото' } }), r); assert.equal(r.code, 400);
    r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'housing', photo: PNG } }), r);
    assert.equal(r.code, 200); assert.equal(r.body.requests.housing, 'pending');
    // отправка в Telegram идёт в очереди и не задерживает ответ: ждём, пока сообщение реально уйдёт
    const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise((ok) => setTimeout(ok, 50)); } return false; };
    assert.ok(await until(() => s.sent.some(x => x.url.endsWith('sendPhoto'))), 'фото ушло модератору');
    assert.ok(await until(() => s.verify.data.items[s.uid].housing.tg === 55), 'сообщение записано в заявке');
    // панель: в очереди имя, номер и вид, фото отдаётся отдельно
    r = res(); await s.h.adminVerifyRequests(req({ headers: ADM }), r);
    assert.equal(r.body.photos.length, 1);
    assert.deepEqual({ name: r.body.photos[0].name, kind: r.body.photos[0].kind, code: r.body.photos[0].code }, { name: 'Хозяйка', kind: 'housing', code: s.accounts.codeOf(s.uid) });
    assert.equal(r.body.photos[0].photo, undefined);
    r = res(); await s.h.adminVerifyPhoto(req({ headers: ADM, query: { id: s.uid, kind: 'housing' } }), r); assert.equal(r.body.photo, PNG);
    r = res(); await s.h.adminVerifyPhoto(req({ query: { id: s.uid, kind: 'housing' } }), r); assert.notEqual(r.code, 200);
    // чужой в Telegram не может подтвердить
    r = res(); await s.h.tgHook(req({ params: { secret: 's' }, body: { callback_query: { id: 'q', from: { id: 1 }, data: 'vok:h:' + s.uid, message: { chat: { id: 777 }, message_id: 55 } } } }), r);
    assert.equal(s.accounts.verifiedOf(s.uid, 'housing'), false);
    // модератор подтверждает
    r = res(); await s.h.tgHook(req({ params: { secret: 's' }, body: { callback_query: { id: 'q', from: { id: 777 }, data: 'vok:h:' + s.uid, message: { chat: { id: 777 }, message_id: 55 } } } }), r);
    assert.equal(s.accounts.verifiedOf(s.uid, 'housing'), true);
    assert.equal(s.accounts.verifiedOf(s.uid, 'trips'), false);
    assert.equal(s.verify.photo(s.uid, 'housing'), '');
    assert.equal(JSON.stringify(s.verify.data).includes('base64'), false);
    assert.ok(s.sent.some(x => x.url.endsWith('deleteMessage') && x.body.message_id === 55));
    assert.ok(s.notes.some(n => n.ids[0] === s.uid && /проверенный хозяин/.test(n.p.title)));
    r = res(); await s.h.verifyStatus(req({ headers: s.hdr }), r);
    assert.equal(r.body.requests.housing, ''); assert.equal(r.body.verifs.housing, true);
    // повторная заявка уже проверенному не нужна
    r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'housing', photo: PNG } }), r);
    assert.equal(r.body.already, true); assert.equal(s.verify.photo(s.uid, 'housing'), '');
    await s.store.close();
});

test('отказ: фото удалено, человек видит «отклонено» и может прислать новое; подтверждение из панели закрывает заявку', async () => {
    const s = await setup();
    let r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'trips', photo: PNG } }), r); assert.equal(r.code, 200);
    r = res(); await s.h.tgHook(req({ params: { secret: 's' }, body: { callback_query: { id: 'q', from: { id: 777 }, data: 'vno:t:' + s.uid, message: { chat: { id: 777 }, message_id: 55 } } } }), r);
    assert.equal(s.accounts.verifiedOf(s.uid, 'trips'), false);
    assert.equal(s.verify.photo(s.uid, 'trips'), '');
    assert.ok(s.notes.some(n => n.ids[0] === s.uid && /не пройдена/.test(n.p.title) && /автомобиля/.test(n.p.body)));
    r = res(); await s.h.verifyStatus(req({ headers: s.hdr }), r); assert.equal(r.body.requests.trips, 'rejected');
    // новое фото и подтверждение из панели
    r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'trips', photo: PNG } }), r);
    assert.equal(r.body.requests.trips, 'pending');
    r = res(); await s.h.adminVerify(req({ headers: ADM, body: { name: 'Хозяйка', verified: true, kind: 'trips' } }), r); assert.equal(r.code, 200);
    assert.equal(s.accounts.verifiedOf(s.uid, 'trips'), true);
    assert.equal(s.verify.photo(s.uid, 'trips'), '');
    // отказ из панели по заявке с фото
    r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'services', photo: PNG } }), r);
    r = res(); await s.h.adminVerifyReject(req({ headers: ADM, body: { name: 'Хозяйка', kind: 'services' } }), r); assert.equal(r.code, 200);
    assert.equal(s.verify.status(s.uid).services, 'rejected');
    r = res(); await s.h.adminVerifyReject(req({ headers: ADM, body: { name: 'Хозяйка', kind: 'services' } }), r); assert.equal(r.code, 404);
    await s.store.close();
});

test('без Telegram заявка ждёт в панели; после перезапуска очередь на месте; удаление аккаунта стирает заявку', async () => {
    const s = await setup({ tg: false });
    let r = res(); await s.h.verifySubmit(req({ headers: s.hdr, body: { kind: 'housing', photo: PNG } }), r); assert.equal(r.code, 200);
    const again = new VerifyStore({ dataDir: s.cfg.dataDir, logger: silent }); await again.init();
    assert.equal(again.list().length, 1); assert.equal(again.photo(s.uid, 'housing'), PNG);
    assert.equal(await s.verify.eraseUser(s.uid), 1);
    assert.equal(s.verify.list().length, 0);
    await s.store.close();
});
