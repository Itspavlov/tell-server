'use strict';
// ============================================
// Настройки сервера. Всё берётся из переменных
// окружения, секретов в коде нет.
// ============================================

const path = require('path');

// Единственные комнаты, в которые можно писать (как и раньше)
// housing — общий чат жилья, housing-* — чаты по типам жилья
const HOUSING_CATEGORIES = ['apartment', 'house', 'hotel', 'room', 'guest'];
const ROOMS = ['housing', ...HOUSING_CATEGORIES.map(c => 'housing-' + c), 'work', 'market', 'services', 'dating', 'trips', 'online'];   // online — общий чат всех курортов   // market — прежний раздел, оставлен ради старой истории

const DEFAULT_ORIGIN = 'https://gokurort-new.onrender.com';
const DEV_ORIGINS = [
    'http://localhost:3000', 'http://127.0.0.1:3000',
    'http://localhost:5500', 'http://127.0.0.1:5500',   // Live Server в VS Code
    'http://localhost:8080', 'http://127.0.0.1:8080'
];

function parseList(value) {
    return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

function normalizeOrigin(o) {
    return String(o).trim().replace(/\/+$/, '').toLowerCase();
}

function intEnv(env, key, def, min, max) {
    const raw = env[key];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) {
        throw new Error(`${key} должен быть числом от ${min} до ${max}`);
    }
    return Math.floor(n);
}

function loadConfig(env = process.env) {
    const isProd = env.NODE_ENV === 'production';

    const origins = parseList(env.ALLOWED_ORIGINS).map(normalizeOrigin);
    if (!origins.length) origins.push(DEFAULT_ORIGIN);
    if (!isProd) origins.push(...DEV_ORIGINS);

    const adminToken = env.ADMIN_TOKEN || '';
    if (adminToken && adminToken.length < 32) {
        throw new Error('ADMIN_TOKEN слишком короткий: нужно не менее 32 символов');
    }

    const imageMaxBytes = intEnv(env, 'IMAGE_MAX_BYTES', 1_500_000, 10_000, 5_000_000);

    return Object.freeze({
        port: intEnv(env, 'PORT', 3000, 1, 65535),
        isProd,
        rooms: ROOMS,
        // Текстовый чат в общих разделах (жильё, работа, поездки, продам/отдам) выключен: только карточки «Ищу / Предоставляю».
        // ROOM_CHAT=on возвращает переписку.
        roomChat: env.ROOM_CHAT === 'on',
        chatRooms: ['dating', 'online'],              // комнаты, где переписка остаётся всегда
        allowedOrigins: Object.freeze([...new Set(origins)]),
        // Запросы без заголовка Origin (curl, тесты). В production по умолчанию запрещены.
        allowNoOrigin: env.ALLOW_NO_ORIGIN === 'true' || (!isProd && env.ALLOW_NO_ORIGIN !== 'false'),
        // Render стоит за прокси: берём IP, который дописал сам прокси
        trustProxy: env.TRUST_PROXY !== 'false',
        // 127.0.0.1 — слушать только локально (за nginx). По умолчанию как раньше: все интерфейсы.
        listenHost: env.LISTEN_HOST || '0.0.0.0',
        // сколько разных людей должны пожаловаться, чтобы материал скрылся до проверки (0 — отключить)
        reportHideAt: intEnv(env, 'REPORT_HIDE_AT', 3, 0, 50),
        // Почта для кодов восстановления (SMTP по TLS, обычно порт 465). Не задано — письма выключены.
        mail: Object.freeze({
            host: env.SMTP_HOST || '', port: intEnv(env, 'SMTP_PORT', 465, 1, 65535),
            user: env.SMTP_USER || '', pass: env.SMTP_PASS || '',
            from: env.SMTP_FROM || env.SMTP_USER || '', fromName: env.SMTP_FROM_NAME || 'YuGi YuGi',
            mode: env.SMTP_MODE === 'plain' ? 'plain' : 'tls'
        }),
        dataDir: env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(__dirname, '..', 'data'),
        adminToken,
        // Ключ «HTTP Геокодера» Яндекса: только на сервере, в клиент не попадает. Пусто — поиск адреса выключен.
        yandexGeocoderKey: (env.YANDEX_GEOCODER_KEY || '').trim(),
        // Если ключ ограничен по сайту (HTTP Referer), сервер называет этот адрес. По умолчанию — первый разрешённый сайт.
        yandexGeocoderReferer: (env.YANDEX_GEOCODER_REFERER || '').trim(),
        vapid: Object.freeze({ publicKey: env.VAPID_PUBLIC_KEY || '', privateKey: env.VAPID_PRIVATE_KEY || '', subject: env.VAPID_SUBJECT || '' }),

        limits: Object.freeze({
            nameMin: 2,
            nameMax: 24,
            textMax: 1000,
            imageMaxBytes,
            // base64 длиннее исходника на треть + служебный заголовок
            socketBufferBytes: Math.ceil(imageMaxBytes * 4 / 3) + 64 * 1024,
            historyDefault: 100,
            historyMax: 200,
            roomCap: 500,
            maxStoreBytes: intEnv(env, 'MAX_STORE_MB', 150, 10, 2000) * 1024 * 1024,
            maxConnectionsPerIp: 25,
            dupWindowMs: 5000,
            violationLimit: 8,
            requestTtlDays: 14,
            // жильё: 7 дней в ленте, потом «Снято» (хозяин видит 90 дней), «Поднять» раз в 24 часа
            listingTtlDays: 7,
            listingWarnHours: 24,
            listingArchiveDays: 90,
            listingPurgeWarnDays: 7,
    serviceTz: env.SERVICE_TZ || 'Europe/Moscow',
            maxListingsBytes: intEnv(env, 'MAX_LISTINGS_MB', 100, 5, 1000) * 1024 * 1024,
            // фото объявлений и развлечений лежат файлами в data/photos: общий потолок на диске (по умолчанию 5 ГБ)
            maxPhotoBytes: intEnv(env, 'MAX_PHOTOS_MB', 5000, 50, 500000) * 1024 * 1024
        }),

        // Проверка фото и модерация (корень конфига, не limits!)
        moderationAll: String(env.MODERATION_ALL || '').toLowerCase() !== 'off',   // по умолчанию все карточки — на модерацию
        strictCard: String(env.STRICT_CARD || '0') === '1',                      // обязательные поля карточки
        nsfwModel: String(env.NSFW_MODEL || ''),
        deepseekKey: String(env.DEEPSEEK_API_KEY || '').trim(),
        supportEmail: String(env.SUPPORT_EMAIL || 'support@yugiyugi.ru').trim(),
        nsfwTimeoutMs: intEnv(env, 'NSFW_TIMEOUT_MS', 20000, 1000, 60000),

        rates: Object.freeze({
            msgPerSocket: { windowMs: 10_000, max: 10 },
            geocodeIp: { windowMs: 60_000, max: 10 },
            geocodeReverse: { windowMs: 60_000, max: 40 },   // метку на карте двигают — обратный геокодер спрашиваем чаще
            msgPerIp: { windowMs: 60_000, max: 60 },
            imgPerIp: { windowMs: 60_000, max: 6 },
            joinPerSocket: { windowMs: 10_000, max: 20 },
            connectPerIp: { windowMs: 60_000, max: 60 },
            httpPerIp: { windowMs: 60_000, max: 120 },
            support: { windowMs: 60_000, max: 12 },          // чат поддержки: 12 вопросов в минуту
            historyPerIp: { windowMs: 60_000, max: 60 },
            adminPerIp: { windowMs: 60_000, max: 120 },
            adminFail: { windowMs: 900_000, max: 10 },
            reactSocket: { windowMs: 10_000, max: 20 },
            reactIp: { windowMs: 60_000, max: 120 },
            registerIp: { windowMs: 3_600_000, max: 10 },
            loginIp: { windowMs: 60_000, max: 10 },
            loginName: { windowMs: 900_000, max: 10 },
            groupCreate: { windowMs: 3_600_000, max: 10 },
            groupJoin: { windowMs: 60_000, max: 10 },
            groupInvite: { windowMs: 60_000, max: 20 },
            listingSave: { windowMs: 3_600_000, max: 40 },
            requestWrite: { windowMs: 60_000, max: 20 },
            reviewWrite: { windowMs: 3_600_000, max: 20 },
            serviceWrite: { windowMs: 3_600_000, max: 30 },
                    verifyRequest: { windowMs: 3_600_000, max: 5 },
            pushSub: { windowMs: 3_600_000, max: 30 },
            mediaUpload: { windowMs: 3_600_000, max: 30 },
            reportWrite: { windowMs: 3_600_000, max: 30 },
            blockWrite: { windowMs: 3_600_000, max: 60 },
            accountDelete: { windowMs: 3_600_000, max: 5 },
            passwordChange: { windowMs: 3_600_000, max: 10 },
            resetIp: { windowMs: 3_600_000, max: 15 },
            resetName: { windowMs: 900_000, max: 8 },
            emailAdd: { windowMs: 3_600_000, max: 5 },
            mailGlobal: { windowMs: 86_400_000, max: intEnv(env, 'MAIL_DAILY_MAX', 300, 1, 100000) }
        })
    });
}

function isOriginAllowed(origin, cfg) {
    if (!origin) return cfg.allowNoOrigin;
    return cfg.allowedOrigins.includes(normalizeOrigin(origin));
}

module.exports = { ROOMS, HOUSING_CATEGORIES, loadConfig, isOriginAllowed, normalizeOrigin };
