'use strict';
// ============================================
// Приглашения друзей, поднятия в топ и кулдаун публикаций.
//
// Лимиты (жильё, работа, поездки, развлечения):
//  • новая карточка — не чаще раза в 2 часа, кулдаун общий на все разделы;
//    правка, «вернуть в ленту» и поднятие кулдаун не трогают;
//  • всего 20 карточек: активные + на модерации; «Снято» и варианты не считаются.
//
// Поднятия в топ:
//  • 5 засчитанных друзей → 1 поднятие, шкала сбрасывается на 0/5;
//  • 6-й друг → 1/5, 7-й → 2/5, … 10-й → второе поднятие;
//  • от друзей копится не больше 3 непотраченных; если шкала 5/5 и запас полон — ждём,
//    а после траты одного сразу выдаём накопленное;
//  • приветственный бонус (1 поднятие) выдаётся только при регистрации и в лимит 3 не входит.
//
// Хранилище — invites.json (коды и друзья), поднятия и шкала — в accounts.json.
// ============================================
const crypto = require('crypto');
const fsp = require('fs').promises;
const path = require('path');
const { JsonFile } = require('./jsonfile');

const SECTIONS = ['housing', 'work', 'trips', 'services'];
const FRIENDS_PER_BUMP = 5;                     // 5 друзей = 1 поднятие
const MAX_FRIEND_BUMPS = 3;                     // больше 3 непотраченных от друзей не копится
const COOLDOWN_MS = 2 * 3600 * 1000;            // между новыми публикациями (общий на все разделы)
const MAX_CARDS = 20;                           // всего карточек: активные + на модерации
const MAX_PENDING = 30;                         // сколько регистраций по одной ссылке храним
const CODE_RE = /^[A-Z2-9]{6,10}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
    const b = crypto.randomBytes(7);
    let s = '';
    for (let i = 0; i < 7; i++) s += ALPHABET[b[i] % ALPHABET.length];
    return s;
}

class InviteStore {
    constructor({ dataDir, accounts, limits, now = Date.now, logger = console, fsImpl }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'invites.json'), fsImpl });
        this.dataDir = dataDir;
        this.accounts = accounts;
        this.limits = limits;
        this.now = now;
        this.logger = logger;
        this.data = { codes: {}, refs: {} };
        this.byCode = new Map();
    }

    async init() {
        const d = await this.file.load({});
        this.data = { codes: d.codes || {}, refs: d.refs || {} };
        for (const [uid, code] of Object.entries(this.data.codes)) this.byCode.set(code, uid);
    }

    async flush() {
        try { await this.file.save(this.data); return true; }
        catch (e) { this.logger.error?.(`invites: ${e.code || e.message}`); return false; }
    }

    // ---- код приглашения ----
    async ensureCode(userId) {
        let code = this.data.codes[userId];
        if (code) return code;
        do { code = newCode(); } while (this.byCode.has(code));
        this.data.codes[userId] = code;
        this.byCode.set(code, userId);
        if (!(await this.flush())) { delete this.data.codes[userId]; this.byCode.delete(code); return null; }
        return code;
    }

    resolve(rawCode) {
        const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
        return CODE_RE.test(code) ? (this.byCode.get(code) || null) : null;
    }

    // ---- кулдаун публикаций ----
    // Сколько осталось ждать: 0 — можно публиковать. Время последней публикации живёт в аккаунте.
    cooldown(userId) {
        const lastAt = this.accounts && this.accounts.lastPublishedAt ? this.accounts.lastPublishedAt(userId) : 0;
        const waitMs = lastAt ? Math.max(0, lastAt + COOLDOWN_MS - this.now()) : 0;
        return { waitMs, lastAt };
    }

    async markPublished(userId) {
        if (!this.accounts || !this.accounts.markPublished) return false;
        return this.accounts.markPublished(userId, this.now());
    }

    // ---- сколько карточек занято (активные + на модерации) ----
    // «Снято» (archived/closed/expired) и варианты (units) не считаются.
    countCards(userId, stores = {}) {
        let n = 0;
        try {
            const { listings } = stores;
            if (listings && listings.raws) n += listings.raws().filter(l => l.ownerId === userId).length;   // raws() — только активные
        } catch (e) { this.logger.error?.(`count listings: ${e.message}`); }
        try {
            const { requests } = stores;
            if (requests && requests.data && requests.data.requests) {
                n += Object.values(requests.data.requests)
                    .filter(r => r && r.ownerId === userId && (!requests._status || requests._status(r) === 'active')).length;
            }
        } catch (e) { this.logger.error?.(`count requests: ${e.message}`); }
        try {
            const { services } = stores;
            if (services && services.data && services.data.services) {
                n += Object.values(services.data.services)
                    .filter(s => s && s.ownerId === userId && (!services.statusOf || services.statusOf(s) === 'active')).length;
            }
        } catch (e) { this.logger.error?.(`count services: ${e.message}`); }
        return n;
    }


    // ---- друзья ----
    // Привязка нового аккаунта к тому, кто его пригласил. Один раз и только пока друг не опубликовал карточку.
    async attach(friendId, rawCode) {
        const inviter = this.resolve(rawCode);
        if (!inviter || inviter === friendId) return false;
        if (this.data.refs[friendId]) return false;
        if (this._of(inviter).length >= MAX_PENDING) return false;
        this.data.refs[friendId] = { by: inviter, at: this.now(), done: 0 };
        if (!(await this.flush())) { delete this.data.refs[friendId]; return false; }
        return true;
    }

    // Друг опубликовал карточку: засчитываем и двигаем шкалу пригласившего.
    // Возвращает { inviterId, counted, bump, scale } при первом засчёте, иначе null.
    async qualify(friendId) {
        const r = this.data.refs[friendId];
        if (!r || r.done) return null;
        r.done = this.now();
        if (!(await this.flush())) { r.done = 0; return null; }
        const progress = await this._progress(r.by, friendId);
        return { inviterId: r.by, counted: true, ...progress };
    }

    // Шкала друзей: 5 → поднятие и сброс; при полном запасе (3) копим 5/5
    async _progress(inviterId, friendId) {
        if (!this.accounts || !this.accounts.setFriendScale) return { bump: false, scale: 0 };
        const next = this.accounts.friendScaleOf(inviterId) + 1;
        if (next < FRIENDS_PER_BUMP) {
            await this.accounts.setFriendScale(inviterId, next);
            return { bump: false, scale: next };
        }
        if (this.accounts.bumpCount(inviterId) < MAX_FRIEND_BUMPS) {
            const b = await this.accounts.addBump(inviterId, { source: 'friend', friendId });
            await this.accounts.setFriendScale(inviterId, 0);
            return { bump: !!b, scale: 0 };
        }
        await this.accounts.setFriendScale(inviterId, FRIENDS_PER_BUMP);   // ждём, пока освободится место
        return { bump: false, scale: FRIENDS_PER_BUMP, pending: true };
    }

    _of(inviterId) {
        return Object.entries(this.data.refs).filter(([, r]) => r.by === inviterId).map(([id, r]) => ({ id, ...r }));
    }
    _doneOf(inviterId) { return this._of(inviterId).filter(x => x.done).sort((a, b) => a.done - b.done); }

    // Сколько друзей засчитано всего (для профиля и подсказок)
    friendsCount(userId) { return this._doneOf(userId).length; }

    friendsOf(userId) {
        return this._of(userId).sort((a, b) => a.at - b.at).map(x => {
            const u = this.accounts && this.accounts.byId(x.id);
            return { name: u ? u.name : 'Друг', done: !!x.done };
        });
    }


    // ---- поднятия ----
    // Тратим одно поднятие. Если шкала 5/5 и запас не полон — сразу выдаём накопленное.
    async spendBump(userId) {
        if (!this.accounts || !this.accounts.spendBump) return null;
        const spent = await this.accounts.spendBump(userId);
        if (!spent) return null;
        let granted = null;
        if (this.accounts.friendScaleOf(userId) >= FRIENDS_PER_BUMP && this.accounts.bumpCount(userId) < MAX_FRIEND_BUMPS) {
            granted = await this.accounts.addBump(userId, { source: 'friend', friendId: null });
            if (granted) await this.accounts.setFriendScale(userId, 0);
        }
        return { spent, granted };
    }

    // Строка в data/audit.log: top <user> <listing> <source> <friendId|-> <time>
    async auditTop(userId, cardId, source, friendId) {
        const line = `top ${userId} ${cardId} ${source} ${friendId || '-'} ${new Date(this.now()).toISOString()}\n`;
        try {
            await fsp.mkdir(this.dataDir, { recursive: true });
            await fsp.appendFile(path.join(this.dataDir, 'audit.log'), line, 'utf-8');
        } catch (e) { this.logger.error?.(`audit top: ${e.code || e.message}`); }
    }

    // Всё, что нужно профилю: шкала, поднятия, кулдаун, сколько карточек занято
    state(userId, stores = {}) {
        const cd = this.cooldown(userId);
        const bumps = this.accounts && this.accounts.bumpsOf ? this.accounts.bumpsOf(userId) : [];
        return {
            friendScale: this.accounts && this.accounts.friendScaleOf ? this.accounts.friendScaleOf(userId) : 0,
            friendsPerBump: FRIENDS_PER_BUMP,
            maxFriendBumps: MAX_FRIEND_BUMPS,
            friends: this.friendsCount(userId),
            bumpsLeft: bumps.length,
            bumpsFromFriends: bumps.filter(b => b.source === 'friend').length,
            welcomeBump: !!(this.accounts && this.accounts.welcomeAvailable && this.accounts.welcomeAvailable(userId)),
            cardsCount: this.countCards(userId, stores),
            maxCards: MAX_CARDS,
            cooldownMs: cd.waitMs,
            lastPublishedAt: cd.lastAt
        };
    }

    // ---- удаление аккаунта ----
    // Код приглашения и записи друзей удаляются; поднятия живут в аккаунте и удаляются вместе с ним
    async eraseUser(userId) {
        const code = this.data.codes[userId], ref = this.data.refs[userId];
        if (code === undefined && ref === undefined) return 0;
        delete this.data.codes[userId]; delete this.data.refs[userId];
        if (code) this.byCode.delete(code);
        if (!(await this.flush())) {
            if (code !== undefined) { this.data.codes[userId] = code; this.byCode.set(code, userId); }
            if (ref !== undefined) this.data.refs[userId] = ref;
            throw new Error('STORE_UNAVAILABLE');
        }
        return 1;
    }

    // Счётчиков по дням больше нет; метод оставлен, чтобы не менять вызовы на сервере
    sweep() {}
}

module.exports = { InviteStore, SECTIONS, FRIENDS_PER_BUMP, MAX_FRIEND_BUMPS, MAX_CARDS, COOLDOWN_MS };
