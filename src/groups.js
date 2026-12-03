'use strict';
// ============================================
// Группы друзей («Моя группа») и реакции на объявления.
//
// Группа: название, владелец, участники (аккаунты), код-приглашение.
// В группе: сообщения с ответами и реакциями, а также карточки объявлений.
// Читать и писать могут только участники (проверка на сервере).
// Хранилище — файлы groups.json и adreactions.json.
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { normalizeName, normalizeText, fail, CLIENT_ID_RE, REACTIONS, MSG_ID_RE, validateImage } = require('./validate');
const { nameKey } = require('./accounts');

const GROUP_MSG_CAP = 500;
const MAX_MEMBERS = 20;
const MAX_GROUPS_PER_USER = 10;
const AD_ID_RE = /^[\w-]{1,40}$/;
const MAX_AD_IDS = 3000;
const GROUP_PHOTO_BYTES = 60 * 1024;   // фото группы: маленький квадрат, клиент сжимает до 256 px

// Фото группы: пустое значение — без фото; иначе проверенная картинка
function cleanGroupPhoto(v) {
    if (v === undefined || v === null || v === '') return { ok: true, value: '' };
    const r = validateImage(v, GROUP_PHOTO_BYTES);
    return r.ok ? { ok: true, value: r.value } : fail('IMAGE_INVALID');
}

function cleanAd(ad) {
    if (!ad || typeof ad !== 'object' || typeof ad.id !== 'string' || !AD_ID_RE.test(ad.id)) return null;
    const t = (v, max) => { const r = normalizeText(typeof v === 'string' ? v : '', max); return r.ok ? r.value : ''; };
    const title = t(ad.title, 120);
    if (!title) return null;
    return { id: ad.id, title, price: t(ad.price, 40), location: t(ad.location, 80) };
}

class GroupStore {
    constructor({ dataDir, accounts, limits, media = null, requests = null, friends = null, now = Date.now, logger = console, fsImpl }) {
        this.media = media;
        this.requests = requests;      // для карточек запросов в группе: данные берём из самого запроса, а не от клиента
        this.friends = friends;        // в группу можно пригласить только друга
        this.file = new JsonFile({ file: path.join(dataDir, 'groups.json'), fsImpl });
        this.accounts = accounts;
        this.limits = limits;
        this.now = now;
        this.logger = logger;
        this.data = { groups: {} };
        this.byCode = new Map();
        this.recent = new Map();
    }

    async init() {
        const d = await this.file.load({ groups: {} });
        this.data = { groups: d.groups || {} };
        for (const g of Object.values(this.data.groups)) this.byCode.set(g.code, g.id);
        this.logger.info?.(`Группы: ${Object.keys(this.data.groups).length}`);
    }

    // Карточка запроса в группе: клиент присылает только id, остальное берём из активного запроса
    _cleanReq(raw) {
        if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !AD_ID_RE.test(raw.id) || !this.requests) return null;
        const r = this.requests.data && this.requests.data.requests && this.requests.data.requests[raw.id];
        if (!r || this.requests._status(r) !== 'active') return null;
        const owner = this.accounts.byId(r.ownerId);
        return {
            id: r.id, section: r.section || 'housing', kind: r.kind || 'seek', category: r.category || '', title: r.title || '',
            ownerName: owner ? owner.name : (r.ownerName || 'Гость'), city: r.city || '', dateFrom: r.dateFrom || '', dateTo: r.dateTo || '',
            guests: Number(r.guests) || 0, budget: Number(r.budget) || 0, text: String(r.text || '').slice(0, 300)
        };
    }

    _get(user, id) {
        const g = typeof id === 'string' ? this.data.groups[id] : null;
        return g && g.members.includes(user.id) ? g : null;
    }

    _persist(undo) {
        return this.file.save(this.data).catch((e) => { if (undo) undo(); this.logger.error?.(`groups: ${e.code || e.message}`); throw e; });
    }

    _memberViews(g) {
        return g.members.map(id => { const u = this.accounts.byId(id); return { id, name: u ? u.name : 'Гость' }; });
    }

    _summary(user, g) {
        const last = g.messages[g.messages.length - 1];
        return {
            id: g.id, name: g.name, photo: g.photo || '', members: g.members.length, isOwner: g.ownerId === user.id,
            last: last ? { text: last.req ? '🔎 Запрос: ' + (last.req.city || 'жильё') : last.ad ? '🏠 ' + last.ad.title : (last.video ? 'Видеосообщение' : (last.voice ? 'Голосовое сообщение' : last.text.slice(0, 80))), time: last.time, from: (this.accounts.byId(last.from) || { name: '' }).name } : null,
            updated: g.updated
        };
    }

    view(m, viewerId = null) {
        const u = this.accounts.byId(m.from);
        const reactions = {}; const mine = [];
        for (const e of REACTIONS) {
            const arr = m.reactions && m.reactions[e];
            if (Array.isArray(arr) && arr.length) { reactions[e] = arr.length; if (viewerId && arr.includes(viewerId)) mine.push(e); }
        }
        return {
            id: m.id, groupId: m.groupId, from: { id: m.from, name: u ? u.name : 'Гость' },
            text: m.text, time: m.time, reply: m.reply || null, ad: m.ad || null, req: m.req || null, reactions, mine,
            ...(m.video ? { video: m.video } : {}), ...(m.voice ? { voice: m.voice } : {})
        };
    }

    async create(user, rawName, rawPhoto) {
        const t = normalizeText(typeof rawName === 'string' ? rawName : '', 40);
        if (!t.ok || t.value.length < 2) return fail('BAD_GROUP_NAME');
        const ph = cleanGroupPhoto(rawPhoto);
        if (!ph.ok) return ph;
        const mineCount = Object.values(this.data.groups).filter(g => g.members.includes(user.id)).length;
        if (mineCount >= MAX_GROUPS_PER_USER) return fail('TOO_MANY_GROUPS');
        const g = {
            id: 'g_' + crypto.randomBytes(8).toString('hex'), name: t.value, ownerId: user.id,
            members: [user.id], code: crypto.randomBytes(8).toString('hex'),
            created: this.now(), updated: this.now(), messages: []
        };
        if (ph.value) g.photo = ph.value;
        this.data.groups[g.id] = g; this.byCode.set(g.code, g.id);
        try { await this._persist(() => { delete this.data.groups[g.id]; this.byCode.delete(g.code); }); }
        catch (e) { return fail('STORE_UNAVAILABLE'); }
        return { ok: true, group: this._detail(user, g) };
    }

    // Сменить или убрать фото группы может только создатель
    async setPhoto(user, id, rawPhoto) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        if (g.ownerId !== user.id) return fail('GROUP_NOT_OWNER');
        const ph = cleanGroupPhoto(rawPhoto);
        if (!ph.ok) return ph;
        const prev = g.photo;
        if (ph.value) g.photo = ph.value; else delete g.photo;
        try { await this._persist(() => { if (prev) g.photo = prev; else delete g.photo; }); }
        catch (e) { return fail('STORE_UNAVAILABLE'); }
        return { ok: true, photo: g.photo || '', members: this.memberIds(g.id) };
    }

    _detail(user, g) {
        return { id: g.id, name: g.name, photo: g.photo || '', isOwner: g.ownerId === user.id, code: g.code, members: this._memberViews(g).map(m => ({ ...m, owner: m.id === g.ownerId })) };
    }

    list(user) {
        return Object.values(this.data.groups).filter(g => g.members.includes(user.id))
            .map(g => this._summary(user, g)).sort((a, b) => b.updated - a.updated);
    }

    open(user, id, { before = null, limit = 100 } = {}) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        let end = g.messages.length;
        if (before) { const i = g.messages.findIndex(m => m.id === before); end = i >= 0 ? i : 0; }
        const start = Math.max(0, end - Math.min(limit, 200));
        return { ok: true, group: this._detail(user, g), messages: g.messages.slice(start, end).map(m => this.view(m, user.id)), hasMore: start > 0 };
    }

    memberIds(id) { const g = this.data.groups[id]; return g ? [...g.members] : []; }

    async send(user, id, { text, replyTo, ad, req: rawReq, clientId, video: rawVideo, voice: rawVoice } = {}) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        let body = '';
        if (text !== undefined && text !== null) {
            const t = normalizeText(text, this.limits.textMax);
            if (!t.ok) return t;
            body = t.value;
        }
        const cardAd = ad ? cleanAd(ad) : null;
        if (ad && !cardAd) return fail('BAD_PAYLOAD');
        const cardReq = rawReq ? this._cleanReq(rawReq) : null;
        if (rawReq && !cardReq) return fail('BAD_PAYLOAD');
        if (cardAd && cardReq) return fail('BAD_PAYLOAD');
        if (rawVideo && rawVoice) return fail('BAD_PAYLOAD');
        let video = null, voice = null;
        if (rawVideo) {
            const chk = this.media && typeof rawVideo === 'object' ? this.media.check(rawVideo.id, user.id, 'video') : { ok: false };
            if (!chk.ok) return fail('BAD_PAYLOAD');
            video = { id: rawVideo.id, dur: chk.dur };
        }
        if (rawVoice) {
            const chk = this.media && typeof rawVoice === 'object' ? this.media.check(rawVoice.id, user.id, 'voice') : { ok: false };
            if (!chk.ok) return fail('BAD_PAYLOAD');
            voice = { id: rawVoice.id, dur: chk.dur };
        }
        if (!body && !cardAd && !cardReq && !video && !voice) return fail('EMPTY_MESSAGE');
        if (clientId !== null && clientId !== undefined && (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId))) return fail('BAD_PAYLOAD');

        const rk = clientId ? `${user.id}|${g.id}|${clientId}` : null;
        if (rk && this.recent.has(rk)) return { ok: true, message: this.recent.get(rk), duplicate: true, members: this.memberIds(g.id) };

        const m = { id: 'gm_' + this.now() + '_' + crypto.randomBytes(5).toString('hex'), groupId: g.id, from: user.id, text: body, time: this.now() };
        if (cardAd) m.ad = cardAd;
        if (cardReq) m.req = cardReq;
        if (video) m.video = video;
        if (voice) m.voice = voice;
        if (typeof replyTo === 'string' && /^gm_[\w-]{1,60}$/.test(replyTo)) {
            const src = g.messages.find(x => x.id === replyTo);
            if (src) {
                const su = this.accounts.byId(src.from);
                m.reply = { id: src.id, user: su ? su.name : 'Гость', text: src.text ? src.text.slice(0, 100) : (src.req ? '🔎 Запрос: ' + (src.req.city || 'жильё') : src.ad ? '🏠 ' + src.ad.title : (src.video ? 'Видеосообщение' : (src.voice ? 'Голосовое сообщение' : ''))) };
            }
        }
        g.messages.push(m);
        const dropped = [];
        while (g.messages.length > GROUP_MSG_CAP) dropped.push(g.messages.shift());
        const prev = g.updated; g.updated = m.time;
        try {
            await this._persist(() => { const i = g.messages.lastIndexOf(m); if (i >= 0) g.messages.splice(i, 1); g.messages.unshift(...dropped); g.updated = prev; });
        } catch (e) { return fail('STORE_UNAVAILABLE'); }
        const v = this.view(m);
        if (rk) { this.recent.set(rk, v); if (this.recent.size > 2000) this.recent.delete(this.recent.keys().next().value); }
        return { ok: true, message: v, members: this.memberIds(g.id) };
    }

    async react(user, id, msgId, emoji) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        if (!REACTIONS.includes(emoji)) return fail('BAD_REACTION');
        const m = typeof msgId === 'string' ? g.messages.find(x => x.id === msgId) : null;
        if (!m) return fail('MESSAGE_NOT_FOUND');
        const prev = JSON.stringify(m.reactions || {});
        if (!m.reactions) m.reactions = {};
        const arr = Array.isArray(m.reactions[emoji]) ? m.reactions[emoji] : (m.reactions[emoji] = []);
        const i = arr.indexOf(user.id);
        if (i >= 0) arr.splice(i, 1); else arr.push(user.id);
        if (!arr.length) delete m.reactions[emoji];
        try { await this._persist(() => { m.reactions = JSON.parse(prev); }); } catch (e) { return fail('STORE_UNAVAILABLE'); }
        const v = this.view(m, user.id);
        return { ok: true, reactions: v.reactions, mine: v.mine, members: this.memberIds(g.id) };
    }

    // Добавить зарегистрированного человека по имени
    // Пригласить в группу можно только друга: по id из списка друзей или по имени
    async invite(user, id, rawTarget) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        let target = null;
        if (rawTarget && typeof rawTarget === 'object' && rawTarget.friendId) {
            target = this.accounts.byId(String(rawTarget.friendId));
        } else if (typeof rawTarget === 'string' && rawTarget) {
            target = this.accounts.byId(rawTarget);
            if (!target) {
                const n = normalizeName(rawTarget, this.limits);
                if (n.ok) target = this.accounts.findByKey(nameKey(n.value));
            }
        }
        if (!target) return fail('USER_NOT_FOUND');
        if (!this.friends || !this.friends.areFriends(user.id, target.id)) {
            return fail('NOT_FRIENDS', { message: 'Пригласить в группу можно только друга' });
        }
        return this._addMember(g, target);
    }

    async join(user, code) {
        const id = typeof code === 'string' ? this.byCode.get(code) : null;
        const g = id ? this.data.groups[id] : null;
        if (!g) return fail('BAD_INVITE');
        if (g.members.includes(user.id)) return { ok: true, group: this._detail(user, g), already: true };
        const r = await this._addMember(g, user);
        return r.ok ? { ok: true, group: this._detail(user, g), members: r.members } : r;
    }

    async _addMember(g, target) {
        if (g.members.includes(target.id)) return fail('ALREADY_MEMBER');
        if (g.members.length >= MAX_MEMBERS) return fail('GROUP_FULL');
        const mineCount = Object.values(this.data.groups).filter(x => x.members.includes(target.id)).length;
        if (mineCount >= MAX_GROUPS_PER_USER) return fail('TOO_MANY_GROUPS');
        g.members.push(target.id);
        try { await this._persist(() => { g.members = g.members.filter(x => x !== target.id); }); }
        catch (e) { return fail('STORE_UNAVAILABLE'); }
        return { ok: true, added: { id: target.id, name: target.name }, members: [...g.members], group: { id: g.id, name: g.name } };
    }

    async leave(user, id) {
        const g = this._get(user, id);
        if (!g) return fail('NO_GROUP');
        const before = [...g.members];
        const wasOwner = g.ownerId === user.id;
        g.members = g.members.filter(x => x !== user.id);
        let removed = false;
        const prevOwner = g.ownerId;
        if (!g.members.length) { delete this.data.groups[g.id]; this.byCode.delete(g.code); removed = true; }
        else if (wasOwner) g.ownerId = g.members[0];
        try {
            await this._persist(() => { g.members = before; g.ownerId = prevOwner; if (removed) { this.data.groups[g.id] = g; this.byCode.set(g.code, g.id); } });
        } catch (e) { return fail('STORE_UNAVAILABLE'); }
        return { ok: true, remaining: g.members };
    }
}

// ---------- реакции на объявления ----------
class AdReactions {
    constructor({ dataDir, logger = console, fsImpl }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'adreactions.json'), fsImpl });
        this.logger = logger;
        this.data = { ads: {} };
    }
    async init() { const d = await this.file.load({ ads: {} }); this.data = { ads: d.ads || {} }; }

    view(adId, viewer) {
        const counts = {}; const mine = [];
        const r = this.data.ads[adId] || {};
        for (const e of REACTIONS) if (Array.isArray(r[e]) && r[e].length) { counts[e] = r[e].length; if (viewer && r[e].includes(viewer)) mine.push(e); }
        return { counts, mine };
    }

    many(ids, viewer) {
        const out = {};
        for (const id of ids.slice(0, 50)) if (typeof id === 'string' && AD_ID_RE.test(id)) out[id] = this.view(id, viewer);
        return out;
    }

    async toggle(adId, emoji, voter) {
        if (typeof adId !== 'string' || !AD_ID_RE.test(adId)) return fail('BAD_PAYLOAD');
        if (!REACTIONS.includes(emoji)) return fail('BAD_REACTION');
        if (!this.data.ads[adId] && Object.keys(this.data.ads).length >= MAX_AD_IDS) return fail('STORE_FULL');
        const prev = JSON.stringify(this.data.ads[adId] || null);
        const r = this.data.ads[adId] || (this.data.ads[adId] = {});
        const arr = Array.isArray(r[emoji]) ? r[emoji] : (r[emoji] = []);
        const i = arr.indexOf(voter);
        if (i >= 0) arr.splice(i, 1); else if (arr.length < 200) arr.push(voter);
        if (!arr.length) delete r[emoji];
        if (!Object.keys(r).length) delete this.data.ads[adId];
        try { await this.file.save(this.data); }
        catch (e) { const old = JSON.parse(prev); if (old) this.data.ads[adId] = old; else delete this.data.ads[adId]; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, ...this.view(adId, voter) };
    }
}

// Из групп пользователь выходит вместе со своими сообщениями; пустая группа удаляется, владельцем становится следующий участник
GroupStore.prototype.eraseUser = async function (userId) {
    const backup = JSON.stringify(this.data);
    let n = 0;
    for (const g of Object.values(this.data.groups)) {
        const mine = g.members.includes(userId);
        const msgs = g.messages.length;
        g.messages = g.messages.filter(m => m.from !== userId);
        if (!mine && g.messages.length === msgs) continue;
        n++;
        g.members = g.members.filter(id => id !== userId);
        if (!g.members.length) { delete this.data.groups[g.id]; this.byCode.delete(g.code); continue; }
        if (g.ownerId === userId) g.ownerId = g.members[0];
    }
    if (!n) return 0;
    try { await this.file.save(this.data); }
    catch (e) {
        this.data = JSON.parse(backup);
        this.byCode.clear(); for (const g of Object.values(this.data.groups)) this.byCode.set(g.code, g.id);
        throw e;
    }
    return n;
};
// Реакции пользователя под объявлениями
AdReactions.prototype.eraseUser = async function (userId) {
    const backup = JSON.stringify(this.data);
    let n = 0;
    for (const [adId, r] of Object.entries(this.data.ads)) {
        for (const e of Object.keys(r)) {
            if (!Array.isArray(r[e])) continue;
            const rest = r[e].filter(v => v !== userId);
            if (rest.length !== r[e].length) { n++; if (rest.length) r[e] = rest; else delete r[e]; }
        }
        if (!Object.keys(r).length) delete this.data.ads[adId];
    }
    if (!n) return 0;
    try { await this.file.save(this.data); } catch (e) { this.data = JSON.parse(backup); throw e; }
    return n;
};

module.exports = { GroupStore, AdReactions, cleanAd, AD_ID_RE };
