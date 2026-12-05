'use strict';
// ============================================
// Telegram для модератора: на каждую жалобу приходит сообщение с кнопками
// «Удалить», «Заблокировать автора», «Оставить». Нажатия приходят вебхуком на /api/tg/<секрет>.
// Выключено, пока не заданы TG_BOT_TOKEN, TG_CHAT_ID и TG_WEBHOOK_SECRET. Нажимать кнопки может только TG_CHAT_ID.
// ============================================

const crypto = require('crypto');

const REASON = { spam: 'спам', scam: 'мошенничество', abuse: 'оскорбления', adult: '18+', other: 'другое' };
const KIND = { listing: 'объявление', request: 'запрос',  service: 'услуга', review: 'отзыв', message: 'сообщение', user: 'профиль' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

function createTelegram({ token = '', chatId = '', secret = '', fetchImpl = (typeof fetch === 'function' ? fetch : null), logger = console, base = 'https://api.telegram.org', siteUrl = 'https://yugiyugi.ru', minGap = 1000, timeoutMs = 15000 } = {}) {
    const site = String(siteUrl || '').replace(/\/+$/, '');
    const on = !!(token && chatId && secret && fetchImpl);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Telegram не любит всплески: на пачку сообщений отвечает 429 и часть уведомлений теряется.
    // Поэтому отправляем по одному с небольшой паузой, а на 429 ждём retry_after и повторяем.
    const queue = [];
    let pumping = false, lastAt = 0;
    const seen = { total: 0, sent: 0, failed: 0, retries: 0 };
    function enqueue(fn) {
        return new Promise((resolve) => { queue.push({ fn, resolve }); pump(); });
    }
    async function pump() {
        if (pumping) return;
        pumping = true;
        while (queue.length) {
            const job = queue.shift();
            let out = null;
            try { out = await job.fn(); } catch (e) { logger.warn?.(`telegram queue: ${e && e.message}`); }
            job.resolve(out);
            if (out && out.ok) seen.sent++; else seen.failed++;
            const wait = Math.max(0, minGap - (Date.now() - lastAt));
            if (queue.length && wait) await sleep(wait);
            lastAt = Date.now();
        }
        pumping = false;
    }
    // Один сетевой вызов с таймаутом и повторами на 429
    async function send(run) {
        if (!on) return null;
        seen.total++;
        return enqueue(async () => {
            for (let attempt = 0; attempt < 3; attempt++) {
                const r = await run();
                const retry = r && r.ok === false && r.error_code === 429 ? Number((r.parameters && r.parameters.retry_after) || 0) : 0;
                if (!retry) return r;
                seen.retries++;
                await sleep(Math.min(90, Math.max(1, retry)) * 1000);
            }
            return null;
        });
    }
    async function fetchWithTimeout(url, options) {
        if (typeof AbortController === 'undefined') return fetchImpl(url, options);
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try { return await fetchImpl(url, { ...options, signal: ctrl.signal }); }
        finally { clearTimeout(t); }
    }
    async function rawCall(method, body) {
        try {
            const r = await fetchWithTimeout(`${base}/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return await r.json();
        } catch (e) { logger.warn?.(`telegram ${method}: ${e && e.message}`); return null; }
    }
    async function rawPhoto(fields, dataUrl) {
        try {
            const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(String(dataUrl || ''));
            if (!m || typeof FormData === 'undefined' || typeof Blob === 'undefined') return null;
            const fd = new FormData();
            for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
            fd.append('photo', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), 'photo.jpg');
            const r = await fetchWithTimeout(`${base}/bot${token}/sendPhoto`, { method: 'POST', body: fd });
            return await r.json();
        } catch (e) { logger.warn?.(`telegram sendPhoto: ${e && e.message}`); return null; }
    }
    // Альбом из 2–10 фото одним сообщением; подпись — у первого фото
    async function rawAlbum(chat, dataUrls, caption) {
        try {
            const files = [];
            for (const u of dataUrls) {
                const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(String(u || ''));
                if (m) files.push({ type: m[1], buf: Buffer.from(m[2], 'base64') });
            }
            if (files.length < 2 || typeof FormData === 'undefined' || typeof Blob === 'undefined') return null;
            const fd = new FormData();
            fd.append('chat_id', String(chat));
            fd.append('media', JSON.stringify(files.slice(0, 10).map((f, i) => ({ type: 'photo', media: 'attach://p' + i, ...(i === 0 ? { caption, parse_mode: 'HTML' } : {}) }))));
            files.slice(0, 10).forEach((f, i) => fd.append('p' + i, new Blob([f.buf], { type: f.type }), 'p' + i + '.jpg'));
            const r = await fetchWithTimeout(`${base}/bot${token}/sendMediaGroup`, { method: 'POST', body: fd });
            return await r.json();
        } catch (e) { logger.warn?.(`telegram sendMediaGroup: ${e && e.message}`); return null; }
    }
    // Все отправки идут через очередь
    const call = (method, body) => send(() => rawCall(method, body));
    const callPhoto = (fields, dataUrl) => send(() => rawPhoto(fields, dataUrl));
    const callAlbum = (chat, dataUrls, caption) => send(() => rawAlbum(chat, dataUrls, caption));
    return {
        enabled: () => on,
        chatId: () => String(chatId),
        // сколько сообщений в очереди и сколько ушло/не ушло — видно в healthz
        stats: () => ({ pending: queue.length, ...seen }),
        checkSecret(given) {
            const a = Buffer.from(String(given || '')), b = Buffer.from(String(secret));
            return on && a.length === b.length && crypto.timingSafeEqual(a, b);
        },
        // ссылка, по которой модератор откроет материал на сайте
        linkFor(rep, ctx = {}) {
            if (!site) return '';
            if (rep.kind === 'listing') return `${site}/?open=${encodeURIComponent('listing:' + rep.targetId)}`;
            if (rep.kind === 'request' && ['work', 'trips'].includes(ctx.section)) return `${site}/?open=room:${ctx.section}`;
            if (rep.kind === 'request') return `${site}/?open=room:housing`;
            if (rep.kind === 'service') return `${site}/?open=room:services`;
            return site + '/';
        },
        adminLink() { return site ? site + '/admin' : ''; },
        reportText(rep, count, link) {
            return `🚩 <b>Жалоба: ${esc(KIND[rep.kind] || rep.kind)}</b> (${esc(REASON[rep.reason] || rep.reason)})\n`
                + `«${esc(rep.title || '—')}»\nАвтор: ${esc(rep.ownerName || '—')}\nЖалуется: ${esc(rep.reporterName)}${rep.text ? '\nТекст: ' + esc(rep.text) : ''}\n`
                + `Жалоб на это: ${count || 1}`
                + (link ? `\n\n<a href="${esc(link)}">Открыть на сайте</a>` : '') + (site ? ` · <a href="${esc(site + '/admin')}">Админка</a>` : '');
        },
        notifyReport(rep, count, ctx) {
            if (!on) return Promise.resolve(null);
            const del = ['listing', 'request', 'service'].includes(rep.kind);
            const row = [];
            if (del) row.push({ text: '🗑 Удалить', callback_data: 'del:' + rep.id });
            if (rep.ownerName && rep.kind !== 'user') row.push({ text: '⛔ Бан автора', callback_data: 'ban:' + rep.id });
            else if (rep.kind === 'user') row.push({ text: '⛔ Бан', callback_data: 'ban:' + rep.id });
            row.push({ text: '✅ Оставить', callback_data: 'keep:' + rep.id });
            const link = this.linkFor(rep, ctx);
            const rows = [row];
            if (link) rows.unshift([{ text: '🔗 Открыть на сайте', url: link }]);
            return call('sendMessage', { chat_id: chatId, text: this.reportText(rep, count, link), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: rows } });
        },
        // Остальные варианты жилья (номера, домики): каждый приходит отдельно, с фото, ценой и описанием
        variantText(v, n, link) {
            const line = [v.price ? 'Цена: ' + esc(v.price) : '', v.guests ? 'до ' + esc(v.guests) + ' гост.' : '', v.rooms ? esc(v.rooms) : ''].filter(Boolean).join(' · ');
            return `🏠 <b>Вариант ${n}: «${esc(v.name)}»</b>\n${line ? line + '\n' : ''}${v.description ? esc(String(v.description).slice(0, 400)) + '\n' : ''}`
                + `${v.amenities && v.amenities.length ? 'Удобства: ' + esc(v.amenities.join(', ')) + '\n' : ''}${v.busyCount ? 'Занято дат: ' + v.busyCount + '\n' : ''}`
                + (link ? `\n<a href="${esc(link)}">Смотреть на сайте</a>` : '');
        },
        async notifyVariants(h) {
            if (!on || !h.variants || !h.variants.length) return;
            const link = this.linkFor({ kind: 'listing', targetId: h.id });
            for (let i = 0; i < h.variants.length; i++) {
                const v = h.variants[i], text = this.variantText(v, i + 2, link).slice(0, 1000);
                const photos = (v.photos || []).filter(Boolean);
                let r = null;
                if (photos.length >= 2) r = await callAlbum(chatId, photos, text);
                else if (photos.length === 1) r = await callPhoto({ chat_id: String(chatId), caption: text, parse_mode: 'HTML' }, photos[0]);
                if (!(r && r.ok)) await call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
            }
        },
        // Первая карточка нового автора: модератору приходит текст (и фото) с кнопками «Одобрить / Удалить / Бан»
        async notifyHold(h) {
            if (!on) return null;
            if (h.kind !== 'listing' && h.variants) h = { ...h, variants: [] };      // варианты есть только у жилья
            const secName = { work: 'Работа', trips: 'Поездки' }[h.section] || '';
            const kindWord = h.kind === 'service' ? 'услуга (Развлечения)' : h.kind === 'request' ? (h.offer ? 'объявление' : 'запрос') + ' (' + secName + ')' : 'объявление (Жильё)';
            const text = `🆕 <b>Новая публикация на проверке: ${esc(kindWord)}</b>\n«${esc(h.title)}»${h.price ? '\nЦена: ' + esc(h.price) : ''}\n${h.text ? esc(String(h.text).slice(0, 350)) + '\n' : ''}${h.variants && h.variants.length ? 'Вариантов: ' + (h.variants.length + 1) + ' (остальные пришлю следом)\n' : ''}Автор: ${esc(h.ownerName)}\nПока вы не одобрите, её никто, кроме автора, не видит.`;
            const k = h.kind === 'service' ? 's' : h.kind === 'request' ? 'r' : 'l';
            const reply_markup = { inline_keyboard: [[{ text: '✅ Одобрить', callback_data: `hok:${k}:${h.id}` }, { text: '🗑 Удалить', callback_data: `hno:${k}:${h.id}` }], [{ text: '⛔ Удалить и забанить', callback_data: `hban:${k}:${h.id}` }]] };
            if (h.kind === 'listing') { const link = this.linkFor({ kind: 'listing', targetId: h.id }); if (link) reply_markup.inline_keyboard.unshift([{ text: '🔗 Смотреть на сайте', url: link }]); }
            const sendVariants = async () => { try { await this.notifyVariants(h); } catch (e) { logger.warn?.(`telegram variants: ${e && e.message}`); } };
            if (h.photo) {
                const r = await callPhoto({ chat_id: String(chatId), caption: text.slice(0, 1000), parse_mode: 'HTML', reply_markup }, h.photo);
                if (r && r.ok) { await sendVariants(); return r; }
            }
            const sent = await call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup });
            await sendVariants();
            return sent;
        },
        // Заявка на проверку: фото листка с номером аккаунта и кнопки «Подтвердить / Отклонить»
        async notifyVerify(v) {
            if (!on) return null;
            const what = { housing: 'жильё (хозяин)', trips: 'поездки (водитель)', services: 'развлечения (организатор)' }[v.kind] || v.kind;
            const text = `🪪 <b>Заявка на проверку: ${esc(what)}</b>\nАккаунт: ${esc(v.name)}\nНомер на листке должен быть: <b>${esc(v.code)}</b>\nСверьте номер и фон. После решения фото удалится с сервера и из этого чата.`;
            const k = v.kind === 'trips' ? 't' : v.kind === 'services' ? 's' : 'h';
            const reply_markup = { inline_keyboard: [[{ text: '✅ Подтвердить', callback_data: `vok:${k}:${v.userId}` }, { text: '❌ Отклонить', callback_data: `vno:${k}:${v.userId}` }]] };
            if (v.photo) {
                const r = await callPhoto({ chat_id: String(chatId), caption: text, parse_mode: 'HTML', reply_markup }, v.photo);
                if (r && r.ok) return r;
            }
            return call('sendMessage', { chat_id: chatId, text: text + '\n(фото не отправилось, посмотрите в админке)', parse_mode: 'HTML', reply_markup });
        },
        // Убрать сообщение из чата модератора (фото для проверки не должно оставаться после решения)
        removeMessage(messageId) { return messageId ? call('deleteMessage', { chat_id: chatId, message_id: messageId }) : Promise.resolve(null); },
        say(text) { return call('sendMessage', { chat_id: chatId, text: String(text || '').slice(0, 3500), parse_mode: 'HTML', disable_web_page_preview: true }); },
        answer(id, text) { return call('answerCallbackQuery', { callback_query_id: id, text: String(text || '').slice(0, 190) }); },
        finish(msg, note) {
            if (!msg) return Promise.resolve(null);
            if (msg.photo) return call('editMessageCaption', { chat_id: msg.chat.id, message_id: msg.message_id, caption: String(msg.caption || '').slice(0, 900) + '\n\n' + note, reply_markup: { inline_keyboard: [] } });
            return call('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: String(msg.text || '').slice(0, 3500) + '\n\n' + note, reply_markup: { inline_keyboard: [] } });
        }
    };
}

module.exports = { createTelegram };
