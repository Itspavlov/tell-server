'use strict';
// ============================================
// TELL SERVER v2 (этап 1: защита)
// Запуск: npm start
// Прежняя версия сохранена в legacy/server.v1.js (откат).
// ============================================

const http = require('http');
const { loadConfig, isOriginAllowed } = require('./src/config');
const { MessageStore } = require('./src/store');
const { createAdmin } = require('./src/admin');
const { createLimiters } = require('./src/rateLimit');
const { createApp } = require('./src/http');
const { createSocketLayer } = require('./src/sockets');
const { createGameLayer } = require('./src/game');
const { PushStore, createPushSender } = require('./src/push');
const { createNotifier } = require('./src/notify');
const { AccountStore } = require('./src/accounts');
const { DmStore } = require('./src/dm');
const { MediaStore } = require('./src/media');
const { GroupStore, AdReactions } = require('./src/groups');
const { ListingStore, dayKey } = require('./src/listings');
const { RequestStore } = require('./src/requests');
const { Inbox } = require('./src/inbox');
const { FavoriteStore } = require('./src/favorites');
const { ReviewStore } = require('./src/reviews');
const { ServiceStore } = require('./src/services');
const { AfishaStore } = require('./src/afisha');
const { SiteStore } = require('./src/site');
const { StatsStore } = require('./src/stats');
const { SearchStore } = require('./src/searches');
const { WeatherStore } = require('./src/weather');
const { Geocoder } = require('./src/geocode');
const { InviteStore } = require('./src/invites');
const { FriendStore } = require('./src/friends');
const { createLimits } = require('./src/limits');
const { createNsfwChecker } = require('./src/nsfw');
const { createWeaponChecker } = require('./src/weapons');
const { ReportStore } = require('./src/reports');
const { VerifyStore } = require('./src/verify');
const { PhotoStore } = require('./src/photos');
const { createTelegram } = require('./src/telegram');
const { createSupport } = require('./src/support');
const { createMailer } = require('./src/mailer');

async function start(env = process.env, logger = console) {
    const cfg = loadConfig(env);
    logger.info?.(`Модерация: все новые карточки на проверку = ${cfg.moderationAll}, обязательные поля = ${cfg.strictCard}`);
    const express = require('express');
    const cors = require('cors');
    const { Server } = require('socket.io');

    const store = new MessageStore({
        dataDir: cfg.dataDir, rooms: cfg.rooms,
        roomCap: cfg.limits.roomCap, maxStoreBytes: cfg.limits.maxStoreBytes, logger
    });
    await store.init(); // при повреждённом файле бросит ошибку и сервер не стартует

    const accounts = new AccountStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger });
    await accounts.init();
    const media = new MediaStore({ dataDir: cfg.dataDir, logger });
    await media.init();
    const friends = new FriendStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger });
    await friends.init();
    const dms = new DmStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, media, friends, logger });
    await dms.init();
    const groups = new GroupStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, media, friends, logger });
    await groups.init();
    const adReacts = new AdReactions({ dataDir: cfg.dataDir, logger });
    await adReacts.init();
    // дневной лимит публикаций считает InviteStore (по разделам, с бонусом за друзей); внутренний счётчик объявлений — только страховка
    // фото объявлений и развлечений лежат файлами в data/photos; при первом запуске прежние снимки переносятся туда из JSON
    const photos = new PhotoStore({ dataDir: cfg.dataDir, maxBytes: cfg.limits.maxPhotoBytes, logger });
    await photos.init();
    const listings = new ListingStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger, photos });
    await listings.init();
    media.pinned = (id) => listings.usesWalk(id);   // лента кадров из видео живёт, пока есть объявление
    const requests = new RequestStore({ dataDir: cfg.dataDir, limits: cfg.limits, logger, dayOf: (ts) => dayKey(ts, cfg.limits.serviceTz) });
    groups.requests = requests;
    await requests.init();
    media.inUse = (id) => requests.usesPhoto(id);   // фото автомобиля живёт, пока есть карточка с ним
    const inbox = new Inbox({ dataDir: cfg.dataDir, logger });
    await inbox.init();
    const favorites = new FavoriteStore({ dataDir: cfg.dataDir, logger });
    await favorites.init();
    const reviews = new ReviewStore({ dataDir: cfg.dataDir, accounts, dms, logger });
    await reviews.init();
    listings.reviews = reviews;
    const services = new ServiceStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger, photos });
    await services.init();
    const afisha = new AfishaStore({ dataDir: cfg.dataDir, logger });
    await afisha.init();
    const site = new SiteStore({ dataDir: cfg.dataDir, logger });
    await site.init();
    const stats = new StatsStore({ dataDir: cfg.dataDir, logger });
    await stats.init();
    const searches = new SearchStore({ dataDir: cfg.dataDir, logger });
    await searches.init();
    const weather = new WeatherStore({ dataDir: cfg.dataDir, logger });
    await weather.init();
    const invites = new InviteStore({ dataDir: cfg.dataDir, accounts, limits: cfg.limits, logger });
    await invites.init();
    const limitsApi = createLimits({ accounts, logger });

    const reports = new ReportStore({ dataDir: cfg.dataDir, logger, hideAt: cfg.reportHideAt });
    await reports.init();
    const verify = new VerifyStore({ dataDir: cfg.dataDir, logger });
    await verify.init();

    const pushStore = new PushStore({ dataDir: cfg.dataDir, logger });
    await pushStore.init();
    const push = createPushSender({ store: pushStore, vapid: cfg.vapid, logger });
    logger.info(`Push-уведомления: ${push.enabled() ? 'включены' : 'выключены (нет ключей VAPID или пакета web-push)'}`);

    const admin = createAdmin({ token: cfg.adminToken, dataDir: cfg.dataDir, logger });
    const limiters = createLimiters(cfg.rates);
    const geocoder = new Geocoder({ apiKey: cfg.yandexGeocoderKey, referer: cfg.yandexGeocoderReferer || ((cfg.allowedOrigins || [])[0] ? cfg.allowedOrigins[0] + '/' : ''), logger });
    const telegram = createTelegram({ token: process.env.TG_BOT_TOKEN || '', chatId: process.env.TG_CHAT_ID || '', secret: process.env.TG_WEBHOOK_SECRET || '', siteUrl: process.env.SITE_URL || 'https://yugiyugi.ru', logger });
    logger.info(`Telegram для жалоб: ${telegram.enabled() ? 'включён' : 'выключен (нет TG_BOT_TOKEN, TG_CHAT_ID, TG_WEBHOOK_SECRET)'}`);
    const support = createSupport({ key: cfg.deepseekKey, email: cfg.supportEmail, logger });
    logger.info('Поддержка (чат DeepSeek): ' + (support.enabled() ? 'включена' : 'выключена (нет DEEPSEEK_API_KEY)') + ' · почта ' + support.email());
    const mailer = createMailer(cfg.mail, { logger });
    logger.info(`Почта (коды восстановления): ${mailer.enabled ? 'включена' : 'выключена (нет SMTP_HOST/SMTP_USER/SMTP_PASS)'}`);

    let layer = null; // создаётся ниже, после io
    const server = http.createServer();
    const io = new Server(server, {
        cors: { origin: (origin, cb) => cb(null, !origin || isOriginAllowed(origin, cfg)), methods: ['GET', 'POST'] },
        maxHttpBufferSize: cfg.limits.socketBufferBytes,
        allowRequest: (req, cb) => layer.allowRequest(req, cb)
    });
    const notifier = createNotifier({ io, push, inbox, logger });

    // Миграция удалила объявления о продаже (listings.js, _migrate): чистим связанное и сообщаем хозяевам
    if (listings.removedSales && listings.removedSales.length) {
        const byOwner = new Map();
        for (const x of listings.removedSales) {
            await reviews.dropListing(x.id).catch(() => {});
            stats.drop(x.id);
            byOwner.set(x.ownerId, (byOwner.get(x.ownerId) || 0) + 1);
        }
        for (const [ownerId, n] of byOwner) notifier.notify([ownerId], {
            kind: 'listing', title: n > 1 ? 'Объявления о продаже удалены' : 'Объявление о продаже удалено',
            body: 'В приложении теперь только аренда жилья: посуточно и на длительный срок', open: 'profile', tag: 'lst-sales-' + ownerId
        });
        logger.info(`Продажа: удалено объявлений ${listings.removedSales.length} (копия в listings-sales-removed-*.json)`);
    }
    layer = createSocketLayer({ io, cfg, store, accounts, dms, groups, adReacts, limiters, notifier, logger });
    io.on('connection', layer.onConnection);
    // игровые комнаты на двоих (отдельное пространство имён, мессенджера не касается)
    const game = createGameLayer({ cfg, logger });
    io.of('/game').on('connection', game.onConnection);
    const gameSweeper = setInterval(() => game.sweep(), 5 * 60 * 1000);
    gameSweeper.unref();

    const nsfw = createNsfwChecker({ cfg, logger });
    const weapons = createWeaponChecker({ cfg, logger });
    // Прогрев: модель локальная (models/nsfw или /opt/tell/models), сеть не нужна
    if (process.env.NSFW_WARMUP !== '0') nsfw.warmup().then(s => logger.info?.('nsfw: готовность ' + s)).catch(() => {});
    const app = createApp({ express, cors, cfg, store, admin, accounts, listings, requests, inbox, favorites, reviews, services, afisha, site, stats, searches, media, dms, weather, invites, limits: limitsApi, friends, groups, adReacts, reports, mailer, geocoder, telegram, verify, photos, nsfw, weapons, support, limiters, io, push, pushStore, notifier, logger });
    server.on('request', app);

    const sweeper = setInterval(() => Object.values(limiters).forEach(l => l.sweep()), 60_000);
    sweeper.unref();
    const mediaSweeper = setInterval(() => media.sweep().catch(() => {}), 6 * 3600 * 1000);
    mediaSweeper.unref();
    const inviteSweeper = setInterval(() => invites.sweep(), 6 * 3600 * 1000);
    inviteSweeper.unref();
    // жильё: раз в 10 минут снимаем с ленты истёкшие карточки, предупреждаем хозяев, напоминаем про «Поднять», удаляем старый архив
    const listingSweep = async () => {
        const r = await listings.sweep();
        const q = (t) => '«' + notifier.cut(t || 'Объявление', 60) + '»';
        // у хозяина нескольких объявлений — одно уведомление на всех, а не по штуке на каждое
        const byOwner = (list) => { const m = new Map(); for (const x of list) { if (!m.has(x.ownerId)) m.set(x.ownerId, []); m.get(x.ownerId).push(x); } return m; };
        const many = (n, one, few, five) => { const k = n % 100, d = n % 10; return n + ' ' + (k >= 11 && k <= 14 ? five : d === 1 ? one : d >= 2 && d <= 4 ? few : five); };
        const send = (list, tag, one, plural) => {
            for (const [ownerId, xs] of byOwner(list)) {
                if (xs.length === 1) notifier.notify([ownerId], { kind: 'listing', ...one(xs[0]), open: 'profile', tag: tag + xs[0].id });
                else notifier.notify([ownerId], { kind: 'listing', ...plural(xs), open: 'profile', tag: tag + 'all-' + xs[0].id });
            }
        };
        send(r.warn, 'lst-warn-',
            (x) => ({ title: 'Объявление скоро пропадёт из ленты', body: q(x.title) + ' уйдёт из ленты через сутки. Опубликуйте его снова, чтобы оно осталось' }),
            (xs) => ({ title: 'Объявления скоро пропадут из ленты', body: many(xs.length, 'объявление уйдёт', 'объявления уйдут', 'объявлений уйдут') + ' из ленты через сутки. В «Моих публикациях» нажмите «Обновить все»' }));
        send(r.expired, 'lst-exp-',
            (x) => ({ title: 'Объявление снято с ленты', body: q(x.title) + ' хранится в «Моих публикациях» 90 дней. Нажмите «Опубликовать снова»' }),
            (xs) => ({ title: 'Объявления сняты с ленты', body: many(xs.length, 'объявление снято', 'объявления сняты', 'объявлений снято') + ' с ленты, они хранятся в «Моих публикациях» 90 дней. Нажмите «Обновить все»' }));
        send(r.purgeWarn, 'lst-purge-',
            (x) => ({ title: 'Объявление удалится через 7 дней', body: q(x.title) + ' хранится в архиве. Опубликуйте его снова, если оно ещё нужно' }),
            (xs) => ({ title: 'Объявления удалятся через 7 дней', body: many(xs.length, 'объявление удалится', 'объявления удалятся', 'объявлений удалятся') + ' из архива. Опубликуйте их снова, если они ещё нужны' }));
        // автопродление на зиму: «Ваше объявление активно. Цены и даты актуальны?»
        send(r.ask, 'lst-ask-',
            (x) => ({ title: 'Ваше объявление активно', body: q(x.title) + ': цены и даты актуальны? Подтвердите в «Моих публикациях», иначе через 3 дня объявление скроется' }),
            (xs) => ({ title: 'Ваши объявления активны', body: 'Цены и даты актуальны? Подтвердите в «Моих публикациях» (' + xs.length + '), иначе через 3 дня объявления скроются' }));
        send(r.askRemind, 'lst-askr-',
            (x) => ({ title: 'Цены и даты актуальны?', body: q(x.title) + ': ответа ещё нет. Завтра объявление скроется. Нажмите «Да, актуально» в «Моих публикациях»' }),
            (xs) => ({ title: 'Цены и даты актуальны?', body: 'Ответа по ' + xs.length + ' объявлениям ещё нет. Завтра они скроются. Нажмите «Да, актуально» в «Моих публикациях»' }));
        send(r.hidden, 'lst-hid-',
            (x) => ({ title: 'Объявление скрыто', body: q(x.title) + ' скрыто: не получили подтверждение, что цены и даты актуальны. Оно хранится в «Моих публикациях», нажмите «Опубликовать снова»' }),
            (xs) => ({ title: 'Объявления скрыты', body: many(xs.length, 'объявление скрыто', 'объявления скрыты', 'объявлений скрыто') + ': не получили подтверждение, что цены и даты актуальны. Нажмите «Обновить все» в «Моих публикациях»' }));
        for (const x of r.purged) { await reviews.dropListing(x.id).catch(() => {}); stats.drop(x.id); }
        if (r.expired.length || r.purged.length || r.hidden.length) io.emit('listing-changed', {});
    };
    const listingSweeper = setInterval(() => listingSweep().catch((e) => logger.error(`listings sweep: ${e.message}`)), 10 * 60 * 1000);
    listingSweeper.unref();
    const listingFirst = setTimeout(() => listingSweep().catch(() => {}), 60 * 1000);
    listingFirst.unref();
    // работа, поездки, развлечения: те же сроки, что у жилья (7 дней в ленте, «Снято» 90 дней). Раз в 10 минут.
    const cardSweep = async () => {
        const q = (t) => '«' + notifier.cut(t || 'Карточка', 60) + '»';
        const say = (list, tag, open, title, body) => { for (const x of list) notifier.notify([x.ownerId], { kind: 'listing', title, body: body(x), open: open(x), tag: tag + x.id }); };
        const rqOpen = (x) => 'pubs:' + (['work', 'trips'].includes(x.section) ? x.section : 'housing') + ':' + (x.kind === 'offer' ? 'ads' : 'req');
        const svOpen = () => 'pubs:services';
        const rq = await requests.lifeDue();
        const sv = await services.sweep();
        for (const [r, open] of [[rq, rqOpen], [sv, svOpen]]) {
            say(r.warn, 'card-warn-', open, 'Карточка скоро пропадёт из ленты', (x) => q(x.title) + ' уйдёт из ленты через сутки. Опубликуйте её снова, чтобы она осталась');
            say(r.expired, 'card-exp-', open, 'Карточка снята с ленты', (x) => q(x.title) + ' хранится в «Моих публикациях» 90 дней. Нажмите «Опубликовать снова»');
            say(r.purgeWarn, 'card-purge-', open, 'Карточка удалится через 7 дней', (x) => q(x.title) + ' хранится в архиве. Опубликуйте её снова, если она ещё нужна');
        }
        if (rq.expired.length) io.emit('request-changed', {});
    };
    const cardSweeper = setInterval(() => cardSweep().catch((e) => logger.error(`cards sweep: ${e.message}`)), 10 * 60 * 1000);
    cardSweeper.unref();
    const cardFirst = setTimeout(() => cardSweep().catch(() => {}), 90 * 1000);
    cardFirst.unref();
    // раз в 6 часов: файлы фото, на которые больше не ссылается ни одно объявление и ни одна карточка, удаляются
    const photoSweeper = setInterval(() => photos.sweep(new Set([...listings.photoRefs(), ...services.photoRefs()])).catch((e) => logger.error(`photos sweep: ${e.message}`)), 6 * 3600 * 1000);
    photoSweeper.unref();
    const requestSweeper = setInterval(() => requests.sweep().catch(() => {}), 6 * 3600 * 1000);
    requestSweeper.unref();
    // раз в 10 минут: сообщаем, что у запроса закончился срок
    const seenFlusher = setInterval(() => accounts.flushSeen().catch(() => {}), 5 * 60 * 1000);
    seenFlusher.unref();
    const expirer = setInterval(() => requests.expireDue().then((list) => list.forEach((x) => notifier.notify([x.ownerId], {
        kind: 'request', title: 'Срок запроса истёк', body: (x.city ? x.city + ': ' : '') + 'можно создать новый запрос', open: 'profile', tag: 'req-exp-' + x.id
    }))).catch(() => {}), 10 * 60 * 1000);
    expirer.unref();
    // погода: сразу при старте и затем раз в 30 минут (сбой источника не мешает работе)
    weather.refresh().catch(() => {});
    const weatherTimer = setInterval(() => weather.refresh().catch(() => {}), 30 * 60 * 1000);
    weatherTimer.unref();

    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, cfg.listenHost, resolve); });
    logger.info(`Tell Server v2 запущен на ${cfg.listenHost}:${cfg.port}. Админ-доступ: ${admin.isEnabled() ? 'включён' : 'ВЫКЛЮЧЕН (ADMIN_TOKEN не задан)'}`);

    let closing = false;
    async function shutdown(signal) {
        if (closing) return;
        closing = true;
        logger.info(`Получен ${signal}, завершаем работу...`);
        const force = setTimeout(() => process.exit(1), 10_000);
        force.unref();
        try {
            io.close();
            await inbox.flush().catch(() => {});
            await stats.flush().catch(() => {});
            await store.close();
            logger.info('История сохранена. До свидания.');
            process.exit(0);
        } catch (e) {
            logger.error(`Ошибка при завершении: ${e.message}`);
            process.exit(1);
        }
    }
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    // Неожиданная ошибка: пишем в журнал и перезапускаемся с сохранением данных, а не остаёмся в неопределённом состоянии.
    process.on('uncaughtException', (e) => { logger.error(`uncaughtException: ${(e && e.stack) || e}`); shutdown('uncaughtException'); });
    // Отклонённый промис одного запроса не должен ронять сервер для всех: фиксируем и работаем дальше.
    process.on('unhandledRejection', (e) => { logger.error(`unhandledRejection: ${(e && e.stack) || e}`); });

    return { server, io, store, cfg };
}

module.exports = { start };

if (require.main === module) {
    start().catch((e) => {
        console.error('Сервер не запущен:', e.message);
        process.exit(1);
    });
}
