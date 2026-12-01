'use strict';
// ============================================
// Объявления (жильё). Хранятся на сервере и привязаны к аккаунту:
// их видят все, менять и удалять может только автор.
// Всё, что прислал клиент, проходит очистку по белому списку полей.
// Фото: JPEG/PNG/WebP/GIF, проверка по содержимому, лимиты размера.
// Хранилище — файл listings.json (для настоящих фото позже нужен
// объектный диск/S3; здесь действует ограничение общего размера).
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { normalizeText, validateImage, fail } = require('./validate');

// Календарный день по часовому поясу сервиса (единый сброс лимита для всех)
function dayKey(ts, tz) {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts)); }
    catch (e) { return new Date(ts).toISOString().slice(0, 10); }
}

// «Зима» для автопродления: с 1 октября по 30 апреля (по времени сервиса)
function inWinter(ts, tz) { const m = Number(dayKey(ts, tz).slice(5, 7)); return m >= 10 || m <= 4; }

const CATEGORIES = ['apartment', 'house', 'hotel', 'room', 'guest'];
const MAX_PER_USER = 20;
const MAX_PHOTOS = 6;
const MAX_UNITS = 9;         // дополнительных вариантов (номеров, домиков); сама карточка — первый вариант, всего до 10
const UNIT_PHOTOS = 8;       // фото одного варианта
const UNITS_PHOTOS_TOTAL = 30; // и всего фото во всех вариантах карточки (иначе карточка разрастается до десятков мегабайт)
const UNIT_ID_RE = /^u\d{1,2}$/;
const HOUR = 3600 * 1000, DAY = 24 * HOUR;
const PHOTO_BYTES = 350_000;
const THUMB_BYTES = 80_000;
const AVATAR_BYTES = 120_000;
const WALK_ID_RE = /^vm_[0-9a-f]{32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ICON_RE = /^fa-[a-z0-9-]{1,30}$/;
// удобства приходят подписями на русском («С животными», «Wi-Fi»): буквы, цифры, пробел, дефис
const KEY_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;

const text = (v, max) => { const r = normalizeText(typeof v === 'string' ? v : '', max); return r.ok ? r.value : ''; };
const num = (v, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

function cleanCoords(v) {
    if (!Array.isArray(v) || v.length !== 2) return null;
    const lat = num(v[0], -90, 90), lng = num(v[1], -180, 180);
    return lat === null || lng === null ? null : [lat, lng];
}

// isRef — проверка «это ссылка на уже сохранённый файл» (фото лежат на диске, см. photos.js): такую строку оставляем как есть
function cleanImage(v, max, isRef) {
    if (typeof v !== 'string' || !v) return null;
    if (isRef && isRef(v)) return v;
    const r = validateImage(v, max);
    return r.ok ? r.value : null;
}

// «Прогулка»: лента кадров из видео (один файл на сервере) + её разбивка. Битое описание просто отбрасываем.
function cleanWalk(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.id !== 'string' || !WALK_ID_RE.test(v.id)) return null;
    const n = num(v.n, 8, 40), cols = num(v.cols, 1, 10), w = num(v.w, 80, 1000), h = num(v.h, 80, 1000);
    if (n === null || cols === null || w === null || h === null) return null;
    return { id: v.id, n: Math.round(n), cols: Math.round(cols), w: Math.round(w), h: Math.round(h) };
}

// Варианты внутри карточки (номера, домики): у каждого своя цена, гости, фото и календарь занятости
function cleanUnits(v, isRef) {
    if (v === undefined || v === null) return { ok: true, units: [] };
    if (!Array.isArray(v) || v.length > MAX_UNITS) return fail('BAD_LISTING');
    const units = [], seen = new Set();
    for (let i = 0; i < v.length; i++) {
        const u = v[i];
        if (!u || typeof u !== 'object' || Array.isArray(u)) return fail('BAD_LISTING');
        const name = text(u.name, 40), priceNum = num(u.priceNum, 1, 1e9);
        if (name.length < 1 || priceNum === null) return fail('BAD_LISTING');
        let id = typeof u.id === 'string' && UNIT_ID_RE.test(u.id) && !seen.has(u.id) ? u.id : '';
        for (let k = 1; !id; k++) if (!seen.has('u' + k)) id = 'u' + k;
        seen.add(id);
        const photos = [];
        for (const p of arr(u.photos, UNIT_PHOTOS)) {
            const img = cleanImage(p, PHOTO_BYTES, isRef);
            if (!img) return fail('IMAGE_INVALID');
            photos.push(img);
        }
        units.push({
            id, name, priceNum, price: text(u.price, 30) || String(priceNum),
            guests: text(u.guests, 10), rooms: text(u.rooms, 60), description: text(u.description, 500),
            amenities: arr(u.amenities, 24).filter(a => typeof a === 'string' && KEY_RE.test(a)),
            busy: arr(u.busy, 400).filter(d => typeof d === 'string' && DATE_RE.test(d)), photos
        });
    }
    if (units.reduce((n, u) => n + u.photos.length, 0) > UNITS_PHOTOS_TOTAL) return fail('BAD_LISTING');
    return { ok: true, units };
}

// Карточка — это первый вариант (ad.main: своя цена, гости, комнаты, календарь), ad.units — остальные.
// Поля карточки, по которым работают лента, поиск и карта, считаются из всех вариантов сразу:
// цена «от» самой низкой, гостей — максимум, занято только то, что занято во всех вариантах сразу.
function deriveCard(a) {
    if (!a.units || !a.units.length || !a.main) return;
    const all = [{ priceNum: a.main.priceNum, price: a.main.price, guests: a.main.guests, busy: a.main.busy || [] }, ...a.units];
    const cheapest = all.reduce((m, x) => (x.priceNum < m.priceNum ? x : m));
    a.priceNum = cheapest.priceNum;
    a.price = (all.some(x => x.priceNum !== cheapest.priceNum) ? 'от ' : '') + cheapest.price;
    a.busy = all[0].busy.filter(d => all.every(x => (x.busy || []).includes(d)));
    const g = all.map(x => parseInt(x.guests, 10)).filter(n => n > 0);
    a.form = { ...(a.form || {}), guests: g.length ? String(Math.max(...g)) : '' };
}

// Возвращает { ok, value } или { ok:false }
function cleanListing(raw, rawProfile, opts) {
    const isRef = opts && typeof opts.isRef === 'function' ? opts.isRef : null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('BAD_LISTING');
    const type = 'rent';   // продажа убрана: в приложении только аренда (посуточно и на длительный срок)
    const category = CATEGORIES.includes(raw.category) ? raw.category : 'apartment';
    const title = text(raw.title, 100);
    const cu = cleanUnits(raw.units, isRef);
    if (!cu.ok) return cu;
    const units = cu.units;
    const priceNum = num(raw.priceNum, 1, 1e9);
    if (title.length < 3 || priceNum === null) return fail('BAD_LISTING');

    const photos = [];
    for (const p of arr(raw.photos, MAX_PHOTOS)) {
        const img = cleanImage(p, PHOTO_BYTES, isRef);
        if (!img) return fail('IMAGE_INVALID');
        photos.push(img);
    }
    let thumb = '';
    if (raw.thumb) {
        thumb = cleanImage(raw.thumb, THUMB_BYTES, isRef);
        if (!thumb) return fail('IMAGE_INVALID');
    }

    const facts = arr(raw.facts, 6).map(f => (f && ICON_RE.test(f.i) ? { i: f.i, t: text(f.t, 60) } : null)).filter(f => f && f.t);
    const terms = arr(raw.terms, 8).map(t => (t && ICON_RE.test(t.i) ? { i: t.i, l: text(t.l, 40), v: text(t.v, 160) } : null)).filter(t => t && t.l && t.v);
    const amenities = arr(raw.amenities, 24).filter(a => typeof a === 'string' && KEY_RE.test(a));
    const rules = arr(raw.rules, 10).map(r => text(r, 120)).filter(Boolean);
    const busy = arr(raw.busy, 400).filter(d => typeof d === 'string' && DATE_RE.test(d));
    const form = raw.form && typeof raw.form === 'object' ? {
        rooms: text(raw.form.rooms, 60), guests: text(raw.form.guests, 10), from: text(raw.form.from, 10),
        out: text(raw.form.out, 10), deposit: text(raw.form.deposit, 60), how: text(raw.form.how, 160), rules: text(raw.form.rules, 1200)
    } : {};

    const pr = rawProfile && typeof rawProfile === 'object' ? rawProfile : {};
    let phone = text(pr.phone, 20);
    if (phone && !/^[+\d\s()\-]{5,20}$/.test(phone)) phone = '';
    let avatar = '';
    if (pr.avatar) { avatar = cleanImage(pr.avatar, AVATAR_BYTES) || ''; }

    const price = text(raw.price, 30) || String(priceNum);
    const ad = {
        type, category, title, priceNum, price,
        ...(units.length ? { units, main: { priceNum, price, guests: form.guests || '', rooms: form.rooms || '', busy } } : {}),
        location: text(raw.location, 120),
        description: text(raw.description, 2000),
        photos, thumb, facts, terms, amenities, rules, busy, form,
        ...(cleanWalk(raw.walk) ? { walk: cleanWalk(raw.walk) } : {}),
        coords: cleanCoords(raw.coords), beach: cleanCoords(raw.beach),
        since: num(raw.since, 1990, 2100) || new Date().getFullYear()
    };
    deriveCard(ad);
    return { ok: true, value: { ad, owner: { phone, about: text(pr.about, 600), avatar } } };
}

class ListingStore {
    constructor({ dataDir, accounts, limits, now = Date.now, logger = console, fsImpl, photos = null }) {
        this.photos = photos;          // хранилище фото в файлах (photos.js); без него снимки остаются внутри карточки, как раньше
        this.dataDir = dataDir;
        this.file = new JsonFile({ file: path.join(dataDir, 'listings.json'), fsImpl });
        this.accounts = accounts;
        this.limits = limits;
        this.now = now;
        this.logger = logger;
        this.data = { listings: {}, quota: {} };
        this.bytes = 0;
    }

    // Имя владельца хранится копией в карточке: после смены имени обновляем
    async renameOwner(userId, name) {
        let n = 0;
        for (const l of Object.values(this.data.listings)) if (l.ownerId === userId && l.ownerName !== name) { l.ownerName = name; n++; }
        if (n) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`listings rename: ${e.code || e.message}`); } }
        return n;
    }

    // Сроки жизни карточки (всё берётся из настроек, но есть значения по умолчанию)
    _ttl() { return (this.limits.listingTtlDays || 7) * DAY; }
    _bumpWait() { return (this.limits.listingBumpHours || 24) * HOUR; }
    _archiveTtl() { return (this.limits.listingArchiveDays || 90) * DAY; }
    _askEvery() { return (this.limits.winterAskDays || 30) * DAY; }      // как часто спрашиваем «цены и даты актуальны?»
    _askRemind() { return (this.limits.winterRemindDays || 2) * DAY; }   // напоминание, если не ответили
    _askHide() { return (this.limits.winterHideDays || 3) * DAY; }       // без ответа столько — объявление скрывается
    // Любое действие хозяина с ценами/датами — это ответ «актуально»
    _confirm(l, t) { l.confirmedAt = t; delete l.askAt; delete l.askRemind; delete l.hiddenAt; }
    _snapC(l) { return { confirmedAt: l.confirmedAt, askAt: l.askAt, askRemind: l.askRemind, hiddenAt: l.hiddenAt }; }
    _restoreC(l, p) { for (const k of Object.keys(p)) { if (p[k] === undefined) delete l[k]; else l[k] = p[k]; } }
    _pubAt(l) { return l.publishedAt || l.created; }
    _expires(l) { return this._pubAt(l) + this._ttl(); }
    // active — в ленте, archived — «Снято»: лежит только у хозяина, пока не пройдёт срок хранения
    statusOf(l) { return this.now() >= this._expires(l) ? 'archived' : 'active'; }
    _purgeAt(l) { return this._expires(l) + this._archiveTtl(); }
    _isActive(l) { return this.statusOf(l) === 'active'; }

    async init() {
        const d = await this.file.load({ listings: {} });
        this.data = { listings: d.listings || {}, quota: d.quota || {} };
        this.removedSales = [];        // кого и что удалила миграция (server.js сообщает хозяевам и чистит связанное)
        const changed = await this._migrate();
        const moved = await this._migratePhotos();
        this.bytes = JSON.stringify(this.data).length;
        if (moved) this.logger.info?.(`Объявления: фото перенесены в файлы (${moved})`);
        this.logger.info?.(`Объявления: ${Object.keys(this.data.listings).length}, ${(this.bytes / 1048576).toFixed(1)} МБ${changed ? ` (миграция: ${changed})` : ''}`);
    }

    // Одноразовая подгонка старых данных под новые правила.
    //  • Продажа больше не поддерживается: такие объявления удаляются. Перед этим полная копия
    //    пишется в listings-sales-removed-<дата>.json рядом с listings.json.
    //  • Объявлениям без даты публикации даётся полный срок (7 дней) с момента запуска.
    async _migrate() {
        const t = this.now();
        const sales = Object.values(this.data.listings).filter(l => l.ad && l.ad.type === 'sale');
        let n = 0;
        if (sales.length) {
            const stamp = new Date(t).toISOString().replace(/[:.]/g, '-');
            const bak = new JsonFile({ file: path.join(path.dirname(this.file.file), `listings-sales-removed-${stamp}.json`), fsImpl: this.file.fs });
            await bak.save({ removedAt: t, listings: sales });      // не получилось сохранить копию — сервер не стартует, ничего не удалено
            for (const l of sales) { delete this.data.listings[l.id]; this.removedSales.push({ id: l.id, ownerId: l.ownerId, title: l.ad && l.ad.title }); }
            n += sales.length;
        }
        let stamped = 0, legacy = 0;
        for (const l of Object.values(this.data.listings)) {
            if (!l.publishedAt) { l.publishedAt = t; stamped++; }
            const a = l.ad;
            if (a && Array.isArray(a.units) && a.units.length && !a.main) {         // первая версия вариантов: первый вариант переходит в саму карточку
                const u0 = a.units.shift();
                a.main = { priceNum: u0.priceNum, price: u0.price, guests: u0.guests || '', rooms: u0.rooms || '', busy: u0.busy || [] };
                a.priceNum = u0.priceNum; a.price = u0.price; a.busy = a.main.busy;
                if (!a.units.length) { delete a.units; delete a.main; } else deriveCard(a);
                legacy++;
            }
        }
        // «Как заселиться» и «Правила» больше не спрашиваются в форме — убираем их и из уже опубликованных карточек
        let cleaned = 0;
        for (const l of Object.values(this.data.listings)) {
            const a = l.ad;
            if (!a) continue;
            let touched = false;
            for (const k of ['how', 'rules']) {
                if (a.form && typeof a.form === 'object' && k in a.form) { delete a.form[k]; touched = true; }
            }
            if (Array.isArray(a.rules) && a.rules.length) { a.rules = []; touched = true; }
            if (Array.isArray(a.terms) && a.terms.some(x => x && x.l === 'Как заселиться')) {
                a.terms = a.terms.filter(x => !(x && x.l === 'Как заселиться'));
                touched = true;
            }
            if (touched) cleaned++;
        }
        n += stamped + legacy + cleaned;
        if (n) await this.file.save(this.data);
        this.migrated = { sales: sales.length, stamped, cleaned };
        return n ? `продаж удалено ${sales.length}, получили срок ${stamped}, почищено карточек ${cleaned}` : '';
    }

    // ---------- фото в файлах ----------
    // Все снимки карточки (data:…) уходят в файлы, в карточке остаются ссылки. false — не удалось сохранить.
    async _externalize(ad) {
        const P = this.photos;
        const put = async (v) => (P.isData(v) ? await P.put(v) : v);
        const photos = [];
        for (const p of ad.photos || []) { const r = await put(p); if (!r) return false; photos.push(r); }
        let thumb = ad.thumb;
        if (thumb) { thumb = await put(thumb); if (!thumb) return false; }
        const units = [];
        for (const u of ad.units || []) {
            const up = [];
            for (const p of u.photos || []) { const r = await put(p); if (!r) return false; up.push(r); }
            units.push(up);
        }
        ad.photos = photos; if (ad.thumb) ad.thumb = thumb;
        (ad.units || []).forEach((u, i) => { u.photos = units[i]; });
        return true;
    }

    // Одноразовый перенос: снимки, которые лежат внутри listings.json, уходят в файлы. Перед этим делается копия
    // прежнего файла (listings-before-photos.json). Если снимок сохранить не удалось, он остаётся в карточке как был.
    async _migratePhotos() {
        if (!this.photos) return 0;
        const P = this.photos, all = Object.values(this.data.listings);
        const inline = (ad) => !!ad && ([...(ad.photos || []), ad.thumb, ...(ad.units || []).flatMap(u => u.photos || [])].some(v => P.isData(v)));
        if (!all.some(l => inline(l.ad))) return 0;
        try {
            const fs = require('fs').promises, path = require('path');
            const src = path.join(this.dataDir, 'listings.json'), dst = path.join(this.dataDir, 'listings-before-photos.json');
            await fs.access(dst).catch(() => fs.copyFile(src, dst));
        } catch (e) { this.logger.error?.(`listings: копия перед переносом фото не создана (${e.code || e.message}), перенос отложен`); return 0; }
        let n = 0;
        const put = async (v) => { if (!P.isData(v)) return v; const r = await P.put(v); if (r) n++; return r || v; };
        for (const l of all) {
            const ad = l.ad; if (!inline(ad)) continue;
            for (let i = 0; i < (ad.photos || []).length; i++) ad.photos[i] = await put(ad.photos[i]);
            if (ad.thumb) ad.thumb = await put(ad.thumb);
            for (const u of ad.units || []) for (let i = 0; i < (u.photos || []).length; i++) u.photos[i] = await put(u.photos[i]);
        }
        if (n) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`listings: перенос фото не сохранён (${e.code || e.message})`); } }
        return n;
    }

    // Все ссылки на файлы фото, которые нужны объявлениям (для чистки неиспользуемых файлов)
    photoRefs() {
        const out = new Set(), P = this.photos;
        if (!P) return out;
        const add = (v) => { if (P.isRef(v)) out.add(v); };
        for (const l of Object.values(this.data.listings)) {
            const ad = l.ad || {};
            (ad.photos || []).forEach(add); add(ad.thumb);
            for (const u of ad.units || []) (u.photos || []).forEach(add);
        }
        return out;
    }

    _compose(l, full) {
        const a = l.ad;
        const u = this.accounts.byId(l.ownerId);
        const cover = a.thumb || '';
        const ls = this.reviews ? this.reviews.listingStats(l.id) : { rating: null, count: 0 };
        const os = this.reviews ? this.reviews.ownerStats(l.ownerId) : { rating: null, count: 0 };
        return {
            id: l.id, ownerId: l.ownerId, created: l.created, updated: l.updated, edited: l.editedAt || 0,
            status: this.statusOf(l), publishedAt: this._pubAt(l), expires: this._expires(l),
            ...(this._isActive(l) ? {} : { purgeAt: this._purgeAt(l) }),
            bumpAt: l.bumpedAt ? l.bumpedAt + this._bumpWait() : 0,
            autoWinter: !!l.autoWinter, winterAsk: l.askAt ? l.askAt + this._askHide() : 0, hiddenAt: l.hiddenAt || 0,
            type: a.type, category: a.category || 'apartment', title: a.title, priceNum: a.priceNum, price: a.price,
            location: a.location, description: a.description,
            image: cover || (full && a.photos[0]) || '',
            photos: full ? a.photos : (cover ? [cover] : []),
            thumb: cover, partial: !full, photoCount: a.photos.length,
            walk: a.walk || null,
            views: 0, isVerified: !!(u && u.verified), isUrgent: false,
            unitsCount: (a.units || []).length + 1,
            main: a.main ? (full ? a.main : { priceNum: a.main.priceNum, price: a.main.price, guests: a.main.guests, rooms: a.main.rooms }) : null,
            units: (a.units || []).map(u => (full ? u : { id: u.id, name: u.name, priceNum: u.priceNum, price: u.price, guests: u.guests })),
            facts: a.facts, amenities: a.amenities, terms: a.terms, rules: a.rules,
            coords: a.coords, beach: a.beach, busy: a.busy, form: full ? a.form : undefined,
            since: a.since,
            owner: {
                id: l.ownerId, name: u ? u.name : l.ownerName, phone: l.owner.phone, color: '#FF7A59',
                since: a.since, about: l.owner.about, avatar: l.owner.avatar, rating: os.rating, reviews: os.count, response: ''
            },
            rating: ls.rating, reviewCount: ls.count
        };
    }

    // Сколько новых объявлений аккаунт опубликовал сегодня. Удаление счётчик не уменьшает.
    quota(userId) {
        const limit = this.limits.dailyListings || 3;
        const day = dayKey(this.now(), this.limits.serviceTz);
        const q = this.data.quota[userId];
        const used = q && q.day === day ? q.n : 0;
        return { used, limit, left: Math.max(0, limit - used), day };
    }

    // Лента: только то, что не снято, свежее поднятие выше
    _feed() {
        return Object.values(this.data.listings).filter(l => this._isActive(l)).sort((a, b) =>
            (b.updated - a.updated) || ((b.bumpedAt || 0) - (a.bumpedAt || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    // Страница ленты: новые сверху (при равных метках выше поднятое). before — id последнего полученного объявления.
    // next не null, если есть ещё страницы (раньше лишнее молча отрезалось на 200-м).
    page({ limit = 100, before = null } = {}) {
        const lim = Math.min(200, Math.max(1, Number(limit) || 100));
        let all = this._feed();
        const total = all.length;
        if (typeof before === 'string' && before) {
            const i = all.findIndex(l => l.id === before);
            if (i >= 0) all = all.slice(i + 1);
            else if (Number.isFinite(Number(before))) all = all.filter(l => l.updated < Number(before));
        }
        const items = all.slice(0, lim);
        const next = all.length > lim ? items[items.length - 1].id : null;
        return { listings: items.map(l => this._compose(l, false)), total, next };
    }

    list() { return this.page({ limit: 200 }).listings; }

    // Карта: отдаём только то, что попало в кадр. Если точек много, склеиваем их в кружки с числом, так что хоть 10 000 объявлений
    // не тянут за собой 10 000 меток. test(объявление) — фильтры; skip(id, ownerId) — скрытые по жалобам.
    // bbox = [юг, запад, север, восток], zoom — масштаб карты.
    mapView({ bbox, zoom = 14, test = null, skip = null, maxPins = 120, maxClusters = 200 } = {}) {
        const [s, w, n, e] = bbox;
        const padLat = (n - s) * 0.15, padLng = (e - w) * 0.15;
        const S = s - padLat, N = n + padLat, W = w - padLng, E = e + padLng;
        let total = 0, noPoint = 0;
        const inBox = [];
        for (const l of Object.values(this.data.listings)) {
            const a = l.ad;
            if (!this._isActive(l)) continue;
            if (skip && skip(l.id, l.ownerId)) continue;
            if (test) {
                const u = this.accounts.byId(l.ownerId);
                if (!test({ category: a.category || 'apartment', location: a.location, title: a.title, description: a.description, priceNum: a.priceNum,
                    type: a.type, busy: a.busy, form: a.form, facts: a.facts, coords: a.coords, beach: a.beach, amenities: a.amenities, isVerified: !!(u && u.verified) })) continue;
            }
            total++;
            const c = a.coords;
            if (!Array.isArray(c) || c.length !== 2 || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) { noPoint++; continue; }
            if (c[0] < S || c[0] > N || c[1] < W || c[1] > E) continue;
            inBox.push({ id: l.id, c, price: a.price, priceNum: a.priceNum, title: String(a.title || '').slice(0, 60) });
        }
        const pin = (x) => ({ id: x.id, coords: x.c, price: x.price, priceNum: x.priceNum, title: x.title });
        if (inBox.length <= maxPins) return { total, noPoint, inView: inBox.length, pins: inBox.map(pin), clusters: [] };
        const cell = 360 / Math.pow(2, Math.max(1, Math.min(20, Math.round(zoom)))) * (84 / 256);
        const cells = new Map();
        for (const x of inBox) {
            const k = Math.floor(x.c[0] / cell) + ':' + Math.floor(x.c[1] / cell);
            const g = cells.get(k);
            if (g) { g.n++; g.lat += x.c[0]; g.lng += x.c[1]; } else cells.set(k, { n: 1, lat: x.c[0], lng: x.c[1], one: x });
        }
        const pins = [], clusters = [];
        for (const g of cells.values()) {
            if (g.n === 1) pins.push(pin(g.one));
            else clusters.push({ coords: [Math.round(g.lat / g.n * 1e5) / 1e5, Math.round(g.lng / g.n * 1e5) / 1e5], count: g.n });
        }
        clusters.sort((a, b) => b.count - a.count);
        return { total, noPoint, inView: inBox.length, pins: pins.slice(0, maxPins), clusters: clusters.slice(0, maxClusters) };
    }

    // Снятое с ленты видит только хозяин (viewerId); остальным его как будто нет
    get(id, full = true, viewerId = null) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return null;
        if (!this._isActive(l) && !(viewerId && viewerId === l.ownerId)) return null;
        return this._compose(l, full);
    }

    // Все объявления человека, включая снятые («Мои публикации»), новые сверху
    mine(userId) {
        return Object.values(this.data.listings).filter(l => l.ownerId === userId)
            .sort((a, b) => (b.updated - a.updated) || (a.id < b.id ? -1 : 1)).map(l => this._compose(l, false));
    }

    async save(user, payload) {
        const c = cleanListing(payload && payload.ad, payload && payload.profile, this.photos ? { isRef: (s) => this.photos.has(s) } : undefined);
        if (!c.ok) return c;
        const id = payload && typeof payload.id === 'string' ? payload.id : null;
        let l = id ? this.data.listings[id] : null;
        if (id && !l) return fail('LISTING_NOT_FOUND');
        if (l && l.ownerId !== user.id) return fail('NOT_OWNER');
        // Снимки уходят в файлы, в карточке остаются ссылки. Всё, что ниже (лимиты и запись), идёт без пауз.
        if (this.photos) {
            if (!(await this._externalize(c.value.ad))) return fail('LISTINGS_FULL', { message: 'Не удалось сохранить фото. Попробуйте позже' });
            l = id ? this.data.listings[id] : null;
            if (id && !l) return fail('LISTING_NOT_FOUND');
        }

        const mine = Object.values(this.data.listings).filter(x => x.ownerId === user.id).length;
        if (!l && mine >= MAX_PER_USER) return fail('TOO_MANY_LISTINGS');

        const prev = l ? JSON.parse(JSON.stringify(l)) : null;
        const added = JSON.stringify(c.value).length - (prev ? JSON.stringify({ ad: prev.ad, owner: prev.owner }).length : 0);
        if (this.bytes + added > this.limits.maxListingsBytes) return fail('LISTINGS_FULL');

        // Дневной лимит: проверка и учёт идут синхронно (до первого await),
        // поэтому параллельные запросы не пробьют лимит
        const isNew = !l;
        let quotaPrev;
        if (isNew) {
            const q = this.quota(user.id);
            if (q.left <= 0) return fail('DAILY_LIMIT', { quota: q });
            quotaPrev = this.data.quota[user.id];
            this.data.quota[user.id] = { day: q.day, n: q.used + 1 };
        }

        const t = this.now();
        if (!l) {
            l = { id: 'l_' + crypto.randomBytes(8).toString('hex'), ownerId: user.id, ownerName: user.name, created: t, publishedAt: t, updated: t };
            this.data.listings[l.id] = l;
        } else {
            l.editedAt = t;      // правка не поднимает карточку в ленте и не продлевает срок: для этого есть «Поднять» и «Опубликовать снова»
        }
        l.ad = c.value.ad; l.owner = c.value.owner; l.ownerName = user.name;
        // автопродление на зиму: включить можно только с 1 октября по 30 апреля, выключить — всегда
        const awWant = payload && (typeof payload.autoWinter === 'boolean' ? payload.autoWinter : (payload.ad && typeof payload.ad.autoWinter === 'boolean' ? payload.ad.autoWinter : undefined));
        if (typeof awWant === 'boolean') {
            const on = awWant && inWinter(t, this.limits.serviceTz);
            if (on && !l.autoWinter) l.winterSince = t;
            if (on) l.autoWinter = true; else delete l.autoWinter;
            if (!on) { delete l.askAt; delete l.askRemind; }
        }
        this._confirm(l, t);
        const oldBytes = this.bytes;
        this.bytes += added;
        try { await this.file.save(this.data); }
        catch (e) {
            this.bytes = oldBytes;
            if (isNew) { if (quotaPrev === undefined) delete this.data.quota[user.id]; else this.data.quota[user.id] = quotaPrev; }
            if (prev) this.data.listings[l.id] = prev; else delete this.data.listings[l.id];
            this.logger.error?.(`listings: ${e.code || e.message}`);
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, listing: this._compose(l, true), quota: this.quota(user.id), created: isNew };
    }

    // «Поднять»: карточка встаёт наверх ленты, не чаще раза в 24 часа. Срок в ленте не продлевается.
    async bump(user, id) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        if (!this._isActive(l)) return fail('LISTING_ARCHIVED');
        const t = this.now(), wait = this._bumpWait();
        if (l.bumpedAt && t - l.bumpedAt < wait) return fail('BUMP_WAIT', { message: 'Поднимать объявление можно раз в 24 часа', wait: Math.ceil((wait - (t - l.bumpedAt)) / 1000) });
        const prev = { updated: l.updated, bumpedAt: l.bumpedAt };
        l.updated = t; l.bumpedAt = t;
        try { await this.file.save(this.data); }
        catch (e) { l.updated = prev.updated; if (prev.bumpedAt === undefined) delete l.bumpedAt; else l.bumpedAt = prev.bumpedAt; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, listing: this._compose(l, false) };
    }

    // Только календарь занятости: без полной правки карточки и без расхода лимита. unitId пустой — календарь самой карточки (первого варианта).
    async setBusy(user, id, unitId, rawDates) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        if (!Array.isArray(rawDates) || rawDates.length > 800) return fail('BAD_LISTING');
        const dates = [...new Set(rawDates.filter(d => typeof d === 'string' && DATE_RE.test(d)))].sort().slice(0, 400);
        const a = l.ad, hasUnits = Array.isArray(a.units) && a.units.length > 0 && a.main;
        const prev = JSON.parse(JSON.stringify({ busy: a.busy, main: a.main || null, units: a.units || null, price: a.price, priceNum: a.priceNum, form: a.form, editedAt: l.editedAt }));
        if (unitId) {
            const u = hasUnits ? a.units.find(x => x.id === unitId) : null;
            if (!u) return fail('LISTING_NOT_FOUND');
            u.busy = dates;
        } else if (hasUnits) a.main.busy = dates;
        else a.busy = dates;
        deriveCard(a);
        l.editedAt = this.now();
        const snapC = this._snapC(l); this._confirm(l, l.editedAt);
        try { await this.file.save(this.data); }
        catch (e) {
            this._restoreC(l, snapC);
            a.busy = prev.busy; a.price = prev.price; a.priceNum = prev.priceNum; a.form = prev.form;
            if (prev.main) a.main = prev.main; if (prev.units) a.units = prev.units;
            if (prev.editedAt === undefined) delete l.editedAt; else l.editedAt = prev.editedAt;
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, listing: this._compose(l, true) };
    }

    // «Опубликовать снова»: новый срок в ленте (полные 7 дней), карточка наверху. Работает и для снятой, и для ещё активной.
    // Без правок и без расхода дневного лимита; счётчик «Поднять» тоже сбрасывается.
    async republish(user, id) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        const t = this.now(), wait = this._bumpWait();
        // у ещё не снятой карточки «Опубликовать снова» — не чаще раза в 24 часа, иначе это «Поднять» в обход паузы
        if (this._isActive(l)) {
            const gap = t - Math.max(this._pubAt(l), l.bumpedAt || 0);
            if (gap < wait) return fail('BUMP_WAIT', { message: 'Опубликовать снова можно раз в 24 часа', wait: Math.ceil((wait - gap) / 1000) });
        }
        const prev = { publishedAt: l.publishedAt, updated: l.updated, bumpedAt: l.bumpedAt, notified: l.notified };
        const snapC = this._snapC(l);
        l.publishedAt = t; l.updated = t; l.bumpedAt = t; delete l.notified;          // и «Поднять» после этого тоже через 24 часа
        this._confirm(l, t);
        try { await this.file.save(this.data); }
        catch (e) {
            this._restoreC(l, snapC);
            l.publishedAt = prev.publishedAt; l.updated = prev.updated;
            if (prev.bumpedAt === undefined) delete l.bumpedAt; else l.bumpedAt = prev.bumpedAt;
            if (prev.notified !== undefined) l.notified = prev.notified;
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, listing: this._compose(l, false) };
    }

    // «Да, актуально»: хозяин подтвердил цены и даты — запрос закрыт, следующий через 30 дней. Только для объявления в ленте.
    async confirm(user, id) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        if (!this._isActive(l)) return fail('LISTING_ARCHIVED');
        const snapC = this._snapC(l);
        this._confirm(l, this.now());
        try { await this.file.save(this.data); }
        catch (e) { this._restoreC(l, snapC); return fail('STORE_UNAVAILABLE'); }
        return { ok: true, listing: this._compose(l, false) };
    }

    // Включить/выключить автопродление не открывая правку карточки. Включить можно с 1 октября по 30 апреля.
    async setAutoWinter(user, id, on) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        const t = this.now();
        if (on && !inWinter(t, this.limits.serviceTz)) return fail('NOT_WINTER', { message: 'Автопродление включается с 1 октября по 30 апреля. Летом объявление обновляется вручную' });
        const prevA = { autoWinter: l.autoWinter, winterSince: l.winterSince }, snapC = this._snapC(l);
        if (on) { if (!l.autoWinter) l.winterSince = t; l.autoWinter = true; this._confirm(l, t); }
        else { delete l.autoWinter; delete l.askAt; delete l.askRemind; }
        try { await this.file.save(this.data); }
        catch (e) { this._restoreC(l, snapC); this._restoreC(l, prevA); return fail('STORE_UNAVAILABLE'); }
        return { ok: true, listing: this._compose(l, false) };
    }

    // «Обновить все»: для хозяев нескольких объявлений. Снятые публикуются снова, ещё активные — если с их публикации/подъёма прошли сутки.
    // Остальные пропускаются без ошибки (skipped), одно сохранение на всё.
    async refreshAll(user) {
        const t = this.now(), wait = this._bumpWait();
        const mine = Object.values(this.data.listings).filter(l => l.ownerId === user.id);
        if (!mine.length) return { ok: true, done: 0, skipped: 0, ids: [] };
        const prev = new Map(), ids = [];
        let skipped = 0, step = 0;
        for (const l of mine.sort((a, b) => (a.created || 0) - (b.created || 0))) {
            if (this._isActive(l) && t - Math.max(this._pubAt(l), l.bumpedAt || 0) < wait) { skipped++; continue; }
            prev.set(l.id, { publishedAt: l.publishedAt, updated: l.updated, bumpedAt: l.bumpedAt, notified: l.notified, c: this._snapC(l) });
            this._confirm(l, t);
            l.publishedAt = t; l.updated = t + step++; l.bumpedAt = t; delete l.notified;     // порядок в ленте сохраняется
            ids.push(l.id);
        }
        if (!ids.length) return { ok: true, done: 0, skipped, ids };
        try { await this.file.save(this.data); }
        catch (e) {
            for (const [id, p] of prev) {
                const l = this.data.listings[id];
                l.publishedAt = p.publishedAt; l.updated = p.updated; this._restoreC(l, p.c);
                if (p.bumpedAt === undefined) delete l.bumpedAt; else l.bumpedAt = p.bumpedAt;
                if (p.notified !== undefined) l.notified = p.notified;
            }
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, done: ids.length, skipped, ids };
    }

    // Периодическая работа (раз в 10 минут). Возвращает, о чём сообщить хозяевам:
    //  warn — через сутки карточка уйдёт из ленты; expired — только что снята; bottom — карточка ниже 30-го места, подъём доступен;
    //  purgeWarn — через 7 дней снятую карточку удалят насовсем. Старше 90 дней после снятия удаляются сразу (purged).
    // Каждое уведомление уходит один раз за круг публикации (флаги в l.notified привязаны к дате публикации).
    async sweep() {
        const t = this.now();
        const out = { warn: [], expired: [], bottom: [], purgeWarn: [], purged: [], ask: [], askRemind: [], hidden: [] };
        const warnBefore = (this.limits.listingWarnHours || 24) * HOUR;
        const purgeWarnBefore = (this.limits.listingPurgeWarnDays || 7) * DAY;
        const rankLimit = this.limits.feedBottomRank || 30;
        const bottomGap = (this.limits.listingBottomRemindHours || 72) * HOUR;
        let dirty = false;
        const item = (l) => ({ id: l.id, ownerId: l.ownerId, title: l.ad && l.ad.title, expires: this._expires(l), purgeAt: this._purgeAt(l) });
        const flag = (l, k) => {
            const n = l.notified || (l.notified = {});
            if (n[k] === this._pubAt(l)) return false;
            n[k] = this._pubAt(l); dirty = true; return true;
        };
        const all = Object.values(this.data.listings);
        // автопродление на зиму (1 октября — 30 апреля): сами продлеваем, раз в месяц спрашиваем «актуально?», без ответа 3 дня — скрываем
        const winter = inWinter(t, this.limits.serviceTz);
        for (const l of all) {
            if (!l.autoWinter || !this._isActive(l)) continue;
            if (!winter) { if (l.askAt) { delete l.askAt; delete l.askRemind; dirty = true; } continue; }
            if (l.askAt) {
                if (t - l.askAt >= this._askHide()) {
                    l.publishedAt = t - this._ttl(); l.hiddenAt = t;      // срок вышел сейчас: объявление уходит в «Снято»
                    delete l.askAt; delete l.askRemind; flag(l, 'expired'); dirty = true;
                    out.hidden.push(item(l)); continue;
                }
                if (t - l.askAt >= this._askRemind() && l.askRemind !== l.askAt) { l.askRemind = l.askAt; dirty = true; out.askRemind.push({ ...item(l), deadline: l.askAt + this._askHide() }); }
            } else if (t - (l.confirmedAt || l.winterSince || l.created) >= this._askEvery()) {
                l.askAt = t; dirty = true; out.ask.push({ ...item(l), deadline: t + this._askHide() });
            }
            if (t >= this._expires(l) - warnBefore) { l.publishedAt = t; dirty = true; }     // продлеваем ещё на срок публикации; место в ленте не меняется
        }
        for (const l of all) {
            const exp = this._expires(l), purge = this._purgeAt(l);
            if (t >= purge) { out.purged.push(item(l)); continue; }
            if (t >= exp) {
                if (flag(l, 'expired')) out.expired.push(item(l));
                if (t >= purge - purgeWarnBefore && flag(l, 'purgeWarn')) out.purgeWarn.push(item(l));
            } else if (t >= exp - warnBefore && flag(l, 'warn')) out.warn.push(item(l));
        }
        // ниже N-го места в ленте и «Поднять» уже можно: напоминаем не чаще раза в bottomGap и не больше одного раза в сутки на человека
        const feed = this._feed();
        const perOwner = new Set(all.filter(x => x.bottomAt && t - x.bottomAt < DAY).map(x => x.ownerId));
        feed.forEach((l, i) => {
            if (i < rankLimit || perOwner.has(l.ownerId)) return;
            if (l.bumpedAt && t - l.bumpedAt < this._bumpWait()) return;
            if (t >= this._expires(l) - warnBefore) return;                       // скоро и так снимется: пусть хозяин решает про «Опубликовать снова»
            if (l.bottomAt && t - l.bottomAt < bottomGap) return;
            l.bottomAt = t; dirty = true; perOwner.add(l.ownerId);
            out.bottom.push({ ...item(l), rank: i + 1 });
        });
        if (out.purged.length) {
            for (const x of out.purged) delete this.data.listings[x.id];
            this.bytes = JSON.stringify(this.data).length;
            dirty = true;
        }
        if (dirty) {
            try { await this.file.save(this.data); }
            catch (e) { this.logger.error?.(`listings sweep: ${e.code || e.message}`); return { warn: [], expired: [], bottom: [], purgeWarn: [], purged: [], ask: [], askRemind: [], hidden: [] }; }
        }
        return out;
    }

    // Нужен ли файл ленты кадров какому-нибудь объявлению (иначе его можно удалять)
    usesWalk(id) { return Object.values(this.data.listings).some(l => l.ad && l.ad.walk && l.ad.walk.id === id); }

    // Для подбора: объявления в «сыром» виде и лёгкая карточка для показа
    raws() { return Object.values(this.data.listings).filter(l => this._isActive(l)); }       // только то, что в ленте
    rawsAll() { return Object.values(this.data.listings); }
    rawById(id) { return typeof id === 'string' ? this.data.listings[id] || null : null; }
    light(l) { return this._compose(l, false); }

    // Для модерации: все объявления с владельцами
    listAll() {
        return Object.values(this.data.listings).sort((a, b) => b.created - a.created).slice(0, 500).map(l => ({
            id: l.id, ownerId: l.ownerId, ownerName: l.ownerName, created: l.created, updated: l.updated, status: this.statusOf(l),
            title: l.ad && l.ad.title, price: l.ad && l.ad.price, location: l.ad && l.ad.location,
            thumb: (l.ad && (l.ad.thumb || (l.ad.photos && l.ad.photos[0]))) || '', photos: (l.ad && l.ad.photos || []).length,
            phone: l.owner && l.owner.phone || ''
        }));
    }

    async removeAny(id) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        delete this.data.listings[id];
        try { await this.file.save(this.data); }
        catch (e) { this.data.listings[id] = l; return fail('STORE_UNAVAILABLE'); }
        this.bytes = JSON.stringify(this.data).length;
        return { ok: true, ownerName: l.ownerName, ownerId: l.ownerId, title: l.ad && l.ad.title };
    }

    async remove(user, id) {
        const l = typeof id === 'string' ? this.data.listings[id] : null;
        if (!l) return fail('LISTING_NOT_FOUND');
        if (l.ownerId !== user.id) return fail('NOT_OWNER');
        delete this.data.listings[id];
        try { await this.file.save(this.data); }
        catch (e) { this.data.listings[id] = l; return fail('STORE_UNAVAILABLE'); }
        this.bytes = JSON.stringify(this.data).length;
        return { ok: true };
    }
}

// Удаление всех объявлений пользователя (при удалении аккаунта). Возвращает id удалённых
ListingStore.prototype.eraseUser = async function (userId) {
    const gone = Object.values(this.data.listings).filter(l => l.ownerId === userId);
    if (!gone.length && !this.data.quota[userId]) return [];
    const quotaPrev = this.data.quota[userId];
    for (const l of gone) delete this.data.listings[l.id];
    delete this.data.quota[userId];
    try { await this.file.save(this.data); }
    catch (e) { for (const l of gone) this.data.listings[l.id] = l; if (quotaPrev !== undefined) this.data.quota[userId] = quotaPrev; throw e; }
    this.bytes = JSON.stringify(this.data).length;
    return gone.map(l => l.id);
};

module.exports = { MAX_UNITS, ListingStore, cleanListing, cleanWalk, dayKey, inWinter };
