'use strict';
// ============================================
// Проверка фото моделью NSFW на этой машине.
// Запуск:  node tools/nsfw-check.js путь/к/фото.jpg [ещё фото…]
// Печатает вердикт (ok / pending / blocked), оценку и время. Модель — models/nsfw или NSFW_MODEL.
// ============================================
const fs = require('fs');
const path = require('path');
const { createNsfwChecker, defaultModelDir } = require('../src/nsfw');

(async () => {
    const files = process.argv.slice(2);
    if (!files.length) { console.error('usage: node tools/nsfw-check.js <фото> [фото…]'); process.exit(2); }
    console.log('папка модели: ' + (defaultModelDir() || 'НЕ НАЙДЕНА'));
    const checker = createNsfwChecker({ cfg: {}, logger: console, timeoutMs: 60000 });
    let bad = 0;
    for (const f of files) {
        if (!fs.existsSync(f)) { console.log(path.basename(f) + ' → нет файла'); bad++; continue; }
        const t0 = Date.now();
        const v = await checker.check(fs.readFileSync(f));
        if (v.verdict === 'pending') bad++;
        console.log(path.basename(f) + ' → ' + v.verdict + ' (score ' + (v.score || 0).toFixed(3) + ', ' + (Date.now() - t0) + ' мс)' + (v.reason ? ' [' + v.reason + ']' : ''));
    }
    process.exit(bad ? 1 : 0);
})();
