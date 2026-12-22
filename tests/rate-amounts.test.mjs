import assert from 'node:assert/strict';
import test from 'node:test';
import { amountsIn, ambiguousRateAmount, checkRateSheet } from '../src/rate-sheets.mjs';

test('Một token giá chỉ có một cách đọc được chấp nhận', () => {
  for (const [text, amount] of [
    ['1,2 triệu', 1200000], ['1.25tr', 1250000], ['1tr25', 1250000], ['1 tr 025', 1025000],
    ['950,000', 950000], ['1.250k', 1250000], ['1250K', 1250000], ['1,850,000 VND', 1850000],
    ['USD 85', 85], ['1 . 9 2 0 . 0 0 0', 1920000], ['5 5 0,000', 550000],
  ]) {
    assert.deepEqual([...amountsIn(text)], [amount], text);
    assert.equal(ambiguousRateAmount(text, amount), false, text);
  }
  assert.deepEqual([...amountsIn('1tr25, 950,000, 750,000')], [1250000, 950000, 750000]);
  assert.deepEqual([...amountsIn('Giường 1.6m x 2m, diện tích 35m2, VAT 10%, 30/04/2027')], []);
  assert.deepEqual([...amountsIn('Giường 1.6m x 2m | 1,6 triệu')], [1600000]);
});

test('Chỉ giữ lại lỗi định dạng đúng khoản đang kiểm tra, không lan sang cột khác', () => {
  const line = 'Deluxe | 1700.000 | 1.350.000 | 950,000 | 1,2 triệu';
  assert.deepEqual([...amountsIn(line)], [1350000, 950000, 1200000]);
  for (const wrong of [1700000, 950, 12000000]) assert.equal(ambiguousRateAmount(line, wrong), true);
  for (const valid of [1350000, 950000, 1200000]) assert.equal(ambiguousRateAmount(line, valid), false);
  assert.equal(ambiguousRateAmount('1tr25', 25), true);
  assert.equal(ambiguousRateAmount('1.6m x 2m', 1600000), true);
  assert.equal(ambiguousRateAmount('1.6m x 2m | 1.600.000', 1600000), false);
  assert.equal(ambiguousRateAmount(line + ' | 1.700.000 | 12 triệu', 1700000), false);
  assert.equal(ambiguousRateAmount(line + ' | 1.700.000 | 12 triệu', 12000000), false);
  for (const text of [null, '', 'Deluxe | số mờ', 'Deluxe | 1.7OO.OOO', 'Deluxe | 1.790.000']) {
    assert.equal(ambiguousRateAmount(text, 1700000), false);
  }
});

test('Kiểm chứng đầu vào phân biệt sai dấu, thiếu bằng chứng và giá hợp lệ trên cùng dòng', () => {
  const excerpt = 'Deluxe | 1700.000 | 1.350.000';
  const body = 'Khách sạn Mẫu. VND/phòng/đêm từ 01/01/2027. ' + excerpt;
  const db = { prepare: sql => ({ get: () => sql.includes('FROM messages')
    ? { id: 1, body, group_id: 'test' } : { metadata: '{}' } }) };
  const { lines } = checkRateSheet(db, {
    groupId: 'test', source: { messageId: 1 }, property: { name: 'Khách sạn Mẫu' },
    currency: 'VND', rate_type: 'TA', stay_start: '2027-01-01', sheet_excerpts: ['VND/phòng/đêm từ 01/01/2027'],
    lines: [1700000, 1350000, 1890000].map((price, i) => ({ room: 'Deluxe', guests: i + 1, price, unit: 'phòng/đêm', excerpt })),
  });
  assert.deepEqual(lines.map(line => line.issues), [['price_format_ambiguous'], [], ['price_not_in_excerpt']]);
});
