'use strict';
// ============================================
// Socket.IO: события, проверки, лимиты.
// Логика не зависит от настоящей библиотеки (io и socket передаются
// снаружи), поэтому проверяется тестами с поддельными объектами.
//
// Общие комнаты (совместимы с прежним клиентом):
//   клиент -> сервер: join-room, leave-room, send-message, react
//   сервер -> клиент: room-history, new-message, reaction-update, room-cleared,
//                     server-hello {protocol:2}, send-error
// Личные сообщения (только для вошедших в аккаунт):
//   dm-open, dm-list, dm-history, dm-send, dm-read, dm-block, dm-report  (все с ack);  сервер -> dm-message, dm-read
// Событие clear-room УДАЛЕНО: удалять сообщения через сокет нельзя.
// ============================================

const crypto = require('crypto');
const { getClientIp } = require('./net');
const { isOriginAllowed } = require('./config');
const { fail, validateSend, avatarFor, isValidRoom, normalizeName, REACTIONS } = require('./validate');
const { StoreError } = require('./store');
const { nameKey } = require('./accounts');
const { cleanAd } = require('./groups');

const KNOWN_EVENTS = new Set([
    'join-room', 'leave-room', 'send-message', 'react',
    'dm-open', 'dm-list', 'dm-history', 'dm-send', 'dm-react', 'dm-delete', 'dm-read', 'dm-block', 'dm-report',
    'group-create', 'group-photo', 'group-list', 'group-open', 'group-send', 'group-react',
    'group-invite', 'group-join', 'group-leave', 'ad-reactions', 'ad-react',
    'lt-invite', 'lt-accept', 'lt-decline', 'lt-cancel', 'lt-part', 'lt-stop',
    'lt-start', 'lt-final'   // старые события: принимаем молча, чтобы закэшированные клиенты не рвались
]);

function newMessageId() {
    return 'msg_' + Date.now() + '_' + crypto.randomBytes(6).toString('hex');
}

function createSocketLayer({ io, cfg, store, accounts, dms, groups, adReacts, limiters, notifier = null, logger = console, now = Date.now, newId = newMessageId }) {
    const ping = (ids, payload) => { if (notifier) notifier.notify(ids, payload); };
    const conns = new Map(); // ip -> число соединений
    // онлайн-диалог (речь в текст): состояние общее для всех соединений пользователя, а не для одного сокета
    const ltInvites = new Map();    // convId -> { convId, fromId, toId, time }
    const ltSessions = new Map();   // userId -> { convId, peerId }
    const ltRate = new Map();       // userId -> время последней части фразы
    const ltInvRate = new Map();    // userId -> время последнего приглашения

    function allowRequest(req, cb) {
        const origin = req.headers && req.headers.origin;
        if (!isOriginAllowed(origin, cfg)) return cb('origin not allowed', false);
        const ip = getClientIp({ headers: req.headers, address: req.socket && req.socket.remoteAddress }, cfg.trustProxy);
        if (!limiters.connect.hit(ip).ok) return cb('too many connections', false);
        cb(null, true);
    }

    function onConnection(socket) {
        const ip = getClientIp(socket.handshake, cfg.trustProxy);
        const current = conns.get(ip) || 0;
        if (current >= cfg.limits.maxConnectionsPerIp) {
            logger.warn?.('Отклонено соединение: слишком много с одного адреса');
            socket.disconnect(true);
            return;
        }
        conns.set(ip, current + 1);

        // Аккаунт определяется по токену, а не по тому, что пишет клиент
        const token = socket.handshake && socket.handshake.auth && socket.handshake.auth.token;
        const authed = accounts && token ? accounts.authenticate(token) : null;
        const account = authed && !authed.support ? authed : null;   // режим поддержки: без личных комнат и переписки
        if (account) { socket.join('user:' + account.id); if (notifier) notifier.connected(account.id); }

        const state = { joined: new Set(), violations: 0, lastText: '', lastTextAt: 0 };

        function violation(reason) {
            state.violations++;
            if (state.violations >= cfg.limits.violationLimit) {
                logger.warn?.(`Отключён за нарушения (${reason})`);
                socket.disconnect(true);
            }
        }

        function reply(ack, result) {
            if (typeof ack === 'function') ack(result);
            else if (!result.ok) socket.emit('send-error', { code: result.code, message: result.message });
        }

        function rateOk(ack) {
            if (!limiters.msgSocket.hit(socket.id).ok || !limiters.msgIp.hit(ip).ok) {
                violation('msg-rate');
                reply(ack, fail('RATE_LIMITED'));
                return false;
            }
            return true;
        }

        socket.emit('server-hello', { protocol: 2, user: account ? { id: account.id, name: account.name, verified: !!account.verified, verifs: account.verifs } : null });

        socket.onAny((event) => {
            if (!KNOWN_EVENTS.has(event)) violation('unknown-event');
        });

        // ---------------- общие комнаты ----------------
        const viewerKey = () => account ? 'u' + account.id : null;

        socket.on('join-room', (room, ack) => {
            if (!limiters.joinSocket.hit(socket.id).ok) { violation('join-rate'); return reply(ack, fail('RATE_LIMITED')); }
            if (!isValidRoom(room, cfg.rooms)) { violation('bad-room'); return reply(ack, fail('INVALID_ROOM')); }
            socket.join(room);
            state.joined.add(room);
            const { messages } = store.getHistory(room, { limit: cfg.limits.historyDefault, viewer: viewerKey() });
            socket.emit('room-history', messages);
            if (typeof ack === 'function') ack({ ok: true, room });
        });

        socket.on('leave-room', (room) => {
            if (!isValidRoom(room, cfg.rooms)) return;
            socket.leave(room);
            state.joined.delete(room);
        });

        socket.on('send-message', async (data, ack) => {
            try {
                if (!rateOk(ack)) return;

                // Вошедший пользователь пишет под именем своего аккаунта
                if (account && data && typeof data === 'object' && !Array.isArray(data)) data = { ...data, user: account.name };

                const v = validateSend(data, cfg.limits, cfg.rooms);
                if (!v.ok) {
                    if (v.code === 'BAD_PAYLOAD' || v.code === 'INVALID_ROOM') violation(v.code);
                    return reply(ack, v);
                }
                const { room, user, text, image, clientId, replyTo } = v.value;
                if (!cfg.roomChat && !(cfg.chatRooms || []).includes(room)) return reply(ack, fail('CARDS_ONLY'));

                // Гость не может писать под именем зарегистрированного человека
                if (!account && accounts && accounts.isNameTaken(nameKey(user))) return reply(ack, fail('NAME_TAKEN'));

                if (!state.joined.has(room)) {
                    if (!clientId && typeof ack !== 'function') {
                        socket.join(room);
                        state.joined.add(room);
                    } else {
                        return reply(ack, fail('NOT_IN_ROOM'));
                    }
                }

                const key = clientId ? `${room}|${clientId}` : null;
                const isRetry = key && store.isKnown(key);

                if (!isRetry) {
                    if (image && !limiters.imgIp.hit(ip).ok) return reply(ack, fail('RATE_LIMITED'));
                    if (text && !image) {
                        const norm = text.toLowerCase();
                        if (norm === state.lastText && now() - state.lastTextAt < cfg.limits.dupWindowMs) {
                            return reply(ack, fail('DUPLICATE_TEXT'));
                        }
                    }
                }

                const message = { id: newId(), user, text, avatar: avatarFor(user), image, time: now() };
                if (replyTo) {
                    const src = store.findMessage(room, replyTo);
                    if (src) {
                        message.reply = {
                            id: src.id, user: String(src.user || '').slice(0, 40),
                            text: src.text ? String(src.text).slice(0, 100) : (src.image ? '📷 Фото' : '')
                        };
                    }
                }
                if (!message.reply && data && data.replyAd) {
                    const ad = cleanAd(data.replyAd);
                    if (ad) message.reply = { id: 'ad_' + ad.id, user: 'Объявление', text: ad.title.slice(0, 100) };
                }
                const res = await store.append(room, message, key);

                if (!res.duplicate) {
                    state.lastText = text.toLowerCase();
                    state.lastTextAt = now();
                    io.to(room).emit('new-message', { ...store.publicView(res.message), room });
                    // ответили на сообщение зарегистрированного человека — сообщаем ему
                    if (message.reply && !String(message.reply.id).startsWith('ad_') && accounts) {
                        const target = accounts.findByKey(nameKey(message.reply.user));
                        if (target && !(account && target.id === account.id)) {
                            ping([target.id], { kind: 'reply', title: user + ' ответил(а) вам', body: text || '📷 Фото', open: 'room:' + room, tag: 'reply:' + room });
                        }
                    }
                }
                reply(ack, { ok: true, id: res.message.id, time: res.message.time, duplicate: res.duplicate });
            } catch (err) {
                if (err instanceof StoreError) {
                    return reply(ack, fail(err.code === 'STORE_FULL' ? 'STORE_FULL' : 'STORE_UNAVAILABLE'));
                }
                logger.error?.(`send-message: ${err && err.message}`);
                reply(ack, fail('SERVER_ERROR'));
            }
        });

        // Реакция: повторное нажатие снимает её
        socket.on('react', async (data, ack) => {
            try {
                if (!limiters.reactSocket.hit(socket.id).ok || !limiters.reactIp.hit(ip).ok) {
                    violation('react-rate');
                    return reply(ack, fail('RATE_LIMITED'));
                }
                if (!data || typeof data !== 'object' || !isValidRoom(data.room, cfg.rooms) ||
                    typeof data.id !== 'string' || data.id.length > 80 || !REACTIONS.includes(data.emoji)) {
                    violation('bad-react');
                    return reply(ack, fail('BAD_REACTION'));
                }
                if (!state.joined.has(data.room)) return reply(ack, fail('NOT_IN_ROOM'));

                let voter;
                if (account) voter = 'u' + account.id;
                else {
                    const n = normalizeName(data.user, cfg.limits);
                    if (!n.ok) return reply(ack, n);
                    if (accounts && accounts.isNameTaken(nameKey(n.value))) return reply(ack, fail('NAME_TAKEN'));
                    voter = 'g' + nameKey(n.value);
                }
                const r = await store.react(data.room, data.id, data.emoji, voter);
                io.to(data.room).emit('reaction-update', { room: data.room, id: data.id, reactions: r.counts });
                reply(ack, { ok: true, reactions: r.counts, mine: r.mine });
            } catch (err) {
                if (err instanceof StoreError) {
                    return reply(ack, fail(err.code === 'STORE_UNAVAILABLE' ? 'STORE_UNAVAILABLE' : err.code));
                }
                logger.error?.(`react: ${err && err.message}`);
                reply(ack, fail('SERVER_ERROR'));
            }
        });

        // ---------------- личные сообщения ----------------
        const needAuth = (ack) => {
            if (account && dms) return true;
            reply(ack, fail('AUTH_REQUIRED'));
            return false;
        };

        socket.on('dm-open', async (data, ack) => {
            try {
                if (!needAuth(ack)) return;
                if (!limiters.joinSocket.hit(socket.id).ok) return reply(ack, fail('RATE_LIMITED'));
                if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
                // peerId — диалог с другом по id аккаунта (без объявления); иначе — с хозяином объявления
                if (data.peerId) return reply(ack, await dms.openPeer(account, String(data.peerId)));
                reply(ack, await dms.open(account, data.ownerName, { id: data.adId, title: data.adTitle }));
            } catch (e) { logger.error?.(`dm-open: ${e && e.message}`); reply(ack, fail('SERVER_ERROR')); }
        });

        socket.on('dm-list', (ack) => {
            if (typeof ack !== 'function') return;
            if (!needAuth(ack)) return;
            ack({ ok: true, convs: dms.list(account) });
        });

        socket.on('dm-history', (data, ack) => {
            if (typeof ack !== 'function') return;
            if (!needAuth(ack)) return;
            if (!limiters.joinSocket.hit(socket.id).ok) return ack(fail('RATE_LIMITED'));
            if (!data || typeof data !== 'object') return ack(fail('BAD_PAYLOAD'));
            const before = typeof data.before === 'string' && data.before.length < 80 ? data.before : null;
            ack(dms.history(account, data.convId, { limit: cfg.limits.historyDefault, before }));
        });

        socket.on('dm-send', async (data, ack) => {
            try {
                if (!needAuth(ack)) return;
                if (!rateOk(ack)) return;
                if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
                const res = await dms.send(account, data.convId, data.text, data.clientId === undefined ? null : data.clientId, data.video || null, data.voice || null, data.photo || null, data.replyTo || null);
                if (!res.ok) return reply(ack, res);
                if (!res.duplicate) {
                    for (const id of new Set(res.recipients)) io.to('user:' + id).emit('dm-message', res.message);
                    ping(res.recipients.filter(id => id !== account.id), { kind: 'dm', title: account.name, body: res.message.video ? 'Видеосообщение' : (res.message.voice ? 'Голосовое сообщение' : (res.message.photo ? '📷 ' + (res.message.text || 'Фото') : res.message.text)), open: 'dm:' + data.convId, tag: 'dm:' + data.convId });
                }
                reply(ack, { ok: true, id: res.message.id, time: res.message.time, duplicate: !!res.duplicate });
            } catch (e) { logger.error?.(`dm-send: ${e && e.message}`); reply(ack, fail('SERVER_ERROR')); }
        });

        const safe = (name, fn) => async (...args) => {
            const ack = args[args.length - 1];
            try { await fn(...args); }
            catch (e) { logger.error?.(`${name}: ${e && e.message}`); reply(ack, fail('SERVER_ERROR')); }
        };

        // ---------- онлайн-диалог (только друзьям): речь превращается в текст у обоих, в переписку не пишется ----------
        // 1) приглашение → собеседник подтверждает; 2) у обоих открывается окно; 3) текст идёт потоком; 4) «думает» — на клиенте.
        // состояние (ltInvites/ltSessions/ltRate/ltInvRate) живёт в createSocketLayer: у человека может быть несколько устройств

        // проверка: диалог существует, собеседник — друг, блокировок нет
        const ltCheck = (user, convId) => {
            if (!dms || !user || typeof convId !== 'string') return { code: 'BAD_REQUEST' };
            const c = dms._get(user, convId);
            if (!c) return { code: 'NO_CONVERSATION' };
            const peerId = dms._otherId(user, c);
            if (!peerId) return { code: 'NO_CONVERSATION' };
            if (!dms.friends || !dms.friends.areFriends(user.id, peerId)) return { code: 'FRIENDS_ONLY' };
            if (dms._blocked(user.id, peerId) || dms._blocked(peerId, user.id)) return { code: 'BLOCKED' };
            return { peerId };
        };
        const ltMessage = (code) => (code === 'FRIENDS_ONLY' ? 'Онлайн-диалог доступен только друзьям' : 'Не удалось открыть онлайн-диалог');

        socket.on('lt-invite', safe('lt-invite', async (data, ack) => {
            if (!needAuth(ack)) return;
            if (!data || typeof data.convId !== 'string') return reply(ack, fail('BAD_PAYLOAD'));
            const r = ltCheck(account, data.convId);
            if (r.code) return reply(ack, { ok: false, code: r.code, message: ltMessage(r.code) });
            if (ltSessions.has(account.id)) return reply(ack, { ok: false, code: 'ALREADY_LIVE', message: 'Онлайн-диалог уже открыт' });
            const t = now();
            if (t - (ltInvRate.get(account.id) || 0) < 3000) return reply(ack, { ok: false, code: 'RATE_LIMITED', message: 'Подождите пару секунд' });
            ltInvRate.set(account.id, t);
            ltInvites.set(data.convId, { convId: data.convId, fromId: account.id, toId: r.peerId, time: t });
            io.to('user:' + r.peerId).emit('lt-invite', { convId: data.convId, userId: account.id, name: account.name });
            ping([r.peerId], { kind: 'dm', title: account.name, body: 'Онлайн-диалог', open: 'dm:' + data.convId, tag: 'dm:' + data.convId });
            reply(ack, { ok: true });
        }));

        socket.on('lt-accept', safe('lt-accept', async (data, ack) => {
            if (!needAuth(ack)) return;
            const inv = data && ltInvites.get(String(data.convId));
            if (!inv || inv.toId !== account.id) return reply(ack, { ok: false, code: 'NO_INVITE', message: 'Приглашение не найдено' });
            ltInvites.delete(inv.convId);
            ltSessions.set(inv.fromId, { convId: inv.convId, peerId: inv.toId });
            ltSessions.set(inv.toId, { convId: inv.convId, peerId: inv.fromId });
            io.to('user:' + inv.fromId).emit('lt-accept', { convId: inv.convId, userId: account.id, name: account.name });
            reply(ack, { ok: true, convId: inv.convId });
        }));

        socket.on('lt-decline', (data, ack) => {
            const inv = data && ltInvites.get(String(data.convId));
            if (inv && account && inv.toId === account.id) {
                ltInvites.delete(inv.convId);
                io.to('user:' + inv.fromId).emit('lt-decline', { convId: inv.convId });
            }
            reply(ack, { ok: true });
        });

        socket.on('lt-cancel', (data, ack) => {
            const inv = data && ltInvites.get(String(data.convId));
            if (inv && account && inv.fromId === account.id) {
                ltInvites.delete(inv.convId);
                io.to('user:' + inv.toId).emit('lt-decline', { convId: inv.convId });
            }
            reply(ack, { ok: true });
        });

        socket.on('lt-part', (data, ack) => {
            if (!needAuth(ack)) return;
            const st = account && ltSessions.get(account.id);
            if (!st || !data || String(data.convId) !== st.convId) return;   // поток без сессии молча пропускаем: клиент не ждёт ответа
            const text = String(data.text || '').slice(0, 500);
            const t = now();
            if (t - (ltRate.get(account.id) || 0) < 120) return;             // не чаще ~8 раз в секунду
            ltRate.set(account.id, t);
            io.to('user:' + st.peerId).emit('lt-part', { convId: st.convId, userId: account.id, name: account.name, text });
            reply(ack, { ok: true });
        });

        socket.on('lt-stop', (data, ack) => {
            const st = account && ltSessions.get(account.id);
            if (st) {
                ltSessions.delete(account.id);
                ltRate.delete(account.id);
                const peerSt = ltSessions.get(st.peerId);
                if (peerSt && peerSt.convId === st.convId) ltSessions.delete(st.peerId);
                io.to('user:' + st.peerId).emit('lt-stop', { convId: st.convId, userId: account.id });
            }
            reply(ack, { ok: true });
        });

        socket.on('dm-react', safe('dm-react', async (data, ack) => {
            if (!needAuth(ack)) return;
            if (!limiters.reactSocket.hit(socket.id).ok || !limiters.reactIp.hit(ip).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const res = await dms.react(account, data.convId, data.id, data.emoji);
            if (!res.ok) return reply(ack, res);
            for (const [uid, v] of Object.entries(res.byUser)) io.to('user:' + uid).emit('dm-reaction', { convId: data.convId, id: data.id, reactions: v.reactions, mine: v.mine });
            reply(ack, { ok: true, reactions: res.reactions, mine: res.mine });
        }));

        socket.on('dm-delete', safe('dm-delete', async (data, ack) => {
            if (!needAuth(ack)) return;
            reply(ack, await dms.remove(account, data && data.convId));
        }));

        socket.on('dm-read', safe('dm-read', async (data, ack) => {
            if (!needAuth(ack)) return;
            if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const r = await dms.markRead(account, data.convId);
            if (!r.ok) return reply(ack, r);
            if (r.changed && r.otherId) io.to('user:' + r.otherId).emit('dm-read', { convId: data.convId, time: r.time });
            reply(ack, { ok: true });
        }));

        socket.on('dm-block', safe('dm-block', async (data, ack) => {
            if (!needAuth(ack)) return;
            if (!limiters.joinSocket.hit(socket.id).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            reply(ack, await dms.block(account, data.convId, !!data.on));
        }));

        socket.on('dm-report', safe('dm-report', async (data, ack) => {
            if (!needAuth(ack)) return;
            if (!limiters.joinSocket.hit(socket.id).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!data || typeof data !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            reply(ack, await dms.report(account, data.convId, data.reason, data.text));
        }));

        // ---------------- группы друзей ----------------
        const needGroups = (ack) => {
            if (account && groups) return true;
            reply(ack, fail('AUTH_REQUIRED'));
            return false;
        };
        const tellMembers = (ids, event, payload) => {
            for (const id of new Set(ids)) io.to('user:' + id).emit(event, payload);
        };
        socket.on('group-create', safe('group-create', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!limiters.groupCreate.hit(account.id).ok) return reply(ack, fail('RATE_LIMITED'));
            reply(ack, await groups.create(account, d && d.name, d && d.photo));
        }));

        socket.on('group-photo', safe('group-photo', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!limiters.groupCreate.hit(account.id).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!d || typeof d !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const res = await groups.setPhoto(account, d.groupId, d.photo);
            if (!res.ok) return reply(ack, res);
            tellMembers(res.members, 'group-members', { groupId: d.groupId, photo: res.photo });
            reply(ack, { ok: true, photo: res.photo });
        }));

        socket.on('group-list', (ack) => {
            if (typeof ack !== 'function') return;
            if (!needGroups(ack)) return;
            ack({ ok: true, groups: groups.list(account) });
        });

        socket.on('group-open', (d, ack) => {
            if (typeof ack !== 'function') return;
            if (!needGroups(ack)) return;
            if (!limiters.joinSocket.hit(socket.id).ok) return ack(fail('RATE_LIMITED'));
            if (!d || typeof d !== 'object') return ack(fail('BAD_PAYLOAD'));
            const before = typeof d.before === 'string' && d.before.length < 80 ? d.before : null;
            ack(groups.open(account, d.groupId, { before, limit: cfg.limits.historyDefault }));
        });

        socket.on('group-send', safe('group-send', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!rateOk(ack)) return;
            if (!d || typeof d !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const res = await groups.send(account, d.groupId, { text: d.text, replyTo: d.replyTo, ad: d.ad, req: d.req, video: d.video || null, voice: d.voice || null, clientId: d.clientId === undefined ? null : d.clientId });
            if (!res.ok) return reply(ack, res);
            if (!res.duplicate) {
                tellMembers(res.members, 'group-message', res.message);
                const g = groups.list(account).find(x => x.id === d.groupId);
                ping(res.members.filter(id => id !== account.id), { kind: 'group', title: g ? g.name : 'Группа', body: account.name + ': ' + (res.message.text || (res.message.req ? '🔎 Запрос на жильё: ' + (res.message.req.city || '') : res.message.ad ? '🏠 ' + res.message.ad.title : (res.message.video ? 'Видеосообщение' : (res.message.voice ? 'Голосовое сообщение' : '')))), open: 'group:' + d.groupId, tag: 'group:' + d.groupId });
            }
            reply(ack, { ok: true, id: res.message.id, time: res.message.time, duplicate: !!res.duplicate });
        }));

        socket.on('group-react', safe('group-react', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!limiters.reactSocket.hit(socket.id).ok || !limiters.reactIp.hit(ip).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!d || typeof d !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const res = await groups.react(account, d.groupId, d.id, d.emoji);
            if (!res.ok) return reply(ack, res);
            tellMembers(res.members, 'group-reaction', { groupId: d.groupId, id: d.id, reactions: res.reactions });
            reply(ack, { ok: true, reactions: res.reactions, mine: res.mine });
        }));

        socket.on('group-invite', safe('group-invite', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!limiters.groupInvite.hit(account.id).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!d || typeof d !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const res = await groups.invite(account, d.groupId, d.friendId ? { friendId: d.friendId } : d.name);
            if (!res.ok) return reply(ack, res);
            tellMembers(res.members, 'group-members', { groupId: d.groupId, added: res.added });
            io.to('user:' + res.added.id).emit('group-invited', { id: res.group.id, name: res.group.name, by: account.name });
            ping([res.added.id], { kind: 'invite', title: 'Приглашение в группу', body: account.name + ' добавил(а) вас в «' + res.group.name + '»', open: 'group:' + res.group.id, tag: 'invite:' + res.group.id });
            reply(ack, { ok: true, added: res.added });
        }));

        socket.on('group-join', safe('group-join', async (d, ack) => {
            if (!needGroups(ack)) return;
            if (!limiters.groupJoin.hit(ip).ok) return reply(ack, fail('RATE_LIMITED'));
            const res = await groups.join(account, d && d.code);
            if (!res.ok) return reply(ack, res);
            if (res.members) tellMembers(res.members, 'group-members', { groupId: res.group.id, added: { id: account.id, name: account.name } });
            reply(ack, { ok: true, group: res.group, already: !!res.already });
        }));

        socket.on('group-leave', safe('group-leave', async (d, ack) => {
            if (!needGroups(ack)) return;
            const res = await groups.leave(account, d && d.groupId);
            if (!res.ok) return reply(ack, res);
            tellMembers(res.remaining, 'group-members', { groupId: d.groupId, left: { id: account.id, name: account.name } });
            reply(ack, { ok: true });
        }));

        // ---------------- реакции на объявления ----------------
        const adViewer = (userName) => {
            if (account) return { voter: 'u' + account.id };
            const n = normalizeName(userName, cfg.limits);
            if (!n.ok) return { error: n };
            if (accounts && accounts.isNameTaken(nameKey(n.value))) return { error: fail('NAME_TAKEN') };
            return { voter: 'g' + nameKey(n.value) };
        };

        socket.on('ad-reactions', (d, ack) => {
            if (typeof ack !== 'function' || !adReacts) return;
            if (!limiters.joinSocket.hit(socket.id).ok) return ack(fail('RATE_LIMITED'));
            const ids = d && Array.isArray(d.ids) ? d.ids : [];
            const v = account ? { voter: 'u' + account.id } : (d && d.user ? adViewer(d.user) : { voter: null });
            ack({ ok: true, ads: adReacts.many(ids, v.voter || null) });
        });

        socket.on('ad-react', safe('ad-react', async (d, ack) => {
            if (!adReacts) return reply(ack, fail('SERVER_ERROR'));
            if (!limiters.reactSocket.hit(socket.id).ok || !limiters.reactIp.hit(ip).ok) return reply(ack, fail('RATE_LIMITED'));
            if (!d || typeof d !== 'object') return reply(ack, fail('BAD_PAYLOAD'));
            const v = adViewer(d.user);
            if (v.error) return reply(ack, v.error);
            const res = await adReacts.toggle(d.adId, d.emoji, v.voter);
            if (!res.ok) return reply(ack, res);
            for (const r of cfg.rooms) if (r === 'housing' || r.startsWith('housing-')) io.to(r).emit('ad-reaction-update', { adId: d.adId, reactions: res.counts });
            reply(ack, { ok: true, reactions: res.counts, mine: res.mine });
        }));

        socket.on('disconnect', () => {
            if (account && notifier) notifier.disconnected(account.id);
            if (account && accounts && accounts.touch) accounts.touch(account.id, true);
            // онлайн-диалог: закрываем сессию и сообщаем собеседнику
            const lts = account && ltSessions.get(account.id);
            if (lts) {
                ltSessions.delete(account.id);
                ltRate.delete(account.id);
                const peerSt = ltSessions.get(lts.peerId);
                if (peerSt && peerSt.convId === lts.convId) ltSessions.delete(lts.peerId);
                try { io.to('user:' + lts.peerId).emit('lt-stop', { convId: lts.convId }); } catch (e) {}
            }
            if (account) for (const [cid, inv] of ltInvites) if (inv.fromId === account.id || inv.toId === account.id) ltInvites.delete(cid);
            const n = (conns.get(ip) || 1) - 1;
            if (n <= 0) conns.delete(ip); else conns.set(ip, n);
            limiters.msgSocket.delete(socket.id);
            limiters.joinSocket.delete(socket.id);
            limiters.reactSocket.delete(socket.id);
        });
    }

    return { allowRequest, onConnection, connectionCount: (ip) => conns.get(ip) || 0 };
}

module.exports = { createSocketLayer, KNOWN_EVENTS, newMessageId };
