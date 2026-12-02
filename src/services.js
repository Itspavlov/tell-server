'use strict';
// ============================================
// Карточки развлечений в профиле: «морские прогулки», «экскурсии», «прогулки на джипах».
//  • карточку создаёт вошедший пользователь, у неё до 4 фото, цена и описание;
//  • её видят все: в профиле автора и в разделе «Развлечения»;
//  • менять, поднимать и удалять может автор, удалить любую — модератор;
//  • как у жилья: карточка 7 дней в ленте, потом «Снято» (видит только автор) 90 дней и удаляется;
//  • «Поднять» раз в 24 часа: карточка встаёт наверх; «Опубликовать снова» даёт новые 7 дней.
// Фото хранятся в services.json как у объявлений (проверка по содержимому, лимиты размера).
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { normalizeText, validateImage, fail } = require('./validate');

const MAX_PER_USER = 10, MAX_PHOTOS = 4, PHOTO_BYTES = 350_000, THUMB_BYTES = 80_000, THUMBW_BYTES = 60_000, MAP_PHOTO_BYTES = 70_000;
const MAX_BYTES = 80 * 1048576;                       // общий потолок services.json
const HOUR = 3600 * 1000, DAY = 24 * HOUR;
const TAGS = ['sea', 'tours', 'active', 'kids', 'show', 'food', 'other'];   // морские прогулки, экскурсии, активный отдых, детям, шоу и вечера, еда
const UNITS = ['', 'за человека', 'за час', 'за день', 'за билет', 'за лодку / группу', 'за порцию', 'средний чек'];

const num = (v, min, max) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : NaN;
};

// телефон: +7XXXXXXXXXX (8 и 7 в начале приводим к +7), чужие форматы — просто цифры с плюсом; пусто — без телефона
function cleanPhone(v) {
    if (v === undefined || v === null || v === '') return { ok: true, value: '' };
    if (typeof v !== 'string' || v.length > 30) return { ok: false };
    let d = v.replace(/[^\d]/g, '');
    if (!d) return v.trim() ? { ok: false } : { ok: true, value: '' };
    if (d.length === 11 && (d[0] === '8' || d[0] === '7')) d = '7' + d.slice(1);
    else if (d.length === 10) d = '7' + d;
    if (d.length < 10 || d.length > 15) return { ok: false };
    return { ok: true, value: '+' + d };
}

// opts.isRef — проверка «это ссылка на уже сохранённый файл фото» (photos.js): такую строку оставляем как есть
function cleanService(raw, opts) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('BAD_REQUEST');
    const isRef = opts && typeof opts.isRef === 'function' ? opts.isRef : null;
    const image = (v, max) => (isRef && isRef(v) ? { ok: true, value: v } : validateImage(v, max));
    const t = normalizeText(raw.title, 80); if (!t.ok) return fail('SERVICE_TITLE');
    if (!t.value) return fail('SERVICE_TITLE');
    const d = normalizeText(typeof raw.text === 'string' ? raw.text : '', 800); if (!d.ok) return fail('SERVICE_TEXT');
    const c = normalizeText(typeof raw.city === 'string' ? raw.city : '', 60); if (!c.ok) return fail('BAD_REQUEST');
    const ph = cleanPhone(raw.phone); if (!ph.ok) return fail('SERVICE_PHONE');
    const tag = TAGS.includes(raw.tag) ? raw.tag : 'other';
    const unit = UNITS.includes(raw.unit) ? raw.unit : '';
    const price = num(raw.price, 1, 10_000_000);
    if (Number.isNaN(price)) return fail('BAD_REQUEST');
    const pl = normalizeText(typeof raw.place === 'string' ? raw.place : '', 120); if (!pl.ok) return fail('BAD_REQUEST');
    let coords = null;
    if (raw.coords !== undefined && raw.coords !== null) {
        const c = raw.coords;
        if (!Array.isArray(c) || c.length !== 2 || !c.every(Number.isFinite) || Math.abs(c[0]) > 90 || Math.abs(c[1]) > 180) return fail('BAD_REQUEST');
        coords = [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5];
    }
    const photos = [];
    if (raw.photos !== undefined && !Array.isArray(raw.photos)) return fail('IMAGE_INVALID');
    for (const p of (raw.photos || []).slice(0, MAX_PHOTOS + 1)) {
        const r = image(p, PHOTO_BYTES);
        if (!r.ok) return fail('IMAGE_INVALID');
        photos.push(r.value);
    }
    if (photos.length > MAX_PHOTOS) return fail('IMAGE_INVALID');
    let thumb = '';
    if (raw.thumb) { const r = image(raw.thumb, THUMB_BYTES); if (!r.ok) return fail('IMAGE_INVALID'); thumb = r.value; }
    else if (photos[0] && !(isRef && isRef(photos[0])) && photos[0].length <= Math.ceil(THUMB_BYTES * 4 / 3) + 128) thumb = photos[0];
    // Горизонтальная обложка для плиток на главной (вертикальная thumb для неё не годится: из неё виден только центр)
    let thumbW = '';
    if (raw.thumbW) { const r = image(raw.thumbW, THUMBW_BYTES); if (!r.ok) return fail('IMAGE_INVALID'); thumbW = r.value; }
    // Фото-ориентир для карты: маленькая картинка рядом с меткой («синий катер», «вход на причал»). Нужна только вместе с точкой.
    let mapPhoto;
    if (raw.mapPhoto !== undefined && raw.mapPhoto !== null && raw.mapPhoto !== '') {
        if (typeof raw.mapPhoto !== 'string') return fail('IMAGE_INVALID');
        const r = image(raw.mapPhoto, MAP_PHOTO_BYTES); if (!r.ok) return fail('IMAGE_INVALID');
        mapPhoto = coords ? r.value : '';
    } else if (raw.mapPhoto === '' || raw.mapPhoto === null || !coords) mapPhoto = '';
    return { ok: true, value: { title: t.value, text: d.value, city: c.value, place: pl.value, coords, tag, unit, price, photos, thumb, thumbW, phone: ph.value, hidePhone: !!raw.hidePhone, ...(mapPhoto !== undefined ? { mapPhoto } : {}) } };
}

class ServiceStore {
    constructor({ dataDir, accounts, limits = {}, now = Date.now, logger = console, fsImpl, photos = null }) {
        this.limits = limits || {};
        this.photos = photos;          // хранилище фото в файлах (photos.js); без него снимки остаются внутри карточки
        this.dataDir = dataDir;
        this.file = new JsonFile({ file: path.join(dataDir, 'services.json'), fsImpl });
        this.accounts = accounts; this.now = now; this.logger = logger;
        this.data = { items: {} };
        this.bytes = 0;
    }

    async init() {
        const d = await this.file.load({});
        this.data = { items: d.items || {} };
        // Переход на сроки: карточкам без даты публикации даём полные 7 дней с этого момента
        const t = this.now(); let moved = 0;
        for (const s of Object.values(this.data.items)) if (!s.publishedAt) { s.publishedAt = t; moved++; }
        if (moved) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`services migrate: ${e.code || e.message}`); } }
        const ph = await this._migratePhotos();
        if (ph) this.logger.info?.(`Развлечения: фото перенесены в файлы (${ph})`);
        this.bytes = JSON.stringify(this.data).length;
        this.logger.info?.(`Развлечения: ${Object.keys(this.data.items).length}, ${(this.bytes / 1048576).toFixed(1)} МБ`);
    }

    // ---------- фото в файлах ----------
    static photoKeys() { return ['thumb', 'thumbW', 'mapPhoto']; }
    async _externalize(v) {
        const P = this.photos;
        const put = async (x) => (P.isData(x) ? await P.put(x) : x);
        const photos = [];
        for (const p of v.photos || []) { const r = await put(p); if (!r) return false; photos.push(r); }
        const one = {};
        for (const k of ServiceStore.photoKeys()) if (v[k]) { one[k] = await put(v[k]); if (!one[k]) return false; }
        v.photos = photos; Object.assign(v, one);
        return true;
    }
    // Одноразовый перенос снимков из services.json в файлы; перед ним — копия прежнего файла (services-before-photos.json)
    async _migratePhotos() {
        if (!this.photos) return 0;
        const P = this.photos, all = Object.values(this.data.items);
        const inline = (s) => [...(s.photos || []), ...ServiceStore.photoKeys().map(k => s[k])].some(v => P.isData(v));
        if (!all.some(inline)) return 0;
        try {
            const fs = require('fs').promises;
            const src = path.join(this.dataDir, 'services.json'), dst = path.join(this.dataDir, 'services-before-photos.json');
            await fs.access(dst).catch(() => fs.copyFile(src, dst));
        } catch (e) { this.logger.error?.(`services: копия перед переносом фото не создана (${e.code || e.message}), перенос отложен`); return 0; }
        let n = 0;
        const put = async (v) => { if (!P.isData(v)) return v; const r = await P.put(v); if (r) n++; return r || v; };
        for (const s of all) {
            if (!inline(s)) continue;
            for (let i = 0; i < (s.photos || []).length; i++) s.photos[i] = await put(s.photos[i]);
            for (const k of ServiceStore.photoKeys()) if (s[k]) s[k] = await put(s[k]);
        }
        if (n) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`services: перенос фото не сохранён (${e.code || e.message})`); } }
        return n;
    }
    photoRefs() {
        const out = new Set(), P = this.photos;
        if (!P) return out;
        for (const s of Object.values(this.data.items)) for (const v of [...(s.photos || []), ...ServiceStore.photoKeys().map(k => s[k])]) if (P.isRef(v)) out.add(v);
        return out;
    }

    // Сроки (как у жилья)
    _ttl() { return (this.limits.listingTtlDays || 7) * DAY; }
    _pubAt(s) { return s.publishedAt || s.created; }
    _expires(s) { return this._pubAt(s) + this._ttl(); }
    _purgeAt(s) { return this._expires(s) + (this.limits.listingArchiveDays || 90) * DAY; }
    statusOf(s) { return this.now() >= this._expires(s) ? 'archived' : 'active'; }     // archived — «Снято»: видит только автор
    isActive(id) { const s = typeof id === 'string' ? this.data.items[id] : null; return !!s && this.statusOf(s) === 'active'; }

    _view(s, full, viewerId = null) {
        const u = this.accounts.byId(s.ownerId);
        return {
            id: s.id, ownerId: s.ownerId, ownerName: u ? u.name : s.ownerName, verified: !!(u && u.verifs && u.verifs.services),
            created: s.created, updated: s.updated, status: this.statusOf(s), publishedAt: this._pubAt(s), expires: this._expires(s), purgeAt: this._purgeAt(s), topped: !!s.toppedAt, toppedAt: s.toppedAt || 0, variantOf: s.variantOf || null,
            title: s.title, text: full ? s.text : s.text.slice(0, 140), city: s.city,
            tag: s.tag, unit: s.unit, price: s.price, thumb: s.thumb || '', thumbW: s.thumbW || '', photoCount: s.photos.length,
            place: s.place || '', coords: s.coords || null, hasMapPhoto: !!s.mapPhoto,
            // телефон видят все, если автор его не скрыл; сам автор видит всегда (чтобы изменить)
            // гостю (без входа) номер не отдаём, но сообщаем, что он есть: на сайте кнопка «Позвонить» попросит войти
            phone: s.phone && viewerId && (!s.hidePhone || viewerId === s.ownerId) ? s.phone : '', hidePhone: !!s.hidePhone,
            phoneLocked: !viewerId && !!s.phone && !s.hidePhone,
            ...(full ? { photos: s.photos, mapPhoto: s.mapPhoto || '' } : {})
        };
    }

    // Лента: свежие сверху, только карточки в ленте. owner — карточки одного человека;
    // свои снятые карточки автор видит (в «Моих публикациях»), остальные — нет
    // Порядок ленты: 5 самых новых, затем поднятые в топ (свежее поднятие выше), затем остальные.
    // Для «Моих публикаций» (ownerId === viewerId) — просто по времени: поднятия там не важны.
    _order(all) {
        const sorted = all.slice().sort((a, b) => (b.updated - a.updated) || (a.id < b.id ? -1 : 1));
        const head = sorted.slice(0, 5), rest = sorted.slice(5);
        const topped = rest.filter(s => s.toppedAt).sort((a, b) => (b.toppedAt - a.toppedAt) || (a.id < b.id ? -1 : 1));
        return head.concat(topped, rest.filter(s => !s.toppedAt));
    }

    // Лента: свежие сверху, только карточки в ленте. owner — карточки одного человека;
    // свои снятые карточки автор видит (в «Моих публикациях»), остальные — нет
    list({ ownerId = '', limit = 60, viewerId = null } = {}) {
        const own = !!ownerId && ownerId === viewerId;
        const filtered = Object.values(this.data.items).filter(s => !ownerId || s.ownerId === ownerId)
            .filter(s => own || this.statusOf(s) === 'active');
        const ordered = own ? filtered.sort((a, b) => b.updated - a.updated) : this._order(filtered);
        return ordered.slice(0, limit).map(s => this._view(s, false, viewerId));
    }
    light(id, viewerId = null) { const s = typeof id === 'string' ? this.data.items[id] : null; return s ? this._view(s, false, viewerId) : null; }
    get(id, viewerId = null) { const s = typeof id === 'string' ? this.data.items[id] : null; return s ? this._view(s, true, viewerId) : null; }
    count(ownerId) { return Object.values(this.data.items).filter(s => s.ownerId === ownerId).length; }

    async save(user, payload) {
        const c = cleanService(payload, this.photos ? { isRef: (x) => this.photos.has(x) } : undefined);
        if (!c.ok) return c;
        const id = payload && typeof payload.id === 'string' ? payload.id : null;
        let s = id ? this.data.items[id] : null;
        if (id && !s) return fail('SERVICE_NOT_FOUND');
        if (s && s.ownerId !== user.id) return fail('NOT_OWNER');
        // Снимки уходят в файлы, в карточке остаются ссылки
        if (this.photos) {
            if (!(await this._externalize(c.value))) return fail('LISTINGS_FULL', { message: 'Не удалось сохранить фото. Попробуйте позже' });
            s = id ? this.data.items[id] : null;
            if (id && !s) return fail('SERVICE_NOT_FOUND');
        }
        const prev = s ? JSON.parse(JSON.stringify(s)) : null;
        const added = JSON.stringify(c.value).length - (prev ? JSON.stringify(prev).length : 0);
        if (this.bytes + added > MAX_BYTES) return fail('LISTINGS_FULL');
        const t = this.now();
        if (!s) { s = { id: 's_' + crypto.randomBytes(8).toString('hex'), ownerId: user.id, ownerName: user.name, created: t, publishedAt: t }; this.data.items[s.id] = s; }
        Object.assign(s, c.value); s.updated = t; s.ownerName = user.name;
        // связь с вариантом — только со своей карточкой (определяет сервер при создании)
        const variantOf = payload && typeof payload.variantOf === 'string' ? payload.variantOf : null;
        if (variantOf && this.data.items[variantOf] && this.data.items[variantOf].ownerId === user.id) s.variantOf = variantOf;
        const oldBytes = this.bytes; this.bytes += added;
        try { await this.file.save(this.data); }
        catch (e) {
            this.bytes = oldBytes;
            if (prev) this.data.items[s.id] = prev; else delete this.data.items[s.id];
            this.logger.error?.(`services: ${e.code || e.message}`);
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, service: this._view(s, true, user.id), created: !prev };
    }

    // «Поднять»: карточка встаёт наверх ленты без правок. Раз в 24 часа, срок в ленте не меняется.
    // Поднятие в топ (за друга или приветственный бонус): карточка встаёт сразу после 5 самых новых.
    async top(user, id, at) {
        const s = typeof id === 'string' ? this.data.items[id] : null;
        if (!s) return fail('SERVICE_NOT_FOUND');
        if (s.ownerId !== user.id) return fail('NOT_OWNER');
        if (this.statusOf(s) !== 'active') return fail('LISTING_ARCHIVED', { message: 'Сначала верните карточку в ленту' });
        const prev = s.toppedAt;
        s.toppedAt = at || this.now();
        try { await this.file.save(this.data); }
        catch (e) { if (prev === undefined) delete s.toppedAt; else s.toppedAt = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, service: this._view(s, false, user.id) };
    }

    // «Опубликовать снова»: новые 7 дней в ленте и место наверху. У карточки, которая ещё в ленте, — не чаще раза в 24 часа.
    // «Вернуть в ленту»: только для снятой карточки — новые 7 дней и место наверху. Поднятие сбрасывается.
    async republish(user, id) {
        const s = typeof id === 'string' ? this.data.items[id] : null;
        if (!s) return fail('SERVICE_NOT_FOUND');
        if (s.ownerId !== user.id) return fail('NOT_OWNER');
        if (this.statusOf(s) === 'active') return fail('SERVICE_ACTIVE', { message: 'Карточка и так в ленте' });
        const t = this.now();
        const prev = { publishedAt: s.publishedAt, updated: s.updated, toppedAt: s.toppedAt, life: s.life };
        s.publishedAt = t; s.updated = t; delete s.life; delete s.toppedAt;
        try { await this.file.save(this.data); }
        catch (e) {
            for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete s[k]; else s[k] = prev[k]; }
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, service: this._view(s, false, user.id) };
    }

    // Раз в 10 минут: кого предупредить за сутки до снятия, кому сообщить «снята», кого — за 7 дней до удаления; старый архив удаляется.
    async sweep() {
        const t = this.now(), out = { warn: [], expired: [], purgeWarn: [], purged: [] };
        const warnBefore = (this.limits.listingWarnHours || 24) * HOUR, purgeWarnBefore = (this.limits.listingPurgeWarnDays || 7) * DAY;
        let dirty = false;
        const flag = (s, k) => { const n = s.life || (s.life = {}); if (n[k] === this._pubAt(s)) return false; n[k] = this._pubAt(s); dirty = true; return true; };
        for (const s of Object.values(this.data.items)) {
            const exp = this._expires(s), purge = this._purgeAt(s), item = { id: s.id, ownerId: s.ownerId, title: s.title };
            if (t >= purge) { out.purged.push(item); continue; }
            if (t >= exp) {
                if (flag(s, 'expired')) out.expired.push(item);
                if (t >= purge - purgeWarnBefore && flag(s, 'purgeWarn')) out.purgeWarn.push(item);
            } else if (t >= exp - warnBefore && flag(s, 'warn')) out.warn.push(item);
        }
        for (const x of out.purged) { delete this.data.items[x.id]; dirty = true; }
        if (dirty) {
            try { await this.file.save(this.data); }
            catch (e) { this.logger.error?.(`services sweep: ${e.code || e.message}`); return { warn: [], expired: [], purgeWarn: [], purged: [] }; }
            if (out.purged.length) this.bytes = JSON.stringify(this.data).length;
        }
        return out;
    }

    async remove(user, id, { admin = false } = {}) {
        const s = typeof id === 'string' ? this.data.items[id] : null;
        if (!s) return fail('SERVICE_NOT_FOUND');
        if (!admin && (!user || s.ownerId !== user.id)) return fail('NOT_OWNER');
        delete this.data.items[id];
        try { await this.file.save(this.data); }
        catch (e) { this.data.items[id] = s; return fail('STORE_UNAVAILABLE'); }
        this.bytes = JSON.stringify(this.data).length;
        return { ok: true, service: s };
    }

    async renameOwner(userId, name) {
        let n = 0;
        for (const s of Object.values(this.data.items)) if (s.ownerId === userId && s.ownerName !== name) { s.ownerName = name; n++; }
        if (n) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`services rename: ${e.code || e.message}`); } }
        return n;
    }

    listAll() {
        return Object.values(this.data.items).sort((a, b) => b.created - a.created).slice(0, 500).map(s => ({
            id: s.id, ownerId: s.ownerId, ownerName: s.ownerName, created: s.created, title: s.title, price: s.price,
            city: s.city, thumb: s.thumb || '', photos: s.photos.length
        }));
    }
}

// Удаление карточек развлечений пользователя (при удалении аккаунта)
ServiceStore.prototype.eraseUser = async function (userId) {
    const gone = Object.values(this.data.items).filter(s => s.ownerId === userId);
    if (!gone.length) return 0;
    for (const s of gone) delete this.data.items[s.id];
    try { await this.file.save(this.data); }
    catch (e) { for (const s of gone) this.data.items[s.id] = s; throw e; }
    if (typeof this.bytes === 'number') this.bytes = JSON.stringify(this.data).length;
    return gone.length;
};

module.exports = { ServiceStore, cleanService, cleanPhone, TAGS, UNITS };
