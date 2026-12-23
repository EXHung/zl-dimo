import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSaleMatrix } from '../src/sale-rate-matrix.mjs';
import { detectSegmentRule, mealThresholdDecision, missingSourceTerms } from '../src/dimo-v3-export.mjs';

const sample = {
  periods: [{ name: 'Mùa A', ranges: [['2028-06-01', '2028-06-30']] }],
  groups: { FIT: [1, 4], GIT: [5, null] },
  plans: ['Ăn sáng'],
  rates: [
    { room: 'A', occupancy: 'Double / Twin', group: 'FIT', period: 0, price: 810000 },
    { room: 'B', occupancy: 'Double/Twin', group: 'FIT', period: 0, price: 920000 },
    { room: 'B', occupancy: 'Triple', group: 'FIT', period: 0, price: 1110000 },
    { room: 'B', occupancy: 'Triple', group: 'GIT', period: 0, price: 1010000 },
  ],
};
test('Một gói ăn sáng, hai hạng, ba lựa chọn phòng, các cột giá độc lập', () => {
  const { rooms, table } = buildSaleMatrix(sample);
  assert.deepEqual(table.plans, [{ name: 'Ăn sáng' }]);
  assert.deepEqual(rooms.map(r => [r.name, r.occupancy]), [['A', 'Double/Twin'], ['B', 'Double/Twin'], ['B', 'Triple']]);
  assert.ok(rooms.every(r => !r.adults));
  assert.deepEqual(table.cols.map(c => c.prices), [[810000, 920000, 1110000], [null, null, 1010000]]);
  assert.equal(table.cols[1].group, 1);
  assert.equal(table.cols[1].plan, 0);
  assert.throws(() => buildSaleMatrix({ ...sample, plans: ['Double/Twin', 'Triple'] }), /INVALID_PLAN/u);
  assert.throws(() => buildSaleMatrix({ ...sample, rates: sample.rates.concat(sample.rates[0]) }), /DUPLICATE_CELL/u);
  assert.throws(() => buildSaleMatrix({ ...sample, groups: { FIT: [1, 5], GIT: [5, null] } }), /GROUP_SCOPE/u);
});
test('Gói bữa khác nhau không dùng chung ô giá dù cấu hình giống nhau', () => {
  const two = { ...sample, plans: ['BB', 'HB'] };
  assert.throws(() => buildSaleMatrix(two), /INVALID_RATE/u);
  const { table } = buildSaleMatrix({ ...two, rates: [
    { ...sample.rates[0], plan: 'HB' }, { ...sample.rates[0], plan: 'BB', price: 710000 },
  ] });
  assert.deepEqual(table.cols.map(c => [c.plan, ...c.prices]), [[1, 810000], [0, 710000]]);
});
test('Nhóm, mùa, thứ và tên trùng nghĩa không tạo thêm gói', () => {
  for (const plans of [['FIT'], ['Khách đoàn từ 8 phòng'], ['Mùa cao điểm'], ['T6–T7'], ['BB', 'Ăn sáng']]) {
    assert.throws(() => buildSaleMatrix({ ...sample, plans }), /SALE_INVALID_PLAN/u);
  }
  const rate = { ...sample.rates[0], plan: 'BB' };
  const matrix = buildSaleMatrix({ ...sample, rates: [rate], roomSpecs: [{ name: 'A', occupancy: 'DBL/TWN', adults: 2 }] });
  assert.equal(matrix.rooms[0].adults, 2);
  assert.deepEqual(matrix.table.plans, [{ name: 'Ăn sáng' }]);
  assert.throws(() => buildSaleMatrix({ ...sample, rates: [rate, { ...rate, room: ' A ', plan: 'Ăn sáng' }] }), /DUPLICATE_CELL/u);
});
test('Chặn kỳ chồng đúng đêm, kể cả biên và một trong nhiều khoảng', () => {
  const current = sample.rates[0];
  const later = { ...current, period: 1, price: 990000 };
  const a = sample.periods[0];
  const b = { ranges: [['2028-07-01', '2028-07-08'], ['2028-06-30', '2028-06-30']] };
  const build = (first, second, next = later) => buildSaleMatrix({ ...sample, periods: [first, second], rates: [current, next] });
  assert.throws(() => build(a, b), /OVERLAPPING_PERIODS/u);
  // 30/06/2028 is a Friday. Sharing Saturday in the day sets alone is harmless.
  assert.throws(() => build({ ...a, days: [5] }, { ...b, days: [5, 6] }), /OVERLAPPING_PERIODS/u);
  assert.doesNotThrow(() => build({ ...a, days: [6] }, { ...b, days: [5, 6] }));
  assert.doesNotThrow(() => build({ ...a, days: [5, 6] }, { ...a, days: [0, 1, 2, 3, 4] }));
  assert.doesNotThrow(() => build(a, b, { ...later, group: 'GIT' }));
  assert.doesNotThrow(() => build(a, b, { ...later, occupancy: 'Triple' }));
  assert.doesNotThrow(() => build(a, { ranges: [b.ranges[0]] }));
  for (const period of [{ ranges: [['2028-02-30', '2028-03-01']] }, { ranges: [['2028-02-29', '2028-02-28']] },
    { ranges: [] }, { ...a, days: [7] }, { ...a, days: [] }]) {
    assert.throws(() => build(a, period), /SALE_INVALID_PERIOD/u);
  }
});
test('Điều khoản ưu tiên xác định ngưỡng bữa, giữ nguyên nếu bản dịch còn mâu thuẫn', () => {
  const line = 'Groups of 4 rooms or more, compulsory one-meal arrangement. Từ 07 phòng bắt buộc ăn 01 bữa.';
  const vi = 'Trong trường hợp có khác biệt, bản tiếng Việt sẽ có giá trị hơn.';
  const en = 'The English version shall prevail.';
  assert.deepEqual(mealThresholdDecision(line, vi), { language: 'vi', minimum: 7 });
  assert.deepEqual(mealThresholdDecision(line, en), { language: 'en', minimum: 4 });
  assert.equal(mealThresholdDecision(line, vi + en), null);
  assert.equal(mealThresholdDecision(line, 'Hợp đồng song ngữ.'), null);
  assert.equal(mealThresholdDecision(line.replace('07 phòng', '07 khách'), vi), null);
  assert.equal(mealThresholdDecision(line + ' Từ 3 phòng có quà.', vi), null);
  assert.ok(missingSourceTerms(line + '\n' + vi, '').some(r => /từ 7 phòng theo bản tiếng Việt/u.test(r.name)));
  assert.equal(detectSegmentRule('GIT', line), null);
  assert.equal(detectSegmentRule('GIT', line, 'Khách đoàn từ 9 phòng'), 'Khách đoàn (GIT) từ 9 phòng trở lên');
  assert.equal(detectSegmentRule('GIT', 'Hủy phòng từ 3 phòng', 'GIT từ 9 phòng'), 'Khách đoàn (GIT) từ 9 phòng trở lên');
});
