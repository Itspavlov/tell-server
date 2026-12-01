'use strict';
// ============================================
// Запросы арендаторов («Ищу жильё»).
// Это отдельные записи со своим id, статусом и сроком жизни, а не просто сообщения чата.
// Правила (всё проверяется здесь, на сервере):
//  • новый запрос — не чаще раза в 60 секунд на аккаунт (с любого устройства и вкладки);
//  • правка запроса не считается новой публикацией и не поднимает его в ленте;
//  • одинаковый активный запрос от одного человека второй раз не принимается;
//  • срок жизни 14 дней, потом статус «Истёк срок».
// Проверка и учёт лимита идут синхронно, до первого await: параллельные запросы лимит не обходят.
// ============================================
const crypto = require('crypto');
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { normalizeText, fail } = require('./validate');
const { matches, similar, districtHit, SEA_STEPS } = require('./match');
const { ID_RE: MEDIA_ID_RE } = require('./media');
const { cleanPhone } = require('./services');

const CATEGORIES = ['apartment', 'house', 'hotel', 'room', 'guest'];
const SECTIONS = ['housing', 'work', 'trips', 'services'];   // раздел, где лежит карточка
const KINDS = ['seek', 'offer'];                            // «Ищу» / «Предоставляю» (для жилья «Предоставляю» — обычное объявление)
const STATUSES = ['active', 'found', 'closed'];   // «истёк» вычисляется по времени
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86400000, HOUR = 3600000;
const ART_RE = /^a(0[1-9]|[1-6][0-9]|70)$/;                // картинка-иллюстрация вакансии из готовой библиотеки (a01…a70)
const PAY_PERIODS = ['daily', 'weekly', 'biweekly', 'monthly'];
const VEHICLES = ['car', 'minivan', 'microbus', 'bus'];   // тип авто в поездках: легковая, минивен, микроавтобус, автобус   // как часто платят: каждый день, раз в неделю, раз в две недели, раз в месяц
const MAX_CAR_PHOTOS = 3;                               // фото автомобиля в карточке «Предлагаю поездку»

const text = (v, max) => { const r = normalizeText(typeof v === 'string' ? v : '', max); return r.ok ? r.value : ''; };
const num = (v, min, max) => { if (v === '' || v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null; };
const validDate = (s) => DATE_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));

function cleanRequest(raw, today) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('BAD_REQUEST');
    const section = SECTIONS.includes(raw.section) ? raw.section : 'housing';
    const housing = section === 'housing';
    // у жилья «Предоставляю» — это объявление, а не запрос
    const kind = housing ? 'seek' : (KINDS.includes(raw.kind) ? raw.kind : 'seek');
    const category = housing && CATEGORIES.includes(raw.category) ? raw.category : '';
    const city = text(raw.city, 60), district = housing ? text(raw.district, 60) : '', note = text(raw.text, 300);
    const title = housing ? '' : text(raw.title, 80);
    const from = typeof raw.dateFrom === 'string' && raw.dateFrom ? raw.dateFrom : '';
    const to = typeof raw.dateTo === 'string' && raw.dateTo ? raw.dateTo : '';
    if ((from && !validDate(from)) || (to && !validDate(to))) return fail('BAD_REQUEST');
    if (from && from < today) return fail('BAD_REQUEST');
    if (to && !from) return fail('BAD_REQUEST');
    if (from && to && to < from) return fail('BAD_REQUEST');
    if (raw.guests !== undefined && raw.guests !== '' && raw.guests !== null && num(raw.guests, 1, 30) === null) return fail('BAD_REQUEST');
    if (raw.budget !== undefined && raw.budget !== '' && raw.budget !== null && num(raw.budget, 1, 10_000_000) === null) return fail('BAD_REQUEST');
    const guests = num(raw.guests, 1, 30), budget = num(raw.budget, 1, 10_000_000);
    const pets = housing && (raw.pets === true || raw.pets === 'true' || raw.pets === 1 || raw.pets === '1');
    // «до моря» для жилья: 0 — любое, дальше 100 м / 500 м / 1 км / 2 км
    let sea = 0;
    if (housing && raw.sea !== undefined && raw.sea !== null && raw.sea !== '') {
        sea = Number(raw.sea);
        if (!SEA_STEPS.includes(sea)) return fail('BAD_REQUEST');
    }
    if (housing && !city && !note && !category) return fail('BAD_REQUEST');   // совсем пустой запрос не нужен
    if (!housing && !title) return fail('BAD_REQUEST');                       // у остальных разделов нужен заголовок
    // «цена договорная»: у работы и поездок вместо суммы
    const negotiable = !housing && (raw.negotiable === true || raw.negotiable === 'true' || raw.negotiable === 1 || raw.negotiable === '1');
    const value = { section, kind, title, category, city, district, dateFrom: from, dateTo: to, guests, budget: negotiable ? null : budget, negotiable, pets, sea, text: note };
    // фото автомобиля: только у «Предлагаю поездку», это id файлов из /api/media (принадлежность владельцу проверяет http.js)
    if (section === 'trips' && kind === 'offer' && raw.photos !== undefined) {
        if (!Array.isArray(raw.photos) || raw.photos.length > MAX_CAR_PHOTOS) return fail('IMAGE_INVALID');
        const ids = [];
        for (const id of raw.photos) {
            if (typeof id !== 'string' || !MEDIA_ID_RE.test(id)) return fail('IMAGE_INVALID');
            if (!ids.includes(id)) ids.push(id);
        }
        value.photos = ids;
    }
    // иллюстрация вакансии: только «Предлагаю работу», id из готовой библиотеки (пустая строка убирает картинку)
    if (section === 'work' && kind === 'offer' && raw.art !== undefined) {
        if (raw.art === '' || raw.art === null) value.art = '';
        else if (typeof raw.art === 'string' && ART_RE.test(raw.art)) value.art = raw.art;
        else return fail('BAD_REQUEST');
    }
    // поездки: тип авто, «с животным», «багаж» (и у «Найти транспорт», и у «Найти пассажиров»)
    if (section === 'trips') {
        if (raw.vehicle !== undefined && raw.vehicle !== '' && raw.vehicle !== null && !VEHICLES.includes(raw.vehicle)) return fail('BAD_REQUEST');
        const yes = (x) => x === true || x === 'true' || x === 1 || x === '1';
        value.vehicle = VEHICLES.includes(raw.vehicle) ? raw.vehicle : ''; value.animal = yes(raw.animal); value.luggage = yes(raw.luggage);
    }
    // телефон (его можно скрыть): у работы и у «Предлагаю поездку»
    if (section === 'work' || (section === 'trips' && kind === 'offer')) {
        const ph = cleanPhone(raw.phone); if (!ph.ok) return fail('SERVICE_PHONE');
        value.phone = ph.value; value.hidePhone = !!ph.value && (raw.hidePhone === true || raw.hidePhone === 'true' || raw.hidePhone === 1 || raw.hidePhone === '1');
    }
    // у «Найти сотрудника» ещё период выплат и вилка зарплаты «от и до»
    if (section === 'work') {
        if (kind === 'offer') {
            const bad = (x) => x !== undefined && x !== '' && x !== null && num(x, 1, 10_000_000) === null;
            if (bad(raw.salaryFrom) || bad(raw.salaryTo)) return fail('BAD_REQUEST');
            const sf = negotiable ? null : num(raw.salaryFrom, 1, 10_000_000), st = negotiable ? null : num(raw.salaryTo, 1, 10_000_000);
            if (sf !== null && st !== null && st < sf) return fail('BAD_REQUEST');
            value.salaryFrom = sf; value.salaryTo = st;
            if (sf !== null || st !== null) value.budget = sf !== null ? sf : st;     // для списков и сортировки
            if (raw.payPeriod !== undefined && raw.payPeriod !== '' && !PAY_PERIODS.includes(raw.payPeriod)) return fail('BAD_REQUEST');
            value.payPeriod = PAY_PERIODS.includes(raw.payPeriod) ? raw.payPeriod : '';
        }
    }
    // точка на карте из подсказок адреса (необязательно): [широта, долгота]
    if (raw.coords !== undefined && raw.coords !== null && raw.coords !== '') {
        const c = raw.coords;
        if (!Array.isArray(c) || c.length !== 2) return fail('BAD_REQUEST');
        const la = Number(c[0]), lo = Number(c[1]);
        if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return fail('BAD_REQUEST');
        value.coords = [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5];
    } else if (raw.coords === null || raw.coords === '') value.coords = null;
    return { ok: true, value };
}

const sig = (v) => crypto.createHash('sha1').update([v.section, v.kind, v.title, v.category, v.city, v.district, v.dateFrom, v.dateTo, v.guests, v.budget, v.negotiable ? 'neg' : '', v.pets ? 'pets' : '', v.vehicle || '', v.animal ? 'animal' : '', v.luggage ? 'lug' : '', v.text].map(x => String(x === null ? '' : x).toLowerCase()).join('|')).digest('hex');

class RequestStore {
    constructor({ dataDir, limits, now = Date.now, logger = console, fsImpl, dayOf }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'requests.json'), fsImpl });
        this.limits = limits; this.now = now; this.logger = logger;
        this.dayOf = dayOf || ((ts) => new Date(ts).toISOString().slice(0, 10));
        this.data = { requests: {}, lastPost: {}, offers: {} };
    }

    async renameOwner(userId, name) {
        let n = 0;
        for (const r of Object.values(this.data.requests)) if (r.ownerId === userId && r.ownerName !== name) { r.ownerName = name; n++; }
        for (const o of Object.values(this.data.offers || {})) if (o.ownerId === userId && o.ownerName !== name) { o.ownerName = name; n++; }
        if (n) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`requests rename: ${e.code || e.message}`); } }
        return n;
    }

    async init() {
        const d = await this.file.load({});
        this.data = { requests: d.requests || {}, lastPost: d.lastPost || {}, offers: d.offers || {}, cardLife: d.cardLife || 0 };
        const moved = await this._migrateCards();
        this.logger.info?.(`Запросы арендаторов: ${Object.keys(this.data.requests).length}${moved ? ` (новые сроки карточек: ${moved})` : ''}`);
    }

    // Одноразово: карточки «Работы», «Поездок» и «Развлечений» перешли на правила жилья (7 дней в ленте).
    // Те, что были в ленте по прежнему правилу (14 дней), получают полные 7 дней с момента перехода;
    // уже снятым повторное уведомление «снята с ленты» не шлём.
    async _migrateCards() {
        if (this.data.cardLife) return 0;
        const t = this.now(); let n = 0, touched = 0;
        for (const r of Object.values(this.data.requests)) {
            if (!this._isCard(r) || r.status !== 'active' || r.publishedAt) continue;
            if (t <= r.created + this._ttl()) { r.publishedAt = t; n++; } else r.life = { expired: r.created };
            touched++;
        }
        this.data.cardLife = 1;
        if (touched) { try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`requests migrate: ${e.code || e.message}`); } }
        return n;
    }

    _ttl() { return (this.limits.requestTtlDays || 14) * DAY; }
    // Карточки разделов «Работа», «Поездки», «Развлечения» живут по правилам жилья: 7 дней в ленте, «Поднять» раз в сутки,
    // потом «Снято» (видит только автор) 90 дней. Запросы «Хочу снять» в жилье — по-прежнему 14 дней.
    _isCard(r) { return (r.section || 'housing') !== 'housing'; }
    _ttlOf(r) { return this._isCard(r) ? (this.limits.listingTtlDays || 7) * DAY : this._ttl(); }
    _pubAt(r) { return r.publishedAt || r.created; }
    _expires(r) { return this._pubAt(r) + this._ttlOf(r); }
    _purgeAt(r) { return this._expires(r) + (this._isCard(r) ? (this.limits.listingArchiveDays || 90) : 60) * DAY; }
    _bumpWait() { return (this.limits.listingBumpHours || 24) * HOUR; }
    _top(r) { return Math.max(this._pubAt(r), r.bumpedAt || 0); }          // место в ленте: свежие и поднятые сверху
    _status(r) { return r.status === 'active' && this.now() > this._expires(r) ? 'expired' : r.status; }

    _view(r, viewerId) {
        return {
            id: r.id, ownerId: r.ownerId, ownerName: r.ownerName, created: r.created, updated: r.updated,
            expires: this._expires(r), status: this._status(r), mine: viewerId === r.ownerId,
            publishedAt: this._pubAt(r), top: this._top(r), bumpAt: r.bumpedAt || 0, purgeAt: this._purgeAt(r),
            section: r.section || 'housing', kind: r.kind || 'seek', title: r.title || '', category: r.category, city: r.city, district: r.district, dateFrom: r.dateFrom, dateTo: r.dateTo,
            guests: r.guests, budget: r.budget, negotiable: !!r.negotiable, pets: !!r.pets, sea: Number(r.sea) || 0, text: r.text, notify: r.notify !== false,
            photos: Array.isArray(r.photos) ? r.photos : [],
            // гостю (без входа) номер не отдаём, но сообщаем, что он есть: на сайте кнопка «Позвонить» попросит войти
            phone: r.phone && viewerId && (!r.hidePhone || viewerId === r.ownerId) ? r.phone : '', hidePhone: !!r.hidePhone,
            phoneLocked: !viewerId && !!r.phone && !r.hidePhone,
            salaryFrom: r.salaryFrom || null, salaryTo: r.salaryTo || null, payPeriod: r.payPeriod || '',
            vehicle: VEHICLES.includes(r.vehicle) ? r.vehicle : '', animal: !!r.animal, luggage: !!r.luggage,
            coords: Array.isArray(r.coords) && r.coords.length === 2 ? r.coords : null,
            art: typeof r.art === 'string' && ART_RE.test(r.art) ? r.art : ''
        };
    }

    // Сколько секунд осталось до следующего запроса
    cooldown(userId) {
        const cd = (this.limits.requestCooldownSec || 60) * 1000;
        const last = this.data.lastPost[userId] || 0;
        return Math.max(0, Math.ceil((last + cd - this.now()) / 1000));
    }

    list({ viewerId = null, status = 'active', category = '', city = '', mine = false, limit = 100, section = '', kind = '' } = {}) {
        const c = String(city || '').trim().toLowerCase();
        return Object.values(this.data.requests)
            .filter(r => !mine || r.ownerId === viewerId)
            .filter(r => status === 'all' || this._status(r) === status)
            .filter(r => !category || r.category === category)
            .filter(r => !section || (r.section || 'housing') === section)
            .filter(r => !kind || (r.kind || 'seek') === kind)
            .filter(r => !c || (r.city || '').toLowerCase().includes(c))
            .sort((a, b) => this._top(b) - this._top(a))       // порядок задаёт время публикации и «Поднять»; правки не поднимают
            .slice(0, Math.min(200, limit))
            .map(r => this._view(r, viewerId));
    }

    get(id, viewerId) { const r = typeof id === 'string' ? this.data.requests[id] : null; return r ? this._view(r, viewerId) : null; }

    async create(user, raw) {
        const t = this.now();
        const c = cleanRequest(raw, this.dayOf(t));
        if (!c.ok) return c;
        const wait = this.cooldown(user.id);
        if (wait > 0) return fail('REQUEST_WAIT', { wait });
        const mineActive = Object.values(this.data.requests).filter(r => r.ownerId === user.id && this._status(r) === 'active');
        const s = sig(c.value);
        if (mineActive.some(r => r.sig === s)) return fail('REQUEST_DUPLICATE');
        if (mineActive.length >= (this.limits.maxActiveRequests || 5)) return fail('TOO_MANY_REQUESTS');

        // учёт лимита синхронно, до сохранения
        const id = 'r_' + crypto.randomBytes(8).toString('hex');
        const prevLast = this.data.lastPost[user.id];
        this.data.lastPost[user.id] = t;
        const r = { id, ownerId: user.id, ownerName: user.name, created: t, updated: t, status: 'active', sig: s, notify: true, notified: [], ...c.value };
        this.data.requests[id] = r;
        try { await this.file.save(this.data); }
        catch (e) {
            delete this.data.requests[id];
            if (prevLast === undefined) delete this.data.lastPost[user.id]; else this.data.lastPost[user.id] = prevLast;
            this.logger.error?.(`requests: ${e.code || e.message}`);
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, request: this._view(r, user.id), cooldown: this.cooldown(user.id) };
    }

    // Правка: без лимита и без подъёма в ленте
    async edit(user, id, raw) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        if (this._status(r) !== 'active') return fail('BAD_REQUEST');
        const c = cleanRequest(raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw, section: r.section || 'housing', kind: r.kind || 'seek' } : raw, this.dayOf(this.now()));
        if (!c.ok) return c;
        const s = sig(c.value);
        const dup = Object.values(this.data.requests).some(x => x.id !== id && x.ownerId === user.id && this._status(x) === 'active' && x.sig === s);
        if (dup) return fail('REQUEST_DUPLICATE');
        const prev = JSON.parse(JSON.stringify(r));
        Object.assign(r, c.value, { sig: s, updated: this.now() });
        try { await this.file.save(this.data); }
        catch (e) { this.data.requests[id] = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, request: this._view(r, user.id) };
    }

    async setStatus(user, id, status) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        if (!STATUSES.includes(status) || status === 'active') return fail('BAD_REQUEST');
        const prev = r.status;
        r.status = status; r.updated = this.now();
        try { await this.file.save(this.data); }
        catch (e) { r.status = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, request: this._view(r, user.id) };
    }

    // «Поднять»: карточка раздела встаёт наверх ленты. Раз в 24 часа, срок в ленте не меняется.
    async bump(user, id) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        if (!this._isCard(r)) return fail('BAD_REQUEST');
        if (this._status(r) !== 'active') return fail('REQUEST_CLOSED', { message: 'Карточка снята с ленты. Опубликуйте её снова' });
        const t = this.now(), wait = this._bumpWait();
        if (r.bumpedAt && t - r.bumpedAt < wait) return fail('BUMP_WAIT', { message: 'Поднимать карточку можно раз в 24 часа', wait: Math.ceil((wait - (t - r.bumpedAt)) / 1000) });
        const prev = r.bumpedAt;
        r.bumpedAt = t;
        try { await this.file.save(this.data); }
        catch (e) { if (prev === undefined) delete r.bumpedAt; else r.bumpedAt = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, request: this._view(r, user.id) };
    }

    // «Опубликовать снова»: снятая (или закрытая) карточка возвращается в ленту на новый срок и встаёт наверх.
    // Дневной лимит не тратится. У карточки, которая ещё в ленте, — не чаще раза в 24 часа.
    async republish(user, id) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        if (!this._isCard(r)) return fail('BAD_REQUEST');
        const t = this.now(), wait = this._bumpWait(), wasActive = this._status(r) === 'active';
        if (wasActive) {
            const gap = t - this._top(r);
            if (gap < wait) return fail('BUMP_WAIT', { message: 'Опубликовать снова можно раз в 24 часа', wait: Math.ceil((wait - gap) / 1000) });
        } else {
            const mineActive = Object.values(this.data.requests).filter(x => x.id !== id && x.ownerId === user.id && this._status(x) === 'active');
            if (mineActive.some(x => x.sig === r.sig)) return fail('REQUEST_DUPLICATE');
            if (mineActive.length >= (this.limits.maxActiveRequests || 5)) return fail('TOO_MANY_REQUESTS');
        }
        const prev = { status: r.status, publishedAt: r.publishedAt, bumpedAt: r.bumpedAt, life: r.life, updated: r.updated };
        r.status = 'active'; r.publishedAt = t; r.bumpedAt = t; r.updated = t; delete r.life;
        try { await this.file.save(this.data); }
        catch (e) {
            for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete r[k]; else r[k] = prev[k]; }
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true, request: this._view(r, user.id) };
    }

    // Сроки карточек разделов: кого предупредить за сутки до снятия, кому сообщить «снята», кого — за 7 дней до удаления.
    // Каждое уведомление — один раз на срок публикации.
    async lifeDue() {
        const t = this.now(), out = { warn: [], expired: [], purgeWarn: [] };
        const warnBefore = (this.limits.listingWarnHours || 24) * HOUR, purgeWarnBefore = (this.limits.listingPurgeWarnDays || 7) * DAY;
        const undo = [];
        const flag = (r, k) => {
            const n = r.life || (r.life = {});
            if (n[k] === this._pubAt(r)) return false;
            undo.push([r, k, n[k]]); n[k] = this._pubAt(r); return true;
        };
        for (const r of Object.values(this.data.requests)) {
            if (!this._isCard(r) || r.status !== 'active') continue;
            const exp = this._expires(r), purge = this._purgeAt(r);
            const item = { id: r.id, ownerId: r.ownerId, title: r.title || '', section: r.section, kind: r.kind || 'seek' };
            if (t > exp) {
                if (flag(r, 'expired')) out.expired.push(item);
                if (t >= purge - purgeWarnBefore && t < purge && flag(r, 'purgeWarn')) out.purgeWarn.push(item);
            } else if (t >= exp - warnBefore && flag(r, 'warn')) out.warn.push(item);
        }
        if (undo.length) {
            try { await this.file.save(this.data); }
            catch (e) { for (const [r, k, v] of undo) { if (v === undefined) delete r.life[k]; else r.life[k] = v; } return { warn: [], expired: [], purgeWarn: [] }; }
        }
        return out;
    }

    // Полностью удалить свой запрос (вместе с предложениями к нему)
    async remove(user, id) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        const offers = Object.entries(this.data.offers).filter(([, o]) => o.requestId === id);
        delete this.data.requests[id];
        for (const [oid] of offers) delete this.data.offers[oid];
        try { await this.file.save(this.data); }
        catch (e) { this.data.requests[id] = r; for (const [oid, o] of offers) this.data.offers[oid] = o; return fail('STORE_UNAVAILABLE'); }
        return { ok: true };
    }

    // ---------- для модератора ----------
    listAll() {
        return Object.values(this.data.requests).sort((a, b) => b.created - a.created).slice(0, 300)
            .map(r => ({ ...this._view(r, null), offers: this.offerCount(r.id) }));
    }

    // Удалить любой запрос (вместе с предложениями к нему)
    async removeAny(id) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        const offers = Object.entries(this.data.offers).filter(([, o]) => o.requestId === id);
        delete this.data.requests[id];
        for (const [oid] of offers) delete this.data.offers[oid];
        try { await this.file.save(this.data); }
        catch (e) { this.data.requests[id] = r; for (const [oid, o] of offers) this.data.offers[oid] = o; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, ownerId: r.ownerId, ownerName: r.ownerName, title: r.title || '', category: r.category, section: r.section || 'housing', kind: r.kind || 'seek' };
    }

    // Включить/выключить уведомления о подходящем жилье по этому запросу
    async setNotify(user, id, on) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        const prev = r.notify;
        r.notify = !!on;
        try { await this.file.save(this.data); } catch (e) { r.notify = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, request: this._view(r, user.id) };
    }

    // Новое или изменённое объявление: кого из арендаторов оно подходит.
    // Каждая пара «запрос — объявление» уведомляется один раз (запоминается), поэтому дублей нет.
    // Если подошло несколько запросов одного человека, уведомление одно.
    async matchesNotify(l) {
        const hit = [];
        for (const r of Object.values(this.data.requests)) {
            if (r.notify === false || r.ownerId === l.ownerId || this._status(r) !== 'active') continue;
            r.notified = r.notified || [];
            if (r.notified.includes(l.id) || !matches(r, l)) continue;
            r.notified.push(l.id);
            if (r.notified.length > 200) r.notified.shift();
            hit.push(r);
        }
        if (!hit.length) return [];
        try { await this.file.save(this.data); } catch (e) { this.logger.error?.(`requests notify: ${e.code || e.message}`); }
        const byOwner = new Map();
        for (const r of hit) { const a = byOwner.get(r.ownerId) || []; a.push(r); byOwner.set(r.ownerId, a); }
        return Array.from(byOwner, ([ownerId, rs]) => ({ ownerId, requests: rs.map(x => x.id), count: rs.length }));
    }

    // Запросы, у которых только что закончился срок: владельцам сообщаем один раз
    async expireDue() {
        const due = Object.values(this.data.requests).filter(r => !this._isCard(r) && this._status(r) === 'expired' && !r.expiredNotified);   // у карточек разделов свои уведомления (lifeDue)
        if (!due.length) return [];
        for (const r of due) r.expiredNotified = true;
        try { await this.file.save(this.data); } catch (e) { for (const r of due) delete r.expiredNotified; return []; }
        return due.map(r => ({ ownerId: r.ownerId, id: r.id, city: r.city }));
    }

    // ---------- подбор и предложения ----------
    // Подходящие объявления для запроса (карточки). Видит только автор запроса.
    matchesFor(user, id, listings) {
        const r = typeof id === 'string' ? this.data.requests[id] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        const mine = listings.raws().filter(l => l.ownerId !== user.id);
        const byFresh = (a, b) => b.updated - a.updated;
        // сначала те, где встречается район из запроса, потом — остальные, свежие выше
        const order = (a, b) => (districtHit(r, b) ? 1 : 0) - (districtHit(r, a) ? 1 : 0) || byFresh(a, b);
        const list = mine.filter(l => matches(r, l)).sort(order).slice(0, 30).map(l => listings.light(l));
        // другие типы жилья: цена, гости, даты, место и животные подходят, не совпадает только тип
        const other = mine.filter(l => similar(r, l)).sort(order).slice(0, 20).map(l => listings.light(l));
        return { ok: true, listings: list, similar: other };
    }

    countMatches(r, listings) { return listings.raws().filter(l => l.ownerId !== r.ownerId && matches(r, l)).length; }
    countSimilar(r, listings) { return listings.raws().filter(l => l.ownerId !== r.ownerId && similar(r, l)).length; }
    offerCount(requestId) { return Object.values(this.data.offers).filter(o => o.requestId === requestId && o.status === 'new').length; }

    // «Подходящие арендаторы»: чужие активные запросы, под которые подходит хотя бы одно моё объявление
    matchingFor(user, listings) {
        const mine = listings.raws().filter(l => l.ownerId === user.id);
        if (!mine.length) return [];
        const sent = new Set(Object.values(this.data.offers).filter(o => o.ownerId === user.id).map(o => o.requestId + '|' + o.listingId));
        return Object.values(this.data.requests)
            .filter(r => r.ownerId !== user.id && this._status(r) === 'active')
            .map(r => {
                const ok = mine.filter(l => matches(r, l));
                return ok.length ? { ...this._view(r, user.id), myMatches: ok.map(l => ({ id: l.id, title: l.ad.title, price: l.ad.price, offered: sent.has(r.id + '|' + l.id) })) } : null;
            })
            .filter(Boolean).sort((a, b) => b.created - a.created).slice(0, 50);
    }

    // Хозяин предлагает своё жильё под запрос
    async offer(user, requestId, listingId, listings) {
        const r = typeof requestId === 'string' ? this.data.requests[requestId] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId === user.id) return fail('BAD_REQUEST');
        if (this._status(r) !== 'active') return fail('REQUEST_CLOSED');
        const l = listings.rawById(listingId);
        if (!l || l.ownerId !== user.id || (listings.statusOf && listings.statusOf(l) !== 'active')) return fail('LISTING_NOT_FOUND');
        if (!matches(r, l)) return fail('OFFER_MISMATCH');          // занято на эти даты, дороже бюджета и т. п.
        const all = Object.values(this.data.offers);
        if (all.some(o => o.requestId === requestId && o.listingId === listingId)) return fail('OFFER_DUPLICATE');
        if (all.filter(o => o.requestId === requestId).length >= 30) return fail('OFFERS_FULL');
        const id = 'o_' + crypto.randomBytes(8).toString('hex');
        const o = { id, requestId, listingId, ownerId: user.id, ownerName: user.name, created: this.now(), status: 'new' };
        this.data.offers[id] = o;                                    // учёт до сохранения: повтор не пройдёт
        try { await this.file.save(this.data); }
        catch (e) { delete this.data.offers[id]; return fail('STORE_UNAVAILABLE'); }
        return { ok: true, offer: o, request: r };
    }

    // Предложения хозяев по моему запросу
    offersFor(user, requestId, listings) {
        const r = typeof requestId === 'string' ? this.data.requests[requestId] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        const out = Object.values(this.data.offers).filter(o => o.requestId === requestId && o.status !== 'rejected').sort((a, b) => b.created - a.created)
            .map(o => { const l = listings.rawById(o.listingId); return l ? { id: o.id, created: o.created, status: o.status, ownerName: o.ownerName, listing: listings.light(l) } : null; })
            .filter(Boolean);
        return { ok: true, offers: out };
    }

    async rejectOffer(user, requestId, offerId) {
        const r = typeof requestId === 'string' ? this.data.requests[requestId] : null;
        if (!r) return fail('REQUEST_NOT_FOUND');
        if (r.ownerId !== user.id) return fail('NOT_OWNER');
        const o = typeof offerId === 'string' ? this.data.offers[offerId] : null;
        if (!o || o.requestId !== requestId) return fail('REQUEST_NOT_FOUND');
        const prev = o.status; o.status = 'rejected';
        try { await this.file.save(this.data); } catch (e) { o.status = prev; return fail('STORE_UNAVAILABLE'); }
        return { ok: true };
    }

    // Нужен ли файл какой-нибудь карточке (фото автомобиля). Карточку публикуют заново с теми же фото,
    // поэтому файл нельзя удалять, пока на него ссылается хотя бы одна карточка.
    usesPhoto(id) {
        for (const r of Object.values(this.data.requests)) if (Array.isArray(r.photos) && r.photos.includes(id)) return true;
        return false;
    }

    // Старые запросы удаляются через 60 дней после срока, снятые карточки разделов — через 90 дней
    async sweep() {
        const t = this.now(), limit = t - 60 * DAY;
        let n = 0;
        for (const [id, r] of Object.entries(this.data.requests)) {
            if (this._purgeAt(r) < t) { delete this.data.requests[id]; n++; }
        }
        for (const [oid, o] of Object.entries(this.data.offers)) if (!this.data.requests[o.requestId]) { delete this.data.offers[oid]; n++; }
        for (const [uid, ts] of Object.entries(this.data.lastPost)) if (ts < limit) delete this.data.lastPost[uid];
        if (n) await this.file.save(this.data);
        return n;
    }
}

// Удаление запросов пользователя и всех его предложений (при удалении аккаунта)
RequestStore.prototype.eraseUser = async function (userId) {
    const mineReq = Object.values(this.data.requests).filter(r => r.ownerId === userId).map(r => r.id);
    const gone = new Set(mineReq);
    const offers = Object.entries(this.data.offers).filter(([, o]) => o.ownerId === userId || gone.has(o.requestId));
    const lastPrev = this.data.lastPost[userId];
    if (!mineReq.length && !offers.length && lastPrev === undefined) return 0;
    const reqBackup = mineReq.map(id => this.data.requests[id]);
    for (const id of mineReq) delete this.data.requests[id];
    for (const [oid] of offers) delete this.data.offers[oid];
    delete this.data.lastPost[userId];
    try { await this.file.save(this.data); }
    catch (e) {
        for (const r of reqBackup) this.data.requests[r.id] = r;
        for (const [oid, o] of offers) this.data.offers[oid] = o;
        if (lastPrev !== undefined) this.data.lastPost[userId] = lastPrev;
        throw e;
    }
    return mineReq.length + offers.length;
};

module.exports = { RequestStore, cleanRequest, MAX_CAR_PHOTOS, PAY_PERIODS, VEHICLES };
