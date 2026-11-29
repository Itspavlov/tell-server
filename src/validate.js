'use strict';
// ============================================
// Строгая проверка всего, что присылает клиент.
// Клиенту не доверяем ничего: ни имени, ни комнате,
// ни аватару, ни типу картинки.
// ============================================

// управляющие, нулевой ширины и «разворачивающие текст» символы
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.'\-]*$/u;
const RESERVED_PARTS = ['admin', 'moderator', 'support', 'system', 'tellteam', 'админ', 'модератор', 'поддержк', 'система'];
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const IMAGE_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const AVATAR_RE = /^[\p{L}\p{N}]$/u;

const MESSAGES = {
    BAD_PAYLOAD: 'Некорректные данные сообщения',
    INVALID_ROOM: 'Такого чата нет',
    INVALID_NAME: 'Имя: от 2 до 24 символов — буквы, цифры, пробел, _ . - \'',
    RESERVED_NAME: 'Это имя зарезервировано, выберите другое',
    TEXT_TOO_LONG: 'Сообщение слишком длинное (максимум 1000 символов)',
    EMPTY_MESSAGE: 'Пустое сообщение',
    IMAGE_INVALID: 'Недопустимое изображение (нужны JPEG, PNG, WebP или GIF)',
    IMAGE_TOO_LARGE: 'Фото слишком большое',
    IMAGE_TYPE_MISMATCH: 'Файл не похож на настоящее изображение',
    NOT_IN_ROOM: 'Соединение восстанавливается. Повторите отправку',
    RATE_LIMITED: 'Слишком часто. Подождите несколько секунд',
    DUPLICATE_TEXT: 'Такое сообщение вы уже отправили',
    STORE_UNAVAILABLE: 'Не удалось сохранить сообщение. Попробуйте ещё раз',
    STORE_FULL: 'Хранилище фото заполнено. Отправьте текст без фото',
    SERVER_ERROR: 'Ошибка сервера. Попробуйте позже',
    BAD_PASSWORD: 'Пароль: от 8 до 72 символов',
    SAME_PASSWORD: 'Новый пароль совпадает с текущим',
    BAD_EMAIL: 'Проверьте адрес почты',
    EMAIL_TAKEN: 'Эта почта уже привязана к другому аккаунту',
    MAIL_DISABLED: 'Отправка писем пока не подключена. Используйте код восстановления',
    MAIL_WAIT: 'Письмо уже отправлено. Подождите минуту и попробуйте снова',
    MAIL_FAILED: 'Не удалось отправить письмо. Попробуйте позже',
    MAIL_LIMIT: 'Сегодня отправлено слишком много писем. Попробуйте завтра',
    BAD_CODE: 'Неверный код',
    CODE_EXPIRED: 'Код устарел. Запросите новый',
    NO_PENDING: 'Сначала запросите код',
    NO_EMAIL: 'Почта не привязана',
    RESET_FAILED: 'Неверное имя или код. Проверьте и попробуйте снова',
    RESET_LOCKED: 'Слишком много неудачных попыток. Подождите 15 минут',
    NAME_TAKEN: 'Это имя уже занято. Войдите в аккаунт или выберите другое имя',
    BAD_CREDENTIALS: 'Неверное имя или пароль',
    AUTH_REQUIRED: 'Нужно войти в аккаунт',
    SELF_DM: 'Это ваше собственное объявление',
    NO_CONVERSATION: 'Диалог не найден',
    BLOCKED_BY_ME: 'Вы заблокировали этого человека. Разблокируйте его, чтобы писать',
    DM_BLOCKED: 'Не удалось отправить сообщение этому пользователю',
    TOO_MANY_BLOCKS: 'В чёрном списке уже максимум людей (200)',
    BAD_REASON: 'Выберите причину жалобы',
    REPORT_DUPLICATE: 'Вы уже отправили жалобу на этот диалог. Мы её рассмотрим',
    REPORT_NOT_FOUND: 'Жалоба не найдена',
    SEARCH_EMPTY: 'Задайте хотя бы один фильтр, чтобы следить за поиском',
    SEARCH_LIMIT: 'Можно следить не больше чем за 10 поисками',
    SEARCH_DUPLICATE: 'Вы уже следите за таким поиском',
    SEARCH_NOT_FOUND: 'Подписка не найдена',
    BAD_RATING: 'Поставьте оценку от 1 до 5',
    REVIEW_TOO_LONG: 'Отзыв слишком длинный (до 600 символов)',
    REPLY_TOO_LONG: 'Ответ слишком длинный (до 400 символов)',
    SELF_REVIEW: 'Нельзя оставить отзыв на своё объявление',
    NEED_CONTACT: 'Отзыв можно оставить после того, как вы написали хозяину в личные сообщения',
    REVIEW_NOT_FOUND: 'Отзыв не найден',
    NOT_AUTHOR: 'Это не ваш отзыв',
    ALREADY_REPLIED: 'Вы уже ответили на этот отзыв',
    BAD_REACTION: 'Такой реакции нет',
    MESSAGE_NOT_FOUND: 'Сообщение не найдено',
    TOO_MANY_ACCOUNTS: 'Регистрация временно недоступна',
    NO_GROUP: 'Группа не найдена',
    BAD_GROUP_NAME: 'Название группы: от 2 до 40 символов',
    GROUP_NOT_OWNER: 'Фото группы меняет только её создатель',
    USER_NOT_FOUND: 'Пользователь с таким именем не зарегистрирован',
    GROUP_FULL: 'В группе уже максимум участников (20)',
    TOO_MANY_GROUPS: 'Слишком много групп (максимум 10)',
    ALREADY_MEMBER: 'Уже в группе',
    BAD_INVITE: 'Приглашение недействительно',
    BAD_LISTING: 'Проверьте поля объявления',
    LISTING_NOT_FOUND: 'Объявление не найдено',
    NOT_OWNER: 'Это не ваше объявление',
    TOO_MANY_LISTINGS: 'Слишком много объявлений (максимум 20)',
    LISTINGS_FULL: 'Хранилище объявлений заполнено',
    DAILY_LIMIT: 'Сегодня вы уже опубликовали максимум объявлений. Новые можно завтра, редактировать старые — без ограничений',
    BAD_REQUEST: 'Проверьте поля запроса: даты, число гостей и бюджет',
    REQUEST_WAIT: 'Подождите перед следующим запросом',
    SERVICE_TITLE: 'Напишите название развлечения',
    SERVICE_PHONE: 'Проверьте номер телефона: например, +7 900 123-45-67',
    SERVICE_TEXT: 'Описание слишком длинное (до 800 знаков)',
    SERVICE_NOT_FOUND: 'Карточка не найдена',
    AFISHA_TITLE: 'Напишите заголовок (до 80 знаков)',
    AFISHA_TEXT: 'Текст слишком длинный (до 2000 знаков)',
    AFISHA_WHEN: 'Проверьте дату и время события',
    AFISHA_LINK: 'Ссылка должна начинаться с https://',
    AFISHA_NOT_FOUND: 'Запись не найдена',
    HERO_TEXT: 'Проверьте тексты шапки: заголовок до 24 знаков, подпись до 160, место до 40',
    AFISHA_FULL: 'В афише уже 100 записей. Удалите ненужные',
    DVIZ_TITLE: 'Напишите, что за движ (название до 80 знаков)',
    DVIZ_TEXT: 'Описание слишком длинное (до 1000 знаков)',
    DVIZ_WHEN: 'Проверьте время: оно не должно быть в прошлом и дальше чем через полгода',
    DVIZ_NOT_FOUND: 'Этот движ уже закончился или удалён',
    DVIZ_OWN: 'Это ваш движ: отклик нужен другим',
    DVIZ_FULL: 'Мест уже нет',
    TOO_MANY_DVIZ: 'Можно держать до 5 активных движей. Удалите ненужные',
    TOO_MANY_SERVICES: 'Можно держать до 10 карточек развлечений',
    BUMP_WAIT: 'Поднимать карточку можно раз в 24 часа',
    LISTING_ARCHIVED: 'Объявление снято с ленты. Опубликуйте его снова',
    RENAME_WAIT: 'Имя можно менять раз в сутки. Попробуйте позже',
    BAD_AVATAR: 'Такой аватарки нет',
    CARDS_ONLY: 'В этом разделе нет переписки. Добавьте карточку «Ищу» или «Предоставляю»',
    REQUEST_DUPLICATE: 'Такой запрос у вас уже опубликован',
    TOO_MANY_REQUESTS: 'Слишком много активных запросов (максимум 5). Закройте ненужные',
    REQUEST_NOT_FOUND: 'Запрос не найден',
    REQUEST_CLOSED: 'Этот запрос уже закрыт',
    OFFER_MISMATCH: 'Это жильё не подходит под запрос: занято на эти даты, дороже бюджета или другой тип',
    OFFER_DUPLICATE: 'Вы уже предлагали это жильё по этому запросу',
    OFFERS_FULL: 'По этому запросу уже много предложений',
    FAVORITES_FULL: 'В избранном уже максимум объявлений (200)',
    BANNED: 'Аккаунт заблокирован модератором',
    BAD_KIND: 'Не удалось понять, на что жалоба',
    BAD_REASON_REPORT: 'Выберите причину жалобы',
    SELF_REPORT: 'Это ваш собственный материал',
    TARGET_NOT_FOUND: 'Материал уже удалён или не найден',
    NO_USER: 'Пользователь не найден',
    ERASE_FAILED: 'Не удалось удалить все данные. Попробуйте ещё раз: аккаунт пока не удалён',
    NOT_VERIFIED: 'Размещать объявления могут только проверенные хозяева. Подайте заявку на проверку в профиле'
};
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
const MSG_ID_RE = /^msg_[A-Za-z0-9_-]{1,60}$/;

function fail(code, extra) {
    return { ok: false, code, message: MESSAGES[code] || MESSAGES.SERVER_ERROR, ...(extra || {}) };
}

function isValidRoom(room, rooms) {
    return typeof room === 'string' && rooms.includes(room);
}

function normalizeName(raw, limits) {
    if (typeof raw !== 'string') return fail('INVALID_NAME');
    const s = raw.normalize('NFC').replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim();
    if (s.length < limits.nameMin || s.length > limits.nameMax) return fail('INVALID_NAME');
    if (!NAME_RE.test(s)) return fail('INVALID_NAME');
    const flat = s.toLowerCase().replace(/[\s_.'\-]+/g, '');
    if (RESERVED_PARTS.some(p => flat.includes(p))) return fail('RESERVED_NAME');
    return { ok: true, value: s };
}

function normalizeText(raw, max) {
    if (typeof raw !== 'string') return fail('BAD_PAYLOAD');
    const s = raw.normalize('NFC')
        .replace(/\r\n?/g, '\n')
        .replace(CONTROL_RE, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (s.length > max) return fail('TEXT_TOO_LONG');
    return { ok: true, value: s };
}

// Определяем настоящий тип по первым байтам, а не по заявленному
function detectMime(buf) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
        buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'png';
    if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpeg';
    if (buf.length >= 6) {
        const g = buf.toString('ascii', 0, 6);
        if (g === 'GIF87a' || g === 'GIF89a') return 'gif';
    }
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    return null;
}

function validateImage(value, maxBytes) {
    if (typeof value !== 'string') return fail('IMAGE_INVALID');
    // дешёвая проверка длины до тяжёлых операций
    if (value.length > Math.ceil(maxBytes * 4 / 3) + 128) return fail('IMAGE_TOO_LARGE');
    const m = IMAGE_RE.exec(value);
    if (!m) return fail('IMAGE_INVALID');
    const declared = m[1];
    const b64 = m[2];
    if (b64.length % 4 !== 0) return fail('IMAGE_INVALID');
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) return fail('IMAGE_INVALID');
    if (buf.length > maxBytes) return fail('IMAGE_TOO_LARGE');
    if (detectMime(buf) !== declared) return fail('IMAGE_TYPE_MISMATCH');
    return { ok: true, value, bytes: buf.length, mime: declared };
}

// Полная проверка send-message. Возвращает очищенный объект.
function validateSend(data, limits, rooms) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('BAD_PAYLOAD');

    if (!isValidRoom(data.room, rooms)) return fail('INVALID_ROOM');

    const name = normalizeName(data.user, limits);
    if (!name.ok) return name;

    let text = '';
    if (data.text !== undefined && data.text !== null) {
        const t = normalizeText(data.text, limits.textMax);
        if (!t.ok) return t;
        text = t.value;
    }

    let image = null;
    let imageBytes = 0;
    if (data.image !== undefined && data.image !== null && data.image !== '') {
        const img = validateImage(data.image, limits.imageMaxBytes);
        if (!img.ok) return img;
        image = img.value;
        imageBytes = img.bytes;
    }

    if (!text && !image) return fail('EMPTY_MESSAGE');

    let clientId = null;
    if (data.clientId !== undefined && data.clientId !== null) {
        if (typeof data.clientId !== 'string' || !CLIENT_ID_RE.test(data.clientId)) return fail('BAD_PAYLOAD');
        clientId = data.clientId;
    }

    let replyTo = null;
    if (typeof data.replyTo === 'string' && MSG_ID_RE.test(data.replyTo)) replyTo = data.replyTo;

    return { ok: true, value: { room: data.room, user: name.value, text, image, imageBytes, clientId, replyTo } };
}

function validatePassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 72 || !pw.trim()) return fail('BAD_PASSWORD');
    return { ok: true, value: pw };
}

// Почта: проверяем только форму, настоящая проверка — письмо с кодом.
// Домен приводим к ASCII (punycode), имя до «@» — только латиница и обычные знаки.
function validateEmail(raw) {
    if (typeof raw !== 'string') return fail('BAD_EMAIL');
    const v = raw.trim().toLowerCase();
    if (v.length < 6 || v.length > 254) return fail('BAD_EMAIL');
    const m = /^([^@\s]{1,64})@([^@\s]{3,190})$/.exec(v);
    if (!m) return fail('BAD_EMAIL');
    const local = m[1];
    if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return fail('BAD_EMAIL');
    const domain = require('url').domainToASCII(m[2].normalize('NFC'));
    if (!domain || domain.length > 253 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z0-9-]{2,24}$/.test(domain)) return fail('BAD_EMAIL');
    return { ok: true, value: local + '@' + domain };
}

// Аватар — только первая буква имени; присланному клиентом аватару не верим
function avatarFor(user) {
    const first = Array.from(String(user || ''))[0] || '?';
    return AVATAR_RE.test(first) ? first.toUpperCase() : '?';
}

module.exports = {
    MESSAGES, fail, isValidRoom, normalizeName, normalizeText,
    validateImage, validateSend, validatePassword, validateEmail, avatarFor, detectMime, IMAGE_RE,
    REACTIONS, CLIENT_ID_RE, MSG_ID_RE
};
