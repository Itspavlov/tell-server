'use strict';
// ============================================
// Похожие карточки одного автора: точный дубль, похожее и вариант.
//   точный: title + location + price совпадают, создано < 24 ч назад → не создавать;
//   похожее: location совпадает, price ±10%, title похож (Левенштейн > 0.8) → спросить/force;
//   вариант: coords в радиусе 50 м и другой заголовок → создать со связью variantOf.
// ============================================
const DAY = 24 * 3600 * 1000;
const RADIUS_M = 50;

const normTitle = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
// «ул.», «улица», «д.», «дом», «пер.» — в сравнении не участвуют
const normLoc = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/(^|[\s,.])(ул|улица|д|дом|пер|переулок|просп|проспект|наб|набережная|мкр|микрорайон)(?=[\s,.]|$)/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();

// Цена числом: priceNum, иначе вытаскиваем цифры из строки «4 000 ₽/сут»
const priceOf = (priceNum, price) => {
    const n = Number(priceNum);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
    const digits = String(price == null ? '' : price).replace(/[^\d]/g, '');
    const m = Number(digits);
    return Number.isFinite(m) && m > 0 ? m : 0;
};

// Левенштейн: «Комната на двоих» и «Комната для двоих» — похожи
function levRatio(a, b) {
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    if (a === b) return 1;
    const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
    const cur = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        cur[0] = i;
        for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
    }
    const dist = prev[b.length];
    return 1 - dist / Math.max(a.length, b.length);
}

function metersBetween(a, b) {
    const R = 6371000, rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

const point = (c) => (Array.isArray(c) && c.length === 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]))
    ? [Number(c[0]), Number(c[1])] : null);

// card: { title, location, price, coords, createdAt } — новая карточка
// list: [{ id, title, location, price, coords, createdAt }] — свои карточки, свежие первыми
// → { exact, similar, variant } (каждый null или { card, ratio? })
function findDupe(card, list, now = Date.now()) {
    const t = normTitle(card.title), l = normLoc(card.location), p = priceOf(card.priceNum, card.price);
    const c = point(card.coords);
    const fresh = (x) => !x.createdAt || now - x.createdAt < DAY;
    const out = { exact: null, similar: null, variant: null };
    for (const x of list || []) {
        if (!x || !x.id) continue;
        const xt = normTitle(x.title), xl = normLoc(x.location), xp = priceOf(x.priceNum, x.price);
        const xc = point(x.coords);
        // a) точный дубль: то же название, место и цена, создано меньше суток назад
        if (!out.exact && t && t === xt && l === xl && p > 0 && p === xp && fresh(x)) { out.exact = { card: x }; continue; }
        // b) похожее: то же место, цена в пределах 10%, название отличается на пару символов
        if (!out.similar && l && l === xl && p > 0 && xp > 0 && Math.abs(p - xp) <= Math.max(p, xp) * 0.1) {
            const ratio = levRatio(t, xt);
            if (ratio > 0.8) { out.similar = { card: x, ratio }; continue; }
        }
        // c) вариант: стоит рядом на карте (до 50 м), но название другое
        if (!out.variant && c && xc && metersBetween(c, xc) <= RADIUS_M && t && xt && t !== xt) out.variant = { card: x };
    }
    return out;
}

module.exports = { findDupe, normTitle, normLoc, priceOf, levRatio, metersBetween, RADIUS_M, DAY };
