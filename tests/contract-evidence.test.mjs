import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holidayChargeNights, holidayNights, priceBeforeSurcharge, readNightList, weekendClause } from '../src/dimo-v3-rules.mjs';
import { missingSourceTerms, unsavedMealTables } from '../src/dimo-v3-export.mjs';
import { feeRooms, saleRestrictions } from '../src/rate-scope.mjs';
import { invalidMealPlanLabel, occupancyLabel } from '../src/rate-occupancy.mjs';

const year = { start: '2027-01-01', end: '2027-12-31' };
const pages = (...texts) => texts.map((text, i) => `=== Trang ${i + 1} ===\n${text}\n`).join('');

test('Đọc danh sách đêm lễ, một phần không đọc được thì giữ cả danh sách', () => {
  assert.deepEqual(readNightList('05-14/02, 16+17/04, 30/04 - 02/05, 24/11/2027', year).map(r => [r.from, r.through]), [
    ['2027-02-05', '2027-02-14'], ['2027-04-16', '2027-04-17'], ['2027-04-30', '2027-05-02'], ['2027-11-24', '2027-11-24']]);
  for (const text of ['Lễ, Tết', '05-14/02, Quốc khánh', '05-14/02, cập nhật sau', '31/02', '14-05/02', '01/06 - 31/08', '']) {
    assert.equal(readNightList(text, year), null, text);
  }
  // Không ghi năm: hai năm cùng nằm trong kỳ thì không tự chọn. Năm ghi rõ nhưng ngoài kỳ cũng không dùng.
  assert.equal(readNightList('02/09', { start: '2026-01-01', end: '2027-12-31' }), null);
  assert.equal(readNightList('02/09/2026', year), null);
  assert.deepEqual(readNightList('31/12/2026 - 02/01/2027', { start: '2026-12-31', end: '2027-12-31' }).map(r => [r.from, r.through]),
    [['2026-12-31', '2027-01-02']]);
});

test('Đêm lễ phải được in ở trang có giá, hoặc trang trước khi bảng chạy tiếp', () => {
  const args = { days: '16-17/04, 02/09', ...year, amount: 2450000 };
  const nights = [{ start: '2027-04-16', end: '2027-04-17' }, { start: '2027-09-02', end: '2027-09-02' }];
  const head = 'Ngày lễ: 16-17/04, 02/09/2027';
  assert.deepEqual(holidayNights({ ...args, page: 1, document: pages(head + '\nPhòng Sen 2.450.000') }), nights);
  assert.deepEqual(holidayNights({ ...args, page: 2, document: pages(head, 'Phòng Sen 2.450.000') }), nights);
  assert.equal(holidayNights({ ...args, page: 1, document: pages('Ngày lễ: 16-17/04/2027\nPhòng Sen 2.450.000') }), null, 'thiếu 02/09');
  assert.equal(holidayNights({ ...args, page: 2, document: pages(head, 'Mùa cao điểm\nPhòng Sen 2.450.000') }), null, 'bảng mới');
  assert.equal(holidayNights({ ...args, page: 3, document: pages(head, 'Điều khoản', 'Phòng Sen 2.450.000') }), null, 'cách một trang');
  assert.equal(holidayNights({ ...args, page: 1, document: pages('Mùa hè 01/04 - 30/09/2027\nPhòng Sen 2.450.000') }), null, 'mùa dài không chứng minh ngày lễ');
});

test('Phụ thu lễ chỉ nhận ngày trong ngoặc và cùng trang với mức tiền', () => {
  const args = { amount: 550000, ...year };
  const document = pages('Phụ thu lễ 16/04/2027, 02/09/2027: 550.000 VND/phòng/đêm');
  assert.deepEqual(holidayChargeNights({ ...args, document, clause: 'Phụ thu ngày lễ (16/04, 02/09): 550.000 VND/phòng/đêm' }),
    [{ start: '2027-04-16', end: '2027-04-16' }, { start: '2027-09-02', end: '2027-09-02' }]);
  for (const clause of ['Phụ thu ngày lễ (16/04), 02/09: 550.000 VND/phòng/đêm', 'Phụ thu trừ các ngày (16/04, 02/09): 550.000 VND/phòng/đêm',
    'Phụ thu ngày lễ (16/04, Tết): 550.000 VND/phòng/đêm', 'Phụ thu ngày lễ: 550.000 VND/phòng/đêm']) {
    assert.equal(holidayChargeNights({ ...args, document, clause }), null, clause);
  }
  assert.equal(holidayChargeNights({ ...args, document: pages('16/04/2027, 02/09/2027', 'Phụ thu 550.000'), clause: 'Phụ thu ngày lễ (16/04, 02/09): 550.000 VND/phòng/đêm' })?.length ?? null, null);
});

test('Nhận câu giá chưa gồm phụ thu, không nhầm câu nói về khoản khác', () => {
  assert.equal(priceBeforeSurcharge('Giá trên chưa bao gồm phụ thu lễ'), true);
  assert.equal(priceBeforeSurcharge('Giá bán chưa phụ thu'), true);
  assert.equal(priceBeforeSurcharge('Giá chưa gồm ăn sáng', 'Phụ thu lễ 500.000', null), false);
});

test('Định nghĩa cuối tuần lấy từ nguồn, hai định nghĩa khác nhau thì không chọn', () => {
  assert.equal(weekendClause('Cuối tuần (T6 - T7) Trong tuần (CN - T5)').days, 'FRI,SAT');
  assert.equal(weekendClause('Cuối tuần: Thứ 6, 7 và CN').days, 'FRI,SAT,SUN');
  assert.equal(weekendClause('Weekend: Fri - Sun').days, 'FRI,SAT,SUN');
  assert.deepEqual(weekendClause(pages('Giá phòng', 'Cuối tuần: Thứ Bảy')), { page: 2, days: 'SAT', text: 'Cuối tuần: Thứ Bảy' });
  assert.equal(weekendClause('Cuối tuần: Thứ 7\nCuối tuần mùa hè: Thứ 6, Thứ 7'), null);
  assert.equal(weekendClause('Ngày cuối tuần: Thứ sáu và\nThứ bảy hằng tuần').days, 'FRI,SAT');
  assert.equal(weekendClause('Cuối tuần: Thứ 6 – Thứ'), null);
  assert.equal(weekendClause('Giá cuối tuần áp dụng từ 7 phòng'), null);
  assert.equal(weekendClause('Phụ thu cuối tuần thứ 7: 200.000'), null);
});

test('Báo bảng HB có giá mà chưa lưu, không báo khi đã lưu hoặc chỉ nhắc tên gói', () => {
  const lines = [{ room: 'Phòng Sen', meal_plan: 'BB', price: 1200000 }, { room: 'Phòng Mai', meal_plan: 'BB', price: 1500000 }];
  const table = pages('Bảng giá BB', 'GIÁ GÓI HALF BOARD\nPhòng Sen 1.600.000 1.700.000\nPhòng Mai 1.900.000 2.000.000');
  assert.deepEqual(unsavedMealTables(table, lines), [{ basis: 'HB', pageRef: 'p2', rows: 2 }]);
  assert.deepEqual(unsavedMealTables(table, [...lines, { room: 'Phòng Sen', meal_plan: 'HB', price: 1600000 }]), []);
  assert.deepEqual(unsavedMealTables(pages('Giá half board: phụ thu 400.000/khách\nPhòng Sen 1.200.000'), lines), []);
});

test('Phụ thu nêu tên hạng phòng chỉ gắn khi mọi tên khớp một hạng đã lưu', () => {
  const rooms = [{ name: 'Sen (Twin)', price: 900000 }, { name: 'Mai', price: 1200000 }, { name: 'Cúc', price: 1500000 }, { name: 'Đào Villa', price: 4000000 }];
  const names = text => feeRooms(text, rooms)?.rooms ?? null;
  assert.deepEqual(names('Giường phụ 500.000/giường/đêm, chỉ từ hạng Mai trở lên.'), ['Mai', 'Cúc', 'Đào Villa']);
  assert.deepEqual(names('Giường phụ (tối đa 01; chỉ áp dụng hạng Sen và Cúc)'), ['Sen (Twin)', 'Cúc']);
  assert.deepEqual(names('Giường phụ (áp dụng cho tất cả hạng phòng trừ Đào Villa)'), ['Sen (Twin)', 'Mai', 'Cúc']);
  for (const text of ['chỉ áp dụng hạng Sen và Lan', 'chỉ từ hạng Lan trở lên', 'chỉ áp dụng cuối tuần', 'giường phụ 500.000/đêm',
    'chỉ từ hạng Mai trở lên. Chỉ áp dụng hạng Cúc']) assert.equal(names(text), null, text);
  // "Trở lên" cần thứ tự giá rõ ràng.
  assert.equal(feeRooms('chỉ từ hạng Mai trở lên', [rooms[1], rooms[0], rooms[2]]), null);
  // Điều kiện còn lại không bị bỏ qua.
  assert.match(feeRooms('Chỉ áp dụng hạng Mai; thứ 7 thu thêm', rooms).rest, /thu 7/u);
});

test('Phí trẻ em trong nguồn mà chưa lưu được nêu lại, phí ăn và phí người lớn cùng dòng thì không', () => {
  const found = (text, saved = '') => missingSourceTerms(text, saved).filter(x => /^Phụ thu trẻ/u.test(x.name)).map(x => [x.name, x.pageRef]);
  const line = 'Phụ thu ăn sáng cho trẻ em dưới 6 tuổi thứ 2: 160.000 VND/trẻ';
  assert.deepEqual(found(pages('Giá', line)), [['Phụ thu trẻ thứ hai 160.000', 'p2']]);
  assert.deepEqual(found(pages('Giá', line), 'Trẻ thứ hai 160.000/trẻ'), []);
  assert.deepEqual(found('Trẻ em từ 6-11 tuổi 210,000'), [['Phụ thu trẻ em 210,000', null]]);
  assert.deepEqual(found('Người lớn 650.000/người. Trẻ em từ 6 - 12 tuổi'), []);
  assert.deepEqual(found('Set menu trẻ em 6-11 tuổi 180.000'), []);
});

test('Tiêu đề nhiều cột giường dính nhau không thành gói ăn hoặc một cấu hình', () => {
  for (const label of ['Double/TwinTriple', 'Double/Twin Triple', 'DBL/TWN/TRP', 'TwinTriple']) {
    assert.equal(occupancyLabel(label), null);
    assert.equal(invalidMealPlanLabel(label), 'nhiều cột giường dính nhau', label);
  }
  for (const label of ['BB', 'Double/Twin', 'Triple', 'Triple + breakfast', 'Double Points', 'Twin Deluxe', 'HB']) assert.equal(invalidMealPlanLabel(label), null, label);
});

test('Ngày bắt đầu đón khách được giữ cho Sale, câu chung chung thì không', () => {
  assert.deepEqual(saleRestrictions('Dự kiến khai trương đón khách từ 20/01/2027. FIT dưới 10 phòng'), ['Dự kiến khai trương đón khách từ 20/01/2027.']);
  assert.deepEqual(saleRestrictions('Xe đưa đón khách từ sân bay. Khai trương năm 2019'), []);
});
