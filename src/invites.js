'use strict';
// ============================================
// ПРИГЛАШЕНИЯ: короткий код для регистрации по ссылке (?ref=КОД).
// Больше ничего: ни квот, ни поднятий, ни шкалы друзей — друзья живут в friends.js.
// Хранилище — invites.json: { codes: { userId: КОД }, refs: { userId: { by, at } } }.
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');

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

    // ---- кто кого привёл (только для статистики, бонусов нет) ----
    async attach(friendId, rawCode) {
        const inviter = this.resolve(rawCode);
        if (!inviter || inviter === friendId) return false;
        if (this.data.refs[friendId]) return false;
        if (this._of(inviter).length >= MAX_PENDING) return false;
        this.data.refs[friendId] = { by: inviter, at: this.now() };
        if (!(await this.flush())) { delete this.data.refs[friendId]; return false; }
        return true;
    }

    invitedBy(userId) { const r = this.data.refs[userId]; return r ? r.by : null; }
    _of(inviterId) { return Object.entries(this.data.refs).filter(([, r]) => r.by === inviterId).map(([id, r]) => ({ id, ...r })); }
    // Сколько человек пришло по ссылке (для профиля и статистики)
    invitedCount(userId) { return this._of(userId).length; }

    // ---- удаление аккаунта ----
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

    sweep() {}
}

module.exports = { InviteStore, MAX_PENDING, CODE_RE };
