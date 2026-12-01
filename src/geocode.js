'use strict';
// ============================================
// Серверный прокси геокодера: ключ Яндекса живёт только на сервере.
// GET /api/geocode?q=...      ->  { ok:true, lat, lng, name } | { ok:false, code }
// GET /api/geocode?q=...&n=5  ->  { ok:true, results:[{ lat, lng, name }, ...] }  подсказки при вводе адреса
// Кэш в памяти на 24 часа, таймаут 5 с, лимит по IP ставит вызывающий код (RateLimiter).
// ============================================
const DAY = 24 * 60 * 60 * 1000;
const CENTER = { lat: 44.3667, lng: 38.5333 };          // Архипо-Осиповка
const norm = (q) => String(q || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const MAX_RESULTS = 10;

class Geocoder {
    constructor({ apiKey, referer = '', fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 5000, ttlMs = DAY, maxEntries = 2000, logger = console }) {
        this.apiKey = apiKey || '';
        this.referer = referer || '';                    // ключ в кабинете Яндекса может быть ограничен по сайту: тогда шлём его адрес
        this.fetch = fetchImpl; this.now = now; this.timeoutMs = timeoutMs; this.ttlMs = ttlMs; this.maxEntries = maxEntries; this.logger = logger;
        this.cache = new Map();                          // ключ -> { at, value }
    }
    get enabled() { return this.apiKey.length > 0; }

    // сколько результатов просим у Яндекса: 1 — обычный поиск адреса, больше — подсказки при вводе
    async query(rawQ, count) {
        let q = norm(rawQ);
        if (q.length < 2 || q.length > 120) return { ok: false, code: 'BAD_QUERY' };
        if (!this.enabled) return { ok: false, code: 'GEOCODER_OFF' };
        if (!/архипо|осипов/.test(q)) q = 'архипо-осиповка, ' + q;
        const key = count + '|' + q;
        const hit = this.cache.get(key);
        if (hit && this.now() - hit.at < this.ttlMs) return hit.value;

        const url = 'https://geocode-maps.yandex.ru/1.x/?format=json&results=' + count + '&lang=ru_RU'
            + '&apikey=' + encodeURIComponent(this.apiKey)
            + '&geocode=' + encodeURIComponent(q)
            + '&ll=' + CENTER.lng + ',' + CENTER.lat + '&spn=0.4,0.3&rspn=0';
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        let value;
        try {
            const r = await this.fetch(url, { signal: ctl.signal, headers: this.referer ? { Referer: this.referer } : {} });
            if (!r.ok) { this.logger.warn?.('geocode: ответ ' + r.status); return { ok: false, code: 'GEOCODER_FAILED' }; }   // ошибки не кэшируем
            const j = await r.json();
            const members = j && j.response && j.response.GeoObjectCollection && j.response.GeoObjectCollection.featureMember;
            const results = (Array.isArray(members) ? members : []).map((m) => {
                const pos = m && m.GeoObject && m.GeoObject.Point ? String(m.GeoObject.Point.pos).split(' ').map(Number) : null;
                if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return null;
                return { lat: pos[1], lng: pos[0], name: String((m.GeoObject && m.GeoObject.name) || '').slice(0, 120) };
            }).filter(Boolean);
            value = results.length ? { ok: true, results } : { ok: false, code: 'NOT_FOUND' };   // «не найдено» кэшируем: повтор не поможет
        } catch (e) {
            return { ok: false, code: e && e.name === 'AbortError' ? 'GEOCODER_TIMEOUT' : 'GEOCODER_FAILED' };
        } finally { clearTimeout(timer); }

        if (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value);   // вытесняем самый старый
        this.cache.set(key, { at: this.now(), value });
        return value;
    }

    // Один самый подходящий адрес — как было раньше: { ok, lat, lng, name }
    async find(rawQ) {
        const r = await this.query(rawQ, 1);
        if (!r.ok) return r;
        const first = r.results[0];
        return { ok: true, lat: first.lat, lng: first.lng, name: first.name };
    }

    // Несколько вариантов для подсказок при вводе адреса: { ok, results: [{ lat, lng, name }] }
    async suggest(rawQ, n = 5) {
        const count = Math.min(MAX_RESULTS, Math.max(2, Math.floor(Number(n) || 5)));
        return this.query(rawQ, count);
    }

    // Обратный геокодер: адрес по точке — метку двигают на карте, и под ней показывается адрес.
    // Отдаём короткий адрес без «Россия, Краснодарский край»: { ok, name }
    async reverse(lat, lng) {
        const la = Number(lat), lo = Number(lng);
        if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return { ok: false, code: 'BAD_POINT' };
        if (!this.enabled) return { ok: false, code: 'GEOCODER_OFF' };
        const round5 = (n) => Math.round(n * 1e5) / 1e5;
        const key = 'rev|' + round5(la) + ',' + round5(lo);
        const hit = this.cache.get(key);
        if (hit && this.now() - hit.at < this.ttlMs) return hit.value;

        const url = 'https://geocode-maps.yandex.ru/1.x/?format=json&results=1&lang=ru_RU'
            + '&apikey=' + encodeURIComponent(this.apiKey)
            + '&geocode=' + encodeURIComponent(round5(lo) + ',' + round5(la)) + '&sco=longlat';
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        let value;
        try {
            const r = await this.fetch(url, { signal: ctl.signal, headers: this.referer ? { Referer: this.referer } : {} });
            if (!r.ok) { this.logger.warn?.('geocode reverse: ответ ' + r.status); return { ok: false, code: 'GEOCODER_FAILED' }; }
            const j = await r.json();
            const m = j && j.response && j.response.GeoObjectCollection && j.response.GeoObjectCollection.featureMember[0];
            const g = m && m.GeoObject;
            const meta = g && g.metaDataProperty && g.metaDataProperty.GeocoderMetaData;
            const full = String((meta && meta.text) || (g && g.name) || '').trim();
            // Убираем страну и администрацию: «Россия, Краснодарский край, городской округ Геленджик, село Архипо-Осиповка, Морская улица»
            // → «Архипо-Осиповка, Морская улица»
            const keep = full.split(',').map((s) => s.trim()).filter(Boolean)
                .filter((p) => !/^(россия|краснодарский край|городской округ|муниципальн|город-курорт)/i.test(p));
            if (keep.length) keep[0] = keep[0].replace(/^(село|посёлок|поселок|станица|город|пгт|деревня|хутор|аул)\s+/i, '');
            const name = (keep.join(', ') || full).trim();
            value = name ? { ok: true, name: name.slice(0, 200) } : { ok: false, code: 'NOT_FOUND' };
        } catch (e) {
            return { ok: false, code: e && e.name === 'AbortError' ? 'GEOCODER_TIMEOUT' : 'GEOCODER_FAILED' };
        } finally { clearTimeout(timer); }

        if (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, { at: this.now(), value });
        return value;
    }
}

module.exports = { Geocoder };
