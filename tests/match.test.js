'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matches, mentions, districtHit, seaDistance } = require('../src/match');

const L = (location, title, category = 'guest', priceNum = 4500, extra = {}) => ({ ad: { type: 'rent', category, location, title, description: '', priceNum, busy: [], ...extra } });
const REQ = { section: 'housing', category: 'guest', city: 'Архипо-Осиповка', budget: 5000 };

test('город в запросе находит объявление при любом написании', () => {
    assert.equal(matches(REQ, L('Архипо-Осиповка, ул. Горная, 12', 'Гостевой дом Уют')), true);
    assert.equal(matches(REQ, L('Архипо Осиповка, ул. Горная', 'Гостевой дом')), true);
    assert.equal(matches(REQ, L('ул. Горная, в Архипо-Осиповке', 'Гостевой дом')), true);
    assert.equal(matches(REQ, L('АРХИПО-ОСИПОВКА', 'Дом')), true);
});

test('другой город, другая категория и цена выше бюджета не подходят', () => {
    assert.equal(matches(REQ, L('Анапа, ул. Горная', 'Гостевой дом')), false);
    assert.equal(matches(REQ, L('Архипо-Осиповка, Горная 1', 'Дом', 'apartment')), false);
    assert.equal(matches(REQ, L('Архипо-Осиповка, Горная 1', 'Дом', 'guest', 5500)), false);
    assert.equal(matches(REQ, L('Архипо-Осиповка, Горная 1', 'Дом', 'guest', 5000)), true);
});

test('короткие названия и падежи: Анапа / в Анапе, Сочи', () => {
    assert.equal(mentions('Ул. Рождественская, Анапе', 'Анапа'), true);
    assert.equal(mentions('Сочи, центр', 'Сочи'), true);
    assert.equal(mentions('Адлер', 'Сочи'), false);
    assert.equal(mentions('любой текст', ''), true);
});

test('район-пожелание не отбрасывает объявление, а только поднимает его в списке', () => {
    const req = { ...REQ, category: 'house', district: 'Ближе к морю', guests: 4, budget: 4500, dateFrom: '2026-12-01', dateTo: '2026-12-19' };
    const house = L('Архипо-Осиповка, Кузнечный переулок, 9', 'Дом', 'house', 4000, { form: { guests: '4' } });
    assert.equal(matches(req, house), true);              // район — пожелание, объявление всё равно подходит
    assert.equal(districtHit(req, house), false);
    const near = { ad: { ...house.ad, description: 'Дом ближе к морю, 3 минуты пешком' } };
    assert.equal(districtHit(req, near), true);           // если район упомянут — поднимаем выше
    assert.equal(matches({ ...req, city: 'Анапа' }, house), false);   // город остаётся обязательным
});
test('«до моря»: 100 м / 500 м / 1 км / 2 км считаются по координатам объявления', () => {
    const at = (lat, lng, extra = {}) => ({ ad: { type: 'rent', category: 'house', location: 'Архипо-Осиповка, Кузнечный переулок, 9', title: 'Дом', description: '', priceNum: 4000, busy: [], coords: [lat, lng], form: { guests: '4' }, ...extra } });
    const req = { section: 'housing', category: 'house', city: 'Архипо-Осиповка', guests: 4 };
    const near = at(44.359256, 38.528949);     // ~78 м от моря
    const mid = at(44.361256, 38.528949);      // ~300 м
    const far = at(44.372056, 38.528949);      // ~1,5 км
    assert.ok(Math.abs(seaDistance(near) - 78) <= 3, 'near=' + seaDistance(near));
    assert.ok(Math.abs(seaDistance(mid) - 300) <= 5, 'mid=' + seaDistance(mid));
    assert.ok(Math.abs(seaDistance(far) - 1500) <= 20, 'far=' + seaDistance(far));

    assert.equal(matches({ ...req, sea: 100 }, near), true);
    assert.equal(matches({ ...req, sea: 100 }, mid), false);
    assert.equal(matches({ ...req, sea: 500 }, mid), true);
    assert.equal(matches({ ...req, sea: 500 }, far), false);
    assert.equal(matches({ ...req, sea: 1000 }, far), false);
    assert.equal(matches({ ...req, sea: 2000 }, far), true);
    assert.equal(matches({ ...req, sea: 0 }, far), true);            // «любое» — без ограничения

    const noPoint = at(0, 0, { coords: null });
    assert.equal(matches({ ...req, sea: 500 }, noPoint), false);     // точку проверить нельзя — не показываем
    assert.equal(matches(req, noPoint), true);                       // без фильтра объявление подходит
});
