import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { openStore } from '../src/database.mjs';
import { chargeParts, detectHolidayRule, detectMarketScope, detectSegmentRule, exportHotelV3Csv, fitScope, groupMealTerms, groupQuoteMinimum, mealRequired, missingSourceTerms, roomThresholdIssue, statedMinimumStay } from '../src/dimo-v3-export.mjs';
import { detectStayOffer, normalizeRateConditions, splitConditionNotes, splitPeriodByLabel } from '../src/dimo-v3-rules.mjs';
import { validateCsvText } from '../src/dimo-v3-validate.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';
import { claimMailFiles, readMailFile, saveRateSheet } from '../src/rate-sheets.mjs';
import { propertyRef } from '../src/properties.mjs';
import { paths } from '../src/runtime.mjs';
import { detectPython, runVendorValidator } from './dimo-v3-python.mjs';

test('Phân biệt ngưỡng giá, ngưỡng hủy và hai bản dịch của điều kiện ăn đoàn', () => {
  const gap = 'FIT (< 9 phòng) GIT (> 9 phòng)';
  assert.equal(detectSegmentRule('GIT', gap), 'Khách đoàn (GIT) trên 9 phòng');
  assert.equal(detectSegmentRule('GIT', 'GIT >= 9 phòng'), 'Khách đoàn (GIT) từ 9 phòng trở lên');
  assert.deepEqual(roomThresholdIssue(gap), { kind: 'ROOM_GAP', rooms: [9] });
  assert.equal(roomThresholdIssue('Phạt hủy | ' + gap).kind, 'CANCEL_GAP');
  assert.equal(roomThresholdIssue('FIT < 9 phòng, GIT >= 9 phòng'), null);
  const rule = 'For groups of 9 rooms or more, a compulsory one-meal arrangement. Đoàn từ 06 phòng bắt buộc ăn 01 bữa.';
  assert.deepEqual(roomThresholdIssue(rule), { kind: 'MEAL_THRESHOLD', rooms: [6, 9] });
  assert.equal(roomThresholdIssue(rule.replace('06', '09')), null);
  assert.equal(roomThresholdIssue(rule.replace('06 phòng', '06 khách')), null);
  assert.ok(missingSourceTerms('=== Trang 4 ===\n' + rule, rule).some(r => r.pageRef === 'p4' && /6 và 9/u.test(r.name)));
  assert.equal(mealRequired('All cancellations of meals are charged at 100% of total dinner required'), false);
  assert.equal(mealRequired('Giường phụ bắt buộc, gồm ăn sáng'), false);
  assert.equal(mealRequired('Gala không bắt buộc'), false);
});

test('Tách chứng cứ theo từng trường, giữ nguyên khoản, mốc và nghĩa vụ của khách', () => {
  const input = {
    inclusions: 'Trang 2, bảng 1, ô C4: Ăn sáng; Ăn sáng; Hồ bơi\nOCR: 91%',
    cancellation: 'Trên 7 ngày miễn phí\nDưới 7 ngày phạt 50% tiền phòng',
    payment: 'Khách cần xác nhận trước 18h; Đặt cọc 30%',
    surcharge: 'OCR: 98%\nPhụ thu lễ 300.000 VND (tệp không ghi ngày cụ thể)\nGala 500.000 VND/khách/bữa',
    children: 'Trẻ dưới 6 tuổi miễn phí; Trẻ từ 6 đến dưới 12 tuổi 150.000 VND/trẻ/đêm',
    other: 'Cột hợp đồng; Chưa nhập: Early bird; Không áp dụng ngày lễ',
  };
  const { conditions: c, held, notEntered } = normalizeRateConditions(input);
  assert.equal(c.inclusions, 'Ăn sáng; Hồ bơi.');
  assert.equal(c.payment, input.payment);
  assert.equal(c.cancellation, input.cancellation);
  assert.equal(c.children, input.children);
  assert.equal(c.other, 'Không áp dụng ngày lễ.');
  assert.equal(c.surcharge, 'Gala 500.000 VND/khách/bữa.');
  assert.deepEqual(held, [{ field: 'surcharge', text: 'Phụ thu lễ 300.000 VND (tệp không ghi ngày cụ thể)' }]);
  assert.deepEqual(notEntered, ['Early bird']);
  assert.match(input.inclusions, /OCR/u);
  const offer = detectStayOffer({ conditions: 'Đặt từ 2 đêm. Phụ thu thêm ngày lễ. Không đổi ngày.' });
  assert.equal(offer.name, 'Đặt từ 2 đêm');
  assert.match(offer.packageConditions, /Không đổi ngày/u);
});

test('Số đêm tối thiểu chỉ áp toàn bảng nếu không kèm điều kiện', () => {
  assert.equal(statedMinimumStay('Giá phòng NET; lưu trú tối thiểu 03 đêm; hạn đặt trước ngày 15/01.'),3);
  assert.equal(statedMinimumStay('Lưu trú tối thiểu 2 đêm dịp lễ'),null);
  assert.equal(statedMinimumStay('Cuối tuần lưu trú tối thiểu 3 đêm'),null);
  assert.equal(statedMinimumStay('Lưu trú tối thiểu 2 đêm; lễ tối thiểu 3 đêm'),null);
  assert.equal(groupMealTerms('Đoàn từ 10 phòng bắt buộc đặt ăn tối hàng ngày theo set menu').minimum,10);
});

test('Cảnh báo điều kiện chỉ có trong bản gốc, không chép nguyên trang hay suy trang 1', () => {
  const source = 'Nhận phòng sớm\n=== Trang 5 ===\nTrả phòng trễ 40%. Bữa ăn bắt buộc. Nội dung riêng.';
  assert.deepEqual(missingSourceTerms(source,'Bữa ăn bắt buộc.'), [
    {name:'Nhận phòng sớm',pageRef:null}, {name:'Trả phòng muộn',pageRef:'p5'},
  ]);
  assert.deepEqual(missingSourceTerms('Gala không bắt buộc.',''),[]);
});

test('Kỳ tháng đủ hai đầu, mùa bù, nhiều khoảng trong năm và tên lễ ngắn', () => {
  const split = (label, extra) => splitPeriodByLabel({ label, start:'2028-01-01', end:'2028-12-31', ...extra });
  for (const label of ['Tháng 2 đến Tháng 4', 'Tháng 2-4/2028', 'Tháng 2 tới 4']) {
    assert.deepEqual(split(label).segments, [{start:'2028-02-01', end:'2028-04-30'}]);
  }
  assert.deepEqual(split('Thấp điểm (ngoài 01/03–30/09/2028)').segments, [
    {start:'2028-01-01', end:'2028-02-29'}, {start:'2028-10-01', end:'2028-12-31'}]);
  assert.deepEqual(split('Cao điểm 01/11 - 31/12 & 01/01 - 28/02').segments, [
    {start:'2028-01-01', end:'2028-02-28'}, {start:'2028-11-01', end:'2028-12-31'}]);
  assert.equal(split('Lễ 30/4 - 01/5/2028', {holiday:true,start:'2028-04-29',end:'2028-05-04'}).kind, 'none');
});

test('Không đánh đồng giá riêng, phụ thu cho khách quốc tế và điều khoản loại trừ', () => {
  assert.equal(detectMarketScope('Chỉ áp dụng riêng cho thị trường khách Ấn Độ (inbound)').market_scope, 'FOREIGN_MARKET');
  assert.equal(detectMarketScope('Nội địa. Khách Ấn Độ phụ thu thêm 20%').market_scope, 'DOMESTIC_VN');
  assert.equal(detectMarketScope('Không áp dụng khách Ấn Độ').market_scope, 'UNSPECIFIED');
});

test('Chỉ thu hẹp FIT khi có ngưỡng báo giá đoàn, không suy từ quy định hủy', () => {
  const n = groupQuoteMinimum('Giá đoàn từ 09 phòng trở lên căn cứ báo giá hoặc phụ lục');
  assert.equal(n,9);
  assert.equal(groupQuoteMinimum('Hủy đoàn từ 09 phòng phạt một đêm'),null);
  assert.equal(fitScope('Giá khách lẻ FIT (1–9 phòng).',n),'Giá khách lẻ FIT (dưới 9 phòng).');
  assert.equal(fitScope('FIT 1–5 phòng',n),'FIT 1–5 phòng');
  const rule=groupMealTerms('Giá khách đoàn được tính tối thiểu là 9 phòng. Bắt buộc đặt bữa tối hàng ngày theo 1 set menu cho cả đoàn và thanh toán 100% cùng đặt phòng. Khách lẻ ít hơn 9 phòng');
  assert.equal(rule.fitBelow,true);
  assert.match(rule.note,/100%/u);
});

test('Tách các bữa bắt buộc, tùy chọn, mức trẻ em và phần trăm trả muộn theo ngữ cảnh', () => {
  const parts=chargeParts('Gala 10/01 980.000 (tùy chọn), Gala 20/01 1.480.000 (bắt buộc). Full-Board 545.000 / trẻ 6–<12t 290.000. Trả phòng muộn 40%, sau 19 giờ 100%.','LATE_CHECKOUT');
  assert.deepEqual(parts.map(p=>p.money.amount??p.money.percent),['980000','1480000','545000','290000','40','100']);
  assert.ok(parts.slice(0,4).every(p=>p.type==='MEAL_SUPPLEMENT'));
  assert.ok(parts.slice(4).every(p=>p.type==='LATE_CHECKOUT'));
  assert.doesNotMatch(parts[0].excerpt,/bắt buộc/u);
  assert.match(parts[1].excerpt,/bắt buộc/u);
  assert.equal(chargeParts('Trẻ gói Halfboard 330.000/trẻ/đêm','CHILD_CHARGE')[0].type,'CHILD_CHARGE');
  const beds=chargeParts('Người thứ 3 có hai lựa chọn 310.000/khách/đêm (không giường phụ) hoặc 430.000/khách/đêm (có giường phụ)','EXTRA_BED');
  assert.deepEqual(beds.map(p=>p.type),['EXTRA_PERSON','EXTRA_BED']);
  const gala=chargeParts('Gala bắt buộc người lớn 980.000 / trẻ 6–<12t 490.000','MEAL_SUPPLEMENT');
  assert.doesNotMatch(gala[0].ageText,/6–<12/u);
  assert.match(gala[1].ageText,/6–<12/u);
  const night=chargeParts('Cuối tuần 110.000/phòng/đêm và bữa ăn bắt buộc 240.000/khách/bữa','HOLIDAY_ADDITIVE');
  assert.doesNotMatch(night[1].amountContext,/phòng/u);
});

// Stored (uncompressed) zip with a minimal Word document: one paragraph per line, then a table.
function wordFile(paragraphs, rows) {
  const xml = s => s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;');
  const para = t => `<w:p><w:r><w:t>${xml(t)}</w:t></w:r></w:p>`;
  const cell = t => `<w:tc><w:p><w:r><w:t>${xml(t)}</w:t></w:r></w:p></w:tc>`;
  const body = paragraphs.map(para).join('') + '<w:tbl>' + rows.map(r => '<w:tr>' + r.map(cell).join('') + '</w:tr>').join('') + '</w:tbl>';
  const entries = { '[Content_Types].xml': '<Types/>', 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>` };
  const files = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    files.push(local, nameBuf, data);
    central.push(head, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, dir, end]);
}

test('conditions keep what a sale tells the guest; notes on reading the file move out and unentered offers are named', () => {
  const diamond = splitConditionNotes('Cột CONTRACT RATE; các cột Last minute/Early bird/Minimum stay/Stay 3 pay 2 là giá sau giảm % (ghi ở chính sách, chưa nhập từng cột).');
  assert.equal(diamond.conditions, null);
  assert.equal(diamond.notes.length, 2);
  assert.deepEqual(diamond.notEntered, ['Early bird', 'Last minute', 'Minimum stay', 'Stay 3 pay 2']);

  const mixed = splitConditionNotes("Giá gồm 8% VAT và 5% phí phục vụ; cột 'Có ăn sáng buffet' và 'Không ăn sáng'.");
  assert.equal(mixed.conditions, 'Giá gồm 8% VAT và 5% phí phục vụ.');
  assert.deepEqual(mixed.notEntered, []);

  const rack = splitConditionNotes('Giá niêm yết (rack) không nhập. Đơn vị bảng 1000 VND. Loại ngày theo tiêu đề cột. Giá đã gồm ăn sáng.');
  assert.equal(rack.conditions, 'Giá đã gồm ăn sáng.');
  assert.equal(rack.notes.length, 3);
  assert.deepEqual(rack.notEntered, [], 'the rack rate is not a price to sell');

  const asked = splitConditionNotes('Phụ thu lễ: 150.000 VND/khách/đêm. Lưu ý: bảng ghi chung Rate basis per room per night; cần xác nhận với resort nếu tính theo futon/khách.');
  assert.equal(asked.conditions, 'Phụ thu lễ: 150.000 VND/khách/đêm.');
  assert.deepEqual(asked.toCheck, ['cần xác nhận với resort nếu tính theo futon/khách']);

  const sala = splitConditionNotes('Giá khuyến mãi lữ hành, không hoàn hủy; đặt cọc 50% trong 5 ngày; cột đặt sớm (EB) không nhập riêng.');
  assert.equal(sala.conditions, 'Giá khuyến mãi lữ hành, không hoàn hủy; đặt cọc 50% trong 5 ngày.');
  assert.deepEqual(sala.notEntered, ['Early bird']);

  const plain = 'Áp dụng cho đặt phòng từ 2 đêm trở lên (Offer đặt từ 2 đêm). Hủy trước 7 ngày miễn phí.';
  assert.equal(splitConditionNotes(plain).conditions, plain, 'text without notes is left as it is');
});

test('detectHolidayRule recognizes Vietnamese holiday exclusion phrases without false positives', () => {
  assert.equal(detectHolidayRule('all', '02.09.2026 – 31.12.2026 (không áp dụng giai đoạn Lễ)'), 'EXCLUDES_HOLIDAYS');
  assert.equal(detectHolidayRule('all', 'Mùa thường: giai đoạn còn lại trong năm 2026 ngoại trừ Mùa Lễ, Tết'), 'EXCLUDES_HOLIDAYS');
  assert.equal(detectHolidayRule('all', 'Thấp điểm: trừ giai đoạn cao điểm và các ngày lễ tết'), 'EXCLUDES_HOLIDAYS');
  assert.equal(detectHolidayRule('all', 'Không áp dụng phụ thu ngày lễ cho khách đặt sớm'), 'NOT_STATED');
  assert.equal(detectHolidayRule('all', 'Thời gian lưu trú ngày lễ 30/4 - 02/5'), 'NOT_STATED');
  assert.equal(detectHolidayRule('holiday', 'Lễ Quốc Khánh'), 'HOLIDAYS_ONLY');
});

test('a period that leaves days out is split so that no row contains them; unreadable days are left for a person', () => {
  const split = (label, start, end) => splitPeriodByLabel({ label, start, end });
  assert.deepEqual(split('01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', '2026-11-01', '2026-12-31').segments,
    [{ start: '2026-11-01', end: '2026-12-23' }, { start: '2026-12-25', end: '2026-12-30' }]);
  assert.deepEqual(split('FLASH SALES 21/4-24/5 (trừ 25+26/4, 30/4-2/5)', '2026-04-21', '2026-05-24').segments, [
    { start: '2026-04-21', end: '2026-04-24' }, { start: '2026-04-27', end: '2026-04-29' }, { start: '2026-05-03', end: '2026-05-24' },
  ]);
  assert.deepEqual(split('Giai đoạn ở: Từ nay - 29/04/2026 (Không áp dụng 20/12–05/01/2026 & 14/02–21/02/2026)', null, '2026-04-29').segments, [
    { start: null, end: '2025-12-19' }, { start: '2026-01-06', end: '2026-02-13' }, { start: '2026-02-22', end: '2026-04-29' },
  ], 'a range across the new year takes the year before for its start; the open start stays open');
  assert.deepEqual(split('Mùa thấp điểm (Tháng 3,4,5,9,10,11)', '2027-01-01', '2027-12-31').segments,
    [{ start: '2027-03-01', end: '2027-05-31' }, { start: '2027-09-01', end: '2027-11-30' }]);
  assert.deepEqual(split('Low Season (01/01-28/02 & 01-31/12/2027)', '2027-01-01', '2027-12-31').segments,
    [{ start: '2027-01-01', end: '2027-02-28' }, { start: '2027-12-01', end: '2027-12-31' }]);

  const diff = split('29 May – 31 Aug 2026 (trừ ngày DIFF)', '2026-05-29', '2026-08-31');
  assert.equal(diff.kind, 'unresolved');
  assert.match(diff.reason, /trừ ngày DIFF/u);
  for (const label of [
    'PROMOTION (trừ ngày lễ)',
    'High Season (01/03-30/11/2027)',
    'Cuối tuần (T6, T7)',
    'Cả năm (trừ thứ 7)',
    'Mùa cao điểm - Giá 1 đêm',
    'Thời gian lưu trú: 16/05/2026 – 29/08/2026',
  ]) {
    assert.equal(split(label, label.startsWith('Thời gian') ? '2026-05-16' : '2027-03-01', label.startsWith('Thời gian') ? '2026-08-29' : '2027-11-30').kind, 'none', label);
  }
  assert.deepEqual(split('Thời gian lưu trú: 21/4-24/5 (trừ 25+26/4)', '2026-04-21', '2026-05-24').segments, [
    { start: '2026-04-21', end: '2026-04-24' }, { start: '2026-04-27', end: '2026-05-24' },
  ]);
  assert.equal(split('CAO ĐIỂM THÁNG 1.2.3.6.7.8', '2026-01-01', '2026-03-31').kind, 'none');
  assert.deepEqual(split('CAO ĐIỂM THÁNG 1.2.3.6.7.8', '2026-01-01', '2026-12-31').segments, [
    { start: '2026-01-01', end: '2026-03-31' }, { start: '2026-06-01', end: '2026-08-31' },
  ]);
});

test('v3 export: column notes stay out of conditions, a period with excluded days becomes rows of one group_code, "trừ ngày lễ" gives EXCLUDES_HOLIDAYS', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-v3-rules-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const kept = 'Giá gồm 8% VAT và 5% phí phục vụ.';
  const note = 'Cột CONTRACT RATE; các cột Early bird/Stay 3 pay 2 là giá sau giảm % (chưa nhập từng cột).';
  const bytes = wordFile([
    'BẢNG GIÁ HỢP ĐỒNG - KHÁCH SẠN ĐỒI CÁT (NỘI ĐỊA)',
    'Đơn vị tính: VNĐ, giá phòng/đêm.',
    'Giá gồm 8% VAT và 5% phí phục vụ.',
    'Kỳ 01/11/2026 – 31/12/2026 excl. 24 & 31 Dec',
    'Giáng sinh 24/12/2026',
    'PROMOTION 01/01/2027 – 31/03/2027 (trừ ngày lễ)',
  ], [
    ['Hạng phòng', 'Kỳ', 'CONTRACT RATE', 'Early bird', 'Stay 3 pay 2'],
    ['Deluxe', '01/11/2026 – 31/12/2026', '1.400.000', '-10%', '-15%'],
    ['Deluxe', 'Giáng sinh 24/12/2026', '2.100.000', '', ''],
    ['Deluxe', 'PROMOTION', '1.100.000', '', ''],
  ]);
  const filePath = join(root, 'doi-cat.docx');
  writeFileSync(filePath, bytes);
  importSupplierMail(db, dirs, {
    mailbox: 'ops@example.test', messageId: 'm-rules', sender: 'sales@hotel.example.test', subject: 'Hợp đồng 2026-2027',
    receivedAt: '2026-12-01T03:00:00.000Z', body: 'Khách sạn Đồi Cát',
    files: [{ key: 'file', name: 'HopDong-DoiCat.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', path: filePath, bytes: bytes.length }],
    records: [],
  });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const line = (price, season, start, end, extra = {}) => ({
    room: 'Deluxe', guests: 2, meal_plan: 'BB', price, unit: 'phòng/đêm', season, stay_start: start, stay_end: end,
    excerpt: `Deluxe | ${extra.cell ?? season} | ${price.toLocaleString('de-DE')}`, ...extra.line,
  });
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Đồi Cát', province_city: 'Phan Thiết' },
    rate_type: 'CONTRACT', title: 'Hợp đồng 2026-2027', currency: 'VND',
    sheet_excerpts: ['Đơn vị tính: VNĐ, giá phòng/đêm.', kept],
    conditions: { taxes_fees: 'Giá gồm 8% VAT và 5% phí phục vụ' },
    lines: [
      line(1400000, '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', '2026-11-01', '2026-12-31',
        { cell: '01/11/2026 – 31/12/2026', line: { conditions: { other: `${kept.slice(0, -1)}; ${note}` } } }),
      line(2100000, 'Giáng sinh 24/12/2026', '2026-12-24', '2026-12-24', { line: { day_type: 'holiday' } }),
      line(1100000, 'PROMOTION (trừ ngày lễ)', '2027-01-01', '2027-03-31', { cell: 'PROMOTION' }),
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  db.prepare(`INSERT OR REPLACE INTO dimo_item_results(ref, kind, external_id, result, dimo_id, updated_at)
    VALUES (?, 'hotel', NULL, 'LINKED', 'h_doi_cat', '2026-12-02T00:00:00.000Z')`).run(propertyRef(prop.property_key));

  const result = exportHotelV3Csv(db, saved.property_id);
  assert.equal(result.ok, true, JSON.stringify(result.validation?.issues ?? result.preErrors));
  const records = validateCsvText(result.csv).records;
  const rates = records.filter(r => r.record_type === 'ROOM_RATE');
  const periods = records.filter(r => r.record_type === 'PERIOD');
  const reviews = records.filter(r => r.record_type === 'REVIEW_ITEM');

  // 1. Notes about columns are not in conditions; the offers not entered are a review item.
  const season = rates.find(r => r.payload.amount === '1400000');
  assert.equal(season.payload.conditions, kept);
  for (const rate of rates) assert.doesNotMatch(rate.payload.conditions ?? '', /cột|nhập|CONTRACT RATE/iu);
  assert.match(season.payload.source_excerpt, /Ghi chú khi đọc tệp.*Cột CONTRACT RATE/u, 'the note is kept for checking, apart from conditions');
  const missing = reviews.find(r => /chưa nhập/u.test(r.payload.subject));
  assert.ok(missing, 'a review item names the offers that were not entered');
  assert.match(missing.payload.subject, /Early bird, Stay 3 pay 2/u);
  assert.ok(missing.payload.related_records.includes(season.record_id));

  // 2. The period with 24 & 31 Dec left out is two rows of one group_code; no row contains those nights.
  const group = periods.filter(p => p.payload.group_code === season.payload.period_group);
  assert.deepEqual(group.map(p => [p.payload.start_date, p.payload.end_date, p.payload.label]), [
    ['2026-11-01', '2026-12-23', '01/11/2026 – 23/12/2026'],
    ['2026-12-25', '2026-12-30', '25/12/2026 – 30/12/2026'],
  ]);
  for (const p of group) {
    assert.equal(p.payload.raw_text, '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', 'raw_text keeps the source wording');
    assert.equal(p.payload.date_status, 'EXACT');
  }
  const nightsOf = night => rates.filter(r => periods.some(p => p.payload.group_code === r.payload.period_group
    && p.payload.start_date <= night && night <= p.payload.end_date));
  assert.deepEqual(nightsOf('2026-12-24').map(r => r.payload.amount), ['2100000'], 'one price for the night of 24/12');
  assert.deepEqual(nightsOf('2026-12-31').map(r => r.payload.amount), [], 'the 31/12 night is not sold at the season price');
  assert.deepEqual(nightsOf('2026-12-10').map(r => r.payload.amount), ['1400000']);

  // 3. "trừ ngày lễ" in the period name gives EXCLUDES_HOLIDAYS and no invented holiday dates.
  const promo = rates.find(r => r.payload.amount === '1100000');
  assert.equal(promo.payload.holiday_rule, 'EXCLUDES_HOLIDAYS');
  assert.equal(season.payload.holiday_rule, 'NOT_STATED');
  assert.equal(periods.filter(p => p.payload.group_code === promo.payload.period_group).length, 1);

  const python = detectPython();
  if (python) {
    const [py] = runVendorValidator(python, [{ name: 'rules', csv: result.csv }]);
    assert.deepEqual(py.issues ?? [], [], JSON.stringify(py));
  }

  // Regression: "cột đặt sớm (EB) không nhập riêng" emits Early bird, whereas standalone EB (extra bed) does not.
  const ebMatch = splitConditionNotes('cột đặt sớm (EB) không nhập riêng');
  assert.deepEqual(ebMatch.notEntered, ['Early bird']);
  const extraBedEb = splitConditionNotes('cột EB (extra bed) không nhập');
  assert.deepEqual(extraBedEb.notEntered, []);
});
