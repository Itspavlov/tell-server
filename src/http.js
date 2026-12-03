'use strict';
// ============================================
// HTTP-маршруты. Обработчики не зависят от express напрямую
// (получают req/res), поэтому проверяются тестами с поддельными объектами.
// ============================================

const { checkContent } = require('./contentfilter');
const { isValidRoom } = require('./validate');
const { isOriginAllowed } = require('./config');
const { fail } = require('./validate');
const { nameKey } = require('./accounts');
const { cleanFilter, matches: matchesFilter } = require('./searches');
const { findDupe } = require('./dupes');
const { MAX_CARDS } = require('./limits');

function createHandlers({ cfg, store, admin, accounts, listings, requests = null, inbox = null, favorites = null, reviews = null, services = null, afisha = null, site = null, stats = null, searches = null, media = null, dms = null, weather = null, invites = null, limits = null, friends = null, groups = null, adReacts = null, reports = null, mailer = null, geocoder = null, telegram = null, verify = null, photos = null, nsfw = null, weapons = null, limiters, io, push = null, pushStore = null, notifier = null, logger = console }) {
    const ipOf = (req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';

    function limited(res, r) {
        res.set('Retry-After', String(Math.ceil(r.retryAfterMs / 1000)));
        return res.status(429).json({ error: 'Слишком много запросов' });
    }

    function security(req, res, next) {
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Referrer-Policy', 'no-referrer');
        res.set('Cache-Control', 'no-store');
        next();
    }

    function generalLimit(req, res, next) {
        const r = limiters.http.hit(ipOf(req));
        if (!r.ok) return limited(res, r);
        next();
    }

    function root(req, res) {
        const s = store.stats();
        const total = Object.values(s.rooms).reduce((a, b) => a + b, 0);
        res.json({
            status: 'ok',
            message: 'Tell Server работает',
            time: new Date().toISOString(),
            rooms: cfg.rooms,
            totalMessages: total
        });
    }

    async function healthz(req, res) {
        const check = nsfw ? await nsfw.selfTest(false) : 'off';     // реальный прогон на тестовом снимке (кэш 6 ч)
        const wcheck = weapons ? await weapons.selfTest(false) : 'off';
        res.json({
            ok: true,
            moderationAll: !!(cfg && cfg.moderationAll === true),   // все новые карточки — на ручную модерацию?
            nsfw: nsfw ? nsfw.status() : 'off', nsfwCheck: check,
            weapons: weapons ? weapons.status() : 'off', weaponsCheck: wcheck
        });
    }

    function readyz(req, res) {
        const s = store.stats();
        if (!s.ready || !s.lastWriteOk) return res.status(503).json({ ok: false, ready: s.ready, lastWriteOk: s.lastWriteOk });
        res.json({ ok: true });
    }

    function history(req, res) {
        const r = limiters.history.hit(ipOf(req));
        if (!r.ok) return limited(res, r);
        const room = req.params.room;
        if (!isValidRoom(room, cfg.rooms)) {
            return res.status(404).json({ error: 'Комната не найдена', available: cfg.rooms });
        }
        let limit = parseInt(req.query && req.query.limit, 10);
        if (!Number.isFinite(limit) || limit < 1) limit = cfg.limits.historyDefault;
        limit = Math.min(limit, cfg.limits.historyMax);
        let before = req.query && req.query.before;
        if (typeof before !== 'string' || before.length > 80) before = null;
        const h = store.getHistory(room, { limit, before });
        res.json({ room, count: h.messages.length, messages: h.messages, hasMore: h.hasMore, nextBefore: h.nextBefore });
    }

    // Общая проверка админа. Возвращает true, если можно продолжать.
    async function requireAdmin(req, res, action, extra) {
        if (!admin.isEnabled()) { res.status(404).json({ error: 'Not found' }); return false; }
        const ip = ipOf(req);
        const r = limiters.admin.hit(ip);
        if (!r.ok) { limited(res, r); return false; }
        // подбор токена: после 10 неудач с одного адреса вход закрывается на 15 минут
        const blocked = limiters.adminFail.peek(ip);
        if (!blocked.ok) { limited(res, blocked); return false; }
        if (!admin.authorize(req.headers && req.headers.authorization)) {
            limiters.adminFail.hit(ip);
            await admin.audit('admin_denied', { attempted: action, ip, ...extra });
            res.status(401).json({ error: 'Unauthorized' });
            return false;
        }
        return true;
    }

    async function clearRoom(req, res) {
        const room = req.params.room;
        if (!(await requireAdmin(req, res, 'clear_room', { room: String(room).slice(0, 20) }))) return;
        if (!isValidRoom(room, cfg.rooms)) return res.status(404).json({ error: 'Комната не найдена' });
        try {
            const removed = await store.clear(room);
            await admin.audit('clear_room', { room, removed, ip: ipOf(req) });
            io.to(room).emit('room-cleared');
            res.json({ success: true, message: `Комната ${room} очищена`, removed });
        } catch (e) {
            logger.error?.(`clearRoom: ${e.code || e.message}`);
            res.status(500).json({ error: 'Не удалось очистить комнату' });
        }
    }

    async function exportAll(req, res) {
        if (!(await requireAdmin(req, res, 'export', {}))) return;
        await admin.audit('export', { ip: ipOf(req) });
        res.set('Content-Disposition', 'attachment; filename="messages-export.json"');
        res.json(store.exportAll());
    }

    // ---------- аккаунты ----------
    const bearer = (req) => {
        const m = /^Bearer ([0-9a-f]{64})$/.exec((req.headers && req.headers.authorization) || '');
        return m ? m[1] : null;
    };
    const authFail = (res, r) => res.status(r.code === 'SERVER_ERROR' || r.code === 'TOO_MANY_ACCOUNTS' ? 503 : (r.code === 'BAD_CREDENTIALS' ? 401 : (r.code === 'NAME_TAKEN' ? 409 : 400)))
        .json({ ok: false, code: r.code, message: r.message });

    async function register(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.registerIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await accounts.register(b.name, b.password);
        if (!r.ok) return authFail(res, r);
        // пришёл по ссылке друга: запоминаем, кто пригласил (засчитается, когда новичок опубликует карточку)
        if (invites && typeof b.ref === 'string') { try { await invites.attach(r.user.id, b.ref); } catch (e) { logger.warn?.(`invites attach: ${e && e.message}`); } }
        if (b.consent === true) { try { await accounts.markConsent(r.user.id, typeof b.consentVersion === 'string' ? b.consentVersion : '1'); } catch (e) { logger.warn?.(`consent: ${e && e.message}`); } }
        res.status(201).json({ ok: true, token: r.token, user: r.user, recoveryCode: r.recoveryCode });
    }

    async function login(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.loginIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof b.name === 'string') {
            const rn = limiters.loginName.hit(nameKey(b.name).slice(0, 40));
            if (!rn.ok) return limited(res, rn);
        }
        const r = await accounts.login(b.name, b.password);
        if (!r.ok) return authFail(res, r);
        res.json({ ok: true, token: r.token, user: r.user });
    }

    async function logout(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        await accounts.logout(bearer(req));
        res.json({ ok: true });
    }

    // Смена имени: имя — это и логин, и подпись везде, поэтому копии имени в чужих данных обновляем сразу
    async function rename(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.loginIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await accounts.rename(u.id, b.name);
        if (!r.ok) return res.status(r.code === 'SERVER_ERROR' ? 503 : (r.code === 'NAME_TAKEN' ? 409 : (r.code === 'RENAME_WAIT' ? 429 : 400))).json({ ok: false, code: r.code, message: r.message, ...(r.wait ? { wait: r.wait } : {}) });
        if (r.changed) {
            const name = r.user.name;
            await Promise.all([
                dms && dms.renameOwner(r.oldKey, nameKey(name), name),
                listings && listings.renameOwner(u.id, name),
                requests && requests.renameOwner(u.id, name),
                reviews && reviews.renameAuthor(u.id, name),
                services && services.renameOwner(u.id, name),
                store && store.renameUser(r.oldName, name)
            ].filter(Boolean));
            // открытые сессии этого человека получают новое имя сразу
            if (io) io.to('user:' + u.id).emit('account-renamed', { id: u.id, name });
        }
        res.json({ ok: true, user: r.user });
    }

    async function me(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const code = accounts.codeOf(u.id) || await accounts.ensureCode(u.id);
        res.json({ ok: true, user: { id: u.id, name: u.name, verified: !!u.verified, verifs: u.verifs, avatar: accounts.avatarOf(u.id), code } });
    }

    // Аватарки по именам: чтобы везде, где виден человек (чаты, комментарии, карточки), рядом была его картинка
    function avatarsByNames(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const names = String(req.query.names || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 40);
        res.set('Cache-Control', 'private, max-age=60');
        res.json({ ok: true, avatars: accounts.avatarsByNames(names) });
    }

    // Аватарка из готового набора: её видят другие в карточках запросов
    async function setAvatar(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.loginIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await accounts.setAvatar(u.id, b.avatar);
        if (!r.ok) return res.status(r.code === 'SERVER_ERROR' ? 503 : 400).json({ ok: false, code: r.code, message: r.message });
        res.json({ ok: true, avatar: r.avatar });
        // остальным — сразу: аватарка и имя и так публичны (/api/avatars), так что в событии ничего нового
        if (io && typeof io.emit === 'function') io.emit('avatar-changed', { name: u.name, avatar: r.avatar || '' });
    }

    // ---------- push-уведомления ----------
    function pushKey(req, res) {
        res.json({ ok: true, enabled: !!(push && push.enabled()), key: push && push.enabled() ? push.publicKey() : '' });
    }

    async function pushSubscribe(req, res) {
        if (!accounts || !pushStore || !push || !push.enabled()) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.pushSub.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const r = await pushStore.add(u.id, req.body && req.body.subscription);
        if (!r.ok) return res.status(r.code === 'STORE_UNAVAILABLE' ? 503 : 400).json({ ok: false, code: r.code });
        res.json({ ok: true });
    }

    async function pushUnsubscribe(req, res) {
        if (!accounts || !pushStore) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const ep = req.body && typeof req.body.endpoint === 'string' ? req.body.endpoint : '';
        await pushStore.removeEndpoint(ep, u.id);
        res.json({ ok: true });
    }

    // ---------- проверка хозяев ----------
    async function verifyRequest(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.verifyRequest.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const note = req.body && typeof req.body.note === 'string' ? req.body.note : '';
        const r = await accounts.requestVerification(u.id, note);
        if (!r.ok) return res.status(r.code === 'AUTH_REQUIRED' ? 401 : 503).json({ ok: false, code: r.code });
        res.json({ ok: true, already: !!r.already });
    }

    // ---------- проверка по фото: номер аккаунта на листке ----------
    // Человек пишет свой номер (5 цифр) на листке и фотографирует его на фоне жилья, машины или того, что предлагает.
    // Решение принимает модератор: в Telegram или в панели. После решения фото удаляется.
    const VKINDS = ['housing', 'trips', 'services'];
    const VKIND_OK = { housing: 'Вы проверенный хозяин', trips: 'Вы проверенный водитель', services: 'Ваши развлечения проверены' };
    const VKIND_BG = { housing: 'жилья, которое сдаёте', trips: 'вашего автомобиля', services: 'того, что вы предлагаете' };
    async function verifyStatus(req, res) {
        if (!accounts || !verify) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const code = await accounts.ensureCode(u.id);
        if (!code) return res.status(503).json({ ok: false, code: 'STORE_UNAVAILABLE', message: 'Попробуйте позже' });
        res.json({ ok: true, code, verifs: u.verifs, requests: verify.status(u.id) });
    }
    async function verifySubmit(req, res) {
        if (!accounts || !verify) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.verifyRequest.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!VKINDS.includes(b.kind)) return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'Выберите, что проверяем: жильё, поездки или развлечения' });
        if (accounts.verifiedOf(u.id, b.kind)) return res.json({ ok: true, already: true, requests: verify.status(u.id) });
        const code = await accounts.ensureCode(u.id);
        if (!code) return res.status(503).json({ ok: false, code: 'STORE_UNAVAILABLE', message: 'Попробуйте позже' });
        const r = await verify.submit(u.id, b.kind, b.photo);
        if (!r.ok) return res.status(r.code === 'STORE_UNAVAILABLE' || r.code === 'STORE_FULL' ? 503 : 400).json(r);
        res.json({ ok: true, requests: verify.status(u.id) });
        if (telegram && telegram.enabled()) {
            try {
                const sent = await telegram.notifyVerify({ userId: u.id, name: u.name, code, kind: b.kind, photo: b.photo });
                const mid = sent && sent.ok && sent.result && sent.result.message_id;
                if (Number.isInteger(mid)) await verify.attachMessage(u.id, b.kind, mid);
            } catch (e) { logger.warn?.(`verify telegram: ${e && e.message}`); }
        }
    }
    // Общее решение по заявке (из панели и из Telegram): статус, удаление фото, уведомление человеку
    async function verifyDecide(userId, kind, approved) {
        const who = accounts.byId(userId);
        if (!who) return { ok: false, code: 'NO_USER' };
        if (approved && !(await accounts.setVerified(who.key, true, kind))) return { ok: false, code: 'STORE_UNAVAILABLE' };
        let tg = 0;
        if (verify) { const r = await verify.resolve(userId, kind, approved); if (r.ok && r.tg) tg = r.tg; }
        if (tg && telegram && telegram.enabled()) telegram.removeMessage(tg).catch(() => {});
        if (notifier) notifier.notify([userId], approved
            ? { kind: 'verify', title: VKIND_OK[kind], body: 'Рядом с вашими публикациями появится значок «Проверен»: вам будут больше доверять', open: 'verify', tag: 'verify-' + kind }
            : { kind: 'verify', title: 'Проверка не пройдена', body: 'На фото должен быть хорошо виден листок с номером вашего аккаунта на фоне ' + VKIND_BG[kind] + '. Пришлите новое фото', open: 'verify', tag: 'verify-no-' + kind });
        return { ok: true, name: who.name };
    }
    async function tgVerify(cq, act, kind, userId) {
        if (!verify || !accounts || !verify.photo(userId, kind)) { await telegram.answer(cq.id, 'Уже разобрано'); await telegram.finish(cq.message, '— уже разобрано'); return; }
        const approved = act === 'vok';
        const r = await verifyDecide(userId, kind, approved);
        if (!r.ok) { await telegram.answer(cq.id, 'Не удалось'); return; }
        if (admin && admin.audit) await admin.audit('tg_' + act, { kind, target: trunc(r.name, 40) });
        const note = (approved ? '✅ Подтверждён: ' : '❌ Отклонён: ') + r.name + ' (' + ({ housing: 'жильё', trips: 'поездки', services: 'развлечения' })[kind] + ')';
        await telegram.answer(cq.id, approved ? 'Подтверждён' : 'Отклонён');
        await telegram.say(note.replace(/[&<>]/g, ''));
    }
    async function adminVerifyPhoto(req, res) {
        if (!accounts || !verify) return res.status(404).json({ error: 'Not found' });
        const id = String((req.query && req.query.id) || ''), kind = String((req.query && req.query.kind) || '');
        if (!(await requireAdmin(req, res, 'verify_photo', { target: trunc(id, 40) }))) return;
        const photo = VKINDS.includes(kind) ? verify.photo(id, kind) : '';
        if (!photo) return res.status(404).json({ ok: false, code: 'NO_REQUEST' });
        res.json({ ok: true, photo });
    }

    async function adminVerify(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await requireAdmin(req, res, 'verify', { target: String(b.name || '').slice(0, 40) }))) return;
        if (typeof b.name !== 'string' || typeof b.verified !== 'boolean') {
            return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'Нужны name и verified (true/false)' });
        }
        const kind = b.kind === undefined ? 'housing' : b.kind;
        if (kind !== 'housing' && kind !== 'trips' && kind !== 'services') return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'kind: housing, trips или services' });
        const ok = await accounts.setVerified(nameKey(b.name), b.verified, kind);
        if (!ok) return res.status(404).json({ ok: false, code: 'NO_USER' });
        await admin.audit('verify', { target: b.name.slice(0, 40), verified: b.verified, kind, ip: ipOf(req) });
        const who = accounts.findByKey(nameKey(b.name));
        if (verify && who && b.verified) {          // заявка с фото закрыта: фото удаляется с сервера и из чата модератора
            const vr = await verify.resolve(who.id, kind, true);
            if (vr.ok && vr.tg && telegram && telegram.enabled()) telegram.removeMessage(vr.tg).catch(() => {});
        }
        const KIND_TITLE = { housing: 'Вы проверенный хозяин', trips: 'Вы проверенный водитель', services: 'Ваши развлечения проверены' };
        if (notifier && who && b.verified) notifier.notify([who.id], { kind: 'verify', title: KIND_TITLE[kind], body: 'Рядом с вашими публикациями появится значок «Проверен»: вам будут больше доверять', open: 'verify', tag: 'verify-' + kind });
        res.json({ ok: true });
    }

    async function adminVerifyRequests(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'verify_requests', {}))) return;
        const photos = verify ? verify.list().map(x => { const w = accounts.byId(x.userId); return w ? { id: x.userId, name: w.name, code: accounts.codeOf(x.userId), kind: x.kind, time: x.time } : null; }).filter(Boolean) : [];
        res.json({ ok: true, requests: accounts.listVerifyRequests(), photos });
    }

    // ---------- модерация (панель /admin) ----------
    const trunc = (v, n) => String(v == null ? '' : v).slice(0, n);

    async function adminOverview(req, res) {
        if (!(await requireAdmin(req, res, 'overview', {}))) return;
        res.json({ ok: true, rooms: store.stats().rooms, users: accounts ? accounts.stats() : null,
                   listings: listings ? listings.listAll().length : 0 });
    }

    async function adminMessages(req, res) {
        if (!(await requireAdmin(req, res, 'view_messages', { room: trunc(req.params.room, 20) }))) return;
        if (!isValidRoom(req.params.room, cfg.rooms)) return res.status(404).json({ error: 'Комната не найдена' });
        const limit = Math.min(Math.max(parseInt(req.query && req.query.limit, 10) || 100, 1), 200);
        const h = store.getHistory(req.params.room, { limit, before: (req.query && req.query.before) || null });
        res.json({ ok: true, ...h });
    }

    async function adminDeleteMessage(req, res) {
        const { room, id } = req.params;
        if (!(await requireAdmin(req, res, 'delete_message', { room: trunc(room, 20), id: trunc(id, 80) }))) return;
        if (!isValidRoom(room, cfg.rooms)) return res.status(404).json({ error: 'Комната не найдена' });
        try {
            const m = store.findMessage(room, id);
            const author = m ? trunc(m.user, 40) : '';
            const ok = await store.removeMessage(room, id);
            if (!ok) return res.status(404).json({ ok: false, code: 'MESSAGE_NOT_FOUND' });
            await admin.audit('delete_message', { room, id: trunc(id, 80), author, ip: ipOf(req) });
            io.to(room).emit('message-deleted', { room, id });
            res.json({ ok: true });
        } catch (e) {
            logger.error?.(`adminDeleteMessage: ${e.code || e.message}`);
            res.status(503).json({ ok: false, code: 'STORE_UNAVAILABLE' });
        }
    }

    async function adminPurgeUser(req, res) {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await requireAdmin(req, res, 'purge_user', { target: trunc(b.name, 40) }))) return;
        if (typeof b.name !== 'string' || !b.name.trim()) return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'Нужно имя' });
        try {
            const removed = await store.removeByUser(b.name);
            for (const r of removed.slice(0, 2000)) io.to(r.room).emit('message-deleted', r);
            await admin.audit('purge_user', { target: trunc(b.name, 40), removed: removed.length, ip: ipOf(req) });
            res.json({ ok: true, removed: removed.length });
        } catch (e) {
            logger.error?.(`adminPurgeUser: ${e.code || e.message}`);
            res.status(503).json({ ok: false, code: 'STORE_UNAVAILABLE' });
        }
    }

    async function adminUsers(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_users', {}))) return;
        res.json({ ok: true, users: accounts.listUsers(req.query && req.query.q) });
    }

    async function adminBan(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await requireAdmin(req, res, 'ban', { target: trunc(b.name, 40) }))) return;
        if (typeof b.name !== 'string' || typeof b.banned !== 'boolean') return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'Нужны name и banned (true/false)' });
        const u = accounts.findByKey(nameKey(b.name));
        if (!u) return res.status(404).json({ ok: false, code: 'NO_USER' });
        if (!(await accounts.setBanned(nameKey(b.name), b.banned))) return res.status(503).json({ ok: false, code: 'STORE_UNAVAILABLE' });
        if (b.banned && io && typeof io.in === 'function') { try { io.in('user:' + u.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
        await admin.audit('ban', { target: trunc(b.name, 40), banned: b.banned, ip: ipOf(req) });
        res.json({ ok: true });
    }

    async function adminVerifyReject(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await requireAdmin(req, res, 'verify_reject', { target: trunc(b.name, 40) }))) return;
        if (typeof b.name !== 'string') return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD' });
        if (b.kind !== undefined) {                 // отказ по заявке с фото: фото удаляется, человек получает уведомление
            const who = accounts.findByKey(nameKey(b.name));
            if (!verify || !who || !['housing', 'trips', 'services'].includes(b.kind) || !verify.photo(who.id, b.kind)) return res.status(404).json({ ok: false, code: 'NO_REQUEST' });
            const r = await verifyDecide(who.id, b.kind, false);
            if (!r.ok) return res.status(503).json({ ok: false, code: r.code });
            await admin.audit('verify_reject', { target: trunc(b.name, 40), kind: b.kind, ip: ipOf(req) });
            return res.json({ ok: true });
        }
        if (!(await accounts.rejectVerification(nameKey(b.name)))) return res.status(404).json({ ok: false, code: 'NO_REQUEST' });
        await admin.audit('verify_reject', { target: trunc(b.name, 40), ip: ipOf(req) });
        res.json({ ok: true });
    }

    async function adminReports(req, res) {
        if (!dms) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_reports', {}))) return;
        res.json({ ok: true, reports: dms.reportsList({ status: req.query && req.query.status === 'all' ? 'all' : 'open' }) });
    }

    async function adminReportClose(req, res) {
        if (!dms) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'close_report', { id: trunc(req.params.id, 40) }))) return;
        const r = await dms.closeReport(req.params.id);
        if (!r.ok) return res.status(r.code === 'REPORT_NOT_FOUND' ? 404 : 503).json({ ok: false, code: r.code });
        await admin.audit('close_report', { id: trunc(req.params.id, 40), ip: ipOf(req) });
        res.json({ ok: true });
    }

    async function adminListings(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_listings', {}))) return;
        res.json({ ok: true, listings: listings.listAll() });
    }

    async function adminDeleteListing(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_listing', { id: trunc(req.params.id, 40) }))) return;
        const r = await listings.removeAny(req.params.id);
        if (!r.ok) return res.status(r.code === 'LISTING_NOT_FOUND' ? 404 : 503).json({ ok: false, code: r.code });
        if (reviews) await reviews.dropListing(req.params.id);
        if (notifier && r.ownerId) notifier.notify([r.ownerId], { kind: 'listing', title: 'Объявление удалено', body: 'Модератор удалил ваше объявление «' + trunc(r.title, 60) + '»', open: 'pubs:housing', tag: 'listing-removed' });
        await admin.audit('delete_listing', { id: trunc(req.params.id, 40), owner: trunc(r.ownerName, 40), ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('listing-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }

    async function adminRequests(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_requests', {}))) return;
        res.json({ ok: true, requests: requests.listAll() });
    }

    async function adminDeleteRequest(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_request', { id: trunc(req.params.id, 40) }))) return;
        const before = photosOf(req.params.id);
        const r = await requests.removeAny(req.params.id);
        if (!r.ok) return res.status(r.code === 'REQUEST_NOT_FOUND' ? 404 : 503).json({ ok: false, code: r.code });
        dropPhotos(before);
        if (notifier && r.ownerId) notifier.notify([r.ownerId], { kind: 'request', title: 'Запрос удалён', body: 'Модератор удалил ваш запрос' + (r.title ? ' «' + trunc(r.title, 60) + '»' : ''), open: pubsOpen(r.section, r.kind), tag: 'request-removed' });
        await admin.audit('delete_request', { id: trunc(req.params.id, 40), owner: trunc(r.ownerName, 40), title: trunc(r.title, 60), ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('request-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }

    // Вход «глазами пользователя» (режим поддержки): короткая сессия без доступа к личной переписке
    async function adminImpersonate(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'impersonate', {}))) return;
        const b = req.body || {};
        if (typeof b.name !== 'string' || !b.name.trim()) return res.status(400).json({ ok: false, code: 'BAD_REQUEST' });
        const u = accounts.findByKey(nameKey(b.name));
        if (!u) return res.status(404).json({ ok: false, code: 'NO_USER' });
        const s = await accounts.startSupport(u.key);
        if (!s) return res.status(503).json({ ok: false, code: 'SERVER_ERROR' });
        await admin.audit('impersonate', { target: trunc(u.name, 40), ip: ipOf(req) });
        res.json({ ok: true, token: s.token, user: { id: s.user.id, name: s.user.name, verified: !!s.user.verified, code: accounts.codeOf(s.user.id) }, expires: s.expires });
    }


    // ---------- удаление аккаунта: пароль + каскад по всем хранилищам ----------
    // Порядок важен: сначала всё содержимое, аккаунт — последним. Если что-то упало, аккаунт остаётся и удаление можно повторить.
    async function accountDelete(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.accountDelete.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await accounts.checkPassword(u.id, b.password))) return res.status(401).json({ ok: false, code: 'BAD_CREDENTIALS', message: 'Пароль не подходит' });
        const done = {};
        try {
            if (store) { const removed = await store.removeByUser(u.name); done.messages = removed.length; if (io) for (const r of removed.slice(0, 2000)) io.to(r.room).emit('message-deleted', r); }
            const steps = [
                ['listings', () => listings && listings.eraseUser(u.id)],
                ['requests', () => requests && requests.eraseUser(u.id)],
                ['services', () => services && services.eraseUser(u.id)],
                ['reviews', () => reviews && reviews.eraseUser(u.id)],
                ['favorites', () => favorites && favorites.eraseUser(u.id)],
                ['searches', () => searches && searches.eraseUser(u.id)],
                ['inbox', () => inbox && inbox.eraseUser(u.id)],
                ['push', () => pushStore && pushStore.eraseUser(u.id)],
                ['invites', () => invites && invites.eraseUser(u.id)],
                ['friends', () => friends && friends.eraseUser(u.id)],
                                ['media', () => media && media.eraseUser(u.id)],
                ['dms', () => dms && dms.eraseUser(u)],
                ['groups', () => groups && groups.eraseUser(u.id)],
                ['reactions', () => adReacts && adReacts.eraseUser(u.id)],
                ['reports', () => reports && reports.eraseUser(u.id)],
                ['verify', () => verify && verify.eraseUser(u.id)]
            ];
            for (const [name, fn] of steps) { const r = fn(); if (r) done[name] = await r; }
            const r = await accounts.removeUser(u.id);
            if (!r.ok) throw new Error(r.code || 'ACCOUNT_STORE');
        } catch (e) {
            logger.error?.(`accountDelete ${u.id}: ${(e && (e.code || e.message)) || e}`);
            return res.status(503).json({ ok: false, code: 'ERASE_FAILED', message: 'Не удалось удалить все данные. Попробуйте ещё раз: аккаунт пока не удалён' });
        }
        if (io && typeof io.in === 'function') { try { io.in('user:' + u.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
        logger.info?.(`Аккаунт удалён пользователем: ${u.id}`);
        res.json({ ok: true });
    }

    // ---------- смена пароля ----------
    async function passwordChange(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const token = bearer(req);
        const u = accounts.authenticate(token);
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.passwordChange.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await accounts.changePassword(u.id, b.oldPassword, b.newPassword, token);
        if (!r.ok) {
            if (r.code === 'BAD_CREDENTIALS') return res.status(401).json({ ok: false, code: r.code, message: 'Текущий пароль не подходит' });
            return res.status(r.code === 'BAD_PASSWORD' || r.code === 'SAME_PASSWORD' ? 400 : 503).json(r);
        }
        if (io && typeof io.in === 'function') { try { io.in('user:' + u.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
        logger.info?.(`Пароль изменён: ${u.id}`);
        mailNotice(accounts.emailOf(u.id), 'Пароль изменён', 'Пароль вашего аккаунта в YuGi YuGi был изменён. Все остальные устройства вышли из аккаунта.\n\nЕсли это были не вы, сразу восстановите доступ через «Забыли пароль?» на экране входа.');
        res.json({ ok: true });
    }

    // ---------- восстановление доступа: код восстановления, почта, «забыли пароль» ----------
    const mail = mailer || { enabled: false, send: async () => { throw new Error('MAIL_DISABLED'); } };
    const mailBudget = () => limiters.mailGlobal.hit('all').ok;
    // письма-уведомления: без ожидания и без ошибок наружу
    function mailNotice(to, subject, text) {
        if (!to || !mail.enabled || !mailBudget()) return;
        mail.send({ to, subject: subject + ' — YuGi YuGi', text: text + '\n\nYuGi YuGi · yugiyugi.ru' }).catch(() => {});
    }
    function authUser(req, res) {
        if (!accounts) { res.status(404).json({ error: 'Not found' }); return null; }
        const u = accounts.authenticate(bearer(req));
        if (!u) { res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' }); return null; }
        return u;
    }
    const recFail = (res, r) => res.status({ BAD_CREDENTIALS: 401, EMAIL_TAKEN: 409, MAIL_WAIT: 429, RESET_LOCKED: 429, SERVER_ERROR: 503 }[r.code] || 400)
        .json({ ok: false, code: r.code, message: r.code === 'BAD_CREDENTIALS' ? 'Пароль не подходит' : r.message });
    const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

    function authOptions(req, res) { res.json({ ok: true, mail: mail.enabled }); }

    function recoveryInfo(req, res) {
        const u = authUser(req, res); if (!u) return;
        res.json({ ...accounts.recoveryStatus(u.id), mail: mail.enabled });
    }

    async function recoveryCodeNew(req, res) {
        const u = authUser(req, res); if (!u) return;
        const rl = limiters.passwordChange.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const r = await accounts.newRecoveryCode(u.id, bodyOf(req).password);
        if (!r.ok) return recFail(res, r);
        logger.info?.(`Новый код восстановления: ${u.id}`);
        res.json({ ok: true, code: r.code });
    }

    async function emailStart(req, res) {
        const u = authUser(req, res); if (!u) return;
        if (!mail.enabled) return res.status(503).json(fail('MAIL_DISABLED'));
        const rl = limiters.emailAdd.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = bodyOf(req);
        const r = await accounts.emailStart(u.id, b.password, b.email);
        if (!r.ok) return recFail(res, r);
        if (r.already) return res.json({ ok: true, already: true });
        if (!mailBudget()) { accounts.emailCancel(u.id); return res.status(503).json(fail('MAIL_LIMIT')); }
        try {
            await mail.send({ to: r.email, subject: 'Код подтверждения почты — YuGi YuGi', text: `Ваш код: ${r.code}\n\nВведите его в приложении, чтобы привязать эту почту к аккаунту. Код действует 15 минут.\n\nЕсли вы не запрашивали привязку, просто проигнорируйте письмо.\n\nYuGi YuGi · yugiyugi.ru` });
        } catch (e) { accounts.emailCancel(u.id); return res.status(502).json(fail('MAIL_FAILED')); }
        res.json({ ok: true });
    }

    async function emailConfirm(req, res) {
        const u = authUser(req, res); if (!u) return;
        const rl = limiters.emailAdd.hit(u.id + ':c');
        if (!rl.ok) return limited(res, rl);
        const r = await accounts.emailConfirm(u.id, bodyOf(req).code);
        if (!r.ok) return recFail(res, r);
        res.json({ ok: true, email: r.email });
    }

    async function emailRemove(req, res) {
        const u = authUser(req, res); if (!u) return;
        const rl = limiters.passwordChange.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const r = await accounts.emailRemove(u.id, bodyOf(req).password);
        if (!r.ok) return recFail(res, r);
        res.json({ ok: true });
    }

    // «Забыли пароль», шаг 1: ответ всегда одинаковый, есть у аккаунта почта или нет
    async function resetStart(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        if (!mail.enabled) return res.status(503).json(fail('MAIL_DISABLED'));
        const rl = limiters.resetIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = bodyOf(req);
        if (typeof b.name === 'string') { const rn = limiters.resetName.hit(nameKey(b.name).slice(0, 40)); if (!rn.ok) return limited(res, rn); }
        const r = accounts.resetStart(b.name);
        if (r.code && mailBudget()) {
            mail.send({ to: r.email, subject: 'Восстановление пароля — YuGi YuGi', text: `Код для сброса пароля: ${r.code}\n\nВведите его в приложении вместе с новым паролем. Код действует 15 минут.\n\nЕсли вы не запрашивали сброс, ничего не делайте: пароль останется прежним.\n\nYuGi YuGi · yugiyugi.ru` }).catch(() => {});
        }
        res.json({ ok: true });
    }

    // Шаг 2: новый пароль по коду из письма или по коду восстановления; сразу входим
    async function resetConfirm(req, res) {
        if (!accounts) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.resetIp.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const b = bodyOf(req);
        if (b.method !== 'email' && b.method !== 'recovery') return res.status(400).json(fail('RESET_FAILED'));
        if (typeof b.name === 'string') { const rn = limiters.resetName.hit(nameKey(b.name).slice(0, 40)); if (!rn.ok) return limited(res, rn); }
        const r = await accounts.resetConfirm(b.name, b.method, b.code, b.password);
        if (!r.ok) return recFail(res, r);
        if (io && typeof io.in === 'function') { try { io.in('user:' + r.user.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
        logger.info?.(`Пароль сброшен по ${b.method}: ${r.user.id}`);
        mailNotice(r.email, 'Пароль изменён', 'Пароль вашего аккаунта в YuGi YuGi был сброшен по коду восстановления, все устройства вышли из аккаунта.\n\nЕсли это были не вы, срочно напишите в поддержку.');
        res.json({ ok: true, token: r.token, user: r.user, ...(r.recoveryCode ? { recoveryCode: r.recoveryCode } : {}) });
    }

    // ---------- жалобы на контент и блокировка пользователей ----------
    function reportTarget(kind, id, room) {
        const ownerOf = (ownerId, ownerName, title) => ({ ownerId: ownerId || '', ownerName: ownerName || '', title: title || '' });
        if (kind === 'listing') { const l = listings && listings.rawById(id); return l ? ownerOf(l.ownerId, l.ownerName, l.ad && l.ad.title) : null; }
        if (kind === 'request') { const r = requests && requests.data.requests[id]; return r ? ownerOf(r.ownerId, r.ownerName, r.title || r.text) : null; }
        if (kind === 'service') { const s = services && services.data.items[id]; return s ? ownerOf(s.ownerId, s.ownerName, s.title) : null; }
        if (kind === 'review') { const r = reviews && reviews.get(id); return r ? ownerOf(r.authorId, r.authorName, r.text) : null; }
        if (kind === 'user') { const x = accounts && accounts.byId(id); return x ? ownerOf(x.id, x.name, x.name) : null; }
        if (kind === 'message') {
            const list = store && typeof room === 'string' && Array.isArray(store.data[room]) ? store.data[room] : [];
            const m = list.find(x => x && x.id === id);
            if (!m) return null;
            const o = accounts && accounts.findByKey(nameKey(m.user || ''));
            return ownerOf(o ? o.id : '', m.user, String(m.text || '').slice(0, 160));
        }
        return null;
    }

    async function reportCreate(req, res) {
        if (!accounts || !reports) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Войдите в аккаунт, чтобы пожаловаться' });
        const rl = limiters.reportWrite.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const target = reportTarget(b.kind, typeof b.targetId === 'string' ? b.targetId : '', b.room);
        if (!target) return res.status(404).json({ ok: false, code: 'TARGET_NOT_FOUND', message: 'Материал уже удалён или не найден' });
        const created = accounts.data && accounts.data.users && accounts.data.users[u.id] && accounts.data.users[u.id].createdAt;
        const trusted = !created || ((typeof accounts.now === 'function' ? accounts.now() : Date.now()) - created) >= 24 * 3600 * 1000;
        const r = await reports.create(u, b, target, { trusted });
        if (!r.ok) return res.status(r.code === 'STORE_UNAVAILABLE' ? 503 : (r.code === 'REPORT_DUPLICATE' ? 409 : 400)).json(r);
        res.status(201).json({ ok: true, id: r.id });
        // модератору в Telegram: сообщение с кнопками «Удалить / Бан автора / Оставить»
        if (telegram && telegram.enabled()) {
            const rep = reports.data.items.find(x => x.id === r.id);
            if (rep) {
                const rq = rep.kind === 'request' && requests ? requests.data.requests[rep.targetId] : null;
                telegram.notifyReport(rep, reports.count(rep.kind, rep.targetId), { section: rq && rq.section }).catch(() => {});
            }
        }
    }

    // Решение по карточке на проверке: одобрить (автор становится доверенным), удалить, удалить и забанить
    async function tgHold(cq, act, kind, id) {
        const held = reports.isHeld(kind, id);
        if (!held) { await telegram.answer(cq.id, 'Уже разобрано'); await telegram.finish(cq.message, '— уже разобрано'); return; }
        const holdInfo = reports.data.holds[kind + ':' + id];
        const ownerId = holdInfo && holdInfo.ownerId;
        let note = '';
        if (act === 'hok') {
            const r = await reports.release(kind, id);
            if (!r.ok) { await telegram.answer(cq.id, 'Не удалось'); return; }
            if (notifier && ownerId) {
                const rq = kind === 'request' && requests ? requests.data.requests[id] : null;
                const where = kind === 'listing' ? 'listing:' + id : kind === 'service' ? 'service:' + id : pubsOpen(rq && rq.section, rq && rq.kind);
                notifier.notify([ownerId], { kind: 'listing', title: 'Ваша карточка одобрена', body: 'Пройдите верификацию в профиле, и ваши карточки будут публиковаться сразу.', open: where, tag: 'hold-ok-' + id });
            }
            if (kind === 'listing') io.emit('listing-changed', { id });
            if (kind === 'request') io.emit('request-changed', { id });
            note = '✅ Одобрено';
        } else {
            let r = { ok: false };
            const rqBefore = kind === 'request' && requests ? requests.data.requests[id] : null;
            if (kind === 'listing' && listings) { r = await listings.removeAny(id); if (r.ok) { if (reviews) await reviews.dropListing(id); io.emit('listing-changed', { id, removed: true }); } }
            else if (kind === 'service' && services) r = await services.remove(null, id, { admin: true });
            else if (kind === 'request' && requests) { const before = photosOf(id); r = await requests.removeAny(id); if (r.ok) { dropPhotos(before); io.emit('request-changed', { id, removed: true }); } }
            if (!r.ok && r.code !== 'LISTING_NOT_FOUND' && r.code !== 'SERVICE_NOT_FOUND' && r.code !== 'REQUEST_NOT_FOUND') { await telegram.answer(cq.id, 'Не удалось удалить'); return; }
            await reports.drop(kind, id);
            if (notifier && ownerId) {
                const where = kind === 'listing' ? 'pubs:housing:ads' : kind === 'service' ? 'pubs:services' : pubsOpen(rqBefore && rqBefore.section, rqBefore && rqBefore.kind);
                notifier.notify([ownerId], { kind: 'listing', title: 'Публикация не прошла проверку', body: 'Она не подходит для этого раздела. Правила: только жильё, работа, поездки и развлечения курорта.', open: where, tag: 'hold-no-' + id });
            }
            note = '🗑 Удалено';
            if (act === 'hban') {
                const u = ownerId && accounts ? accounts.byId(ownerId) : null;
                if (u && await accounts.setBanned(nameKey(u.name), true)) {
                    if (io && typeof io.in === 'function') { try { io.in('user:' + u.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
                    note += ' · ⛔ автор заблокирован: ' + u.name;
                }
            }
        }
        if (admin && admin.audit) await admin.audit('tg_' + act, { kind, target: trunc(id, 40) });
        await telegram.answer(cq.id, note);
        await telegram.finish(cq.message, note);
    }

    // Нажатия кнопок из Telegram (вебхук). Секрет в адресе + проверка, что нажал сам модератор.
    async function tgHook(req, res) {
        if (!telegram || !telegram.enabled() || !reports || !telegram.checkSecret(req.params.secret)) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true });
        try {
            const cq = req.body && req.body.callback_query;
            if (!cq || typeof cq.data !== 'string') return;
            if (String(cq.from && cq.from.id) !== telegram.chatId()) { await telegram.answer(cq.id, 'Нет доступа'); return; }
            const parts = cq.data.split(':');
            if (parts[0] === 'vok' || parts[0] === 'vno') { await tgVerify(cq, parts[0], parts[1] === 't' ? 'trips' : parts[1] === 's' ? 'services' : 'housing', String(parts[2] || '')); return; }
            if (parts[0] === 'hok' || parts[0] === 'hno' || parts[0] === 'hban') { await tgHold(cq, parts[0], parts[1] === 's' ? 'service' : parts[1] === 'r' ? 'request' : 'listing', parts[2]); return; }
            const [act, id] = parts;
            const rep = reports.data.items.find(x => x.id === id);
            if (!rep) { await telegram.answer(cq.id, 'Жалоба уже разобрана'); await telegram.finish(cq.message, '— уже разобрана'); return; }
            const closeAll = async (note) => {
                for (const x of reports.data.items.filter(y => y.status === 'open' && y.kind === rep.kind && y.targetId === rep.targetId)) await reports.close(x.id, note);
            };
            let note = '';
            if (act === 'keep') { await reports.close(rep.id, 'оставлено (Telegram)'); note = '✅ Оставлено'; }
            else if (act === 'del') {
                let r = { ok: false }, rq0 = null;
                if (rep.kind === 'listing' && listings) { r = await listings.removeAny(rep.targetId); if (r.ok) { if (reviews) await reviews.dropListing(rep.targetId); io.emit('listing-changed', { id: rep.targetId, removed: true }); } }
                else if (rep.kind === 'request' && requests) { rq0 = requests.data.requests[rep.targetId]; const before = photosOf(rep.targetId); r = await requests.removeAny(rep.targetId); if (r.ok) { dropPhotos(before); io.emit('request-changed', { id: rep.targetId }); } }
                else if (rep.kind === 'service' && services) r = await services.remove(null, rep.targetId, { admin: true });
                if (notifier && rep.ownerId) notifier.notify([rep.ownerId], { kind: 'listing', title: 'Публикация удалена', body: 'Модератор удалил вашу публикацию «' + String(rep.title || '').slice(0, 60) + '» по жалобам', open: rep.kind === 'listing' ? 'pubs:housing:ads' : rep.kind === 'service' ? 'pubs:services' : pubsOpen(rq0 && rq0.section, rq0 && rq0.kind), tag: 'tg-del-' + rep.targetId });
                await closeAll('удалено (Telegram)'); note = '🗑 Удалено';
            } else if (act === 'ban') {
                const u = rep.ownerId && accounts ? accounts.byId(rep.ownerId) : null;
                if (!u) { await telegram.answer(cq.id, 'Автор не найден'); return; }
                if (!(await accounts.setBanned(nameKey(u.name), true))) { await telegram.answer(cq.id, 'Не удалось'); return; }
                if (io && typeof io.in === 'function') { try { io.in('user:' + u.id).disconnectSockets(true); } catch (e) { /* не критично */ } }
                await closeAll('автор заблокирован (Telegram)'); note = '⛔ Автор заблокирован: ' + u.name;
            } else { await telegram.answer(cq.id, 'Неизвестное действие'); return; }
            if (admin && admin.audit) await admin.audit('tg_' + act, { report: id, kind: rep.kind, target: trunc(rep.targetId, 40) });
            await telegram.answer(cq.id, note);
            await telegram.finish(cq.message, note);
        } catch (e) { logger.warn?.(`tgHook: ${e && e.message}`); }
    }

    async function blocksList(req, res) {
        if (!accounts || !dms) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const users = dms.blockedIds(u.id).map(id => { const x = accounts.byId(id); return x ? { id: x.id, name: x.name } : null; }).filter(Boolean);
        res.json({ ok: true, users });
    }

    async function blockSet(req, res) {
        if (!accounts || !dms) return res.status(404).json({ error: 'Not found' });
        const u = accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        const rl = limiters.blockWrite.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await dms.blockUser(u, b.userId, b.on !== false);
        if (!r.ok) return res.status(r.code === 'STORE_UNAVAILABLE' ? 503 : (r.code === 'NO_USER' ? 404 : 400)).json(r);
        res.json({ ok: true, users: r.blocked.map(id => { const x = accounts.byId(id); return x ? { id: x.id, name: x.name } : null; }).filter(Boolean) });
    }

    async function adminContentReports(req, res) {
        if (!reports) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_content_reports', {}))) return;
        const list = reports.list({ status: req.query && req.query.status === 'all' ? 'all' : 'open' }).map(r => ({ ...r, openCount: reports.openCount(r.kind, r.targetId), hidden: reports.isHidden(r.kind, r.targetId) }));
        res.json({ ok: true, reports: list });
    }

    async function adminContentReportClose(req, res) {
        if (!reports) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'close_content_report', { id: trunc(req.params.id, 40) }))) return;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await reports.close(req.params.id, b.note);
        if (!r.ok) return res.status(r.code === 'REPORT_NOT_FOUND' ? 404 : 503).json({ ok: false, code: r.code });
        await admin.audit('close_content_report', { id: trunc(req.params.id, 40), ip: ipOf(req) });
        res.json({ ok: true });
    }

    // В режиме поддержки закрыто всё личное: переписка, уведомления, push, медиа, данные аккаунта.
    // Разрешено смотреть и править объявления, услуги и запросы.
    const SUPPORT_OK = /^\/(auth\/(me|logout)|profile|my\/stats|weather|favorites|searches|listings|services|requests|reviews)(\/|$)/;
    const SUPPORT_DENY = /^\/requests\/(matching|[^/]+\/(offers|matches))(\/|$)/;
    async function supportGuard(req, res, next) {
        const t = bearer(req);
        if (t && accounts && accounts.isSupport(t) && !(SUPPORT_OK.test(req.path) && !SUPPORT_DENY.test(req.path))) {
            return res.status(403).json({ ok: false, code: 'SUPPORT_MODE' });
        }
        next();
    }

    async function adminAudit(req, res) {
        if (!(await requireAdmin(req, res, 'view_audit', {}))) return;
        res.json({ ok: true, entries: await admin.readAudit(parseInt(req.query && req.query.limit, 10) || 100) });
    }

    // ---------- страница панели ----------
    const PANEL = require('./adminPage');
    function panel(kind) {
        return (req, res) => {
            if (!admin.isEnabled()) return res.status(404).json({ error: 'Not found' });
            res.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
            res.set('X-Frame-Options', 'DENY');
            res.set('Content-Type', PANEL[kind].type);
            res.send(PANEL[kind].body);
        };
    }

    // ---------- лимиты публикаций, дубли и приглашения друзей ----------
    const SECTION_TITLE = { housing: 'Жильё', work: 'Работа', trips: 'Поездки', services: 'Развлечения' };
    const isVerified = (user, sec) => !!(accounts && accounts.verifiedOf && accounts.verifiedOf(user.id, sec));
    const sectionOf = (raw) => (['housing', 'work', 'trips', 'services'].includes(raw) ? raw : 'housing');
    function tooManyBlock(res, n) {
        return res.status(409).json({
            ok: false, code: 'TOO_MANY', cardsCount: n, maxCards: MAX_CARDS,
            message: `У вас ${n} объявлений. Удалите одно или объедините варианты`
        });
    }
    // Перед новой карточкой проверяем только «20 всего». Для правки, republish и прочего не вызывается.
    function publishCheck(res, user) {
        if (!limits) return true;
        const n = limits.countCards(user.id, { listings, requests, services });
        if (n >= MAX_CARDS) { tooManyBlock(res, n); return false; }
        return true;
    }
    // ---------- проверка фото (NSFW.js) ----------
    // Снимок из формы приходит как data:image/…;base64,…. Достаём байты и прогоняем через модель.
    const photoBuf = (v) => {
        if (typeof v !== 'string' || !v.startsWith('data:image/')) return null;
        const i = v.indexOf(',');
        if (i < 0) return null;
        try { return Buffer.from(v.slice(i + 1), 'base64'); } catch (e) { return null; }
    };
    // Итог по всем снимкам карточки: blocked / pending / ok. Без модели — pending (не публикуем сразу).
    async function photoVerdictOf(list) {
        if (!nsfw && !weapons) return { verdict: 'pending', score: 0, reason: 'no_ai' };
        const all = (Array.isArray(list) ? list : []).filter(v => typeof v === 'string' && v);
        // На больших карточках проверяем обложку и каждое третье фото: 6 снимков по ~2.5 с — долго для слабого VPS
        const pick = all.length > 2 ? [all[0], ...all.slice(3).filter((_, i) => i % 3 === 0)] : all;
        const out = [];
        for (const v of pick.slice(0, 8)) {
            const buf = photoBuf(v);
            if (!buf) continue;
            const hit = photos && photos.refFor ? photos.refFor(v) : null;
            const cached = hit && photos.verdictByName(hit.name);
            if (cached) { out.push({ verdict: cached.verdict, score: cached.score || 0, cached: true }); continue; }
            const nv = nsfw ? await nsfw.check(buf) : { verdict: 'ok', score: 0 };
            const wv = weapons ? await weapons.check(buf) : { verdict: 'ok', score: 0 };
            const r = (wv.verdict === 'blocked') ? { verdict: 'blocked', score: wv.score || 0, weapon: wv.cls || '' } : nv;
            if (hit) photos.setVerdict(hit.name, r);
            if (r.verdict === 'blocked' && r.weapon) return { verdict: 'blocked', score: r.score || 0, weapon: r.weapon };
            out.push(r);
        }
        return (nsfw ? nsfw : weapons).aggregate(out);
    }
    // Карточки с фото-файлами (поездки: номера файлов /api/media): итог берём из отметок media
    function mediaVerdictOf(ids) {
        if (!nsfw) return { verdict: 'pending', score: 0, reason: 'no_ai' };
        const list = (Array.isArray(ids) ? ids : []).map(id => (media && media.verdictOf ? media.verdictOf(id) : null)).filter(Boolean);
        return nsfw.aggregate(list);
    }
    // Фото забраковано: не публикуем, автору — понятный ответ, модератору — запись в журнал
    function photoRejected(res, v) {
        if (v && v.weapon) return res.status(400).json({ ok: false, code: 'PHOTO_REJECTED', score: v.score || 0, message: 'Фото отклонено: на снимке оружие. Загрузите другие фото' });
        return res.status(400).json({ ok: false, code: 'PHOTO_REJECTED', score: v && v.score || 0, message: 'Фото отклонено: обнажёнка или насилие. Загрузите другие снимки' });
    }
    const moderationAll = () => !!(cfg && cfg.moderationAll === true);   // режим «все на модерацию» только при явном true

    // Похожие карточки одного автора (точный дубль, похожее, вариант рядом на карте)
    const dupeCards = (kind, user) => {
        try {
            if (kind === 'listing' && listings) {
                return listings.raws().filter(l => l.ownerId === user.id).map(l => ({ id: l.id, title: l.ad.title, location: l.ad.location, priceNum: l.ad.priceNum, price: l.ad.price, coords: l.ad.coords, createdAt: l.created }));
            }
            if (kind === 'request' && requests && requests.data && requests.data.requests) {
                return Object.values(requests.data.requests)
                    .filter(r => r.ownerId === user.id && (!requests._status || requests._status(r) === 'active'))
                    .map(r => ({
                        id: r.id,
                        // у запросов жилья заголовка нет: сравниваем категорию, город и район
                        title: (r.section || 'housing') === 'housing' ? [r.category, r.city, r.district].filter(Boolean).join(' ') : r.title,
                        location: r.city, priceNum: r.budget, coords: r.coords, createdAt: r.created
                    }));
            }
            if (kind === 'service' && services) {
                return Object.values(services.data.items).filter(s => s.ownerId === user.id && services.statusOf(s) === 'active')
                    .map(s => ({ id: s.id, title: s.title, location: s.city || s.place, priceNum: s.price, coords: s.coords, createdAt: s.created }));
            }
        } catch (e) { logger.warn?.(`dupes ${kind}: ${e && e.message}`); }
        return [];
    };
    // Ответ, если нашли дубль. null — можно создавать (для варианта вернём id родителя)
    function dupeBlock(res, d, body, card) {
        if (!d) return { variantOf: null };
        if (d.exact) {
            res.status(409).json({ ok: false, code: 'DUPLICATE_EXACT', existingId: d.exact.card.id, message: 'Такое объявление уже есть' });
            return null;
        }
        if (d.similar && !(body && body.force === true)) {
            res.status(409).json({ ok: false, code: 'DUPLICATE_SIMILAR', existingId: d.similar.card.id, existingTitle: d.similar.card.title, message: 'Похоже на ваше объявление' });
            return null;
        }
        return { variantOf: d.variant ? d.variant.card.id : null };
    }
    // Запомнить телефон в аккаунте: по нему человека можно найти и добавить в друзья
    async function rememberPhone(user, raw) {
        try { if (accounts && accounts.setPhone && raw) await accounts.setPhone(user.id, raw); }
        catch (e) { logger.warn?.(`phone: ${e && e.message}`); }
    }

    // ---------- друзья ----------
    // Список друзей, заявки, номер аккаунта (по нему добавляют) и код ссылки для приглашения
    async function friendsMe(req, res) {
        if (!friends) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const code = accounts.ensureCode ? await accounts.ensureCode(user.id) : '';
        const inviteCode = invites ? await invites.ensureCode(user.id) : '';
        const list = friends.list(user.id);
        const lim = limits ? limits.state(user.id, { listings, requests, services }) : {};
        const invited = invites ? invites.invitedCount(user.id) : 0;
        res.json({ ok: true, code, inviteCode, invited, ...list, ...lim });
    }

    // Добавить друга: по id аккаунта или по 5-значному номеру из профиля
    async function friendsRequest(req, res) {
        if (!friends) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.friendWrite ? limiters.friendWrite.hit(user.id) : { ok: true };
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        // Ищем человека по одному полю: ID (u_…), номер аккаунта (5 цифр), телефон или имя
        const raw = String(b.q != null && b.q !== '' ? b.q : (b.id || b.code || b.phone || b.name || '')).trim();
        let target = null;
        if (raw) {
            const digits = raw.replace(/\D+/g, '');
            if (/^u_[\w-]{4,40}$/.test(raw)) target = accounts.byId(raw);
            else if (/^\d{5}$/.test(raw)) target = accounts.byCode ? accounts.byCode(raw) : null;
            else if (digits.length >= 10) target = accounts.byPhone ? accounts.byPhone(raw) : null;
            if (!target && accounts.byName) target = accounts.byName(raw);
            if (!target && digits.length >= 10 && accounts.byPhone) target = accounts.byPhone(raw);
        }
        const toId = target ? target.id : '';
        if (!toId) return res.status(404).json(fail('USER_NOT_FOUND', { message: 'Не нашли. Проверьте телефон, номер аккаунта, ID или имя' }));
        const r = await friends.request(user.id, toId);
        if (!r.ok) return res.status(400).json(r);
        if (notifier) {
            if (r.status === 'pending' && !r.already) {
                notifier.notify([toId], { kind: 'friend', title: 'Заявка в друзья', body: user.name + ' хочет добавить вас в друзья', open: 'friends', tag: 'friend-' + r.requestId });
            } else if (r.status === 'accepted' && !r.already) {
                notifier.notify([toId], { kind: 'friend', title: 'Теперь вы друзья', body: user.name + ' принял(а) заявку — теперь вы друзья', open: 'friends', tag: 'fr-ok-' + r.requestId });
            }
        }
        res.json({ ok: true, status: r.status, requestId: r.requestId, peer: r.peer, list: friends.list(user.id) });
    }

    async function friendsAccept(req, res) {
        if (!friends) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const id = String(req.params.id || '');
        const r = await friends.accept(user.id, id);
        if (!r.ok) return res.status(r.code === 'REQUEST_NOT_FOUND' ? 404 : 400).json(r);
        if (notifier && r.peer) notifier.notify([r.peer.id], { kind: 'friend', title: 'Заявка принята', body: user.name + ' принял(а) вашу заявку — теперь вы друзья', open: 'friends', tag: 'fr-ok-' + id });
        res.json({ ok: true, peer: r.peer, list: friends.list(user.id) });
    }

    async function friendsDecline(req, res) {
        if (!friends) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const r = await friends.decline(user.id, String(req.params.id || ''));
        if (!r.ok) return res.status(r.code === 'REQUEST_NOT_FOUND' ? 404 : 400).json(r);
        res.json({ ok: true, list: friends.list(user.id) });
    }

    async function friendRemove(req, res) {
        if (!friends) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const r = await friends.remove(user.id, String(req.params.id || ''));
        if (!r.ok) return res.status(r.code === 'NOT_FRIENDS' ? 404 : 400).json(r);
        res.json({ ok: true, list: friends.list(user.id) });
    }

    // ---------- объявления ----------
    const listingFail = (res, r) => res.status(
        r.code === 'LISTING_NOT_FOUND' ? 404 : (r.code === 'NOT_OWNER' || r.code === 'NOT_VERIFIED') ? 403 : r.code === 'LISTING_ARCHIVED' ? 409 :
        (r.code === 'STORE_UNAVAILABLE' || r.code === 'LISTINGS_FULL') ? 503 : (r.code === 'DAILY_LIMIT' || r.code === 'BUMP_WAIT') ? 429 : 400
    ).json({ ok: false, code: r.code, message: r.message, ...(r.wait ? { wait: r.wait } : {}) });

    // ---------- запросы арендаторов ----------
    const requestFail = (res, r) => res.status(
        (r.code === 'REQUEST_NOT_FOUND' || r.code === 'LISTING_NOT_FOUND') ? 404 : r.code === 'NOT_OWNER' ? 403 : 
        r.code === 'BUMP_WAIT' ? 429 :
        r.code === 'STORE_UNAVAILABLE' ? 503 : (r.code === 'REQUEST_DUPLICATE' || r.code === 'REQUEST_CLOSED' || r.code === 'OFFER_DUPLICATE' || r.code === 'OFFER_MISMATCH') ? 409 : 400
    ).json({ ok: false, code: r.code, message: r.message, wait: r.wait });
    const needUser = (req, res) => {
        const user = accounts && accounts.authenticate(bearer(req));
        if (!user) res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' });
        return user || null;
    };
    // Кто смотрит: id вошедшего или null (гость)
    const viewerOf = (req) => { const t = bearer(req); const u = t && accounts ? accounts.authenticate(t) : null; return u ? u.id : null; };

    // Аватарка и «в сети» владельца для карточек: online — открыто приложение, seen — когда последний раз был
    function withOwner(list) {
        if (!accounts) return list;
        const seen = {};
        list.forEach((r) => {
            if (!r.ownerId) return;
            if (!seen[r.ownerId]) seen[r.ownerId] = { avatar: accounts.avatarOf(r.ownerId), online: !!(notifier && notifier.isOnline && notifier.isOnline(r.ownerId)), seen: accounts.lastSeenOf(r.ownerId) };
            const o = seen[r.ownerId];
            r.ownerAvatar = o.avatar; r.ownerOnline = o.online; r.ownerSeen = o.seen;
            if (r.section) r.ownerVerified = accounts.verifiedOf(r.ownerId, r.section);
        });
        return list;
    }

    // Автоскрытие по жалобам: скрытое видно только владельцу (и модератору в админке)
    function hideFor(kind, items, viewerId) {
        if (!reports || !items.length) return items;
        const hid = reports.hiddenIds(kind);
        if (!hid.size) return items;
        const me = viewerId === undefined ? null : viewerId;
        return items.filter(x => !hid.has(x.id) || (me && x.ownerId === me));
    }
    function hiddenFrom(kind, item, viewerId) {
        return !!(reports && item && reports.isHidden(kind, item.id) && !(viewerId && item.ownerId === viewerId));
    }

    function requestsList(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const user = accounts && accounts.authenticate(bearer(req));
        const q = req.query || {};
        const mine = q.mine === '1';
        if (mine && !user) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' });
        const status = ['active', 'found', 'closed', 'expired', 'all'].includes(q.status) ? q.status : 'active';
        const out = requests.list({ viewerId: user ? user.id : null, status, category: typeof q.category === 'string' ? q.category : '', section: ['housing', 'work', 'trips', 'services'].includes(q.section) ? q.section : '', kind: ['seek', 'offer'].includes(q.kind) ? q.kind : '', city: typeof q.city === 'string' ? q.city.slice(0, 60) : '', mine });
        // у своих активных запросов показываем, сколько вариантов найдено и сколько предложений пришло
        if (user && listings) out.forEach(r => { if (r.mine && r.status === 'active') { r.matchCount = requests.countMatches(requests.data.requests[r.id], listings); r.similarCount = requests.countSimilar(requests.data.requests[r.id], listings); r.offerCount = requests.offerCount(r.id); } });
        const shown = mine ? out : hideFor('request', out, user ? user.id : null);
        withOwner(shown);
        res.json({ ok: true, requests: shown });
    }

    // Фото автомобиля: только свои загруженные снимки (id из /api/media), до 3 штук.
    // Файла уже нет (карточку публикуют заново спустя месяц) — просто пропускаем; чужой или не фото — отказ.
    function carPhotosOk(user, body) {
        const p = body && typeof body === 'object' ? body.photos : undefined;
        if (p === undefined) return true;
        if (!Array.isArray(p) || p.length > 3) return false;
        if (!p.length) return true;
        if (!media) return false;
        const keep = [];
        for (const id of p) {
            const it = media.info(id);
            if (!it) { if (typeof id === 'string' && /^vm_[0-9a-f]{32}$/.test(id)) continue; return false; }
            if (it.owner !== user.id || it.kind !== 'photo') return false;
            keep.push(id);
        }
        body.photos = keep;
        return true;
    }
    // Фото удаляются с диска, только если они больше не нужны ни одной карточке: «Публиковать снова» создаёт
    // новую карточку с теми же фото, и удаление старой не должно оставить новую без снимков.
    const dropPhotos = (ids) => {
        if (!media || !ids || !ids.length) return;
        const free = ids.filter((id) => !(requests && typeof requests.usesPhoto === 'function' && requests.usesPhoto(id)));
        if (free.length) media.remove(free).catch(() => {});
    };
    const photosOf = (id) => { const r = requests && typeof id === 'string' ? requests.data.requests[id] : null; return r && Array.isArray(r.photos) ? r.photos.slice() : []; };

    async function requestCreate(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        if (!carPhotosOk(user, req.body)) return res.status(400).json(fail('IMAGE_INVALID'));
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        {
            const c = checkContent(sectionOf(body.section), { title: body.title, text: body.text });
            if (!c.ok) return res.status(400).json(c);
        }
        // новая карточка: кулдаун 2 ч и 20 всего (правка и «вернуть в ленту» это не проверяют)
        if (publishCheck(res, user) === false) return;
        // дубли и вариант рядом на карте
        const card = {
            title: sectionOf(body.section) === 'housing' ? [body.category, body.city, body.district].filter(Boolean).join(' ') : body.title,
            location: body.city, priceNum: body.budget, coords: body.coords, createdAt: Date.now()
        };
        const verdict = dupeBlock(res, findDupe(card, dupeCards('request', user)), body);
        if (!verdict) return;
        const payload = verdict.variantOf ? { ...body, variantOf: verdict.variantOf } : body;
        const rv = mediaVerdictOf(payload && payload.photos);
        if (rv.verdict === 'blocked') return photoRejected(res, rv);
        const r = await requests.create(user, payload);
        if (!r.ok) return requestFail(res, r);
        if (limits) { await limits.markPublished(user.id); }
        if (req.body && req.body.phone) await rememberPhone(user, req.body.phone);
        // Непроверенный автор: любая карточка ждёт модератора, кроме «ищу» (ищу жильё, работу, поездку: это люди, а не объявления)
        const rsec = sectionOf(body.section);
        const held = r.request.kind !== 'seek' ? await holdForReview('request', r.request.id, user, { title: r.request.title || r.request.text, price: r.request.budget ? r.request.budget + ' ₽' : '', text: r.request.text, section: rsec, offer: r.request.kind === 'offer' }, { force: moderationAll() || rv.verdict !== 'ok' || !isVerified(user, rsec), aiOk: rv.verdict === 'ok', aiPending: rv.verdict === 'pending' }) : false;
        io.emit('request-changed', { id: r.request.id });
        const found = listings ? requests.countMatches(requests.data.requests[r.request.id], listings) : 0;
        const alike = listings ? requests.countSimilar(requests.data.requests[r.request.id], listings) : 0;
        res.json({ ok: true, request: r.request, matches: found, similar: alike, ...(held ? { held: true, message: HOLD_MSG } : {}) });
    }

    function requestMatches(req, res) {
        if (!requests || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const r = requests.matchesFor(user, req.params.id, listings);
        if (!r.ok) return requestFail(res, r);
        res.json({ ok: true, listings: r.listings, similar: r.similar || [] });
    }

    function requestsMatching(req, res) {
        if (!requests || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        res.json({ ok: true, requests: requests.matchingFor(user, listings) });
    }

    async function requestOffer(req, res) {
        if (!requests || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const lid = req.body && typeof req.body.listingId === 'string' ? req.body.listingId : '';
        const r = await requests.offer(user, req.params.id, lid, listings);
        if (!r.ok) return requestFail(res, r);
        const l = listings.rawById(lid);
        if (notifier) notifier.notify([r.request.ownerId], { kind: 'offer', title: 'Вам предложили жильё', body: user.name + ': ' + trunc((l && l.ad.title) || 'жильё', 80), open: 'pubs:housing:req', tag: 'offer-' + r.request.id });
        io.emit('request-changed', { id: r.request.id });
        res.json({ ok: true });
    }

    function requestOffers(req, res) {
        if (!requests || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const r = requests.offersFor(user, req.params.id, listings);
        if (!r.ok) return requestFail(res, r);
        res.json({ ok: true, offers: r.offers });
    }

    async function requestOfferReject(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await requests.rejectOffer(user, req.params.id, req.params.oid);
        if (!r.ok) return requestFail(res, r);
        res.json({ ok: true });
    }

    async function requestEdit(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        if (!carPhotosOk(user, req.body)) return res.status(400).json(fail('IMAGE_INVALID'));
        const before = photosOf(req.params.id);
        const r = await requests.edit(user, req.params.id, req.body);
        if (!r.ok) return requestFail(res, r);
        dropPhotos(before.filter((id) => !(r.request.photos || []).includes(id)));      // заменённые фото удаляем с диска
        io.emit('request-changed', { id: r.request.id });
        res.json({ ok: true, request: r.request });
    }

    // ---------- центр уведомлений ----------
    function inboxList(req, res) {
        if (!inbox) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.history.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        res.json({ ok: true, ...inbox.list(user.id), prefs: inbox.prefs(user.id) });
    }

    function inboxRead(req, res) {
        if (!inbox) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const sel = { all: b.all === true, ids: Array.isArray(b.ids) ? b.ids.filter(x => typeof x === 'string').slice(0, 100) : [], open: typeof b.open === 'string' ? b.open.slice(0, 120) : '' };
        res.json({ ok: true, ...inbox.markRead(user.id, sel) });
    }

    function inboxPrefs(req, res) {
        if (!inbox) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!inbox.setPref(user.id, b.group, b.on === true)) return res.status(400).json({ ok: false, code: 'BAD_REQUEST', message: 'Неизвестный тип уведомлений' });
        res.json({ ok: true, prefs: inbox.prefs(user.id) });
    }

    // ---------- избранное ----------
    function favList(req, res) {
        if (!favorites || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.history.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        res.json({ ok: true, ids: favorites.ids(user.id), listings: favorites.list(user.id, listings), services: services ? withOwnerRating(favorites.listServices(user.id, services, user.id)) : [], requests: requests ? withOwnerRating(favorites.listRequests(user.id, requests, user.id)) : [] });
    }

    async function favSet(req, res) {
        if (!favorites || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await favorites.set(user.id, b.id, b.on === true, listings, services, requests);
        if (!r.ok) return res.status(r.code === 'LISTING_NOT_FOUND' || r.code === 'SERVICE_NOT_FOUND' || r.code === 'REQUEST_NOT_FOUND' ? 404 : r.code === 'STORE_UNAVAILABLE' ? 503 : 400).json({ ok: false, code: r.code, message: r.message });
        res.json({ ok: true, ids: r.ids });
    }

    async function requestNotify(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await requests.setNotify(user, req.params.id, !!(req.body && req.body.on));
        if (!r.ok) return requestFail(res, r);
        res.json({ ok: true, request: r.request });
    }

    async function requestRepublish(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await requests.republish(user, req.params.id);
        if (!r.ok) return requestFail(res, r);
        io.emit('request-changed', { id: r.request.id });
        res.json({ ok: true, request: r.request });
    }

    async function requestStatus(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await requests.setStatus(user, req.params.id, req.body && req.body.status);
        if (!r.ok) return requestFail(res, r);
        io.emit('request-changed', { id: r.request.id });
        res.json({ ok: true, request: r.request });
    }

    async function requestDelete(req, res) {
        if (!requests) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const before = photosOf(req.params.id);
        const r = await requests.remove(user, req.params.id);
        if (!r.ok) return requestFail(res, r);
        dropPhotos(before);
        io.emit('request-changed', { id: req.params.id });
        res.json({ ok: true });
    }

    // Телефоны видят только вошедшие. Гостю номер не отдаём, но сообщаем, что он есть (phoneLocked):
    // на сайте остаётся кнопка «Позвонить», которая просит войти.
    const maskPhone = (l, viewerId) => (viewerId || !l || !l.owner ? l : { ...l, owner: { ...l.owner, phone: '', phoneLocked: !!l.owner.phone } });

    // Карточки на модерации: автор видит их первыми и с пометкой «проверяется»
    function pendingFirst(list, viewerId) {
        if (!reports || !Array.isArray(list)) return list;
        const hid = reports.hiddenIds('listing');
        if (!hid.size) return list;
        const mark = (x) => ({ ...x, pending: hid.has(x.id) });
        const head = [], rest = [];
        for (const x of list) { const y = mark(x); (hid.has(x.id) ? head : rest).push(y); }
        return head.concat(rest);
    }

    function listingsList(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const r = limiters.history.hit(ipOf(req));
        if (!r.ok) return limited(res, r);
        const pg = listings.page({ limit: req.query.limit, before: req.query.before });
        const vid = viewerOf(req);
        res.json({ ok: true, listings: pendingFirst(hideFor('listing', pg.listings, reports && reports.hiddenIds('listing').size ? vid : null).map(l => maskPhone(l, vid)), vid), next: pg.next, total: pg.total });
    }

    // Карта: объявления только из видимой области. ?bbox=юг,запад,север,восток&z=масштаб&f=фильтры (JSON, как у подписки на поиск)
    function listingsMap(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const q = req.query || {};
        const bb = String(q.bbox || '').split(',').map(Number);
        if (bb.length !== 4 || !bb.every(Number.isFinite) || Math.abs(bb[0]) > 90 || Math.abs(bb[2]) > 90 || Math.abs(bb[1]) > 180 || Math.abs(bb[3]) > 180 || bb[0] > bb[2] || bb[1] > bb[3]) {
            return res.status(400).json({ ok: false, code: 'BAD_REQUEST', message: 'Неверная область карты' });
        }
        let filter = null;
        if (q.f) {
            let raw = null;
            try { raw = JSON.parse(String(q.f).slice(0, 2000)); } catch (_) { raw = null; }
            filter = raw ? cleanFilter(raw) : null;
            if (!filter) return res.status(400).json({ ok: false, code: 'BAD_REQUEST', message: 'Неверные фильтры' });
        }
        const hid = reports ? reports.hiddenIds('listing') : null;
        const viewer = hid && hid.size ? viewerOf(req) : null;
        const r = listings.mapView({
            bbox: bb, zoom: Number(q.z) || 14,
            test: filter ? (ad) => matchesFilter(filter, ad) : null,
            skip: hid && hid.size ? (id, ownerId) => hid.has(id) && !(viewer && ownerId === viewer) : null
        });
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, ...r });
    }

    function listingGet(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const r = limiters.history.hit(ipOf(req));
        if (!r.ok) return limited(res, r);
        const lite = req.query.lite === '1';   // карточка для ленты: без полной версии и без счёта просмотра
        const viewer = accounts && accounts.authenticate(bearer(req));
        const l = listings.get(req.params.id, !lite, viewer ? viewer.id : null);   // снятое с ленты видит только хозяин
        if (!l || hiddenFrom('listing', l, reports && reports.isHidden('listing', l.id) ? viewerOf(req) : null)) return res.status(404).json({ ok: false, code: 'LISTING_NOT_FOUND' });
        if (stats && !lite) {
            if (!viewer || viewer.id !== l.ownerId) stats.view(l.id, viewer ? viewer.id : 'ip:' + ipOf(req));
        }
        // счётчик просмотров внизу страницы объявления (только в полной версии)
        const out = maskPhone(l, viewer ? viewer.id : null);
        res.json({ ok: true, listing: stats && !lite ? { ...out, views: stats.summary(l.id).total } : out });
    }

    // куда ведёт уведомление о карточке в «Моих публикациях»: раздел и вкладка (объявления / запросы)
    const pubsOpen = (section, kind) => 'pubs:' + (['housing', 'work', 'trips'].includes(section) ? section : 'housing') + ':' + (section === 'housing' ? (kind === 'offer' ? 'ads' : 'req') : (kind === 'offer' ? 'ads' : 'req'));
    const HOLD_MSG = 'Спасибо! Карточка на проверке у модератора, после одобрения её увидят все. Пройдите верификацию в профиле, и ваши карточки будут публиковаться сразу.';
    // Первая карточка автора без проверки («Проверенный» или уже одобренный автор публикует сразу).
    // Работает только если подключён Telegram, иначе одобрить было бы негде.
    async function holdForReview(kind, id, user, info, opts = {}) {
        try {
            if (!reports) return false;
            const force = opts.force === true;                       // держим даже проверенного автора и без Telegram
            if (!force) {
                if (!telegram || !telegram.enabled()) return false;
                if (accounts && accounts.verifiedOf && accounts.verifiedOf(user.id, kind === 'service' ? 'services' : kind === 'request' ? info.section : 'housing')) return false;
            }
            if (!(await reports.hold(kind, id, user.id))) return false;
            if (!telegram || !telegram.enabled()) return true;       // модератора позовём, когда Telegram настроен
            let photo = '', variants = [];
            if (kind === 'listing' && listings) {
                const raw = listings.rawById(id); photo = (raw && raw.ad && (raw.ad.thumb || (raw.ad.photos || [])[0])) || '';
                // остальные варианты (номера, домики) модератор тоже должен увидеть: с фото, ценой и описанием
                variants = ((raw && raw.ad && raw.ad.units) || []).map(u => ({ name: u.name, price: u.price, guests: u.guests, rooms: u.rooms, description: u.description, amenities: u.amenities, photos: u.photos, busyCount: (u.busy || []).length }));
                // фото лежат файлами: модератору в Telegram уходит сам снимок, а не ссылка
                if (photos) {
                    const real = async (v) => (photos.isRef(v) ? await photos.dataUrl(v) : v);
                    photo = await real(photo);
                    for (const v of variants) v.photos = (await Promise.all((v.photos || []).map(real))).filter(Boolean);
                }
            }
            const aiNote = opts && opts.aiOk ? ' · AI: проверено, запрещённого нет' : (opts && opts.aiPending ? ' · AI: фото на ручную проверку' : '');
            telegram.notifyHold({ kind, id, title: info.title, price: info.price, text: String(info.text || '') + aiNote, ownerName: user.name, photo, variants, section: info.section, offer: info.offer }).catch(() => {});
            return true;
        } catch (e) { logger.warn?.(`holdForReview: ${e && e.message}`); return false; }
    }

    // «Прогулка» объявления: лента кадров должна быть загружена этим же автором (id из /api/media?kind=walk).
    // Файла уже нет — публикуем без прогулки; чужой файл или не лента — отказ.
    function walkOk(user, body) {
        const ad = body && typeof body === 'object' && body.ad && typeof body.ad === 'object' ? body.ad : null;
        if (!ad || ad.walk === undefined || ad.walk === null) return true;
        const id = typeof ad.walk === 'object' ? ad.walk.id : null;
        const it = media && typeof id === 'string' ? media.info(id) : null;
        if (!it) { delete ad.walk; return true; }
        return it.owner === user.id && it.kind === 'walk';
    }

    async function listingSave(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = accounts && accounts.authenticate(bearer(req));
        if (!user) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' });
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        if (!walkOk(user, req.body)) return res.status(400).json(fail('IMAGE_INVALID'));
        const isNewAd = !(req.body && typeof req.body.id === 'string' && req.body.id);
        const b = req.body && req.body.ad && typeof req.body.ad === 'object' ? req.body.ad : {};
        {   // явный мусор («продам машину» в «Жилье», мат, спам, нереальная цена) не публикуем
            const long = Array.isArray(b.terms) && b.terms.some(t => t && t.l === 'Срок аренды' && /длит/i.test(String(t.v || '')));
            const c = checkContent('housing', { title: b.title, text: b.description, priceNum: b.priceNum, long });
            if (!c.ok) return res.status(400).json(c);
        }
        // новая карточка: кулдаун 2 ч и 20 всего (правка и «вернуть в ленту» это не проверяют)
        let verdict = { variantOf: null };
        if (isNewAd) {
            if (publishCheck(res, user) === false) return;
            const card = { title: b.title, location: b.location, priceNum: b.priceNum, price: b.price, coords: b.coords, createdAt: Date.now() };
            verdict = dupeBlock(res, findDupe(card, dupeCards('listing', user)), req.body && req.body.ad ? req.body : req.body);
            if (!verdict) return;
        }
        const payload = verdict.variantOf ? { ...req.body, variantOf: verdict.variantOf } : req.body;
        // обязательные поля жилья: 2 фото, название, цена, адрес, гости
        if (cfg && cfg.strictCard === true && isNewAd) {
            const ad = payload && payload.ad && typeof payload.ad === 'object' ? payload.ad : {};
            const list = Array.isArray(ad.photos) ? ad.photos.filter(x => typeof x === 'string' && x) : [];
            const guests = ad.form && String(ad.form.guests || '').replace(/\D+/g, '');
            const miss = [];
            if (list.length < 2) miss.push('2 фото');
            if (!String(ad.title || '').trim()) miss.push('название');
            if (!(Number(ad.priceNum) > 0)) miss.push('цену');
            if (!String(ad.location || '').trim()) miss.push('адрес');
            if (!guests) miss.push('количество гостей');
            if (miss.length) return res.status(400).json({ ok: false, code: 'CARD_INCOMPLETE', message: 'Заполните: ' + miss.join(', ') });
        }
        // фото: обнажёнку и насилие не публикуем, спорные — на ручную проверку
        const pv = await photoVerdictOf([...(payload.ad && payload.ad.photos || []), payload.ad && payload.ad.thumb]);
        if (pv.verdict === 'blocked') return photoRejected(res, pv);
        const r = await listings.save(user, payload);
        if (!r.ok) return listingFail(res, r);
        if (limits && r.created) { await limits.markPublished(user.id); }
        if (req.body && req.body.profile && req.body.profile.phone) await rememberPhone(user, req.body.profile.phone);
        // первая карточка нового автора ждёт одобрения модератора (в Telegram)
        const held = r.created ? await holdForReview('listing', r.listing.id, user, { title: r.listing.title, price: r.listing.price, text: r.listing.description }, { force: moderationAll() || pv.verdict !== 'ok' || !isVerified(user, 'housing'), aiOk: pv.verdict === 'ok', aiPending: pv.verdict === 'pending' }) : false;
        io.emit('listing-changed', { id: r.listing.id });
        res.json({ ok: true, listing: held ? { ...r.listing, pending: true } : r.listing, variantOf: verdict.variantOf || null, ...(held ? { held: true, message: HOLD_MSG } : {}) });
        // подписчикам на поиск: только о новых объявлениях
        if (searches && notifier && r.created && !held) {
            const full = listings.get(r.listing.id);
            if (full) searches.notifyFor({ ...full, ownerId: r.listing.ownerId || listings.rawById(r.listing.id).ownerId }).then((list) => list.forEach((n) => {
                notifier.notify([n.userId], {
                    kind: 'search', title: n.count > 1 ? 'Новое жильё по ' + n.count + ' вашим поискам' : 'Новое по вашему поиску',
                    body: trunc(full.price, 30) + ' · ' + trunc(full.title, 80), open: 'listing:' + full.id, tag: 'search-' + n.searchId
                });
            })).catch(() => {});
        }
        // арендаторам, чей запрос подошёл под это жильё (новое или изменённое), уходит уведомление
        if (requests && notifier) {
            const raw = listings.rawById(r.listing.id);
            if (raw) requests.matchesNotify(raw).then((list) => list.forEach((n) => {
                notifier.notify([n.ownerId], {
                    kind: 'match',
                    title: n.count > 1 ? 'Найдено жильё под ' + n.count + ' ваших запроса' : 'Найдено жильё под ваш запрос',
                    body: trunc(raw.ad.price, 30) + ' · ' + trunc(raw.ad.title, 80), open: 'pubs:housing:req', tag: 'match-' + n.requests[0]
                });
                io.emit('request-changed', { id: n.requests[0] });
            })).catch(() => {});
        }
    }


    async function listingDelete(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = accounts && accounts.authenticate(bearer(req));
        if (!user) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' });
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await listings.remove(user, req.params.id);
        if (!r.ok) return listingFail(res, r);
        if (reviews) await reviews.dropListing(req.params.id);
        if (stats) stats.drop(req.params.id);
        io.emit('listing-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }

    // ---------- подписки на поиск ----------
    const searchFail = (res, r) => res.status(r.code === 'SEARCH_NOT_FOUND' ? 404 : r.code === 'STORE_UNAVAILABLE' ? 503 : 400).json({ ok: false, code: r.code, message: r.message });

    function searchesList(req, res) {
        if (!searches) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        res.json({ ok: true, searches: searches.list(user.id) });
    }
    async function searchAdd(req, res) {
        if (!searches) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await searches.add(user.id, req.body);
        if (!r.ok) return searchFail(res, r);
        res.json({ ok: true, search: r.search, searches: r.searches });
    }
    async function searchRemove(req, res) {
        if (!searches) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.requestWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await searches.remove(user.id, req.params.id);
        if (!r.ok) return searchFail(res, r);
        res.json({ ok: true, searches: r.searches });
    }

    // ---------- отзывы ----------
    const reviewFail = (res, r) => res.status(
        r.code === 'REVIEW_NOT_FOUND' || r.code === 'LISTING_NOT_FOUND' ? 404 : r.code === 'STORE_UNAVAILABLE' ? 503 :
        (r.code === 'NOT_AUTHOR' || r.code === 'NOT_OWNER' || r.code === 'NEED_CONTACT' || r.code === 'SELF_REVIEW') ? 403 : r.code === 'ALREADY_REPLIED' ? 409 : 400
    ).json({ ok: false, code: r.code, message: r.message });

    function reviewsList(req, res) {
        if (!reviews || !listings) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const l = listings.rawById(req.params.id);
        if (!l) return reviewFail(res, { code: 'LISTING_NOT_FOUND' });
        const viewer = accounts && accounts.authenticate(bearer(req));
        res.json({ ok: true, ...reviews.list(l.id, viewer), status: reviews.status(viewer, l), isOwner: !!(viewer && viewer.id === l.ownerId) });
    }

    async function reviewSave(req, res) {
        if (!reviews || !listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.reviewWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const l = listings.rawById(req.params.id);
        if (!l) return reviewFail(res, { code: 'LISTING_NOT_FOUND' });
        const r = await reviews.save(user, l, req.body);
        if (!r.ok) return reviewFail(res, r);
        if (notifier && r.created) notifier.notify([l.ownerId], { kind: 'review', title: 'Новый отзыв: ' + '★'.repeat(r.review.rating), body: user.name + ' об объявлении «' + trunc(l.ad && l.ad.title, 50) + '»', open: 'reviews:' + l.ownerId, tag: 'review:' + l.id });
        res.json({ ok: true, review: r.review, rating: r.rating, count: r.count });
    }

    async function reviewDelete(req, res) {
        if (!reviews) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.reviewWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await reviews.remove(user, req.params.id);
        if (!r.ok) return reviewFail(res, r);
        res.json({ ok: true });
    }

    async function reviewReply(req, res) {
        if (!reviews) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.reviewWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await reviews.reply(user, req.params.id, req.body && req.body.text);
        if (!r.ok) return reviewFail(res, r);
        const rv = r.review;
        if (notifier) notifier.notify([rv.authorId], { kind: 'review', title: 'Хозяин ответил на ваш отзыв', body: trunc(r.review.reply.text, 100), open: 'reviews:' + user.id, tag: 'review-reply:' + rv.id });
        res.json({ ok: true, reply: rv.reply });
    }

    // Кабинет хозяина: просмотры, избранное, диалоги, отзывы по каждому объявлению
    function myStats(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.history.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const mine = listings.rawsAll().filter(l => l.ownerId === user.id).sort((a, b) => b.updated - a.updated);
        const chatsBy = {}; let chatsAll = 0, chatsWeek = 0;
        if (dms) for (const c of Object.values(dms.data.convs)) {
            if (c.ownerKey !== user.key || !c.messages.length) continue;
            chatsAll++; if (c.created > Date.now() - 7 * 86400_000) chatsWeek++;
            if (c.adId) chatsBy[c.adId] = (chatsBy[c.adId] || 0) + 1;
        }
        let offers = 0;
        if (requests) for (const o of Object.values(requests.data.offers)) if (o.ownerId === user.id) offers++;
        const items = mine.map(l => {
            const s = stats ? stats.summary(l.id) : { total: 0, week: 0, series: [0, 0, 0, 0, 0, 0, 0] };
            const rs = reviews ? reviews.listingStats(l.id) : { rating: null, count: 0 };
            return { id: l.id, title: l.ad.title, price: l.ad.price, thumb: l.ad.thumb || '', views: s.total, views7: s.week, series: s.series,
                favorites: favorites ? favorites.countFor(l.id) : 0, chats: chatsBy[l.id] || 0, rating: rs.rating, reviews: rs.count };
        });
        const sum = (k) => items.reduce((a, i) => a + i[k], 0);
        const series = [0, 0, 0, 0, 0, 0, 0]; for (const i of items) i.series.forEach((v, n) => { series[n] += v; });
        res.json({ ok: true, totals: { views: sum('views'), views7: sum('views7'), favorites: sum('favorites'), chats: chatsAll, chatsWeek, offers, series }, listings: items });
    }

    // Публичный профиль человека: по id или по имени (в общих чатах известно только имя)
    async function userProfile(req, res) {
        if (!accounts || !listings) return res.status(404).json({ error: 'Not found' });
        const r = limiters.history.hit(ipOf(req));
        if (!r.ok) return limited(res, r);
        const q = req.query || {};
        const u = typeof q.id === 'string' && q.id ? accounts.byId(q.id.slice(0, 40)) : (typeof q.name === 'string' && q.name ? accounts.findByKey(nameKey(q.name.slice(0, 60))) : null);
        if (!u) return res.status(404).json({ ok: false, code: 'USER_NOT_FOUND', message: 'Профиль не найден' });
        // номер аккаунта есть у всех: у старых аккаунтов выдаём его при первом показе профиля
        const code = accounts.codeOf(u.id) || await accounts.ensureCode(u.id);
        const viewer = accounts.authenticate(bearer(req));
        const raws = listings.raws().filter(l => l.ownerId === u.id).sort((a, b) => b.updated - a.updated);
        const rv = reviews ? reviews.forOwner(u.id, viewer, listings) : { items: [], rating: null, count: 0 };
        const full = accounts.data && accounts.data.users && accounts.data.users[u.id];
        res.json({
            ok: true, isMe: !!(viewer && viewer.id === u.id),
            user: { id: u.id, name: u.name, verified: !!u.verified, since: full && full.createdAt ? new Date(full.createdAt).getFullYear() : null, code, avatar: raws[0] ? raws[0].owner.avatar : '', about: raws[0] ? raws[0].owner.about : '' },
            listings: raws.map(l => maskPhone(listings.light(l), viewer ? viewer.id : null)), services: services ? withOwnerRating(services.list({ ownerId: u.id, viewerId: viewer ? viewer.id : null })) : [], rating: rv.rating, count: rv.count, reviews: rv.items
        });
    }

    async function adminReviews(req, res) {
        if (!reviews) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_reviews', {}))) return;
        res.json({ ok: true, reviews: reviews.listAll() });
    }

    async function adminReviewDelete(req, res) {
        if (!reviews) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_review', { id: trunc(req.params.id, 40) }))) return;
        const r = await reviews.remove(null, req.params.id, { admin: true });
        if (!r.ok) return reviewFail(res, r);
        await admin.audit('delete_review', { id: trunc(req.params.id, 40), author: trunc(r.review.authorName, 40), ip: ipOf(req) });
        res.json({ ok: true });
    }

    // ---------- погода в шапке ----------
    // Поиск адреса для карты: ключ Яндекса остаётся на сервере. Лимит по IP, кэш внутри geocoder.
    // ?n=3 и больше — подсказки при вводе адреса: отдаём несколько вариантов, из которых человек выбирает.
    async function geocodeGet(req, res) {
        if (!geocoder || !geocoder.enabled) return res.status(404).json({ ok: false, code: 'GEOCODER_OFF' });
        const rl = limiters.geocode.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const q = req.query && req.query.q, n = Number(req.query && req.query.n) || 0;
        const out = n > 1 ? await geocoder.suggest(q, n) : await geocoder.find(q);
        res.set('Cache-Control', 'no-store');
        res.status(out.ok || out.code === 'NOT_FOUND' ? 200 : out.code === 'BAD_QUERY' ? 400 : 502).json(out);
    }
    // Адрес по точке: метку двигают на карте — над кнопкой «Выбрать» показываем адрес под меткой
    async function geocodeReverseGet(req, res) {
        if (!geocoder || !geocoder.enabled) return res.status(404).json({ ok: false, code: 'GEOCODER_OFF' });
        const rl = limiters.geocodeReverse.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const q = req.query || {};
        const out = await geocoder.reverse(q.lat, q.lng);
        res.set('Cache-Control', 'no-store');
        res.status(out.ok || out.code === 'NOT_FOUND' ? 200 : out.code === 'BAD_POINT' ? 400 : 502).json(out);
    }
    function weatherGet(req, res) {
        if (!weather) return res.status(404).json({ error: 'Not found' });
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ ok: true, ...weather.current() });
    }
    async function adminWeatherGet(req, res) {
        if (!weather) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_weather', {}))) return;
        res.json({ ok: true, ...weather.settings() });
    }
    async function adminWeatherSet(req, res) {
        if (!weather) return res.status(404).json({ error: 'Not found' });
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!(await requireAdmin(req, res, 'set_weather', {}))) return;
        const r = await weather.update(b);
        if (!r.ok) return res.status(r.code === 'STORE_UNAVAILABLE' ? 503 : 400).json({ ok: false, code: r.code, message: r.message });
        await admin.audit('set_weather', {
            air: b.air ? { mode: trunc(b.air.mode, 8), manual: b.air.manual } : undefined,
            water: b.water ? { mode: trunc(b.water.mode, 8), manual: b.water.manual } : undefined, ip: ipOf(req)
        });
        res.json({ ok: true, ...weather.settings() });
    }
    async function adminWeatherRefresh(req, res) {
        if (!weather) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'refresh_weather', {}))) return;
        await weather.refresh();
        res.json({ ok: true, ...weather.settings() });
    }

    // ---------- услуги в профиле ----------
    const serviceFail = (res, r) => res.status(
        r.code === 'SERVICE_NOT_FOUND' ? 404 : r.code === 'NOT_OWNER' ? 403 : r.code === 'STORE_UNAVAILABLE' || r.code === 'LISTINGS_FULL' ? 503 :
        r.code === 'BUMP_WAIT' ? 429 : r.code === 'LISTING_ARCHIVED' ? 409 : 400
    ).json({ ok: false, code: r.code, message: r.message, ...(r.wait ? { wait: r.wait } : {}) });

    // Рейтинг в профиле у человека один на все его объявления и карточки: показываем его и на карточках услуг
    function withOwnerRating(list) {
        if (!reviews) return list;
        const memo = {};
        return list.map(s => {
            const st = memo[s.ownerId] || (memo[s.ownerId] = reviews.ownerStats(s.ownerId));
            return st && st.count ? { ...s, rating: st.rating, reviews: st.count } : s;
        });
    }

    function servicesList(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const q = req.query || {};
        const mine = q.mine === '1' || q.mine === 'true';
        let ownerId = typeof q.owner === 'string' ? q.owner.slice(0, 40) : '';
        if (mine) { const u = accounts && accounts.authenticate(bearer(req)); if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' }); ownerId = u.id; }
        const sl = services.list({ ownerId, viewerId: viewerOf(req) });
        res.json({ ok: true, services: withOwnerRating(mine ? sl : hideFor('service', sl, reports && reports.hiddenIds('service').size ? viewerOf(req) : null)) });
    }

    function serviceGet(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const s = services.get(req.params.id, viewerOf(req));
        if (s && s.status === 'archived' && s.ownerId !== viewerOf(req)) return serviceFail(res, { code: 'SERVICE_NOT_FOUND', message: 'Карточка снята с ленты' });
        if (!s || hiddenFrom('service', s, reports && reports.isHidden('service', s.id) ? viewerOf(req) : null)) return serviceFail(res, { code: 'SERVICE_NOT_FOUND', message: 'Карточка не найдена' });
        res.json({ ok: true, service: withOwnerRating([s])[0] });
    }

    async function serviceSave(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.serviceWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const isNewSvc = !(req.body && typeof req.body.id === 'string' && req.body.id);
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        {
            const c = checkContent('services', { title: b.title, text: b.text });
            if (!c.ok) return res.status(400).json(c);
        }
        // новая карточка: кулдаун 2 ч и 20 всего (правка и «вернуть в ленту» это не проверяют)
        let verdict = { variantOf: null };
        if (isNewSvc) {
            if (publishCheck(res, user) === false) return;
            const card = { title: b.title, location: b.city || b.place, priceNum: b.price, coords: b.coords, createdAt: Date.now() };
            verdict = dupeBlock(res, findDupe(card, dupeCards('service', user)), b);
            if (!verdict) return;
        }
        const payload = verdict.variantOf ? { ...b, variantOf: verdict.variantOf } : b;
        const sv2 = await photoVerdictOf(b && b.photos);
        if (sv2.verdict === 'blocked') return photoRejected(res, sv2);
        const r = await services.save(user, payload);
        if (!r.ok) return serviceFail(res, r);
        if (limits && r.created) { await limits.markPublished(user.id); }
        if (b && b.phone) await rememberPhone(user, b.phone);
        const held = r.created ? await holdForReview('service', r.service.id, user, { title: r.service.title, price: r.service.price ? r.service.price + ' ₽' : '', text: r.service.text }, { force: moderationAll() || sv2.verdict !== 'ok' || !isVerified(user, 'services'), aiOk: sv2.verdict === 'ok', aiPending: sv2.verdict === 'pending' }) : false;
        res.json({ ok: true, service: r.service, created: r.created, variantOf: verdict.variantOf || null, ...(held ? { held: true, message: HOLD_MSG } : {}) });
    }


    // «Вернуть в ленту»: снятая карточка развлечения получает новые 7 дней и место наверху
    async function serviceRepublish(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.serviceWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await services.republish(user, req.params.id);
        if (!r.ok) return serviceFail(res, r);
        res.json({ ok: true, service: r.service });
    }

    async function serviceDelete(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.serviceWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await services.remove(user, req.params.id);
        if (!r.ok) return serviceFail(res, r);
        res.json({ ok: true });
    }



    // ---------- афиша (главная: «Чем заняться сегодня?») ----------
    const afishaFail = (res, r) => res.status(
        r.code === 'AFISHA_NOT_FOUND' ? 404 : r.code === 'STORE_UNAVAILABLE' || r.code === 'LISTINGS_FULL' ? 503 : 400
    ).json({ ok: false, code: r.code, message: r.message });

    function afishaList(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        res.set('Cache-Control', 'public, max-age=30');
        res.json({ ok: true, items: afisha.listPublic() });
    }
    function afishaGet(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const it = afisha.get(req.params.id);
        if (!it) return afishaFail(res, { code: 'AFISHA_NOT_FOUND', message: 'Запись уже убрана из афиши' });
        res.json({ ok: true, item: it });
    }
    async function adminAfishaList(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_afisha', {}))) return;
        res.json({ ok: true, items: afisha.listAll() });
    }
    async function adminAfishaGet(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_afisha', {}))) return;
        const it = afisha.getAny(req.params.id);
        if (!it) return afishaFail(res, { code: 'AFISHA_NOT_FOUND', message: 'Запись не найдена' });
        res.json({ ok: true, item: it });
    }
    async function adminAfishaSave(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'save_afisha', {}))) return;
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const id = typeof body.id === 'string' ? body.id.slice(0, 40) : '';
        const r = await afisha.save(body, id);
        if (!r.ok) return afishaFail(res, r);
        await admin.audit(id ? 'afisha_edit' : 'afisha_add', { id: trunc(r.item.id, 40), title: trunc(r.item.title, 60), ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('afisha-changed', { id: r.item.id });
        res.json({ ok: true, item: r.item });
    }
    async function adminAfishaDelete(req, res) {
        if (!afisha) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_afisha', { id: trunc(req.params.id, 40) }))) return;
        const r = await afisha.remove(req.params.id);
        if (!r.ok) return afishaFail(res, r);
        await admin.audit('afisha_delete', { id: trunc(req.params.id, 40), title: trunc(r.item.title, 60), ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('afisha-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }

    // ---------- «шапка» главного экрана ----------
    const siteFail = (res, r) => res.status(r.code === 'STORE_UNAVAILABLE' ? 503 : 400).json({ ok: false, code: r.code, message: r.message });
    function siteGet(req, res) {
        if (!site) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ ok: true, hero: site.heroPublic() });
    }
    function siteHeroPhoto(req, res) {
        if (!site) return res.status(404).json({ error: 'Not found' });
        const p = site.heroPhoto();
        if (!p) return res.status(404).json({ error: 'Not found' });
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
        res.set('Content-Type', p.mime);
        res.send(p.buf);
    }
    async function adminSiteGet(req, res) {
        if (!site) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_site', {}))) return;
        res.json({ ok: true, hero: site.heroAdmin() });
    }
    async function adminSiteSave(req, res) {
        if (!site) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'save_site', {}))) return;
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const r = await site.saveHero(body.hero);
        if (!r.ok) return siteFail(res, r);
        await admin.audit(body.hero && body.hero.reset === true ? 'site_hero_reset' : 'site_hero_edit', { ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('site-changed', {});
        res.json({ ok: true, hero: r.hero });
    }

    function dvizList(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const q = req.query || {};
        let ownerId = typeof q.owner === 'string' ? q.owner.slice(0, 40) : '';
        if (q.mine === '1') { const me = viewerOf(req); if (!me) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', message: 'Нужно войти в аккаунт' }); ownerId = me; }
        const me = viewerOf(req);
        res.json({ ok: true, events: withOwner(q.mine === '1' ? dviz.list({ viewerId: me, ownerId }) : hideFor('dviz', dviz.list({ viewerId: me, ownerId }), me)) });
    }

    function dvizGet(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const rl = limiters.history.hit(ipOf(req));
        if (!rl.ok) return limited(res, rl);
        const e = dviz.get(req.params.id, viewerOf(req));
        if (!e || hiddenFrom('dviz', e, reports && reports.isHidden('dviz', e.id) ? viewerOf(req) : null)) return dvizFail(res, { code: 'DVIZ_NOT_FOUND', message: 'Этот движ уже закончился или удалён' });
        res.json({ ok: true, event: e });
    }

    async function dvizCreate(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.dvizWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await dviz.create(user, req.body);
        if (!r.ok) return dvizFail(res, r);
        await afterPublish(user);
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: r.event.id });
        res.json({ ok: true, event: r.event });
    }

    async function dvizDelete(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.dvizWrite.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await dviz.remove(user, req.params.id);
        if (!r.ok) return dvizFail(res, r);
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }

    async function dvizComment(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.dvizTalk.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await dviz.comment(user, req.params.id, req.body && req.body.text, req.body && req.body.replyTo);
        if (!r.ok) return dvizFail(res, r);
        // комментарии без уведомлений: у получателя на карточке и на группе появляется счётчик новых
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: req.params.id });
        res.json({ ok: true, comment: r.comment, comments: r.event.comments });
    }

    async function dvizCommentDelete(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.dvizTalk.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await dviz.removeComment(user, req.params.id, req.params.cid);
        if (!r.ok) return dvizFail(res, r);
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: req.params.id });
        res.json({ ok: true });
    }

    async function dvizJoin(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.dvizTalk.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await dviz.toggleJoin(user, req.params.id);
        if (!r.ok) return dvizFail(res, r);
        if (r.joined && notifier && r.ownerId) notifier.notify([r.ownerId], { kind: 'dviz', title: 'Новый отклик на движ', body: user.name + ' идёт на «' + trunc(r.title, 50) + '»', open: 'dviz:' + req.params.id, tag: 'dviz:' + req.params.id });
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: req.params.id });
        res.json({ ok: true, joined: r.joined, joins: r.event.joins });
    }

    async function adminDviz(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_dviz', {}))) return;
        res.json({ ok: true, events: dviz.listAll() });
    }

    async function adminDvizDelete(req, res) {
        if (!dviz) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_dviz', { id: trunc(req.params.id, 40) }))) return;
        const r = await dviz.remove(null, req.params.id, { admin: true });
        if (!r.ok) return dvizFail(res, r);
        await admin.audit('delete_dviz', { id: trunc(req.params.id, 40), owner: trunc(r.event.ownerName, 40), title: trunc(r.event.title, 60), ip: ipOf(req) });
        if (io && typeof io.emit === 'function') io.emit('dviz-changed', { id: req.params.id, removed: true });
        res.json({ ok: true });
    }
    // Все объявления хозяина, включая снятые с ленты («Мои публикации»)
    function listingsMine(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.history.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, listings: pendingFirst(listings.mine(user.id), user.id) });
    }

    // «Опубликовать снова»: полный новый срок в ленте, без правок и без расхода дневного лимита
    async function listingRepublish(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await listings.republish(user, req.params.id);
        if (!r.ok) return listingFail(res, r);
        io.emit('listing-changed', { id: r.listing.id });
        res.json({ ok: true, listing: r.listing });
    }

    // «Да, актуально» на вопрос про цены и даты (автопродление на зиму)
    async function listingConfirm(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await listings.confirm(user, req.params.id);
        if (!r.ok) return listingFail(res, r);
        res.json({ ok: true, listing: r.listing });
    }

    async function listingAuto(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const r = await listings.setAutoWinter(user, req.params.id, !!(req.body && req.body.on));
        if (!r.ok) return listingFail(res, r);
        res.json({ ok: true, listing: r.listing });
    }

    // Занятые даты одного варианта (или самой карточки): {unit?: 'u1', busy: ['2027-07-01', ...]}
    async function listingBusy(req, res) {
        if (!listings) return res.status(404).json({ error: 'Not found' });
        const user = needUser(req, res); if (!user) return;
        const rl = limiters.listingSave.hit(user.id);
        if (!rl.ok) return limited(res, rl);
        const b = req.body || {};
        const r = await listings.setBusy(user, req.params.id, typeof b.unit === 'string' ? b.unit : '', b.busy);
        if (!r.ok) return listingFail(res, r);
        io.emit('listing-changed', { id: r.listing.id });
        res.json({ ok: true, listing: r.listing });
    }

    // «Обновить все»: все мои объявления разом (снятые — снова в ленту, активные — если прошли сутки)



    async function adminServices(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'view_services', {}))) return;
        res.json({ ok: true, services: services.listAll() });
    }

    async function adminServiceDelete(req, res) {
        if (!services) return res.status(404).json({ error: 'Not found' });
        if (!(await requireAdmin(req, res, 'delete_service', { id: trunc(req.params.id, 40) }))) return;
        const r = await services.remove(null, req.params.id, { admin: true });
        if (!r.ok) return serviceFail(res, r);
        await admin.audit('delete_service', { id: trunc(req.params.id, 40), owner: trunc(r.service.ownerName, 40), title: trunc(r.service.title, 60), ip: ipOf(req) });
        res.json({ ok: true });
    }

    function notFound(req, res) { res.status(404).json({ error: 'Not found' }); }

    function onError(err, req, res, next) { // eslint-disable-line no-unused-vars
        if (res.headersSent) return;
        if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
            return res.status(400).json({ ok: false, code: 'BAD_PAYLOAD', message: 'Некорректный запрос' });
        }
        logger.error?.(`HTTP ошибка: ${err && err.message}`);
        res.status(500).json({ error: 'Ошибка сервера' });
    }

    // ---- видеосообщения ----
    async function mediaUpload(req, res) {
        const u = accounts && accounts.authenticate(bearer(req));
        if (!u) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
        if (!media) return res.status(503).json({ ok: false, code: 'SERVER_ERROR' });
        const rl = limiters.mediaUpload.hit(u.id);
        if (!rl.ok) return limited(res, rl);
        const mediaKind = req.query && req.query.kind === 'voice' ? 'voice' : (req.query && req.query.kind === 'photo' ? 'photo' : (req.query && req.query.kind === 'walk' ? 'walk' : 'video'));
        // фото из чата и ленты кадров проверяем до сохранения: обнажёнку не принимаем
        if (mediaKind === 'photo' && nsfw) {
            const mv = await nsfw.check(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
            if (mv.verdict === 'blocked') return photoRejected(res, mv);
            if (mv.verdict === 'pending') req._nsfwVerdict = mv;
        }
        const r = await media.save(u.id, Buffer.isBuffer(req.body) ? req.body : null, req.query && req.query.dur, mediaKind);
        if (!r.ok) return res.status(r.code === 'TOO_LARGE' ? 413 : (r.code === 'STORE_UNAVAILABLE' ? 503 : 400)).json({ ok: false, code: r.code });
        if (req._nsfwVerdict && media.note) media.note(r.id, req._nsfwVerdict);
        res.json({ ok: true, id: r.id, dur: r.dur, url: '/api/media/' + r.id });
    }

    // Фото объявлений и развлечений: файл с диска. Имя — хэш содержимого, поэтому ответ можно кэшировать навсегда.
    function photoGet(req, res) {
        const f = photos && photos.fileOf(req.params.name);
        if (!f) return res.status(404).json({ error: 'Не найдено' });
        res.set('Content-Type', f.mime);
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        res.sendFile(f.path, { cacheControl: false, headers: { 'Content-Type': f.mime } }, (e) => { if (e && !res.headersSent) res.status(404).end(); });
    }

    function mediaGet(req, res) {
        const m = media && media.get(req.params.id);
        if (!m) return res.status(404).json({ error: 'Не найдено' });
        res.set('Content-Type', m.mime);
        res.set('Cache-Control', 'private, max-age=86400');
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        // sendFile сам обрабатывает Range — без него видео не перематывается в Safari
        res.sendFile(m.path, { cacheControl: false, headers: { 'Content-Type': m.mime } }, (e) => { if (e && !res.headersSent) res.status(404).end(); });
    }

    return { siteGet, siteHeroPhoto, adminSiteGet, adminSiteSave, afishaList, afishaGet, adminAfishaList, adminAfishaGet, adminAfishaSave, adminAfishaDelete, authOptions, recoveryInfo, recoveryCodeNew, emailStart, emailConfirm, emailRemove, resetStart, resetConfirm, accountDelete, passwordChange, reportCreate, tgHook, blocksList, blockSet, adminContentReports, adminContentReportClose, friendsMe, friendsRequest, friendsAccept, friendsDecline, friendRemove, mediaUpload, mediaGet, security, generalLimit, root, healthz, readyz, photoGet, history, clearRoom, exportAll, register, login, logout, rename, me, avatarsByNames, setAvatar, verifyRequest, verifyStatus, verifySubmit, adminVerifyPhoto, adminVerify, adminVerifyRequests, adminOverview, adminMessages, adminDeleteMessage, adminPurgeUser, adminUsers, adminBan, adminVerifyReject, adminListings, adminDeleteListing, adminRequests, adminDeleteRequest, adminImpersonate, supportGuard, adminReports, adminReportClose, adminReviews, adminReviewDelete, servicesList, serviceGet, serviceSave, serviceRepublish, serviceDelete, requestRepublish, listingsMine, listingRepublish, listingBusy, listingConfirm, listingAuto, adminServices, adminServiceDelete, userProfile, myStats, searchesList, searchAdd, searchRemove, reviewsList, reviewSave, reviewDelete, reviewReply, adminAudit, geocodeGet, geocodeReverseGet, weatherGet, adminWeatherGet, adminWeatherSet, adminWeatherRefresh, panel, pushKey, pushSubscribe, pushUnsubscribe, listingsList, listingsMap, listingGet, listingSave, listingDelete, requestsList, requestCreate, requestEdit, requestStatus, requestDelete, requestNotify, favList, favSet, inboxList, inboxRead, inboxPrefs, requestMatches, requestsMatching, requestOffer, requestOffers, requestOfferReject, notFound, onError };
}

function createApp({ express, cors, cfg, store, admin, accounts, listings, requests = null, inbox = null, favorites = null, reviews = null, services = null, afisha = null, site = null, stats = null, searches = null, media = null, dms = null, weather = null, invites = null, limits = null, friends = null, groups = null, adReacts = null, reports = null, mailer = null, geocoder = null, telegram = null, verify = null, photos = null, nsfw = null, weapons = null, limiters, io, push, pushStore, notifier, logger }) {
    const app = express();
    if (cfg.trustProxy) app.set('trust proxy', 1);
    app.disable('x-powered-by');

    const h = createHandlers({ cfg, store, admin, accounts, listings, requests, inbox, favorites, reviews, services, afisha, site, stats, searches, media, dms, weather, invites, limits, friends, groups, adReacts, reports, mailer, geocoder, telegram, verify, photos, nsfw, weapons, limiters, io, push, pushStore, notifier, logger });
    app.use(cors({
        origin: (origin, cb) => cb(null, !origin || isOriginAllowed(origin, cfg)),
        methods: ['GET', 'POST', 'DELETE'],
        allowedHeaders: ['Authorization', 'Content-Type']
    }));
    app.use(h.security);
    app.get('/healthz', h.healthz);   // без лимита: им пользуется мониторинг Render
    app.get('/readyz', h.readyz);
    app.get('/api/media/:id', h.mediaGet);   // видео скачивается кусками (Range) — общий лимит ему не нужен
    app.get('/api/photo/:name', h.photoGet); // фото объявлений: лента грузит десятки картинок сразу, общий лимит им тоже не нужен
    app.use(h.generalLimit);
    app.get('/', h.root);
    app.get('/api/messages/:room', h.history);
    app.delete('/api/messages/:room', h.clearRoom);
    app.get('/api/admin/export', h.exportAll);
    app.get('/admin', h.panel('html'));
    app.get('/admin/admin.js', h.panel('js'));
    app.get('/admin/admin.css', h.panel('css'));
    // афиша: в теле картинка, поэтому лимит больше общего; маршрут стоит раньше общего разбора тела
    app.post('/api/admin/afisha', express.json({ limit: '800kb' }), h.adminAfishaSave);
    app.post('/api/admin/site', express.json({ limit: '800kb' }), h.adminSiteSave);
    app.use('/api/admin', express.json({ limit: '2kb' }));
    app.get('/api/admin/site', h.adminSiteGet);
    app.get('/api/admin/afisha', h.adminAfishaList);
    app.get('/api/admin/afisha/:id', h.adminAfishaGet);
    app.delete('/api/admin/afisha/:id', h.adminAfishaDelete);
    app.post('/api/admin/verify', h.adminVerify);
    app.post('/api/admin/verify-reject', h.adminVerifyReject);
    app.get('/api/admin/verify-requests', h.adminVerifyRequests);
    app.get('/api/admin/verify-photo', h.adminVerifyPhoto);
    app.get('/api/admin/overview', h.adminOverview);
    app.get('/api/admin/messages/:room', h.adminMessages);
    app.delete('/api/admin/messages/:room/:id', h.adminDeleteMessage);
    app.post('/api/admin/purge-user', h.adminPurgeUser);
    app.get('/api/admin/users', h.adminUsers);
    app.post('/api/admin/ban', h.adminBan);
    app.get('/api/admin/listings', h.adminListings);
    app.delete('/api/admin/listings/:id', h.adminDeleteListing);
    app.get('/api/admin/reviews', h.adminReviews);
    app.delete('/api/admin/reviews/:id', h.adminReviewDelete);
    app.get('/api/admin/services', h.adminServices);
    app.delete('/api/admin/services/:id', h.adminServiceDelete);
    app.post('/api/admin/impersonate', h.adminImpersonate);
    app.get('/api/admin/requests', h.adminRequests);
    app.delete('/api/admin/requests/:id', h.adminDeleteRequest);
    app.get('/api/admin/audit', h.adminAudit);
    app.get('/api/site', h.siteGet);
    app.get('/api/site/hero', h.siteHeroPhoto);
    app.get('/api/afisha', h.afishaList);
    app.get('/api/afisha/:id', h.afishaGet);
    app.get('/api/weather', h.weatherGet);
    app.get('/api/geocode', h.geocodeGet);
    app.get('/api/geocode/reverse', h.geocodeReverseGet);
    app.use('/api', h.supportGuard);
    app.get('/api/admin/weather', h.adminWeatherGet);
    app.post('/api/admin/weather', express.json({ limit: '1kb' }), h.adminWeatherSet);
    app.post('/api/admin/weather/refresh', h.adminWeatherRefresh);
    app.get('/api/admin/reports', h.adminReports);
    app.post('/api/admin/reports/:id/close', h.adminReportClose);
    app.get('/api/verify', h.verifyStatus);
    app.post('/api/verify', express.json({ limit: '700kb' }), h.verifySubmit);
    app.use('/api/auth', express.json({ limit: '2kb' }));
    app.post('/api/auth/register', h.register);
    app.post('/api/auth/login', h.login);
    app.post('/api/auth/logout', h.logout);
    app.post('/api/auth/rename', h.rename);
    app.post('/api/auth/avatar', h.setAvatar);
    app.post('/api/auth/verify-request', h.verifyRequest);
    app.get('/api/auth/me', h.me);
    app.delete('/api/auth/account', express.json({ limit: '1kb' }), h.accountDelete);
    app.post('/api/auth/password', express.json({ limit: '1kb' }), h.passwordChange);
    app.get('/api/auth/options', h.authOptions);
    app.get('/api/auth/recovery', h.recoveryInfo);
    app.post('/api/auth/recovery-code', h.recoveryCodeNew);
    app.post('/api/auth/email', h.emailStart);
    app.post('/api/auth/email/confirm', h.emailConfirm);
    app.delete('/api/auth/email', h.emailRemove);
    app.post('/api/auth/reset', h.resetStart);
    app.post('/api/auth/reset/confirm', h.resetConfirm);
    app.post('/api/reports', express.json({ limit: '2kb' }), h.reportCreate);
    app.post('/api/tg/:secret', express.json({ limit: '20kb' }), h.tgHook);
    app.get('/api/blocks', h.blocksList);
    app.post('/api/blocks', express.json({ limit: '1kb' }), h.blockSet);
    app.get('/api/admin/content-reports', h.adminContentReports);
    app.post('/api/admin/content-reports/:id/close', express.json({ limit: '1kb' }), h.adminContentReportClose);
    app.get('/api/avatars', h.avatarsByNames);
    app.get('/api/push/key', h.pushKey);
    app.use('/api/push', express.json({ limit: '4kb' }));
    app.post('/api/push/subscribe', h.pushSubscribe);
    app.post('/api/push/unsubscribe', h.pushUnsubscribe);
    app.post('/api/media/video', express.raw({ type: ['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/ogg', 'image/jpeg', 'image/png', 'image/webp'], limit: '7mb' }), h.mediaUpload);
    app.get('/api/profile', h.userProfile);
    app.get('/api/my/stats', h.myStats);
    app.get('/api/searches', h.searchesList);
    app.post('/api/searches', express.json({ limit: '2kb' }), h.searchAdd);
    app.delete('/api/searches/:id', h.searchRemove);
    app.get('/api/listings', h.listingsList);
    app.get('/api/listings/map', h.listingsMap);
    app.get('/api/listings/mine', h.listingsMine);
    // Друзья: список, заявки, удаление (номер аккаунта и кулдаун публикаций — в том же ответе)
    app.get('/api/friends', h.friendsMe);
    app.post('/api/friends/request', express.json({ limit: '2kb' }), h.friendsRequest);
    app.post('/api/friends/:id/accept', express.json({ limit: '1kb' }), h.friendsAccept);
    app.post('/api/friends/:id/decline', express.json({ limit: '1kb' }), h.friendsDecline);
    app.delete('/api/friends/:id', h.friendRemove);
    app.get('/api/invites/me', h.friendsMe);                     // старый адрес — для совместимости
    app.get('/api/listings/:id', h.listingGet);
    app.get('/api/listings/:id/reviews', h.reviewsList);
    app.post('/api/listings/:id/reviews', express.json({ limit: '4kb' }), h.reviewSave);
    app.post('/api/reviews/:id/reply', express.json({ limit: '2kb' }), h.reviewReply);
    app.delete('/api/reviews/:id', h.reviewDelete);
    app.post('/api/listings', express.json({ limit: '10mb' }), h.listingSave);
    app.post('/api/listings/:id/busy', express.json({ limit: '20kb' }), h.listingBusy);
    app.post('/api/listings/:id/republish', express.json({ limit: '1kb' }), h.listingRepublish);
    app.post('/api/listings/:id/confirm', express.json({ limit: '1kb' }), h.listingConfirm);
    app.post('/api/listings/:id/auto', express.json({ limit: '1kb' }), h.listingAuto);
    app.get('/api/services', h.servicesList);
    app.get('/api/services/:id', h.serviceGet);
    app.post('/api/services', express.json({ limit: '3mb' }), h.serviceSave);
    app.post('/api/services/:id/republish', express.json({ limit: '1kb' }), h.serviceRepublish);
    app.delete('/api/services/:id', h.serviceDelete);
    app.delete('/api/listings/:id', h.listingDelete);
    app.get('/api/notifications', h.inboxList);
    app.post('/api/notifications/read', express.json({ limit: '4kb' }), h.inboxRead);
    app.post('/api/notifications/prefs', express.json({ limit: '1kb' }), h.inboxPrefs);
    app.get('/api/favorites', h.favList);
    app.post('/api/favorites', express.json({ limit: '1kb' }), h.favSet);
    app.get('/api/requests', h.requestsList);
    app.get('/api/requests/matching', h.requestsMatching);
    app.get('/api/requests/:id/matches', h.requestMatches);
    app.get('/api/requests/:id/offers', h.requestOffers);
    app.post('/api/requests/:id/offers', express.json({ limit: '2kb' }), h.requestOffer);
    app.post('/api/requests/:id/offers/:oid/reject', express.json({ limit: '1kb' }), h.requestOfferReject);
    app.post('/api/requests', express.json({ limit: '8kb' }), h.requestCreate);
    app.post('/api/requests/:id/notify', express.json({ limit: '1kb' }), h.requestNotify);
    app.post('/api/requests/:id/republish', express.json({ limit: '1kb' }), h.requestRepublish);
    app.post('/api/requests/:id/status', express.json({ limit: '2kb' }), h.requestStatus);
    app.post('/api/requests/:id', express.json({ limit: '8kb' }), h.requestEdit);
    app.delete('/api/requests/:id', h.requestDelete);
    app.use(h.notFound);
    app.use(h.onError);
    return app;
}

module.exports = { createApp, createHandlers };
