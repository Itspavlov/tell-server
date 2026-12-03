'use strict';
// ============================================
// ЛИМИТЫ ПУБЛИКАЦИЙ: жильё, работа, поездки, развлечения.
//  • новая карточка — не чаще раза в 2 часа; кулдаун общий на все разделы;
//  • всего 20 карточек: активные + на модерации; «Снято» и варианты (units) не считаются.
// Правка, «вернуть в ленту» и другие действия лимит не тратят.
// Время последней публикации живёт в аккаунте (accounts.json → lastPublishedAt),
// поэтому отдельного файла данных у лимитов нет.
// ============================================
const COOLDOWN_MS = 2 * 3600 * 1000;            // между новыми публикациями
const MAX_CARDS = 20;                           // всего карточек на 4 раздела вместе

function createLimits({ accounts, now = Date.now, logger = console }) {
    return {
        COOLDOWN_MS,
        MAX_CARDS,

        // Сколько ждать до следующей публикации: 0 — можно публиковать сейчас
        cooldown(userId) {
            const lastAt = accounts && accounts.lastPublishedAt ? accounts.lastPublishedAt(userId) : 0;
            const waitMs = lastAt ? Math.max(0, lastAt + COOLDOWN_MS - now()) : 0;
            return { waitMs, lastAt };
        },

        // Отметить новую публикацию (правка и «вернуть в ленту» сюда не ходят)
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

        // Всё, что нужно профилю: сколько карточек занято и сколько ждать до слота
        state(userId, stores = {}) {
            const cd = this.cooldown(userId);
            return {
                cardsCount: this.countCards(userId, stores),
                maxCards: MAX_CARDS,
                cooldownMs: cd.waitMs,
                lastPublishedAt: cd.lastAt
            };
        }
    };
}

module.exports = { createLimits, COOLDOWN_MS, MAX_CARDS };
