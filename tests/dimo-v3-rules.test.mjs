import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { openStore } from '../src/database.mjs';
import { detectHolidayRule, exportHotelV3Csv } from '../src/dimo-v3-export.mjs';
import { splitConditionNotes, splitPeriodByLabel } from '../src/dimo-v3-rules.mjs';
import { validateCsvText } from '../src/dimo-v3-validate.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';
import { claimMailFiles, readMailFile, saveRateSheet } from '../src/rate-sheets.mjs';
import { propertyRef } from '../src/properties.mjs';
import { paths } from '../src/runtime.mjs';
import { detectPython, runVendorValidator } from './dimo-v3-python.mjs';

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
