'use strict';
// ============================================
// ЛИМИТЫ ПУБЛИКАЦИЙ: жильё, работа, поездки, развлечения.
//  • всего 20 карточек: активные + на модерации; «Снято» и варианты (units) не считаются;
//  • пауз между публикациями нет: хозяин с несколькими квартирами публикует сразу.
// Защита от спама — дубли (src/dupes.js), 20 карточек и модерация.
// Время последней публикации по-прежнему пишем в аккаунт (accounts.json → lastPublishedAt)
// только для статистики: оно ничего не блокирует.
// ============================================
const MAX_CARDS = 20;                           // всего карточек на 4 раздела вместе

function createLimits({ accounts, now = Date.now, logger = console }) {
    return {
        MAX_CARDS,

        // Отметить новую публикацию (для статистики; правка и «вернуть в ленту» сюда не ходят)
        async markPublished(userId) {
            if (!accounts || !accounts.markPublished) return false;
            return accounts.markPublished(userId, now());
        },

        // Сколько карточек занято: активные + на модерации
        countCards(userId, stores = {}) {
            let n = 0;
            try {
                const { listings } = stores;
                if (listings && listings.raws) n += listings.raws().filter(l => l.ownerId === userId).length;   // raws() — только активные
            } catch (e) { logger.error?.(`count listings: ${e.message}`); }
            try {
                const { requests } = stores;
                if (requests && requests.data && requests.data.requests) {
                    n += Object.values(requests.data.requests)
                        .filter(r => r && r.ownerId === userId && (!requests._status || requests._status(r) === 'active')).length;
                }
            } catch (e) { logger.error?.(`count requests: ${e.message}`); }
            try {
                const { services } = stores;
                if (services && services.data && services.data.services) {
                    n += Object.values(services.data.services)
                        .filter(s => s && s.ownerId === userId && (!services.statusOf || services.statusOf(s) === 'active')).length;
                }
            } catch (e) { logger.error?.(`count services: ${e.message}`); }
            return n;
        },

        // Всё, что нужно профилю: сколько карточек занято (без таймеров публикации)
        state(userId, stores = {}) {
            return {
                cardsCount: this.countCards(userId, stores),
                maxCards: MAX_CARDS,
                lastPublishedAt: accounts && accounts.lastPublishedAt ? accounts.lastPublishedAt(userId) : 0
            };
        }
    };
}

module.exports = { createLimits, MAX_CARDS };
