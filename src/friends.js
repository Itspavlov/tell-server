'use strict';
// ============================================
// ДРУЗЬЯ: взаимная связь (A↔B), не подписка.
//  • заявка → принятие; принять может только тот, кому заявку отправили;
//  • если оба отправили заявки друг другу — связь устанавливается сразу;
//  • после отказа этот же человек не может проситься неделю;
//  • удаление — симметричное: диалоги и группы остаются как были.
// Хранилище — friends.json: { links: { 'ид1|ид2': { id, a, b, status, by, at, acceptedAt } } }.
// Никаких бонусов, квот и поднятий — только список друзей.
// ============================================
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { fail } = require('./validate');

const MAX_FRIENDS = 300;            // сколько друзей можно иметь
const MAX_OUTGOING = 50;            // сколько заявок может «висеть» одновременно
const MAX_REQUESTS_DAY = 30;        // сколько заявок можно отправить за сутки
const RETRY_MS = 7 * 86400000;      // после отказа — не раньше недели

const pairKey = (a, b) => (String(a) < String(b) ? a + '|' + b : b + '|' + a);
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

class FriendStore {
    constructor({ dataDir, accounts, now = Date.now, logger = console, fsImpl }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'friends.json'), fsImpl });
        this.accounts = accounts;
        this.now = now;
        this.logger = logger;
        this.data = { links: {} };
        this.day = new Map();       // счётчик заявок по дням: userId → { day, n }
    }

    async init() {
        const d = await this.file.load({ links: {} });
        this.data = { links: d.links && typeof d.links === 'object' ? d.links : {} };
        let n = 0;
        for (const l of Object.values(this.data.links)) if (l && l.status === 'accepted') n++;
        this.logger.info?.(`Друзья: связей ${n}, заявок ${Object.keys(this.data.links).length - n}`);
    }

    async _save() {
        try { await this.file.save(this.data); return true; }
        catch (e) { this.logger.error?.(`friends: ${e.code || e.message}`); return false; }
    }

    _get(a, b) { return this.data.links[pairKey(a, b)] || null; }
    _user(id) { return this.accounts && this.accounts.byId ? this.accounts.byId(id) : null; }

    // Короткая карточка человека для списков: имя, номер аккаунта, аватарка
    peer(id) {
        const u = this._user(id);
        return {
            id,
            name: u ? u.name : 'Гость',
            code: this.accounts && this.accounts.codeOf ? this.accounts.codeOf(id) : '',
            avatar: this.accounts && this.accounts.avatarOf ? this.accounts.avatarOf(id) : ''
        };
    }

    areFriends(a, b) {
        if (!a || !b || a === b) return false;
        const l = this._get(a, b);
        return !!(l && l.status === 'accepted');
    }

    friendIds(userId) {
        return Object.values(this.data.links)
            .filter(l => l && l.status === 'accepted' && (l.a === userId || l.b === userId))
            .map(l => (l.a === userId ? l.b : l.a));
    }

    _countDay(userId) {
        const d = dayKey(this.now());
        const c = this.day.get(userId);
        return c && c.day === d ? c.n : 0;
    }
    _bumpDay(userId) {
        const d = dayKey(this.now());
        const c = this.day.get(userId);
        this.day.set(userId, c && c.day === d ? { day: d, n: c.n + 1 } : { day: d, n: 1 });
    }

    // Заявка в друзья. Возвращает { ok, status:'pending'|'accepted', requestId, peer }
    async request(fromId, toId) {
        if (!fromId || !toId) return fail('USER_NOT_FOUND');
        if (fromId === toId) return fail('FRIENDS_SELF', { message: 'Нельзя добавить в друзья самого себя' });
        if (!this._user(fromId) || !this._user(toId)) return fail('USER_NOT_FOUND');

        const id = pairKey(fromId, toId);
        const link = this.data.links[id];
        if (link && link.status === 'accepted') {
            return { ok: true, status: 'accepted', requestId: id, already: true, peer: this.peer(toId) };
        }
        if (link && link.status === 'pending') {
            if (link.by === fromId) return { ok: true, status: 'pending', requestId: id, already: true, peer: this.peer(toId) };
            const acc = await this.accept(fromId, id);        // он уже прислал заявку — считаем взаимной
            if (!acc.ok) return acc;
            return { ...acc, status: 'accepted', peer: this.peer(toId) };
        }
        if (link && link.status === 'declined' && link.declinedBy === toId) {
            const wait = Math.max(0, (link.declinedAt || 0) + RETRY_MS - this.now());
            if (wait > 0) return fail('REQUEST_COOLDOWN', { waitMs: wait, message: 'Заявку отклонили. Попробуйте позже' });
        }
        if (this.friendIds(fromId).length >= MAX_FRIENDS) return fail('FRIENDS_FULL', { message: 'У вас максимум друзей' });
        const outgoing = Object.values(this.data.links).filter(l => l && l.status === 'pending' && l.by === fromId).length;
        if (outgoing >= MAX_OUTGOING) return fail('TOO_MANY_REQUESTS', { message: 'Слишком много заявок. Дождитесь ответов' });
        if (this._countDay(fromId) >= MAX_REQUESTS_DAY) return fail('RATE_LIMITED', { message: 'Слишком много заявок за сегодня' });

        const prev = link ? { ...link } : null;
        this.data.links[id] = {
            id, a: fromId, b: toId, status: 'pending', by: fromId,
            at: this.now(), acceptedAt: 0, declinedAt: 0, declinedBy: ''
        };
        this._bumpDay(fromId);
        if (!(await this._save())) {
            if (prev) this.data.links[id] = prev; else delete this.data.links[id];
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, status: 'pending', requestId: id, peer: this.peer(toId) };
    }

    // Принять заявку: только адресат, только «висящую»
    async accept(userId, requestId) {
        const l = this.data.links[requestId];
        if (!l) return fail('REQUEST_NOT_FOUND', { message: 'Заявка не найдена' });
        if (l.a !== userId && l.b !== userId) return fail('REQUEST_NOT_FOUND', { message: 'Заявка не найдена' });
        if (l.status === 'accepted') return { ok: true, already: true, peer: this.peer(l.a === userId ? l.b : l.a), requestId };
        if (l.status !== 'pending') return fail('REQUEST_NOT_FOUND', { message: 'Заявка больше не действует' });
        if (l.by === userId) return fail('OWN_REQUEST', { message: 'Это ваша заявка — её принимает другой человек' });

        const prev = { ...l };
        l.status = 'accepted'; l.acceptedAt = this.now();
        if (!(await this._save())) { Object.assign(l, prev); return fail('STORE_UNAVAILABLE'); }
        const peerId = l.a === userId ? l.b : l.a;
        return { ok: true, requestId, peer: this.peer(peerId), friends: this.friendIds(userId).length };
    }


    async decline(userId, requestId) {
        const l = this.data.links[requestId];
        if (!l || (l.a !== userId && l.b !== userId)) return fail('REQUEST_NOT_FOUND', { message: 'Заявка не найдена' });
        if (l.status !== 'pending') return fail('REQUEST_NOT_FOUND', { message: 'Заявка больше не действует' });

        const prev = { ...l };
        l.status = 'declined'; l.declinedAt = this.now(); l.declinedBy = userId;
        if (!(await this._save())) { Object.assign(l, prev); return fail('STORE_UNAVAILABLE'); }
        return { ok: true, requestId };
    }

    // Удалить друга: связь пропадает у обоих, диалоги и группы остаются
    async remove(userId, friendId) {
        if (!userId || !friendId || userId === friendId) return fail('USER_NOT_FOUND');
        const id = pairKey(userId, friendId);
        const l = this.data.links[id];
        if (!l || (l.a !== userId && l.b !== userId) || l.status !== 'accepted') {
            return fail('NOT_FRIENDS', { message: 'Это не ваш друг' });
        }
        const prev = { ...l };
        delete this.data.links[id];
        if (!(await this._save())) { this.data.links[id] = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, peer: this.peer(friendId) };
    }

    // Список: друзья, входящие и исходящие заявки
    list(userId) {
        const friends = [], incoming = [], outgoing = [];
        for (const l of Object.values(this.data.links)) {
            if (!l || (l.a !== userId && l.b !== userId)) continue;
            const other = l.a === userId ? l.b : l.a;
            if (l.status === 'accepted') {
                friends.push({ ...this.peer(other), at: l.acceptedAt || l.at || 0 });
            } else if (l.status === 'pending') {
                if (l.by === userId) outgoing.push({ requestId: l.id, to: this.peer(other), at: l.at || 0 });
                else incoming.push({ requestId: l.id, from: this.peer(other), at: l.at || 0 });
            }
        }
        friends.sort((a, b) => (b.at - a.at) || (a.name < b.name ? -1 : 1));
        incoming.sort((a, b) => b.at - a.at);
        outgoing.sort((a, b) => b.at - a.at);
        return { friends, incoming, outgoing, maxFriends: MAX_FRIENDS };
    }

    // Удаление аккаунта: связи исчезают у обеих сторон
    async eraseUser(userId) {
        let n = 0;
        for (const [id, l] of Object.entries(this.data.links)) {
            if (l && (l.a === userId || l.b === userId)) { delete this.data.links[id]; n++; }
        }
        if (n && !(await this._save())) throw new Error('STORE_UNAVAILABLE');
        return n;
    }
}

module.exports = { FriendStore, MAX_FRIENDS, MAX_OUTGOING, MAX_REQUESTS_DAY, RETRY_MS, pairKey };
