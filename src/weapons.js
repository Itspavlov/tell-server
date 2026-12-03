'use strict';
// ============================================
// ПРОВЕРКА ФОТО НА ОРУЖИЕ (YOLOv8n-OIV7, ONNX).
//  • модель и классы лежат в папке models/weapons (или WEAPONS_MODEL): нужны model.onnx и names.txt;
//  • ищем классы оружия по названиям: handgun, rifle, shotgun, knife, weapon, gun, pistol, ammunition;
//  • оружие с уверенностью ≥ порога → blocked (не публикуем);
//  • модели нет / она не загрузилась / не успели → pending (ручная модерация).
// ============================================
const fs = require('fs');
const path = require('path');

const WEAPON_WORDS = /(handgun|rifle|shotgun|knife|weapon|gun|pistol|firearm|ammunition|grenade|machine)/i;
const DEFAULT_THRESHOLD = 0.35;
const DEFAULT_TIMEOUT_MS = 20000;
const SIZE = 640;

// /opt/tell/models/weapons (как на сервере), иначе models/weapons рядом с проектом
function defaultModelDir() {
    const inside = path.join(__dirname, '..', 'models', 'weapons');
    for (const dir of ['/opt/tell/models/weapons', inside]) {
        try { if (fs.statSync(path.join(dir, 'model.onnx')).isFile()) return dir; } catch (e) {}
    }
    return '';
}

function createWeaponChecker({ cfg = {}, logger = console, detect = null, timeoutMs = null, threshold = null } = {}) {
    let session = null, loading = null, unavailable = false, ort = null, names = [];
    const limit = timeoutMs || cfg.weaponsTimeoutMs || DEFAULT_TIMEOUT_MS;
    const conf = threshold || cfg.weaponsThreshold || DEFAULT_THRESHOLD;
    const injected = typeof detect === 'function' ? detect : null;

    async function loadModel() {
        if (loading) return loading;
        loading = (async () => {
            try {
                const dir = cfg.weaponsModel || process.env.WEAPONS_MODEL || defaultModelDir();
                if (!dir) { unavailable = true; logger.warn?.('weapons: модель не найдена (models/weapons или WEAPONS_MODEL)'); return null; }
                try { ort = require('onnxruntime-node'); }
                catch (e) { unavailable = true; logger.warn?.('weapons: onnxruntime-node не установлен — фото пойдут на модерацию'); return null; }
                names = fs.readFileSync(path.join(dir, 'names.txt'), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                // порядок классов должен совпадать с моделью: если в списке нет ни одного класса оружия — файл не тот
                if (!names.some(n => WEAPON_WORDS.test(n))) {
                    unavailable = true;
                    logger.error?.('weapons: в names.txt нет классов оружия — проверьте порядок/файл классов');
                    return null;
                }
                session = await ort.InferenceSession.create(path.join(dir, 'model.onnx'));
                logger.info?.(`weapons: модель загружена (${names.length} классов)`);
                return session;
            } catch (e) {
                unavailable = true;
                logger.warn?.(`weapons: модель недоступна (${String(e && e.message || '').split('\n')[0]})`);
                return null;
            }
        })();
        return loading;
    }

    // boxes: [{ cls: 'Handgun', score: 0.8 }]
    function decide(boxes) {
        const hit = (Array.isArray(boxes) ? boxes : [])
            .filter(b => b && WEAPON_WORDS.test(String(b.cls || '')) && (b.score || 0) >= conf)
            .sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        if (hit) return { verdict: 'blocked', score: hit.score || 0, cls: hit.cls };
        return { verdict: 'ok', score: 0 };
    }

    // Прогон одного снимка через ONNX. buf — JPEG/PNG.
    async function run(buf) {
        if (injected) return decide(await injected(buf));
        const s = await loadModel();
        if (!s) return { verdict: 'pending', score: 0, reason: 'no_model' };
        try {
            const isPng = buf.length > 8 && buf[0] === 0x89;
            const img = isPng ? (() => { const { PNG } = require('pngjs'); return PNG.sync.read(buf); })() : require('jpeg-js').decode(buf, { useTArray: true });
            const tensor = new ort.Tensor('float32', preprocess(img), [1, 3, SIZE, SIZE]);
            const out = await s.run({ [s.inputNames[0]]: tensor });
            return decide(postprocess(out[s.outputNames[0]]));
        } catch (e) {
            logger.warn?.(`weapons: не удалось проверить снимок: ${String(e && e.message || '').split('\n')[0]}`);
            return { verdict: 'pending', score: 0, reason: 'error' };
        }
    }

    // letterbox 640×640 → CHW float32 0..1
    function preprocess(img) {
        const { width: w, height: h, data } = img;
        const scale = Math.min(SIZE / w, SIZE / h), nw = Math.max(1, Math.round(w * scale)), nh = Math.max(1, Math.round(h * scale));
        const out = new Float32Array(3 * SIZE * SIZE);
        const dw = Math.floor((SIZE - nw) / 2), dh = Math.floor((SIZE - nh) / 2);
        for (let y = 0; y < nh; y++) {
            const sy = Math.min(h - 1, Math.floor(y / scale));
            for (let x = 0; x < nw; x++) {
                const sx = Math.min(w - 1, Math.floor(x / scale));
                const si = (sy * w + sx) * 4, di = (y + dh) * SIZE + (x + dw);
                out[di] = data[si] / 255;
                out[SIZE * SIZE + di] = data[si + 1] / 255;
                out[2 * SIZE * SIZE + di] = data[si + 2] / 255;
            }
        }
        return out;
    }

    // YOLOv8: выход [1, 4+C, N] — берём максимум по классам для каждого框
    function postprocess(tensor) {
        const d = tensor.data, dims = tensor.dims || [];
        const C = names.length || Math.max(1, (dims[1] || 84) - 4);
        const N = dims[2] || Math.floor(d.length / (4 + C));
        const boxes = [];
        for (let i = 0; i < N; i++) {
            let best = 0, bi = -1;
            for (let c = 0; c < C; c++) { const v = d[(4 + c) * N + i] || 0; if (v > best) { best = v; bi = c; } }
            if (best >= conf && bi >= 0) boxes.push({ cls: names[bi] || String(bi), score: best });
        }
        return boxes;
    }

    // Самопроверка: прогон нейтрального снимка (224×224 серый). ok — детектор работает и оружия не видит.
    let lastSelf = { at: 0, verdict: 'not_run', score: 0, reason: '' };
    async function selfTest(force) {
        if (!force && lastSelf.at && Date.now() - lastSelf.at < 6 * 3600 * 1000) return lastSelf.verdict;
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
        return r.verdict;                                   // ok | blocked | pending
    }

    return {
        DEFAULT_THRESHOLD,
        decide,
        selfTest,
        get lastSelfTest() { return lastSelf; },
        get unavailable() { return unavailable; },
        status() { return session ? 'ok' : (unavailable ? 'unavailable' : 'not_loaded'); },
        async check(buf) {
            if (!Buffer.isBuffer(buf) || !buf.length) return { verdict: 'pending', score: 0, reason: 'empty' };
            let timer = null;
            const slow = new Promise((resolve) => {
                timer = setTimeout(() => resolve({ verdict: 'pending', score: 0, reason: 'timeout' }), limit);
                if (timer.unref) timer.unref();
            });
            try { return await Promise.race([run(buf), slow]); } finally { if (timer) clearTimeout(timer); }
        },
        aggregate(list) {
            const items = (list || []).filter(Boolean);
            if (items.some(x => x.verdict === 'blocked')) return { verdict: 'blocked', score: Math.max(...items.map(x => x.score || 0)) };
            if (items.some(x => x.verdict === 'pending')) return { verdict: 'pending', score: 0 };
            return { verdict: 'ok', score: 0 };
        }
    };
}

module.exports = { createWeaponChecker, defaultModelDir, WEAPON_WORDS, DEFAULT_THRESHOLD };