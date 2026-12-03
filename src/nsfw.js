'use strict';
// ============================================
// ПРОВЕРКА ФОТО: обнажёнка и взрослый контент.
// Локально, без внешних сервисов: nsfwjs + TensorFlow (tfjs-node, иначе обычный tfjs).
//  • Porn/Hentai > 0.7 → блокируем публикацию (фото не принимаем), флаг модератору;
//  • 0.3–0.7 → pending (карточка ждёт модератора, видит только автор);
//  • < 0.3 → ok (публикуем, если текст чистый).
// Модель не загрузилась или не успела за timeout → pending: лучше подождать модератора, чем опубликовать.
// Память освобождаем: tf.tidy + явный dispose тензоров после каждого снимка.
// ============================================

const BLOCK_SCORE = 0.7;      // выше — блокируем
const SOFT_SCORE = 0.3;       // от 0.3 до 0.7 — на ручную проверку
const DEFAULT_TIMEOUT_MS = 20000;

// Где лежит модель по умолчанию: сначала /opt/tell/models/nsfw (как на сервере),
// иначе папка models/nsfw рядом с репозиторием (её и кладём в git).
function defaultModelDir() {
    const fs = require('fs');
    const path = require('path');
    const inside = path.join(__dirname, '..', 'models', 'nsfw');
    const server = path.join('/opt/tell/models/nsfw');
    for (const dir of [server, inside]) { try { if (fs.statSync(path.join(dir, 'model.json')).isFile()) return dir; } catch (e) {} }
    return '';
}

// Загрузка модели из папки (model.json + веса) или по http(s)-адресу.
// В обычном tfjs (без tfjs-node) нет чтения file://, поэтому собираем IOHandler сами.
// Тип определяем по файлу: model_config → layers (MobileNetV2 из nsfwjs), иначе graph.
async function loadFrom(src, nsfwjs) {
    const fs = require('fs');
    const path = require('path');
    if (!src) {
        // Локальной модели нет: в интернет за моделью не ходим (на сервере это подвешивало старт)
        unavailable = true;
        logger.warn?.('nsfw: модель не найдена (models/nsfw или NSFW_MODEL) — фото пойдут на модерацию');
        return null;
    }
    if (/^https?:/i.test(src)) return nsfwjs.load(src, { type: 'graph' });
    const jsonPath = path.join(src, 'model.json');
    const meta = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const type = (meta.modelTopology && meta.modelTopology.model_config) ? 'layers' : 'graph';
    const groups = Array.isArray(meta.weightsManifest) ? meta.weightsManifest : [];
    const parts = [];
    for (const g of groups) for (const rel of (g.paths || [])) parts.push(fs.readFileSync(path.join(src, rel)));
    const buf = Buffer.concat(parts);
    const specs = [];
    for (const g of groups) for (const w of (g.weights || [])) specs.push(w);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const handler = {
        load: async () => ({
            modelTopology: meta.modelTopology,
            weightSpecs: specs,
            weightData: ab,
            format: meta.format,
            generatedBy: meta.generatedBy,
            convertedBy: meta.convertedBy,
            userDefinedMetadata: meta.userDefinedMetadata,
            trainingConfig: meta.trainingConfig
        })
    };
    return nsfwjs.load(handler, { type });
}

// Решение по оценкам модели. scores: [{ className, probability }]
function decide(scores) {
    const get = (name) => (Array.isArray(scores) ? scores : []).find(s => s && s.className === name);
    const porn = Math.max((get('Porn') || {}).probability || 0, (get('Hentai') || {}).probability || 0);
    const sexy = (get('Sexy') || {}).probability || 0;
    const best = Math.max(porn, sexy);
    if (porn > BLOCK_SCORE) return { verdict: 'blocked', score: porn };
    if (best > BLOCK_SCORE) return { verdict: 'pending', score: best };     // много «откровенного» — пусть решит человек
    if (best >= SOFT_SCORE) return { verdict: 'pending', score: best };
    return { verdict: 'ok', score: best };
}

function createNsfwChecker({ cfg = {}, logger = console, classify = null, timeoutMs = null } = {}) {
    let model = null, loading = null, unavailable = false, tf = null, lastErrorAt = 0;
    const limit = timeoutMs || cfg.nsfwTimeoutMs || DEFAULT_TIMEOUT_MS;
    const injected = typeof classify === 'function' ? classify : null;

    async function loadTf() {
        if (tf) return tf;
        try { tf = require('@tensorflow/tfjs-node'); return tf; }
        catch (e) { /* нет нативной сборки — берём обычный tfjs (медленнее, зато работает везде) */ }
        try { tf = require('@tensorflow/tfjs'); return tf; }
        catch (e) { return null; }
    }

    async function loadModel() {
        if (loading) return loading;
        loading = (async () => {
            try {
                const nsfwjs = require('nsfwjs');
                const tfLib = await loadTf();
                if (!tfLib) { unavailable = true; logger.warn?.('nsfw: TensorFlow не установлен — фото пойдут на модерацию'); return null; }
                const src = cfg.nsfwModel || process.env.NSFW_MODEL || defaultModelDir();
                model = await loadFrom(src, nsfwjs);
                logger.info?.(`nsfw: модель загружена (${src || 'встроенный адрес'})`);
                return model;
            } catch (e) {
                unavailable = true;
                logger.warn?.(`nsfw: модель недоступна (${(e && e.message || '').split('\n')[0]}) — фото пойдут на модерацию`);
                return null;
            }
        })();
        return loading;
    }

    // Снимок → тензор 3D. В tfjs-node есть decodeImage; в обычном tfjs декодируем jpeg-js/pngjs.
    function decode(buf) {
        if (tf && tf.node && typeof tf.node.decodeImage === 'function') return tf.node.decodeImage(buf, 3);
        const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
        let img = null;
        if (isPng) {
            const { PNG } = require('pngjs');
            img = PNG.sync.read(buf);
        } else {
            img = require('jpeg-js').decode(buf, { useTArray: true });
        }
        const { width, height, data } = img;
        const rgb = new Uint8Array(width * height * 3);
        for (let i = 0, j = 0; i < data.length; i += 4, j += 3) { rgb[j] = data[i]; rgb[j + 1] = data[i + 1]; rgb[j + 2] = data[i + 2]; }
        return tf.tensor3d(rgb, [height, width, 3], 'int32');
    }

    // Прогон одного снимка. buf — Buffer с JPEG/PNG.
    async function run(buf) {
        if (injected) return decide(await injected(buf));
        const m = await loadModel();
        if (!m) return { verdict: 'pending', score: 0, reason: 'no_model' };
        let tensor = null, probs = null;
        try {
            tensor = decode(buf);
            probs = await m.classify(tensor, 5);
            lastErrorAt = 0;
            return decide(probs);
        } catch (e) {
            lastErrorAt = Date.now();                        // модель упала: кэш самопроверки больше не используем
            unavailable = true;
            logger.warn?.(`nsfw: не удалось проверить снимок: ${(e && e.message || '').split('\n')[0]}`);
            return { verdict: 'pending', score: 0, reason: 'error' };
        } finally {
            try { if (tensor) tensor.dispose(); } catch (e) {}   // освобождаем память после каждого снимка
        }
    }

    // Самопроверка: прогоняем реальный чистый снимок (224×224 серый), результат кэшируем на 6 часов.
    // Если модель упала (ошибка/нет модели) — кэш не используем, healthz сразу покажет проблему.
    let lastSelf = { at: 0, verdict: 'not_run', score: 0, reason: '' };
    async function selfTest(force) {
        if (!force && !lastErrorAt && lastSelf.at && Date.now() - lastSelf.at < 6 * 3600 * 1000) return lastSelf.verdict;
        let r = { verdict: 'pending', score: 0, reason: 'self_error' };
        try {
            const w = 224, h = 224, data = Buffer.alloc(w * h * 4);
            for (let i = 0; i < data.length; i += 4) { data[i] = 180; data[i + 1] = 190; data[i + 2] = 200; data[i + 3] = 255; }
            const jpg = require('jpeg-js').encode({ data, width: w, height: h }, 80).data;
            r = await run(Buffer.from(jpg));
        } catch (e) { r = { verdict: 'pending', score: 0, reason: 'self_error' }; }
        lastSelf = { at: Date.now(), verdict: r.verdict, score: r.score || 0, reason: r.reason || '' };
        if (r.reason === 'error' || r.reason === 'self_error') return 'fail';
        if (r.reason === 'no_model') return 'unavailable';
        return r.verdict;                                  // ok | pending | blocked
    }

    return {
        BLOCK_SCORE,
        SOFT_SCORE,
        decide,
        get unavailable() { return unavailable; },
        // Статус для /healthz: загружена ли модель
        status() { return model ? 'ok' : (unavailable ? 'unavailable' : 'not_loaded'); },
        // Самопроверка: реальный прогон на встроенном чистом снимке (кэш 6 часов)
        selfTest,
        get lastSelfTest() { return lastSelf; },
        // Прогрев на старте сервера: чтобы первая публикация не ждала загрузку модели
        async warmup() { try { await loadModel(); await selfTest(true); } catch (e) {} return this.status(); },
        // Проверка с ограничением по времени: не успели — pending (не публикуем сразу)
        async check(buf) {
            if (!Buffer.isBuffer(buf) || !buf.length) return { verdict: 'pending', score: 0, reason: 'empty' };
            let timer = null;
            const slow = new Promise((resolve) => {
                timer = setTimeout(() => resolve({ verdict: 'pending', score: 0, reason: 'timeout' }), limit);
                if (timer.unref) timer.unref();
            });
            try {
                return await Promise.race([run(buf), slow]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        },
        // Совокупно по нескольким снимкам: любой blocked → blocked, любой pending → pending
        aggregate(list) {
            const items = (list || []).filter(Boolean);
            if (items.some(x => x.verdict === 'blocked')) return { verdict: 'blocked', score: Math.max(...items.map(x => x.score || 0)) };
            if (items.some(x => x.verdict === 'pending')) return { verdict: 'pending', score: Math.max(...items.map(x => x.score || 0)) };
            return { verdict: 'ok', score: items.length ? Math.max(...items.map(x => x.score || 0)) : 0 };
        }
    };
}

module.exports = { createNsfwChecker, decide, defaultModelDir, BLOCK_SCORE, SOFT_SCORE, DEFAULT_TIMEOUT_MS };
