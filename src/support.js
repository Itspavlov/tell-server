'use strict';
// ============================================
// Поддержка: чат с DeepSeek (ключ DEEPSEEK_API_KEY) + почта.
// Без ключа чат отвечает подсказкой написать на почту — сайт работает как обычно.
// ============================================

const SYSTEM = [
    'Ты — помощник сервиса YuGi YuGi (yugiyugi.ru) — приложение для отдыха и работы на курорте (Архипо-Осиповка).',
    'Разделы: жильё (аренда посуточно и на длительный срок, варианты внутри объявления), развлечения (услуги: прогулки, джиппинг, экскурсии),',
    'работа (вакансии и резюме), поездки (попутчики, трансферы), друзья и личные сообщения.',
    'Правила: 20 объявлений на человека, новые карточки проходят модерацию, жалоба скрывает карточку после 3 жалоб,',
    'поднятие в топ — за приглашённых друзей, «снять с ленты» и «вернуть в ленту» доступны в «Мои публикации».',
    'Отвечай коротко и по делу, на русском, дружелюбно, без выдуманных фактов. Если вопрос про конкретный аккаунт, оплату,',
    'модерацию или ошибку в приложении — предложи написать на почту поддержки (ответ в течение 24 часов) и приложить скриншот.'
].join(' ');

function createSupport({ key = '', email = 'support@yugiyugi.ru', model = 'deepseek-chat', url = 'https://api.deepseek.com/chat/completions', fetchImpl = (typeof fetch === 'function' ? fetch : null), logger = console, timeoutMs = 25000 } = {}) {
    const on = !!(key && fetchImpl);
    const mail = String(email || '').trim();

    async function chat(messages) {
        if (!on) return { ok: false, code: 'NO_KEY', message: 'Чат-поддержка ещё не подключена — напишите на ' + (mail || 'почту поддержки'), email: mail };
        const list = [{ role: 'system', content: SYSTEM }];
        for (const m of Array.isArray(messages) ? messages.slice(-12) : []) {
            const role = m && (m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : '');
            const content = String((m && m.content) || '').slice(0, 2000).trim();
            if (role && content) list.push({ role, content });
        }
        if (list.length < 2) return { ok: false, code: 'EMPTY', message: 'Напишите вопрос — и я помогу', email: mail };
        try {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
            let res, data = null;
            try {
                res = await fetchImpl(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
                    body: JSON.stringify({ model, messages: list, temperature: 0.3, max_tokens: 700, stream: false }),
                    ...(ctrl ? { signal: ctrl.signal } : {})
                });
                try { data = await res.json(); } catch (e) { data = null; }
            } finally { if (timer) clearTimeout(timer); }
            const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
            if (!text) {
                logger.warn?.('support: пустой ответ ' + (res ? res.status : ''));
                return { ok: false, code: 'UPSTREAM', message: 'Поддержка не ответила — напишите на ' + mail, email: mail };
            }
            return { ok: true, text: String(text).trim().slice(0, 4000), email: mail };
        } catch (e) {
            logger.warn?.('support: ' + (e && e.message));
            return { ok: false, code: 'NETWORK', message: 'Нет связи с поддержкой — напишите на ' + mail, email: mail };
        }
    }

    return { enabled: () => on, email: () => mail, chat };
}

module.exports = { createSupport, SUPPORT_SYSTEM: SYSTEM };
