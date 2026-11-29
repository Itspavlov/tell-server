'use strict';
// ============================================
// Заявки на проверку по фото.
// У каждого аккаунта есть номер из 5 цифр. Человек пишет его на листке и фотографирует листок
// на фоне того, что предлагает: комнаты (жильё), автомобиля (поездки), катера или джипа (развлечения).
// Фото видит только модератор. После решения (подтвердить или отклонить) фото удаляется.
//  • одна заявка на вид проверки; новая заявка заменяет прежнюю;
//  • после отказа остаётся только отметка «отклонено», чтобы человек увидел это в профиле и прислал новое фото.
// Хранилище — файл verify.json.
// ============================================
const path = require('path');
const { JsonFile } = require('./jsonfile');
const { validateImage, fail } = require('./validate');

const KINDS = ['housing', 'trips', 'services'];
const PHOTO_BYTES = 450_000;
const MAX_PENDING = 300;      // столько заявок с фото ждут решения одновременно (защита от раздувания файла)

class VerifyStore {
    constructor({ dataDir, now = Date.now, logger = console, fsImpl }) {
        this.file = new JsonFile({ file: path.join(dataDir, 'verify.json'), fsImpl });
        this.now = now;
        this.logger = logger;
        this.data = { items: {}, rejected: {} };
    }

    async init() {
        const d = await this.file.load({});
        this.data = { items: d.items && typeof d.items === 'object' ? d.items : {}, rejected: d.rejected && typeof d.rejected === 'object' ? d.rejected : {} };
    }

    _count() { let n = 0; for (const u of Object.values(this.data.items)) n += Object.keys(u).length; return n; }

    // Что показать человеку в профиле: по каждому виду «ждёт решения» или «отклонено»
    status(userId) {
        const it = this.data.items[userId] || {}, rj = this.data.rejected[userId] || {};
        const out = {};
        for (const k of KINDS) out[k] = it[k] ? 'pending' : rj[k] ? 'rejected' : '';
        return out;
    }

    async submit(userId, kind, photo) {
        if (!KINDS.includes(kind)) return fail('BAD_PAYLOAD');
        const img = validateImage(photo, PHOTO_BYTES);
        if (!img.ok) return img;
        const prevU = this.data.items[userId], prevR = this.data.rejected[userId];
        if (!(prevU && prevU[kind]) && this._count() >= MAX_PENDING) return fail('STORE_FULL', { message: 'Сейчас слишком много заявок. Попробуйте позже' });
        this.data.items[userId] = { ...(prevU || {}), [kind]: { time: this.now(), photo: img.value } };
        if (prevR && prevR[kind]) {
            const r = { ...prevR }; delete r[kind];
            if (Object.keys(r).length) this.data.rejected[userId] = r; else delete this.data.rejected[userId];
        }
        try { await this.file.save(this.data); }
        catch (e) {
            if (prevU === undefined) delete this.data.items[userId]; else this.data.items[userId] = prevU;
            if (prevR === undefined) delete this.data.rejected[userId]; else this.data.rejected[userId] = prevR;
            this.logger.error?.(`verify: ${e.code || e.message}`);
            return fail('STORE_UNAVAILABLE');
        }
        return { ok: true };
    }

    // Очередь для модератора: без самих фото (они отдаются по одному)
    list() {
        const out = [];
        for (const [userId, u] of Object.entries(this.data.items)) for (const [kind, it] of Object.entries(u)) out.push({ userId, kind, time: it.time });
        return out.sort((a, b) => a.time - b.time);
    }

    // Номер сообщения с фото в Telegram модератора: по нему сообщение удаляется после решения
    async attachMessage(userId, kind, messageId) {
        const it = this.data.items[userId] && this.data.items[userId][kind];
        if (!it || !Number.isInteger(messageId)) return false;
        it.tg = messageId;
        try { await this.file.save(this.data); } catch (e) { delete it.tg; return false; }
        return true;
    }

    photo(userId, kind) {
        const it = this.data.items[userId] && this.data.items[userId][kind];
        return it ? it.photo : '';
    }

    // Решение модератора: фото удаляется в любом случае; при отказе остаётся отметка
    async resolve(userId, kind, approved) {
        const prevU = this.data.items[userId], prevR = this.data.rejected[userId];
        const had = !!(prevU && prevU[kind]);
        const tg = had && prevU[kind].tg ? prevU[kind].tg : 0;
        if (!had && !(approved && prevR && prevR[kind])) return { ok: true, had: false };
        if (had) {
            const u = { ...prevU }; delete u[kind];
            if (Object.keys(u).length) this.data.items[userId] = u; else delete this.data.items[userId];
        }
        const r = { ...(prevR || {}) };
        if (approved) delete r[kind]; else r[kind] = this.now();
        if (Object.keys(r).length) this.data.rejected[userId] = r; else delete this.data.rejected[userId];
        try { await this.file.save(this.data); }
        catch (e) {
            if (prevU === undefined) delete this.data.items[userId]; else this.data.items[userId] = prevU;
            if (prevR === undefined) delete this.data.rejected[userId]; else this.data.rejected[userId] = prevR;
            return { ok: false };
        }
        return { ok: true, had, tg };
    }

    async eraseUser(userId) {
        const prevU = this.data.items[userId], prevR = this.data.rejected[userId];
        if (prevU === undefined && prevR === undefined) return 0;
        delete this.data.items[userId]; delete this.data.rejected[userId];
        try { await this.file.save(this.data); }
        catch (e) {
            if (prevU !== undefined) this.data.items[userId] = prevU;
            if (prevR !== undefined) this.data.rejected[userId] = prevR;
            throw e;
        }
        return prevU ? Object.keys(prevU).length : 0;
    }
}

module.exports = { VerifyStore, KINDS, PHOTO_BYTES };
