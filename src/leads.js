'use strict';
// ============================================
// «ПОДЕЛИТЬСЯ КЛИЕНТОМ»: A передаёт клиента другу B.
//  • только друзьям (friends.areFriends), себе нельзя;
//  • клиент живёт 24 часа: B может «взять» или «не брать»;
//  • «взять» → создаётся карточка от B с данными клиента (createCard снаружи);
//  • телефон клиента передаётся только если A сам его указал;
//  • история и статусы хранятся, чтобы при спорах было видно, кто кому передал.
// Хранилище — leads.json: { leads: { ld_…: {...} } }.
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { normalizeText, fail } = require('./validate');

const SECTIONS = ['housing', 'work', 'trips', 'services'];
const EXPIRE_MS = 24 * 3600 * 1000;      // сутки на ответ
const MAX_ACTIVE_OUT = 50;               // сколько «висящих» предложений можно иметь
const DUP_MS = 24 * 3600 * 1000;         // одно и то же предложение в сутки — один раз

const numOrNull = (v, min, max) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const i = Math.round(n);
    return i >= min && i <= max ? i : null;
};
const isoOrEmpty = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');

class LeadStore {
    constructor({ dataDir, accounts, friends, now = Date.now, logger = console, fsImpl }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'leads.json'), fsImpl });
        this.accounts = accounts;
        this.friends = friends;
        this.now = now;
        this.logger = logger;
        this.data = { leads: {} };
    }

    async init() {
        const d = await this.file.load({ leads: {} });
        this.data = { leads: d.leads && typeof d.leads === 'object' ? d.leads : {} };
        await this.expire();
        this.logger.info?.(`Клиенты: предложений ${Object.keys(this.data.leads).length}`);
    }

    async _save() {
        try { await this.file.save(this.data); return true; }
        catch (e) { this.logger.error?.(`leads: ${e.code || e.message}`); return false; }
    }

    _peer(id) {
        const u = this.accounts && this.accounts.byId ? this.accounts.byId(id) : null;
        return {
            id,
            name: u ? u.name : 'Гость',
            code: this.accounts && this.accounts.codeOf ? this.accounts.codeOf(id) : '',
            avatar: this.accounts && this.accounts.avatarOf ? this.accounts.avatarOf(id) : ''
        };
    }

    _view(l) {
        return {
            ...l,
            from: this._peer(l.fromUserId),
            to: this._peer(l.toUserId)
        };
    }

    // A предлагает клиента другу B. raw: { section, title, text, contact, dates, dateFrom, dateTo, guests, budget }
    async offer(fromId, toId, raw) {
        if (!fromId || !toId) return fail('USER_NOT_FOUND');
        if (fromId === toId) return fail('LEAD_SELF', { message: 'Нельзя предложить клиента самому себе' });
        if (!this.friends || !this.friends.areFriends(fromId, toId)) {
            return fail('NOT_FRIENDS', { message: 'Предложить клиента можно только другу' });
        }
        const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const section = SECTIONS.includes(b.section) ? b.section : '';
        if (!section) return fail('BAD_SECTION', { message: 'Выберите раздел' });
        const t = normalizeText(typeof b.title === 'string' ? b.title : '', 120);
        if (!t.ok || !t.value.trim()) return fail('LEAD_TITLE', { message: 'Напишите, что нужно клиенту' });
        const title = t.value.trim();
        const txt = normalizeText(typeof b.text === 'string' ? b.text : '', 600);
        const text = txt.ok ? txt.value : '';
        const ct = normalizeText(typeof b.contact === 'string' ? b.contact : '', 80);
        const contact = ct.ok ? ct.value : '';
        const ds = normalizeText(typeof b.dates === 'string' ? b.dates : '', 40);
        const dates = ds.ok ? ds.value : '';
        const guests = numOrNull(b.guests, 1, 30);
        const budget = numOrNull(b.budget, 1, 10_000_000);

        // то же самое предложение в те же сутки — не дублируем
        const lower = title.toLowerCase();
        for (const l of Object.values(this.data.leads)) {
            if (!l || l.fromUserId !== fromId || l.toUserId !== toId) continue;
            if (l.section !== section || String(l.title).toLowerCase() !== lower) continue;
            if (l.createdAt > this.now() - DUP_MS) {
                return fail('LEAD_DUPLICATE', { existingId: l.id, message: 'Такое предложение уже отправлено' });
            }
        }
        const active = Object.values(this.data.leads).filter(l => l && l.fromUserId === fromId && l.status === 'offered').length;
        if (active >= MAX_ACTIVE_OUT) return fail('LEAD_LIMIT', { message: 'Слишком много предложений. Дождитесь ответов' });

        const id = 'ld_' + crypto.randomBytes(9).toString('hex');
        const lead = {
            id,
            fromUserId: fromId,
            toUserId: toId,
            section,
            title,
            text,
            contact,
            dates,
            dateFrom: isoOrEmpty(b.dateFrom),
            dateTo: isoOrEmpty(b.dateTo),
            guests,
            budget,
            status: 'offered',
            createdAt: this.now(),
            expiresAt: this.now() + EXPIRE_MS,
            acceptedAt: 0,
            cardId: ''
        };
        this.data.leads[id] = lead;
        if (!(await this._save())) { delete this.data.leads[id]; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, lead: this._view(lead) };
    }

    // B берёт клиента в работу. createCard(user, lead) создаёт карточку от B.
    async accept(userId, leadId, createCard) {
        const l = typeof leadId === 'string' ? this.data.leads[leadId] : null;
        if (!l || l.toUserId !== userId) return fail('LEAD_NOT_FOUND', { message: 'Предложение не найдено' });
        if (l.status === 'accepted') return { ok: true, already: true, lead: this._view(l), cardId: l.cardId };
        if (l.status !== 'offered') return fail('LEAD_NOT_AVAILABLE', { message: 'Предложение больше не действует' });
        if (l.expiresAt <= this.now()) {
            l.status = 'expired';
            await this._save();
            return fail('LEAD_EXPIRED', { message: 'Срок предложения истёк' });
        }

        let cardId = '';
        if (typeof createCard === 'function') {
            let r = null;
            try { r = await createCard(userId, l); }
            catch (e) { this.logger.error?.(`lead card: ${e && e.message}`); r = { ok: false }; }
            if (!r || !r.ok) return fail((r && r.code) || 'CARD_FAILED', { message: (r && r.message) || 'Не удалось создать карточку' });
            cardId = r.cardId || '';
        }
        const prev = { status: l.status, acceptedAt: l.acceptedAt, cardId: l.cardId };
        l.status = 'accepted'; l.acceptedAt = this.now(); l.cardId = cardId;
        if (!(await this._save())) { Object.assign(l, prev); return fail('STORE_UNAVAILABLE'); }
        return { ok: true, lead: this._view(l), cardId };
    }

    async decline(userId, leadId) {
        const l = typeof leadId === 'string' ? this.data.leads[leadId] : null;
        if (!l || l.toUserId !== userId) return fail('LEAD_NOT_FOUND', { message: 'Предложение не найдено' });
        if (l.status !== 'offered') return fail('LEAD_NOT_AVAILABLE', { message: 'Предложение больше не действует' });
        const prev = l.status;
        l.status = 'declined';
        if (!(await this._save())) { l.status = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, lead: this._view(l) };
    }

    // Входящие и исходящие: «висящие» + история за 7 дней
    list(userId) {
        const all = Object.values(this.data.leads).filter(l => l && (l.fromUserId === userId || l.toUserId === userId));
        const fresh = (l) => l.status === 'offered' || l.createdAt > this.now() - 7 * 86400000;
        const incoming = all.filter(l => l.toUserId === userId && fresh(l)).sort((a, b) => b.createdAt - a.createdAt).map(l => this._view(l));
        const outgoing = all.filter(l => l.fromUserId === userId && fresh(l)).sort((a, b) => b.createdAt - a.createdAt).map(l => this._view(l));
        return { incoming, outgoing };
    }

    // Истечение: вызывается в общем sweep сервера
    async expire() {
        let n = 0;
        for (const l of Object.values(this.data.leads)) {
            if (l && l.status === 'offered' && l.expiresAt <= this.now()) { l.status = 'expired'; n++; }
        }
        if (n) await this._save();
        return n;
    }

    async eraseUser(userId) {
        let n = 0;
        for (const [id, l] of Object.entries(this.data.leads)) {
            if (l && (l.fromUserId === userId || l.toUserId === userId)) { delete this.data.leads[id]; n++; }
        }
        if (n && !(await this._save())) throw new Error('STORE_UNAVAILABLE');
        return n;
    }
}

module.exports = { LeadStore, SECTIONS, EXPIRE_MS, MAX_ACTIVE_OUT, DUP_MS };
