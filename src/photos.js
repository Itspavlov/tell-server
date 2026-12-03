'use strict';
// ============================================
// Фото объявлений и развлечений — отдельными файлами на диске.
// Раньше снимки лежали внутри listings.json и services.json (текстом base64): файл рос на 2–10 МБ с каждым
// объявлением и упирался в потолок. Теперь в JSON хранится только ссылка вида /api/photo/p_<хэш>.jpg,
// а сам снимок — файл в папке data/photos.
//  • имя файла — хэш содержимого: одинаковый снимок хранится один раз, повторная загрузка ничего не добавляет;
//  • ссылка не меняется, поэтому браузер может держать картинку в кэше сколько угодно;
//  • файл, на который больше никто не ссылается, удаляется при чистке (не раньше чем через сутки после загрузки).
// ============================================
const crypto = require('crypto');
const fsp = require('fs').promises;
const path = require('path');
const { validateImage } = require('./validate');

const REF_RE = /^\/api\/photo\/(p_[0-9a-f]{32}\.(?:jpg|png|webp|gif))$/;
const NAME_RE = /^p_[0-9a-f]{32}\.(jpg|png|webp|gif)$/;
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif' };
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const DAY = 86400000;

class PhotoStore {
    constructor({ dataDir, maxBytes = 5 * 1024 * 1024 * 1024, now = Date.now, logger = console, fsImpl = fsp }) {
        this.dir = path.join(dataDir, 'photos');
        this.maxBytes = maxBytes;
        this.now = now; this.logger = logger; this.fs = fsImpl;
        this.files = new Map();      // имя файла -> { size, time }
        this.bytes = 0;
        this.verdicts = {};          // имя файла -> { verdict, score, at } — кэш проверки фото по sha256
        this.verdictFile = path.join(dataDir, 'photos-verdicts.json');
    }

    async init() {
        await this.fs.mkdir(this.dir, { recursive: true });
        try { this.verdicts = JSON.parse(await this.fs.readFile(this.verdictFile, 'utf8')) || {}; } catch (e) { this.verdicts = {}; }
        // вердикты старше 30 дней не нужны: фото уже могли удалить
        const cut = this.now() - 30 * 86400000, keys0 = Object.keys(this.verdicts);
        for (const k of keys0) { const v = this.verdicts[k]; if (!v || !v.at || v.at < cut) delete this.verdicts[k]; }
        if (keys0.length !== Object.keys(this.verdicts).length) { try { await this.fs.writeFile(this.verdictFile, JSON.stringify(this.verdicts)); } catch (e) {} }
        this.files.clear(); this.bytes = 0;
        for (const name of await this.fs.readdir(this.dir)) {
            if (!NAME_RE.test(name)) continue;
            try { const st = await this.fs.stat(path.join(this.dir, name)); this.files.set(name, { size: st.size, time: st.mtimeMs }); this.bytes += st.size; } catch (e) { /* файл исчез между чтением папки и проверкой */ }
        }
        this.logger.info?.(`Фото: ${this.files.size} файлов, ${(this.bytes / 1048576).toFixed(1)} МБ`);
    }

    // Строка — ссылка на уже сохранённый снимок?
    isRef(s) { return typeof s === 'string' && REF_RE.test(s); }
    has(ref) { const m = this.isRef(ref) ? REF_RE.exec(ref) : null; return !!m && this.files.has(m[1]); }
    isData(s) { return typeof s === 'string' && s.startsWith('data:image/'); }

    // Сохранить снимок (data:image/...;base64,...) и вернуть ссылку. null — снимок не годится или нет места.
    async put(dataUrl, maxOne = 2_000_000) {
        const img = validateImage(dataUrl, maxOne);
        if (!img.ok) return null;
        const buf = Buffer.from(img.value.slice(img.value.indexOf(',') + 1), 'base64');
        const name = 'p_' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32) + '.' + EXT[img.mime];
        if (!this.files.has(name)) {
            if (this.bytes + buf.length > this.maxBytes) { this.logger.error?.('photos: хранилище фото заполнено'); return null; }
            const file = path.join(this.dir, name), tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
            try { await this.fs.writeFile(tmp, buf); await this.fs.rename(tmp, file); }
            catch (e) { await this.fs.unlink(tmp).catch(() => {}); this.logger.error?.(`photos: ${e.code || e.message}`); return null; }
            this.files.set(name, { size: buf.length, time: this.now() });
            this.bytes += buf.length;
        }
        return '/api/photo/' + name;
    }

    // Для отдачи по HTTP: путь к файлу и тип
    fileOf(name) {
        if (typeof name !== 'string' || !NAME_RE.test(name) || !this.files.has(name)) return null;
        return { path: path.join(this.dir, name), mime: MIME[name.slice(name.lastIndexOf('.') + 1)] };
    }

    // Снимок из формы → имя файла и байты (без записи на диск): по имени работает кэш проверки
    refFor(dataUrl, maxOne = 2_000_000) {
        const img = validateImage(dataUrl, maxOne);
        if (!img.ok) return null;
        const buf = Buffer.from(img.value.slice(img.value.indexOf(',') + 1), 'base64');
        const name = 'p_' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32) + '.' + EXT[img.mime];
        return { ref: '/api/photo/' + name, name, buf };
    }

    // Кэш проверки фото по sha256 содержимого: одинаковый снимок не гоняем через модель повторно
    verdictByName(name) { return this.verdicts[name] || null; }
    verdictByRef(ref) { const m = this.isRef(ref) ? REF_RE.exec(ref) : null; return m ? this.verdictByName(m[1]) : null; }
    setVerdict(name, v) {
        if (!name || !v) return;
        this.verdicts[name] = { verdict: v.verdict, score: Math.round((v.score || 0) * 1000) / 1000, at: this.now() };
        const keys = Object.keys(this.verdicts);
        if (keys.length > 20000) delete this.verdicts[keys[0]];
        try { this.fs.writeFile(this.verdictFile, JSON.stringify(this.verdicts)).catch(() => {}); } catch (e) {}
    }
    async dataUrl(ref) {
        const m = this.isRef(ref) ? REF_RE.exec(ref) : null;
        const f = m ? this.fileOf(m[1]) : null;
        if (!f) return '';
        try { return 'data:' + f.mime + ';base64,' + (await this.fs.readFile(f.path)).toString('base64'); } catch (e) { return ''; }
    }

    // Удалить файлы, на которые никто не ссылается. Свежие (моложе суток) не трогаем: снимок мог быть загружен,
    // а карточка с ним ещё сохраняется.
    async sweep(used, minAgeMs = DAY) {
        const t = this.now();
        let n = 0;
        for (const [name, f] of [...this.files]) {
            if (used.has('/api/photo/' + name) || t - f.time < minAgeMs) continue;
            await this.fs.unlink(path.join(this.dir, name)).catch(() => {});
            this.files.delete(name); this.bytes -= f.size; n++;
        }
        if (n) this.logger.info?.(`Фото: удалено неиспользуемых файлов ${n}`);
        return n;
    }
}

module.exports = { PhotoStore, REF_RE };
