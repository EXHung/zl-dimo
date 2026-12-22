import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { openStore, setSetting } from '../src/database.mjs';
import { buildPushChunks, bumpRateSheetVersions, collectPushData, decideDimoPending, pushPayloadSchema, pushToDimo, readCachedPending } from '../src/dimo-sync.mjs';
import { dimoPendingPageMarkup, dimoPushResultMarkup, hotelRatesMarkup } from '../frontend/dimo-ui.mjs';
import { pendingCount } from '../src/manual-scans.mjs';
import { mapsForSync, placeUrlIssue, savePropertyLocation, confirmPropertyLocation } from '../src/property-maps.mjs';
import { amountsIn, claimMailFiles, completeMailFile, listRateSheets, mailAiAllowed, mailPendingCount, ratePageLookup,
  getRateSheet, rateSheetMessage, readMailFile, saveRateSheet, setMailAi, verifyRateSheet } from '../src/rate-sheets.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';
import { paths, sha256 } from '../src/runtime.mjs';
import { exportHotelV3Csv } from '../src/dimo-v3-export.mjs';
import { normalizeDaysOfWeek } from '../src/dimo-v3-rules.mjs';
import { invalidMealPlanLabel, normalizeRateOccupancy, occupancyLabel, v3Occupancy } from '../src/rate-occupancy.mjs';
import { chargeScopeIssues, disputedRoomUnit, rateHolidayExclusion } from '../src/rate-scope.mjs';
import { validateCsvText } from '../src/dimo-v3-validate.mjs';
import { rateLineKind } from '../frontend/rate-line-kind.mjs';
import { detectPython, runVendorValidator } from './dimo-v3-python.mjs';
import { withOffer } from './offer-hotel.mjs';
import { mentionsDate } from '../src/extraction.mjs';

// A Word file is a zip of XML; stored (uncompressed) entries are enough for the reader and the import checks.
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text, 'utf8');
    const file = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
    locals.push(local, file, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(file.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, file);
    offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const cell = text => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const para = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
function wordFile(paragraphs, rows) {
  const body = paragraphs.map(para).join('') + '<w:tbl>' + rows.map(row => '<w:tr>' + row.map(cell).join('') + '</w:tr>').join('') + '</w:tbl>';
  return zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>` });
}

function store(t, mode = 'mock') {
  const root = mkdtempSync(join(tmpdir(), 'dimo-rates-'));
  const dirs = paths(mode, root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { root, dirs, db };
}

function mail(db, dirs, root, { key, name, bytes, mime, body, subject = 'Bảng giá 2027' }) {
  const path = join(root, key + '-' + name);
  writeFileSync(path, bytes);
  return importSupplierMail(db, dirs, { mailbox: 'ops@example.test', messageId: key, sender: 'sales@hotel.example.test', subject,
    receivedAt: '2026-11-30T03:00:00.000Z', body, files: [{ key: 'file', name, mime, path, bytes: bytes.length }], records: [] });
}

const clearSheet = wordFile([
  'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG XANH ĐÀ NẴNG',
  'Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.',
], [
  ['Hạng phòng', 'Số khách', 'Giá'],
  ['Deluxe Double', '2', '1.850.000'],
  ['Family Suite', '4', '3.200.000'],
]);
const sheetInput = mailFileId => ({
  source: { mailFileId }, property: { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' }, rate_type: 'TA', currency: 'VND',
  stay_start: '2027-01-01', stay_end: '2027-04-30',
  sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.'],
  conditions: { inclusions: 'Đã gồm ăn sáng', taxes_fees: 'Đã gồm VAT' },
  lines: [
    { room: 'Deluxe Double', guests: 2, price: 1850000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 2 | 1.850.000' },
    { room: 'Family Suite', guests: 4, price: 3200000, unit: 'phòng/đêm', excerpt: 'Family Suite | 4 | 3.200.000' },
  ],
});

async function saleFixture(t, values = []) {
  const ctx = store(t);
  const { db, dirs, root } = ctx;
  const input = sheetInput(1);
  const bytes = wordFile(['KHÁCH SẠN SÔNG XANH', ...input.sheet_excerpts, ...values], [
    ['Deluxe Double', '2', '1.850.000'], ['Family Suite', '4', '3.200.000'],
    ['Giường phụ', '450.000 VNĐ/giường/đêm'],
  ]);
  mail(db, dirs, root, { key: 'sale', name: 'sale.docx', bytes,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  return { ...ctx, input: sheetInput(file.mail_file_id) };
}

test('Đối chiếu nguyên trích dẫn theo trang PDF, không suy trang từ số tiền hoặc bảng Word', async t => {
  const { db, input } = await saleFixture(t);
  const [a, b] = input.lines;
  const src = ['=== Trang 1 ===', 'Hạng khác | 1.850.000', ...input.sheet_excerpts,
    '=== Trang 2 ===', a.excerpt, b.excerpt, '=== Trang 4 ===', b.excerpt].join('\r\n');
  const locate = ratePageLookup(src);
  assert.deepEqual(locate(a), { page: 2, conflict: false });
  assert.deepEqual(locate(b), { page: null, conflict: false });
  assert.equal(locate({ ...b, page: 4 }).conflict, false);
  assert.equal(locate({ ...a, page: 1 }).conflict, true);
  assert.equal(ratePageLookup('=== Trang tính: 2 ===\n' + a.excerpt)(a).page, null);
  db.prepare('UPDATE mail_file_analysis SET text=? WHERE mail_file_id=?').run(src, input.source.mailFileId);
  a.page = 1;
  b.page = 2;
  const saved = saveRateSheet(db, input);
  assert.ok(saved.issues.includes('excerpt_page_mismatch'));
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  db.prepare("UPDATE rate_sheet_lines SET issues='[]',status='ok' WHERE sheet_id=?").run(saved.id);
  db.prepare("UPDATE rate_sheets SET issues='[]' WHERE id=?").run(saved.id);
  const exp = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.ok(exp.ok, JSON.stringify(exp.validation.issues));
  const rates = validateCsvText(exp.csv).records.filter(x => x.record_type === 'ROOM_RATE').map(x => x.payload);
  assert.deepEqual(rates.map(r => r.effective_state), ['BLOCKED', 'CANDIDATE']);
  assert.match(rates[0].blocked_reason, /trang khác/u);
});

test('Giá lễ có danh sách đêm in trong nguồn xuất thành từng đợt, phụ thu theo hạng chỉ gắn hạng được nêu', async t => {
  const dates = 'Giá ngày lễ áp dụng: 01/01, 16-17/04/2027';
  const { db, input } = await saleFixture(t, [dates, 'Giường phụ 450.000 VNĐ/giường/đêm, chỉ áp dụng hạng Family Suite']);
  input.sheet_excerpts.push(dates);
  input.conditions.extra_bed = 'Giường phụ 450.000 VNĐ/giường/đêm (chỉ áp dụng hạng Family Suite)';
  Object.assign(input.lines[0], { day_type: 'holiday', days: '01/01, 16-17/04/2027' });
  Object.assign(input.lines[1], { day_type: 'holiday', days: 'Lễ, Tết' });
  const saved = saveRateSheet(db, input);
  const exp = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.ok(exp.ok, JSON.stringify(exp.validation?.issues ?? exp.preErrors));
  const of = type => exp.csv && validateCsvText(exp.csv).records.filter(r => r.record_type === type);
  const rate = of('ROOM_RATE').find(r => r.payload.amount === '1850000').payload;
  const nights = of('PERIOD').filter(r => r.payload.group_code === rate.period_group).map(r => [r.payload.start_date, r.payload.end_date]);
  assert.deepEqual(nights, [['2027-01-01', '2027-01-01'], ['2027-04-16', '2027-04-17']]);
  assert.equal(rate.effective_state, 'CANDIDATE');
  const unclear = of('ROOM_RATE').find(r => r.payload.amount === '3200000').payload;
  assert.equal(unclear.effective_state, 'BLOCKED', 'không có ngày thì vẫn giữ');
  const suite = of('ROOM_CATEGORY').find(r => r.payload.original_name === 'Family Suite').record_id;
  const bed = of('CHARGE').find(r => r.payload.amount === '450000').payload;
  assert.deepEqual([bed.applies_to_rooms, bed.effective_state], [[suite], 'CANDIDATE']);
});

test('Một lỗi hệ số tiền không khóa giá khác cùng hàng khi xuất V3, kể cả bảng cũ', async t => {
  const excerpt = 'Deluxe | 1700.000 | 1.350.000';
  const { db, dirs, input } = await saleFixture(t, [excerpt]);
  input.lines = [1700000, 1350000].map((price, i) => ({ room: 'Deluxe', guests: i + 1, price, unit: 'phòng/đêm', excerpt }));
  const saved = saveRateSheet(db, input);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  db.prepare("UPDATE rate_sheet_lines SET issues='[]',status='ok' WHERE sheet_id=?").run(saved.id);
  db.prepare("UPDATE rate_sheets SET issues='[]' WHERE id=?").run(saved.id);
  const exp = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.ok(exp.ok, JSON.stringify(exp.validation.issues));
  const rates = validateCsvText(exp.csv).records.filter(x => x.record_type === 'ROOM_RATE').map(x => x.payload);
  assert.deepEqual(rates.map(r => r.effective_state), ['BLOCKED', 'CANDIDATE']);
  assert.match(rates[0].blocked_reason, /hệ số tiền/u);
  assert.ok(collectPushData(db, dirs).localWarnings.some(w => w.code === 'RATE_SHEET_AMBIGUOUS_AMOUNT'));
});

test('Giới hạn thị trường của bảng cũ chặn cả phòng và giường, không lọt qua V2', async t => {
  const note='Chỉ áp dụng thị trường Đài Loan & Trung Quốc (INBOUND).';
  const {db,dirs,input}=await saleFixture(t,[note]);
  input.title='Domestic';
  input.conditions.other=note;
  input.conditions.extra_bed='Giường phụ 450.000 VNĐ/giường/đêm';
  const saved=saveRateSheet(db,input);
  verifyRateSheet(db,{id:saved.id,version:saved.version,confirmed:true});
  const result=exportHotelV3Csv(db,saved.property_id,{targetHotelId:'hotel_test',expectedName:input.property.name});
  assert.ok(result.ok,JSON.stringify(result.validation.issues));
  const {records}=validateCsvText(result.csv);
  const rows=records.filter(r=>['ROOM_RATE','CHARGE'].includes(r.record_type));
  assert.equal(rows.length,3);
  assert.ok(rows.every(r=>r.payload.effective_state==='BLOCKED'));
  assert.ok(collectPushData(db,dirs).localWarnings.some(w=>w.code==='RATE_SHEET_SCOPE_REVIEW'));
});

test('Ngoại lệ ở điều kiện chung tách kỳ lưu trú, giữ ngày đặt và không cộng khuyến mại', async t => {
  const note='Đặt 1–8 phòng/đêm. Không áp dụng các ngày 01/01, 02/01, 07/02, 08/02, 09/02/2027. Không áp dụng cùng khuyến mại khác.';
  const {db,dirs,input}=await saleFixture(t,[note]);
  input.conditions.other=note;
  input.booking_start='2027-01-01';
  input.booking_end='2027-04-30';
  const saved=saveRateSheet(db,input);
  verifyRateSheet(db,{id:saved.id,version:saved.version,confirmed:true});
  const result=exportHotelV3Csv(db,saved.property_id,{targetHotelId:'hotel_test',expectedName:input.property.name});
  assert.ok(result.ok,JSON.stringify(result.validation.issues));
  const {records}=validateCsvText(result.csv);
  const ranges=g=>records.filter(r=>r.record_type==='PERIOD' && r.payload.group_code===g).map(r=>[r.payload.start_date,r.payload.end_date]);
  const rate=records.find(r=>r.record_type==='ROOM_RATE').payload;
  assert.equal(rate.segment_rule,'Khách lẻ (FIT) 1–8 phòng');
  assert.match(rate.conditions,/Không kết hợp ưu đãi/u);
  assert.deepEqual(ranges(rate.period_group),[['2027-01-03','2027-02-06'],['2027-02-10','2027-04-30']]);
  assert.deepEqual(ranges(rate.booking_window_group),[['2027-01-01','2027-04-30']]);
  assert.ok(collectPushData(db,dirs).localWarnings.some(w=>w.code==='RATE_SHEET_SCOPE_REVIEW'));
});

test('Phân biệt tiêu đề cấu hình phòng với gói ăn và tên chương trình', () => {
  for (const name of ['Double / Twin', 'TWN/DBL', 'Double hoặc Twin', 'TWIN or DOUBLE']) {
    assert.equal(occupancyLabel(name), 'Double/Twin');
  }
  for (const plan of ['BB', 'HB', 'Triple + breakfast', 'Double Points', 'Twin Deluxe', 'Single supplement', 'Gói Double/Twin có ăn sáng']) {
    assert.deepEqual(normalizeRateOccupancy({ meal_plan: plan }), { occupancy: null, meal_plan: plan, conflict: false });
  }
  assert.deepEqual(normalizeRateOccupancy({ occupancy: 'Double/Twin', meal_plan: 'twin / double' }),
    { occupancy: 'Double/Twin', meal_plan: null, conflict: false });
  assert.deepEqual(normalizeRateOccupancy({ occupancy: 'Double/Twin', meal_plan: 'Triple' }),
    { occupancy: 'Double/Twin', meal_plan: 'Triple', conflict: true });
  assert.equal(v3Occupancy({ occupancy: 'Triple' }), 'Triple');
  assert.equal(v3Occupancy({ guests: 2, occupancy: '2 khách' }), '2 khách');
  assert.equal(v3Occupancy({ guests: 2, occupancy: 'Double' }), 'Double · 2 khách');
  assert.equal(v3Occupancy({ guests: 2, occupancy: 'Twin' }), 'Twin · 2 khách');
});

test('Cùng gói ăn sáng giữ các cột Double/Twin và Triple khi lưu, đọc bản cũ, xuất V3 và lập dữ liệu đồng bộ', async t => {
  const excerpts = ['Deluxe | Double / Twin | 2 | 1.020.000', 'Deluxe | Triple | 1.340.000', 'Superior | Double/Twin | 860.000'];
  const { db, dirs, input } = await saleFixture(t, excerpts);
  input.lines = [
    { room: 'Deluxe', guests: 2, meal_plan: 'Double / Twin', price: 1020000, unit: 'phòng/đêm', excerpt: excerpts[0] },
    { room: 'Deluxe', meal_plan: 'Triple', price: 1340000, unit: 'phòng/đêm', excerpt: excerpts[1] },
    { room: 'Superior', occupancy: 'Double/Twin', meal_plan: 'BB', price: 860000, unit: 'phòng/đêm', excerpt: excerpts[2] },
  ];
  const saved = saveRateSheet(db, input);
  assert.equal(saved.verification, 'unverified', JSON.stringify(saved.issues));
  const raw = () => db.prepare('SELECT occupancy, meal_plan, guests FROM rate_sheet_lines WHERE sheet_id=? ORDER BY position')
    .all(saved.id).map(x => [x.occupancy, x.meal_plan, x.guests]);
  assert.deepEqual(raw(), [['Double/Twin', null, 2], ['Triple', null, null], ['Double/Twin', 'BB', null]]);
  assert.equal(saveRateSheet(db, input).change, 'unchanged');
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  // Restore a legacy row without rewriting its reviewed file or version.
  db.prepare("UPDATE rate_sheet_lines SET meal_plan='Triple', occupancy=NULL WHERE sheet_id=? AND position=2").run(saved.id);
  const exportRecords = () => {
    const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
    assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
    return validateCsvText(result.csv).records;
  };
  const records = exportRecords();
  const plans = records.filter(r => r.record_type === 'RATE_PLAN').map(r => r.payload);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].meal_basis, 'BB');
  assert.doesNotMatch(plans[0].name, /Double|Twin|Triple/iu);
  const rates = records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload);
  assert.deepEqual(rates.map(r => r.occupancy), ['Double/Twin · 2 khách', 'Triple', 'Double/Twin']);
  assert.equal(new Set(rates.map(r => r.rate_plan_ref)).size, 1);
  assert.ok(rates.every(r => r.effective_state === 'CANDIDATE'));
  const data = collectPushData(db, dirs);
  assert.equal(data.rateSheets.length, 1, JSON.stringify(data.localWarnings));
  assert.deepEqual(data.rateSheets[0].lines.map(l => [l.occupancy, l.meal_plan]), [['Double/Twin', undefined], ['Triple', undefined], ['Double/Twin', 'BB']]);
  assert.equal(getRateSheet(db, saved.id).lines[1].occupancy, 'Triple');
  assert.deepEqual(raw()[1], [null, 'Triple', null]);
  db.prepare("UPDATE rate_sheet_lines SET occupancy='Double/Twin' WHERE sheet_id=? AND position=2").run(saved.id);
  const conflict = collectPushData(db, dirs);
  assert.equal(conflict.rateSheets.length, 0);
  assert.ok(conflict.localWarnings.some(w => w.code === 'RATE_SHEET_OCCUPANCY_CONFLICT'));
  const blocked = exportRecords().filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload);
  assert.deepEqual(blocked.map(r => r.effective_state), ['CANDIDATE', 'BLOCKED', 'CANDIDATE']);
  assert.match(blocked[1].blocked_reason, /Cấu hình phòng mâu thuẫn/u);
  input.lines[1].occupancy = 'Double/Twin';
  const invalid = saveRateSheet(db, input);
  assert.equal(invalid.verification, 'needs_review');
  assert.ok(invalid.issues.some(i => i.includes('Cấu hình phòng mâu thuẫn')));
  assert.deepEqual(raw()[1], ['Double/Twin', 'Triple', null]);
});

test('Chỉ tách hai giá khác nhau cùng phòng và cấu hình khi phạm vi lẻ và đoàn đều rõ', async t => {
  const quotes = ['Deluxe | Double/Twin | 1.120.000', 'Deluxe | Double/Twin | 960.000'];
  const { db, input } = await saleFixture(t, quotes);
  const save = (retail, group) => {
    input.lines = [retail, group].map((other, i) => ({
      room: 'Deluxe', occupancy: 'Double/Twin', meal_plan: 'BB', conditions: { other },
      price: i ? 960000 : 1120000, unit: 'phòng/đêm', excerpt: quotes[i],
    }));
    return saveRateSheet(db, input);
  };
  const saved = save('Khách lẻ (FIT) 1–7 phòng', 'Khách đoàn (GIT) từ 8 phòng');
  assert.equal(saved.verification, 'unverified', JSON.stringify(saved.issues));
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  const rates = validateCsvText(result.csv).records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload);
  assert.deepEqual(rates.map(r => [r.booking_segment, r.effective_state]), [['FIT', 'CANDIDATE'], ['GIT', 'CANDIDATE']]);
  assert.equal(save('FIT', 'GIT').verification, 'unverified');
  for (const [a, b] of [
    ['Nhận phòng lúc 14 giờ', 'Gồm nước chào mừng'], ['FIT', 'Gồm ăn sáng'],
    ['FIT', 'Phí hủy khách đoàn từ 8 phòng'], ['FIT', 'Khách đoàn báo giá riêng'],
    ['FIT', 'FIT và GIT'], ['FIT', 'Khách lẻ (FIT) dưới 8 phòng'],
  ]) assert.ok(save(a, b).issues.includes('rate_variant_unlabeled'), a + ' / ' + b);
});

test('Nhóm, mùa và loại ngày đặt nhầm vào gói ăn phải chờ sửa kể cả bảng cũ đã xác nhận', async t => {
  for (const scope of ['FIT (1–7 phòng)', 'GIT từ 8 phòng trở lên', 'Khách lẻ', 'High season', 'Mùa đỉnh điểm', 'T6–T7', 'Ngày lễ']) {
    assert.ok(invalidMealPlanLabel(scope), scope);
  }
  for (const plan of ['BB', 'HB', 'RO', 'AI', 'FB', 'BB · FIT', 'GIT bao gồm ăn sáng', 'Summer Weekends + Dinner', 'Ưu đãi cuối tuần']) {
    assert.equal(invalidMealPlanLabel(plan), null, plan);
  }
  const excerpts = ['Superior | FIT | 1.200.000', 'Superior | GIT | 960.000', 'Deluxe | 1.500.000'];
  const { db, dirs, input } = await saleFixture(t, excerpts);
  input.lines = ['FIT', 'GIT', 'BB'].map((meal_plan, i) => ({
    room: i === 2 ? 'Deluxe' : 'Superior', price: [1200000, 960000, 1500000][i],
    meal_plan, unit: 'phòng/đêm', excerpt: excerpts[i],
  }));
  const saved = saveRateSheet(db, input);
  assert.equal(saved.verification, 'needs_review');
  assert.ok(saved.issues.some(issue => issue.includes('gói ăn')));
  const csvRates = () => {
    const exp = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
    assert.ok(exp.ok, JSON.stringify(exp.validation.issues));
    return validateCsvText(exp.csv).records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload);
  };
  const expected = ['BLOCKED', 'BLOCKED', 'CANDIDATE'];
  assert.deepEqual(csvRates().map(r => r.effective_state), expected);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  db.prepare("UPDATE rate_sheet_lines SET issues='[]',status='ok' WHERE sheet_id=?").run(saved.id);
  db.prepare("UPDATE rate_sheets SET issues='[]' WHERE id=?").run(saved.id);
  for (const [a,b] of [['FIT', 'GIT'], ['Mùa thấp điểm', 'Cao điểm'], ['Weekday', 'Cuối tuần']]) {
    db.prepare('UPDATE rate_sheet_lines SET meal_plan=CASE position WHEN 1 THEN ? ELSE ? END WHERE sheet_id=? AND position<=2')
      .run(a, b, saved.id);
    const rates = csvRates();
    assert.deepEqual(rates.map(r => r.effective_state), expected);
    assert.equal(rates[2].meal_basis, 'BB');
    assert.ok(rates.slice(0,2).every(r => r.blocked_reason.includes('gói ăn')));
    const push = collectPushData(db, dirs);
    assert.equal(push.rateSheets.length, 0);
    assert.ok(push.localWarnings.some(w => w.code === 'RATE_SHEET_PLAN_SCOPE'));
  }
});

test('Hai giá cùng hạng, gói và nhóm chỉ khác ghi chú không được dùng sau xác nhận chung', async t => {
  const excerpts = ['Suite | 1.700.000', 'Suite | 1.500.000'];
  const { db, dirs, input } = await saleFixture(t, excerpts);
  input.lines = excerpts.map((excerpt, i) => ({
    room: 'Suite', price: i ? 1500000 : 1700000, unit: 'phòng/đêm', excerpt, meal_plan: 'BB',
    conditions: { other: i ? 'FIT · Nhận phòng lúc 14 giờ' : 'FIT · Có hồ bơi' },
  }));
  const saved = saveRateSheet(db, input);
  assert.ok(saved.issues.includes('rate_variant_unlabeled'));
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  // Model a legacy import without the new guard. Export must recompute scope.
  db.prepare("UPDATE rate_sheet_lines SET issues='[]',status='ok' WHERE sheet_id=?").run(saved.id);
  db.prepare("UPDATE rate_sheets SET issues='[]' WHERE id=?").run(saved.id);
  const exp = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  const rates = validateCsvText(exp.csv).records.filter(r => r.record_type === 'ROOM_RATE');
  assert.deepEqual(rates.map(r => r.payload.effective_state), ['BLOCKED', 'BLOCKED']);
  const push = collectPushData(db, dirs);
  assert.equal(push.rateSheets.length, 0);
  assert.ok(push.localWarnings.some(w => w.code === 'RATE_SHEET_AMBIGUOUS_VARIANT'));
  input.lines[1].meal_plan = 'Ăn sáng';
  assert.ok(saveRateSheet(db, input).issues.includes('rate_variant_unlabeled'));
  input.lines[1].meal_plan = 'HB';
  assert.ok(!saveRateSheet(db, input).issues.includes('rate_variant_unlabeled'));
});

test('Sale V3 giữ quyền lợi và điều khoản riêng theo phòng, không nhân phí chung hoặc xuất log', async t => {
  const holiday = 'Phụ thu lễ 600.000 VND (tệp không ghi ngày cụ thể)';
  const dinners = 'Gala bắt buộc: 01/05 (800k/khách), 02/09 (800k/khách), 31/12 (350k/khách)';
  const bed = 'Giường phụ 450.000 VNĐ/giường/đêm';
  const cancel = 'Hủy dưới 3 ngày phạt 50% tiền phòng';
  const { db, dirs, input } = await saleFixture(t, [holiday, dinners, bed, cancel, 'Tặng trà chiều']);
  input.conditions.surcharge = holiday + '\n' + dinners;
  input.conditions.inclusions = 'Đã gồm ăn sáng; OCR: 99%';
  input.lines[0].conditions = { surcharge: input.conditions.surcharge };
  input.lines[1].conditions = { inclusions: 'Tặng trà chiều', cancellation: cancel, extra_bed: bed };
  const saved = saveRateSheet(db, input);
  assert.equal(saved.condition_review[0].line, null);
  assert.equal(saved.condition_review[0].pending_charges, 1);
  assert.equal(getRateSheet(db, saved.id).conditions.inclusions, input.conditions.inclusions);
  const data = collectPushData(db, dirs);
  assert.ok(data.localWarnings.some(w => w.code === 'RATE_SHEET_SCOPE_REVIEW'));
  assert.equal(data.rateSheets.length, 0);
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  const records = validateCsvText(result.csv).records;
  const byType = type => records.filter(r => r.record_type === type);
  const find = id => records.find(r => r.record_id === id).payload;
  const [deluxe, suite] = byType('ROOM_RATE').map(r => r.payload);
  assert.doesNotMatch(find(deluxe.rate_plan_ref).inclusions, /trà|OCR/u);
  assert.match(find(suite.rate_plan_ref).inclusions, /ăn sáng.*trà chiều/u);
  const fees = byType('CHARGE').map(r => r.payload);
  assert.equal(fees.length, 5);
  const extra = fees.find(x => x.charge_type === 'EXTRA_BED');
  assert.deepEqual(extra.applies_to_rooms, [suite.room_ref]);
  assert.equal(extra.rate_plan_ref, suite.rate_plan_ref);
  assert.equal(extra.period_group, suite.period_group);
  const mixed = fees.filter(x => x.amount === '600000');
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].effective_state, 'BLOCKED');
  assert.equal(mixed[0].source_excerpt, holiday);
  const meals = fees.filter(x => x.charge_type === 'MEAL_SUPPLEMENT');
  assert.deepEqual(meals.map(x => x.amount), ['800000', '800000', '350000']);
  assert.ok(meals.every(x => x.effective_state === 'BLOCKED' && x.source_excerpt.includes('31/12')));
  assert.match(meals[1].conditions, /02\/09/u);
  assert.doesNotMatch(meals[1].conditions, /01\/05|31\/12/u);
  const policy = byType('POLICY').find(r => r.payload.policy_type === 'CANCELLATION');
  assert.equal(policy.payload.effective_state, 'BLOCKED');
  assert.equal(policy.payload.rate_plan_ref, suite.rate_plan_ref);
  const rateId = byType('ROOM_RATE')[1].record_id;
  assert.ok(byType('REVIEW_ITEM').some(r => [policy.record_id, rateId].every(id => r.payload.related_records.includes(id))));
  const python = detectPython();
  if (python) assert.deepEqual(runVendorValidator(python, [{ name: 'sale', csv: result.csv }])[0].issues ?? [], []);
});

test('Bản đồng bộ cũ giữ một phí chung, không chép cho mọi phòng hay cắt mất khoản quá dài', async t => {
  const { db, dirs, input } = await saleFixture(t);
  input.conditions.inclusions = 'Đã gồm ăn sáng; OCR: 98%';
  input.lines[1].conditions = { inclusions: input.conditions.inclusions };
  input.lines.push({ room: 'Giường phụ', unit: 'giường/đêm', price: 450000, excerpt: 'Giường phụ | 450.000 VNĐ/giường/đêm' });
  let propertyId;
  const save = () => {
    const saved = saveRateSheet(db, input);
    propertyId = saved.property_id;
    verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
    return collectPushData(db, dirs);
  };
  const first = save();
  const [sheet] = first.rateSheets;
  assert.ok(sheet, JSON.stringify(first.localWarnings));
  assert.match(sheet.conditions.extra_bed, /450\.000/u);
  assert.equal(sheet.conditions.inclusions, 'Đã gồm ăn sáng.');
  assert.ok(sheet.lines.every(l => !l.conditions));
  input.lines.at(-1).meal_plan = 'Triple';
  assert.ok(save().localWarnings.some(w => w.code === 'RATE_SHEET_SCOPE_REVIEW'));
  const result = exportHotelV3Csv(db, propertyId,
    { targetHotelId: 'hotel_test', expectedName: input.property.name });
  const bed = validateCsvText(result.csv).records.find(r => r.record_type === 'CHARGE' && r.payload.amount === '450000');
  assert.equal(bed.payload.effective_state, 'BLOCKED');
  assert.match(bed.payload.blocked_reason, /Phạm vi của dòng phụ thu/u);
  delete input.lines.at(-1).meal_plan;
  input.lines.at(-1).day_type = 'weekend';
  assert.ok(save().localWarnings.some(w => w.code === 'RATE_SHEET_SCOPE_REVIEW'));
  input.lines.pop();
  for (let i = 0; i < 55; i++) input.lines.push({ room: 'Giường phụ hạng số ' + i, unit: 'giường/đêm',
    price: 450000, excerpt: 'Giường phụ | 450.000 VNĐ/giường/đêm' });
  const overflow = save();
  assert.equal(overflow.rateSheets.length, 0);
  assert.ok(overflow.localWarnings.some(w => w.code === 'RATE_SHEET_INVALID'));
});

test('Giá công bố chỉ lưu đối chiếu, không phát sinh giá hợp đồng ở hai đường xuất', async t => {
  const { db, dirs, input } = await saleFixture(t);
  input.rate_type = 'PUBLIC';
  const saved = saveRateSheet(db, input);
  const push = collectPushData(db, dirs);
  assert.ok(push.localWarnings.some(w => w.code === 'RATE_SHEET_PUBLIC_REFERENCE'));
  assert.equal(push.rateSheets.length, 0);
  assert.equal(getRateSheet(db, saved.id).lines.length, 2);
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  const { records } = validateCsvText(result.csv);
  assert.ok(records.some(r => r.record_type === 'REVIEW_ITEM' && /công bố/u.test(r.payload.subject)));
  assert.ok(!records.some(r => ['ROOM_RATE', 'CHARGE', 'POLICY'].includes(r.record_type)));
});

test('Nhận diện đúng ngày, ngoại lệ và thứ tự khách sau khi bỏ dấu', () => {
  const reasons = text => chargeScopeIssues({ text, type: 'CHILD_CHARGE' }).join(' ');
  for (const text of ['Lưu trú 2 đêm, phụ thu 2 triệu', 'Khách cư trú tại Việt Nam', 'Khách tạm trú tại đây',
    'Người lớn thứ 3', 'Khách phát sinh không kê giường phụ', 'Trẻ 6–11 tuổi ngủ chung: 200.000 VND/đêm']) {
    assert.equal(reasons(text), '', text);
  }
  for (const text of ['Trẻ em thứ 2', 'Bé thứ hai', '02 TE dưới 12 tuổi', '01 trẻ 6-11 tuổi']) {
    assert.match(reasons(text), /số trẻ/u, text);
    assert.doesNotMatch(reasons(text), /theo ngày/u);
  }
  for (const text of ['Thứ 6 và Thứ 7', 'Fri/Sat', 'T6-T7', 'Cuối tuần', 'Đêm 31/12/2027', 'Ngày lễ', '2027-01-01']) {
    assert.match(reasons(text), /theo ngày/u, text);
  }
  for (const text of ['Trừ Suite', 'Hạng nhỏ không kê được giường phụ', 'Chỉ áp dụng Deluxe', 'Phòng riêng',
    'Giường phụ chỉ từ hạng Executive Deluxe trở lên', 'Từ hạng phòng Premier', 'From Club rooms and above']) {
    assert.match(reasons(text), /hạng phòng/u, text);
  }
  assert.equal(reasons('Khách từ 12 tuổi trở lên'), '');
  assert.equal(chargeScopeIssues({ type: 'EXTRA_BED', text: 'Chỉ từ hạng Executive Deluxe trở lên', room: 'room_executive' }).length, 0);
  assert.match(reasons('Trả phòng muộn trước 18:00'), /khung giờ/u);
  assert.match(reasons('Trẻ 5-11 tuổi kê giường phụ'), /cộng hai lần/u);
  assert.equal(rateHolidayExclusion('Phiếu giảm giá không áp dụng cho ngày lễ.'), null);
  assert.equal(rateHolidayExclusion('Giường phụ không áp dụng ngày lễ.'), null);
  assert.equal(disputedRoomUnit('Cần xác nhận phụ thu 100.000 VND/khách/đêm'), false);
  assert.equal(disputedRoomUnit('Nguồn thiếu đơn vị phòng/đêm.'), false);
});

test('Điều kiện chung loại trừ lễ, câu hỏi về đơn vị chỉ giữ lại đúng hạng cần duyệt', async t => {
  const terms = 'Dành cho lữ hành. Không áp dụng cho các ngày lễ, tết.';
  const question = 'Lưu ý: bảng ghi chung per room per night; cần xác nhận với khách sạn nếu tính theo futon/khách.';
  const { db, dirs, input } = await saleFixture(t, [terms, question]);
  input.conditions.other = terms;
  input.lines[1].conditions = { other: question };
  const saved = saveRateSheet(db, input);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  const records = validateCsvText(result.csv).records;
  const [regular, uncertain] = records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload);
  assert.deepEqual([regular.holiday_rule, uncertain.holiday_rule], ['EXCLUDES_HOLIDAYS', 'EXCLUDES_HOLIDAYS']);
  assert.deepEqual([regular.effective_state, uncertain.effective_state], ['CANDIDATE', 'BLOCKED']);
  assert.match(uncertain.blocked_reason, /theo khách hoặc giường/u);
  assert.equal(uncertain.amount, '3200000');
  assert.ok(collectPushData(db, dirs).localWarnings.some(w => w.code === 'RATE_SHEET_SCOPE_REVIEW'));
});

test('Phí theo hạng, số trẻ, ngày, giờ hoặc cách ngủ không tự trở thành phí chung', async t => {
  const bed = 'Giường phụ 450.000 VNĐ/giường/đêm, tối đa 01 giường phụ/phòng';
  const shared = 'Trẻ >=12 tuổi và người lớn thứ 3 ngủ chung 500.000 VNĐ/người/đêm';
  const child = 'Trẻ thứ 2 dưới 5 tuổi 200.000 VNĐ/trẻ/đêm';
  const weekend = 'Phụ thu cuối tuần (thứ 6, thứ 7, phòng riêng) 300.000 VNĐ/phòng/đêm';
  const holiday = 'Phụ thu lễ Tết từ 02/02 đến 08/02: 350.000 VNĐ/phòng/đêm';
  const late = 'Trả phòng muộn sau 18:00: 100% giá phòng 1 đêm';
  const restricted = 'Chỉ áp dụng hạng Suite, không áp dụng Deluxe | 650.000 VNĐ/giường/đêm';
  const { db, dirs, input } = await saleFixture(t, [bed, shared, child, weekend, holiday, late, restricted]);
  input.conditions.extra_bed = [bed, shared].join('\n');
  input.conditions.children = child;
  input.conditions.surcharge = [weekend, holiday, late].join('\n');
  input.lines.push({ room: 'Giường phụ', price: 650000, unit: 'giường/đêm', excerpt: restricted });
  const saved = saveRateSheet(db, input);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  const fees = validateCsvText(result.csv).records.filter(r => r.record_type === 'CHARGE').map(r => r.payload);
  const standard = fees.find(f => f.source_excerpt === bed);
  assert.deepEqual([standard.effective_state, standard.max_quantity], ['CANDIDATE', 1]);
  for (const [quote, reason] of [[shared, /ngủ chung/u], [child, /số trẻ/u], [weekend, /theo ngày/u],
    [holiday, /theo ngày/u], [late, /khung giờ/u], [restricted, /hạng phòng/u]]) {
    const fee = fees.find(f => f.source_excerpt === quote);
    assert.equal(fee?.effective_state, 'BLOCKED', quote);
    assert.match(fee.blocked_reason, reason);
  }
  assert.equal(fees.find(f => f.source_excerpt === shared).age_min, 12);
  assert.ok(collectPushData(db, dirs).localWarnings.some(w => w.code === 'RATE_SHEET_SCOPE_REVIEW'));
});

test('Bữa đã miễn, phí hủy dịch vụ và trả sớm không tạo phụ thu lưu trú', async t => {
  const { db, input } = await saleFixture(t);
  input.conditions.surcharge = 'Miễn phụ thu cuối tuần cho đoàn\nHủy bữa tối phạt 50% tiền bữa\nTrả phòng sớm phạt 1 đêm';
  const saved = saveRateSheet(db, input);
  const result = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'hotel_test', expectedName: input.property.name });
  assert.equal(result.ok, true);
  const { records } = validateCsvText(result.csv);
  assert.ok(!records.some(r => r.record_type === 'CHARGE'));
  const types = records.filter(r => r.record_type === 'POLICY').map(r => r.payload.policy_type);
  for (const type of ['INCLUSION', 'CANCELLATION', 'SHORTENED_STAY']) assert.ok(types.includes(type));
});

test('amounts are read the way Vietnamese rate sheets write them', () => {
  for (const [text, value] of [['1.850.000', 1850000], ['1,850,000 VND', 1850000], ['950k', 950000], ['1tr25', 1250000],
    ['1,2 triệu', 1200000], ['2.100.000đ', 2100000], ['USD 85', 85],
    ['1. 920 .000', 1920000], ['1 . 9 2 0 . 0 0 0', 1920000],
    ['1 Superior Dbl 3 21m2 5 5 0,000 4 8 0,000 6 4 0,000 5 7 0,000', 550000],
    ['1 Superior Dbl 3 21m2 5 5 0,000 4 8 0,000 6 4 0,000 5 7 0,000', 480000],
    ['1 Superior Dbl 3 21m2 5 5 0,000 4 8 0,000 6 4 0,000 5 7 0,000', 640000],
    ['1 Superior Dbl 3 21m2 5 5 0,000 4 8 0,000 6 4 0,000 5 7 0,000', 570000]]) {
    assert.ok(amountsIn(text).has(value), text);
  }
  assert.equal(amountsIn('Deluxe 1.850.000').has(1580000), false);
  // Do not merge a guest/room count column into the price next to it.
  assert.equal(amountsIn('Deluxe 2 1.850.000').has(21850000), false);
  assert.equal(amountsIn('Deluxe 2 550,000').has(2550000), false);
});

test('a day range written once with its month counts for both of its days', () => {
  const text = 'Phụ thu giai đoạn Tết Âm lịch (05 ngày): 6-10.2.2027. Tết 28 – 30/4';
  for (const day of ['2027-02-06', '2027-02-10', '2027-04-28', '2027-04-30']) assert.ok(mentionsDate(text, day), day);
  for (const day of ['2027-02-07', '2027-10-02', '2027-02-28', '2027-06-10']) assert.equal(mentionsDate(text, day), false, day);
  // A full date written with dashes is not a range of days.
  assert.equal(mentionsDate('Ngày 6-10-2027', '2027-02-06'), false);
});

test('a whole month written with its year names its first and last day', () => {
  const text = 'Giai đoạn Từ 01.10 – 30.11.2026 THÁNG 12.2026 · Tháng 2/2028';
  for (const day of ['2026-12-01', '2026-12-31', '2028-02-01', '2028-02-29']) assert.ok(mentionsDate(text, day), day);
  for (const day of ['2026-12-15', '2027-12-01', '2026-01-01', '2028-02-28']) assert.equal(mentionsDate(text, day), false, day);
});

test('an email Word rate sheet is queued, read, saved row by row with its excerpt, deduplicated and closed', async t => {
  const { root, dirs, db } = store(t);
  assert.equal(mailAiAllowed(db), true);
  mail(db, dirs, root, { key: 'mail-1', name: 'BangGia-SongXanh-2027.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    body: 'Kính gửi DIMO, Khách sạn Sông Xanh gửi bảng giá TA 2027. Liên hệ: Phòng kinh doanh.' });
  assert.equal(mailPendingCount(db), 1);
  assert.equal(pendingCount(db), 1, 'email files count as analysis backlog');
  const { files } = claimMailFiles(db, { engine: 'codex' });
  assert.equal(files.length, 1);
  assert.match(files[0].mail.body, /Sông Xanh/u);
  const id = files[0].mail_file_id;
  assert.throws(() => saveRateSheet(db, sheetInput(id)), /SOURCE_TEXT_NOT_READ/u, 'the file must be read before quoting it');
  const read = await readMailFile(db, dirs, id);
  assert.match(read.text, /Deluxe Double \| 2 \| 1\.850\.000/u);
  assert.throws(() => completeMailFile(db, { mailFileId: id, outcome: 'rate_sheet' }), /RATE_SHEET_NOT_SAVED/u);

  const saved = saveRateSheet(db, sheetInput(id), { engine: 'codex' });
  assert.deepEqual([saved.change, saved.verification, saved.lines, saved.review_lines], ['created', 'unverified', 2, 0]);
  const again = saveRateSheet(db, sheetInput(id), { engine: 'codex' });
  assert.deepEqual([again.id, again.change, again.version], [saved.id, 'unchanged', 1]);
  const [sheet] = listRateSheets(db);
  assert.equal(sheet.property, 'Khách sạn Sông Xanh');
  assert.equal(sheet.file_sha256, sha256(clearSheet));
  assert.deepEqual(sheet.lines.map(line => [line.room, line.guests, line.price, line.currency, line.unit, line.stay_start, line.stay_end, line.status]), [
    ['Deluxe Double', 2, 1850000, 'VND', 'phòng/đêm', '2027-01-01', '2027-04-30', 'ok'],
    ['Family Suite', 4, 3200000, 'VND', 'phòng/đêm', '2027-01-01', '2027-04-30', 'ok'],
  ]);
  assert.equal(sheet.sources[0].subject, 'Bảng giá 2027');
  assert.equal(completeMailFile(db, { mailFileId: id, outcome: 'rate_sheet' }).status, 'done');
  assert.equal(mailPendingCount(db), 0);
});

test('a sheet that does not state its unit, misquotes a price or is contradicted by another file stays in review and out of sync', async t => {
  const { root, dirs, db } = store(t);
  const noUnit = wordFile(['BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG XANH', 'Áp dụng từ 01/01/2027 đến 30/04/2027. Giá VNĐ đã gồm VAT.'],
    [['Hạng phòng', 'Giá'], ['Deluxe Double', '1.850.000']]);
  mail(db, dirs, root, { key: 'mail-2', name: 'GiaTA.docx', bytes: noUnit,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh gửi giá.' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const base = { source: { mailFileId: file.mail_file_id }, property: { name: 'Khách sạn Sông Xanh' }, rate_type: 'TA', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-04-30', sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Giá VNĐ đã gồm VAT.'] };
  // A quote that is not in the file is refused outright.
  assert.throws(() => saveRateSheet(db, { ...base, lines: [{ room: 'Deluxe Double', price: 1850000, unit: 'phòng/đêm',
    excerpt: 'Deluxe Double | 1.850.000 VNĐ/phòng/đêm' }] }), /EVIDENCE_EXCERPT_MISMATCH/u);
  // The model reads "per room per night" although the file never says so: blocked as a guess.
  const guessed = saveRateSheet(db, { ...base, lines: [{ room: 'Deluxe Double', price: 1850000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 1.850.000' }] });
  assert.equal(guessed.verification, 'needs_review');
  assert.deepEqual(guessed.issues, ['unit_not_stated']);
  // A price that is not the number in its own excerpt, and an unclear cell flagged by the model.
  const wrong = saveRateSheet(db, { ...base, lines: [{ room: 'Deluxe Double', price: 1580000, unit: null, excerpt: 'Deluxe Double | 1.850.000',
    unclear: 'Không rõ cột giá' }] });
  assert.deepEqual(wrong.issues.sort(), ['ai: Không rõ cột giá', 'price_not_in_excerpt', 'unit_missing'].sort());
  assert.equal(wrong.version, 2);

  const data = collectPushData(db, dirs);
  assert.equal(data.rateSheets.length, 0);
  assert.equal(data.localWarnings.find(item => item.kind === 'rate_sheet').code, 'RATE_SHEET_NEEDS_REVIEW');
  assert.throws(() => completeMailFile(db, { mailFileId: file.mail_file_id, outcome: 'needs_review' }), /REVIEW_REASON_REQUIRED/u);
  assert.equal(completeMailFile(db, { mailFileId: file.mail_file_id, outcome: 'needs_review', reason: 'Tệp không ghi đơn vị tính' }).status,
    'needs_review');

  // Two files, both clear, with another price for the same room and period: both sheets wait for a person.
  mail(db, dirs, root, { key: 'mail-3', name: 'GiaTA-A.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const other = wordFile(['KHÁCH SẠN SÔNG XANH ĐÀ NẴNG - GIÁ TA', 'Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm.'],
    [['Hạng phòng', 'Số khách', 'Giá'], ['Deluxe Double', '2', '1.950.000']]);
  mail(db, dirs, root, { key: 'mail-4', name: 'GiaTA-B.docx', bytes: other,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const files = claimMailFiles(db).files;
  for (const item of files) await readMailFile(db, dirs, item.mail_file_id);
  const first = saveRateSheet(db, sheetInput(files[0].mail_file_id));
  assert.equal(first.verification, 'unverified');
  const second = saveRateSheet(db, { ...sheetInput(files[1].mail_file_id),
    sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm.'], conditions: {},
    lines: [{ room: 'Deluxe Double', guests: 2, price: 1950000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 2 | 1.950.000' }] });
  assert.deepEqual([second.verification, second.issues, second.conflicts_with], ['needs_review', ['conflicting_source'], [first.id]]);
  assert.equal(listRateSheets(db).find(item => item.id === first.id).verification, 'needs_review');
  assert.equal(collectPushData(db, dirs).rateSheets.length, 0);

  // A person who compared the sheet with the file confirms that version; it is then sent.
  assert.throws(() => verifyRateSheet(db, { id: first.id, version: 9, confirmed: true }), /RATE_SHEET_VERSION_CONFLICT/u);
  verifyRateSheet(db, { id: first.id, version: 1, confirmed: true });
  const sent = collectPushData(db, dirs).rateSheets;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].verification, 'verified');
});

test('a picture of a rate table is read by OCR; a quote the OCR does not hold keeps the sheet in review', async t => {
  const { root, dirs, db } = store(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('synthetic picture of a rate table')]);
  mail(db, dirs, root, { key: 'mail-5', name: 'bang-gia.png', bytes: png, mime: 'image/png', body: 'Khách sạn Sông Xanh gửi ảnh bảng giá.' });
  const [file] = claimMailFiles(db).files;
  assert.equal(file.kind, 'image');
  const ocr = async () => ({ text: 'KHACH SAN SONG XANH\nTừ 01/01/2027 đến 30/04/2027 - VNĐ/phòng/đêm\nDeluxe Double 1.850.000', confidence: 91 });
  const read = await readMailFile(db, dirs, file.mail_file_id, { ocr });
  assert.equal(read.status, 'complete');
  const input = { source: { mailFileId: file.mail_file_id }, property: { name: 'Khách sạn Sông Xanh' }, rate_type: 'TA', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-04-30', sheet_excerpts: ['Từ 01/01/2027 đến 30/04/2027 - VNĐ/phòng/đêm'],
    lines: [{ room: 'Deluxe Double', price: 1850000, unit: 'phòng/đêm', excerpt: 'Deluxe Double 1.850.000' }] };
  assert.equal(saveRateSheet(db, input, { vision: true }).verification, 'unverified');
  const seen = saveRateSheet(db, { ...input, lines: [...input.lines,
    { room: 'Suite', price: 2900000, unit: 'phòng/đêm', excerpt: 'Suite 2.900.000' }] }, { vision: true });
  assert.equal(seen.verification, 'needs_review');
  assert.deepEqual(seen.issues, ['image_quote_not_in_ocr']);
  assert.throws(() => saveRateSheet(db, { ...input, lines: [{ room: 'Suite', price: 2900000, unit: 'phòng/đêm', excerpt: 'Suite 2.900.000' }] },
    { vision: false }), /EVIDENCE_EXCERPT_MISMATCH/u);
});

test('email files wait for their own approval in the live store', t => {
  const { db } = store(t, 'live');
  setSetting(db, 'mode', 'live');
  assert.equal(mailAiAllowed(db), false);
  assert.throws(() => claimMailFiles(db), /PARTNER_AI_APPROVAL_REQUIRED/u);
  setMailAi(db, true);
  assert.equal(mailAiAllowed(db), true);
});

const place = 'https://www.google.com/maps/place/Song+Xanh+Hotel/@16.0600,108.2400,17z/data=!3m1!4b1!4m6!3m5!1s0x314219:0x1a2b';
test('only a direct Google Maps place checked against the official site is kept and synced', async t => {
  const { root, dirs, db } = store(t);
  assert.equal(placeUrlIssue(place), null);
  assert.equal(placeUrlIssue('https://maps.google.com/?cid=1234567890123'), null);
  assert.equal(placeUrlIssue('https://www.google.com/maps/search/?api=1&query=Song%20Xanh&query_place_id=ChIJabc'), null);
  assert.equal(placeUrlIssue('https://maps.app.goo.gl/AbCdEf'), 'maps_short_link');
  assert.equal(placeUrlIssue('https://www.google.com/maps/search/Song+Xanh+Hotel'), 'maps_url_not_place');
  assert.equal(placeUrlIssue('https://example.test/maps/place/x/@1,2'), 'maps_url_not_google');

  mail(db, dirs, root, { key: 'mail-6', name: 'BangGia.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const { property_id: propertyId } = saveRateSheet(db, sheetInput(file.mail_file_id));
  const evidence = { official_url: 'https://songxanh.example.test/lien-he', official_name: 'Khách sạn Sông Xanh Đà Nẵng',
    official_address: '12 Võ Nguyên Giáp, Phước Mỹ, Sơn Trà, Đà Nẵng', maps_name: 'Sông Xanh Hotel Đà Nẵng',
    maps_address: '12 Võ Nguyên Giáp, Phước Mỹ, Sơn Trà, Đà Nẵng, Việt Nam', checked_at: '2026-12-02T09:00:00.000Z',
    queries: ['Khách sạn Sông Xanh Đà Nẵng'] };
  // Two branches share the name: no link, the hotel waits for a person.
  const ambiguous = savePropertyLocation(db, { propertyId, status: 'ambiguous', google_maps_url: null, evidence: null,
    candidates: [{ name: 'Sông Xanh Hotel Đà Nẵng', address: '12 Võ Nguyên Giáp' }, { name: 'Sông Xanh Hotel Đà Nẵng 2', address: '88 Bạch Đằng' }] });
  assert.deepEqual([ambiguous.status, ambiguous.google_maps_url], ['needs_review', null]);
  assert.equal(collectPushData(db, dirs).hotels[0].google_maps_url, undefined);
  // A place whose address differs from the official site is not kept.
  const moved = savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place,
    evidence: { ...evidence, maps_address: '88 Bạch Đằng, Hải Châu, Đà Nẵng' } });
  assert.deepEqual([moved.status, moved.issues], ['needs_review', ['maps_address_mismatch']]);
  const short = savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: 'https://maps.app.goo.gl/AbCdEf', evidence });
  assert.deepEqual(short.issues, ['maps_short_link']);
  // Matching name, address and province on both: the link is kept with its proof and synced as google_maps_url.
  // Another branch at a different address still holds back a hotel with no profile address, but is ruled out once
  // the partner's contract/profile pins the exact address.
  const otherBranch = [{ name: 'Khách sạn Sông Xanh', address: '88 Bạch Đằng, Hải Châu, Đà Nẵng' }];
  const blockedWithoutProfileAddress = savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place, evidence, candidates: otherBranch });
  assert.deepEqual([blockedWithoutProfileAddress.status, blockedWithoutProfileAddress.issues], ['needs_review', ['maps_other_branches']]);
  db.prepare('UPDATE properties SET address=? WHERE id=?').run('12 Võ Nguyên Giáp, Phước Mỹ, Sơn Trà, Đà Nẵng', propertyId);
  const matched = savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place, evidence, candidates: otherBranch });
  assert.deepEqual([matched.status, matched.google_maps_url, matched.issues], ['matched', place, []]);
  const hotel = collectPushData(db, dirs).hotels[0];
  assert.equal(hotel.google_maps_url, place);
  assert.deepEqual(hotel.google_maps_source, { method: 'web_verified', official_url: evidence.official_url, checked_at: evidence.checked_at });
  // A person's link is never replaced by the model.
  confirmPropertyLocation(db, { id: propertyId, google_maps_url: 'https://maps.google.com/?cid=1234567890123', confirmed: true });
  assert.equal(savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place, evidence }).unchanged, true);
  assert.equal(mapsForSync(db.prepare('SELECT * FROM properties WHERE id=?').get(propertyId)).google_maps_source.method, 'operator');
});

test('rate sheets are pushed apart from promotions, their file is uploaded once and a resend creates nothing new', async t => {
  const { root, dirs, db } = store(t);
  mail(db, dirs, root, { key: 'mail-7', name: 'BangGia-SongXanh-2027.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const { property_id: propertyId } = saveRateSheet(db, sheetInput(file.mail_file_id));
  savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place, evidence: {
    official_url: 'https://songxanh.example.test', official_name: 'Khách sạn Sông Xanh', official_address: '12 Võ Nguyên Giáp, Sơn Trà, Đà Nẵng',
    maps_name: 'Khách sạn Sông Xanh', maps_address: '12 Võ Nguyên Giáp, Sơn Trà, Đà Nẵng', checked_at: '2026-12-02T09:00:00.000Z', queries: ['Sông Xanh Đà Nẵng'] } });

  const data = collectPushData(db, dirs);
  assert.equal(data.rateSheets.length, 1);
  const [sheet] = data.rateSheets;
  assert.match(sheet.ref, /^zr:[0-9a-f]{24}:v1$/u);
  assert.equal(sheet.lines[0].source.excerpt, 'Deluxe Double | 2 | 1.850.000');
  assert.deepEqual(sheet.file, { ref: 'file:' + sha256(clearSheet).slice(0, 8), filename: 'BangGia-SongXanh-2027.docx',
    sha256: sha256(clearSheet), size_bytes: clearSheet.length,
    media_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  assert.equal(sheet.sources[0].channel, 'email');
  const [chunk] = buildPushChunks({ client_run_id: 'r1', namespace: 'ns', dry_run: true, hotels: data.hotels,
    contracts: [], rate_sheets: data.rateSheets });
  assert.equal(pushPayloadSchema.parse(chunk).rate_sheets.length, 1);
  assert.equal(chunk.hotels[0].google_maps_url, place);
  // Without rate sheets the payload keeps the shape older DIMO servers accept.
  assert.equal('rate_sheets' in buildPushChunks({ client_run_id: 'r2', namespace: 'ns', dry_run: true, hotels: data.hotels,
    contracts: [] })[0], false);

  const known = new Map();
  const pushes = [];
  const uploads = [];
  const fake = {
    pushSync: async payload => {
      pushes.push(payload);
      const items = (payload.rate_sheets ?? []).map(item => {
        const seen = known.get(item.external_id);
        const result = payload.dry_run ? 'WOULD_CREATE' : !seen ? 'UPLOAD_NEEDED' : seen === item.version ? 'UNCHANGED' : 'UPDATED';
        if (!payload.dry_run && !seen) known.set(item.external_id, item.version);
        return { ref: item.ref, kind: 'rate_sheet', result, ...(result === 'UPLOAD_NEEDED' ? { upload_id: 'up-1' } : {}) };
      });
      return { run_id: payload.dry_run ? null : 'run-' + pushes.length, counts: {}, items, pending: [] };
    },
    searchHotels: async () => ({ items: [], total: 0, page: 1, per_page: 100 }),
    uploadContract: async (id, bytes) => { uploads.push([id, sha256(bytes)]); return { result: { ref: sheet.ref, kind: 'rate_sheet', result: 'CREATED' } }; },
    getPending: async () => ({ items: [] }),
    listPromotions: async () => ({ items: [] }),
  };
  const secretStore = { read: async () => 'zlk_test.secret' };
  const dry = await pushToDimo(db, dirs, secretStore, { dryRun: true, clientFactory: () => fake });
  assert.equal(dry.items[0].result, 'WOULD_CREATE');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dimo_item_results").get().count, 0, 'a dry run writes nothing');
  const first = await pushToDimo(db, dirs, secretStore, { clientFactory: () => fake });
  assert.deepEqual(uploads, [['up-1', sha256(clearSheet)]]);
  assert.equal(first.uploads[0].ok, true);
  const saved = db.prepare("SELECT kind,external_id,result FROM dimo_item_results WHERE kind='rate_sheet'").get();
  assert.deepEqual({ ...saved }, { kind: 'rate_sheet', external_id: sheet.external_id, result: 'CREATED' });
  const resend = await pushToDimo(db, dirs, secretStore, { clientFactory: () => fake });
  assert.equal(resend.items[0].result, 'UNCHANGED');
  assert.equal(uploads.length, 1, 'the file is not uploaded again');
  assert.equal(pushes.at(-1).rate_sheets[0].ref, sheet.ref, 'same ref and version on resend');

  // DIMO keeps a sheet sent before 15/12/2026 "chờ duyệt" and answers UNCHANGED to the same version (DIMO, 17/12/2026).
  // Only a sheet a person confirmed goes again, as version + 1 under the same external_id; the local version stays.
  const local = db.prepare('SELECT id,version FROM rate_sheets').get();
  assert.throws(() => bumpRateSheetVersions(db, [local.id]), /RATE_SHEET_NOT_CONFIRMED/u, 'a sheet that passed checks only is not resent');
  verifyRateSheet(db, { id: local.id, version: local.version, confirmed: true });
  const { ensureProperty: addHotel } = await import('../src/properties.mjs');
  withOffer(db, addHotel(db, { name: 'Khách sạn Khác Có Ưu Đãi', province_city: 'Huế' }).id);
  assert.equal(collectPushData(db, dirs).hotels.length, 2, 'another hotel would go in a full push');
  assert.deepEqual(bumpRateSheetVersions(db, [local.id]), [local.id]);
  const again = await pushToDimo(db, dirs, secretStore, { rateSheetIds: [local.id], clientFactory: () => fake });
  const body = pushes.at(-1);
  assert.deepEqual(body.rate_sheets.map(item => [item.external_id, item.version, item.ref]),
    [[sheet.external_id, local.version + 1, sheet.ref.replace(/:v\d+$/u, ':v' + (local.version + 1))]]);
  assert.deepEqual(body.hotels.map(hotel => hotel.ref), [sheet.hotel_ref], 'only the hotel of that sheet');
  assert.deepEqual(body.contracts, []);
  assert.equal(again.items[0].result, 'UPDATED');
  assert.equal(db.prepare('SELECT version FROM rate_sheets WHERE id=?').get(local.id).version, local.version, 'the local version is kept');
  assert.equal(collectPushData(db, dirs).rateSheets[0].version, local.version + 1, 'later pushes keep the higher version');
});

test('contract v2 replies: a rate sheet waits for its hotel, Maps outcomes are kept, other stores stay out', async t => {
  const { root, dirs, db } = store(t);
  mail(db, dirs, root, { key: 'mail-8', name: 'BangGia-SongXanh-2027.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const { property_id: propertyId } = saveRateSheet(db, sheetInput(file.mail_file_id));
  savePropertyLocation(db, { propertyId, status: 'matched', google_maps_url: place, evidence: {
    official_url: 'https://songxanh.example.test', official_name: 'Khách sạn Sông Xanh', official_address: '12 Võ Nguyên Giáp, Sơn Trà, Đà Nẵng',
    maps_name: 'Khách sạn Sông Xanh', maps_address: '12 Võ Nguyên Giáp, Sơn Trà, Đà Nẵng', checked_at: '2026-12-02T09:00:00.000Z', queries: ['Sông Xanh Đà Nẵng'] } });
  const data = collectPushData(db, dirs);
  const hotelRef = data.hotels[0].ref;
  const sheetRef = data.rateSheets[0].ref;

  let pending = [];
  const uploads = [];
  const fake = {
    pushSync: async payload => {
      const ns = payload.namespace;
      pending = [
        { pending_id: 'pd-h', namespace: ns, kind: 'hotel', ref: hotelRef, reason: 'DUPLICATE', actions: ['LINK', 'SKIP'], seen_rowversion: 3,
          incoming: payload.hotels[0], dimo: { hotel_id: '214', name: 'Sông Xanh' }, waiting_items: 1, message: 'Trùng khách sạn?' },
        { pending_id: 'pd-r', namespace: ns, kind: 'rate_sheet', ref: sheetRef, hotel_ref: hotelRef, reason: 'WAIT_FOR_HOTEL', actions: [],
          incoming: payload.rate_sheets[0], message: 'Chờ khách sạn.' },
        { pending_id: 'pd-x', namespace: 'other-store', kind: 'hotel', ref: 'prop:x', reason: 'DUPLICATE', actions: ['SKIP'], message: 'Kho khác' },
      ];
      return { run_id: 'run-1', counts: { hotels_pending: 1, rate_sheets_pending: 1 }, pending, items: [
        { ref: hotelRef, kind: 'hotel', result: 'PENDING', pending_id: 'pd-h', message: 'Chờ' },
        { ref: sheetRef, kind: 'rate_sheet', result: 'PENDING', pending_id: 'pd-r', message: 'Chờ khách sạn' }] };
    },
    decidePending: async (id, body) => {
      if (id === 'pd-h') {
        assert.deepEqual(body, { action: 'LINK', seen_rowversion: 3 });
        pending = [{ pending_id: 'pd-m', namespace: pending[0].namespace, kind: 'hotel_maps', ref: hotelRef, reason: 'MAPS_CHANGED',
          actions: ['OVERWRITE', 'SKIP'], seen_rowversion: 5, incoming: { google_maps_url: place, google_maps_source: { method: 'web_verified' } },
          dimo: { hotel_id: '214', name: 'Sông Xanh', google_maps_url: 'https://www.google.com/maps/place/Old/@16,108,17z', google_maps_source: null },
          message: 'Link Maps trên DIMO do người nhập khác link mới.' }];
        return { results: [
          { ref: hotelRef, kind: 'hotel', result: 'LINKED', dimo_id: '214', maps_result: 'PENDING', maps_pending_id: 'pd-m', message: 'Đã liên kết' },
          { ref: sheetRef, kind: 'rate_sheet', result: 'UPLOAD_NEEDED', upload_id: 'up-9', message: 'Cần tệp' }] };
      }
      pending = [];
      return { results: [{ ref: hotelRef, kind: 'hotel_maps', result: 'OVERWRITTEN', dimo_id: '214', message: 'Đã ghi đè link' }] };
    },
    uploadContract: async (id, bytes) => {
      uploads.push([id, sha256(bytes)]);
      return { result: { ref: sheetRef, kind: 'rate_sheet', result: 'CREATED', message: 'Đã tạo' } };
    },
    getPending: async () => ({ items: pending }),
    listPromotions: async () => ({ items: [] }),
    // Listed under a name the tool's own check does not match, so DIMO's DUPLICATE question is what gets tested.
    searchHotels: async () => ({ items: [{ hotel_id: '214', name: 'Blue River Hotel', province_city: data.hotels[0].province_city }], total: 1, page: 1, per_page: 100 }),
  };
  const secretStore = { read: async () => 'zlk_test.secret' };
  const options = { clientFactory: () => fake };
  const run = await pushToDimo(db, dirs, secretStore, options);
  assert.deepEqual(run.pending.map(item => item.pending_id), ['pd-h', 'pd-r'], 'pending of another store is not shown');
  assert.deepEqual(readCachedPending(db).map(item => item.pending_id), ['pd-h', 'pd-r']);
  const page = dimoPendingPageMarkup({ items: run.pending }, { tab: 'rate_sheet' });
  assert.ok(page.includes('Bảng giá (1)'));
  assert.match(page, /Giá TA/u);

  // Linking the hotel releases the waiting rate sheet: its file goes up with the upload_id DIMO gave.
  const linked = await decideDimoPending(db, dirs, secretStore, 'pd-h', { action: 'LINK', seen_rowversion: 3 }, options);
  assert.deepEqual(uploads, [['up-9', sha256(clearSheet)]]);
  assert.equal(linked.results[1].result, 'CREATED');
  const hotelRow = () => ({ ...db.prepare('SELECT kind,result,maps_result,maps_pending_id FROM dimo_item_results WHERE ref=?').get(hotelRef) });
  assert.deepEqual(hotelRow(), { kind: 'hotel', result: 'LINKED', maps_result: 'PENDING', maps_pending_id: 'pd-m' });
  const mapsCard = dimoPendingPageMarkup({ items: linked.pending }, { tab: 'hotel' });
  assert.match(mapsCard, /Link Google Maps/u);
  assert.match(mapsCard, /target="_blank" rel="noopener noreferrer"/u);
  assert.match(mapsCard, /data-rowversion="5"/u);

  // The Maps decision updates the hotel row; it does not become a row of its own.
  await decideDimoPending(db, dirs, secretStore, 'pd-m', { action: 'OVERWRITE', seen_rowversion: 5 }, options);
  assert.deepEqual(hotelRow(), { kind: 'hotel', result: 'LINKED', maps_result: 'OVERWRITTEN', maps_pending_id: null });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dimo_item_results').get().n, 2);

  const summary = dimoPushResultMarkup({ counts: { rate_sheets_created: 1, rate_sheets_would_update: 1 }, items: [
    { ref: hotelRef, kind: 'hotel', result: 'LINKED', maps_result: 'NOT_PLACE', warnings: ['MAPS_URL_NOT_PLACE'], message: 'Đã liên kết' }] });
  assert.match(summary, /1 bảng giá mới/u);
  assert.match(summary, /DIMO không nhận 1 link Google Maps/u);

  // A row DIMO would reject stays local with a warning instead of failing the whole batch.
  db.prepare('UPDATE rate_sheet_lines SET occupancy=?').run('x'.repeat(60));
  const invalid = collectPushData(db, dirs);
  assert.equal(invalid.rateSheets.length, 0);
  assert.equal(invalid.localWarnings.find(item => item.kind === 'rate_sheet').code, 'RATE_SHEET_INVALID');

  // An open-ended table ("Từ 01/01/2027", no end) is not sent through API v2: it stays local and goes to DIMO by CSV v3.
  db.prepare('UPDATE rate_sheet_lines SET occupancy=NULL, stay_end=NULL').run();
  const open = collectPushData(db, dirs);
  assert.equal(open.rateSheets.length, 0);
  assert.equal(open.localWarnings.find(item => item.kind === 'rate_sheet').code, 'RATE_SHEET_OPEN_PERIOD');
});

test('collectPushData defaults missing room-rate unit to phòng/đêm instead of RATE_SHEET_INVALID', async t => {
  const { root, dirs, db } = store(t);
  const noUnit = wordFile(['BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG XANH', 'Áp dụng từ 01/01/2027 đến 30/04/2027. Giá VNĐ đã gồm VAT.'],
    [['Hạng phòng', 'Giá'], ['Deluxe Double', '1.850.000']]);
  mail(db, dirs, root, { key: 'mail-unit-default', name: 'BangGia-NoUnit-2027.docx', bytes: noUnit,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const { id } = saveRateSheet(db, {
    source: { mailFileId: file.mail_file_id },
    property: { name: 'Khách sạn Sông Xanh' },
    rate_type: 'TA',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-04-30',
    sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Giá VNĐ đã gồm VAT.'],
    lines: [{ room: 'Deluxe Double', price: 1850000, currency: 'VND', unit: null, excerpt: 'Deluxe Double | 1.850.000' }],
  });
  db.prepare("UPDATE rate_sheets SET verification='verified' WHERE id=?").run(id);
  const data = collectPushData(db, dirs);
  assert.equal(data.rateSheets.length, 1);
  assert.equal(data.rateSheets[0].lines[0].unit, 'phòng/đêm');
  assert.equal(data.localWarnings.some(item => item.code === 'RATE_SHEET_INVALID'), false);
});

test('a rate sheet attached in an approved Zalo group is saved with its group, message and file as the source', async t => {
  const { addGroup, ingest } = await import('../src/database.mjs');
  const { readAttachmentDocument } = await import('../src/documents.mjs');
  const { dirs, db } = store(t);
  addGroup(db, { id: 'hotel', name: 'Sông Xanh - DIMO', openApproved: true });
  const group = db.prepare("SELECT * FROM groups WHERE id='hotel'").get();
  ingest(db, dirs, group, { checkpoint: { tail: 'f1' }, events: [{ source: 'mock', accountId: 'synthetic', groupId: 'hotel', sourceId: 'f1',
    kind: 'document', text: 'Khách sạn Sông Xanh gửi bảng giá TA 2027', sentAt: '2026-11-30T03:00:00.000Z',
    attachments: [{ kind: 'document', name: 'GiaTA.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: clearSheet }] }] });
  const message = db.prepare('SELECT id FROM messages').get();
  const attachment = db.prepare('SELECT id FROM attachments').get();
  await readAttachmentDocument(db, dirs, attachment.id);
  const input = { ...sheetInput(0), groupId: 'hotel', source: { messageId: message.id, attachmentId: attachment.id } };
  assert.throws(() => saveRateSheet(db, { ...input, groupId: 'other' }), /EVIDENCE_SCOPE_MISMATCH/u);
  const saved = saveRateSheet(db, input);
  assert.equal(saved.verification, 'unverified');
  const [sheet] = listRateSheets(db);
  assert.deepEqual([sheet.sources[0].source_kind, sheet.sources[0].group_id, sheet.sources[0].message_id], ['attachment', 'hotel', message.id]);
  assert.equal(collectPushData(db, dirs).rateSheets[0].sources[0].channel, 'zalo');
  // The v3 export reads the text of a Zalo file from ocr_text: attachments have no doc_text column.
  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
  assert.equal(exported.ok, true, JSON.stringify(exported.validation?.issues ?? exported.preErrors));
  assert.ok(validateCsvText(exported.csv).records.some(r => r.record_type === 'ROOM_RATE'));
});

test('bundled combos and add-on services are flagged as package_not_room_rate, separated in UI, and blocked from DIMO room push', async t => {
  const kind = line => rateLineKind(line).kind;
  const field = line => rateLineKind(line).field;
  // Combos and packages: all-in bundle prices.
  assert.equal(kind({ room: 'Combo "An" (Phòng tập thể từ 5 khách/phòng, 2N1Đ)', unit: 'khách/combo 2N1Đ' }), 'combo');
  assert.equal(kind({ room: 'Combo "Vui" (Phòng tập thể 12 khách/phòng, 2N1Đ)', unit: 'khách/combo 2N1Đ' }), 'combo');
  assert.equal(kind({ room: 'Gói dịch vụ nghỉ dưỡng 2N1Đ', unit: 'khách/gói' }), 'combo');
  assert.equal(kind({ room: 'Package Honeymoon', unit: 'phòng' }), 'combo');
  assert.equal(kind({ room: 'Vé cáp treo kèm phòng', unit: 'khách' }), 'combo');
  // Surcharges and add-ons: contract data DIMO keeps, each to its conditions field.
  assert.equal(field({ room: 'Giường phụ', unit: 'giường/đêm' }), 'extra_bed');
  assert.equal(field({ room: 'Extra bed (gồm ăn sáng)', unit: 'giường/đêm' }), 'extra_bed');
  assert.equal(field({ room: 'Người lớn thứ 3', unit: 'khách/đêm' }), 'extra_bed');
  assert.equal(field({ room: 'Trẻ em 6-11 tuổi', unit: 'khách/đêm' }), 'children');
  assert.equal(field({ room: 'Phụ thu Tết Nguyên Đán', unit: 'phòng/đêm' }), 'surcharge');
  assert.equal(field({ room: 'Phụ thu Gala Dinner', unit: 'khách/suất' }), 'surcharge');
  assert.equal(field({ room: 'Gala dinner bắt buộc 24/12', unit: 'khách' }), 'surcharge');
  assert.equal(field({ room: 'Ăn sáng thêm', unit: 'suất' }), 'other');
  assert.equal(field({ room: 'Đưa đón sân bay', unit: 'xe/lượt' }), 'other');
  assert.equal(field({ room: 'Đậu xe ô tô', unit: 'xe/đêm' }), 'other');
  // Real room prices that the old keywords could catch.
  for (const line of [
    { room: 'Deluxe Double', unit: 'phòng/đêm' }, { room: 'DORM', unit: 'phòng/đêm' },
    { room: 'ROH (Superior/Deluxe >=10 phòng)', unit: 'phòng/đêm' }, { room: 'Deluxe kèm bữa sáng', unit: 'phòng/đêm' },
    { room: 'Nghỉ dưỡng Villa Hồ Bơi', unit: 'căn/đêm' }, { room: 'Superior', unit: 'suất' }, { room: 'Bungalow', unit: 'lượt' },
    { room: 'Standard', unit: 'phòng/đêm/bữa sáng' }, { room: 'Suite Gia Đình (gồm ăn sáng)', unit: 'phòng/đêm' },
    { room: 'Phòng Gói Gọn Twin', unit: 'phòng/đêm' }, { room: 'Deluxe Trẻ Em Ở Chung', unit: 'phòng/đêm' },
  ]) assert.equal(kind(line), 'room', line.room + ' | ' + line.unit);

  const { root, dirs, db } = store(t);
  const comboDoc = wordFile([
    'GÓI DỊCH VỤ KHU TẬP THỂ KHÁCH SẠN SÔNG XANH 2N1Đ',
    'Áp dụng từ 01/01/2027 đến 31/12/2027 · Đơn vị tính: VNĐ/người lớn',
  ], [
    ['Gói combo', 'Giá'],
    ['Combo An (từ 5 khách/phòng)', '1.190.000 VNĐ/người lớn'],
    ['Combo Vui (12 khách/phòng)', '1.090.000 VNĐ/người lớn'],
  ]);
  mail(db, dirs, root, { key: 'mail-combo', name: 'SongXanh-Combo-2027.docx', bytes: comboDoc,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const saved = saveRateSheet(db, {
    property: { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' },
    source: { mailFileId: file.mail_file_id },
    rate_type: 'TA',
    title: 'Gói dịch vụ khu tập thể 2N1Đ (Combo An & Vui)',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-12-31',
    sheet_excerpts: ['GÓI DỊCH VỤ KHU TẬP THỂ KHÁCH SẠN SÔNG XANH 2N1Đ', 'Áp dụng từ 01/01/2027 đến 31/12/2027 · Đơn vị tính: VNĐ/người lớn'],
    lines: [
      { room: 'Combo "An" (Phòng tập thể từ 5 khách/phòng, 2N1Đ)', guests: 1, meal_plan: 'FB', price: 1190000, currency: 'VND',
        unit: 'khách/combo 2N1Đ', stay_start: '2027-01-01', stay_end: '2027-12-31',
        excerpt: 'Combo An (từ 5 khách/phòng) | 1.190.000 VNĐ/người lớn' },
    ],
  });
  assert.equal(saved.verification, 'needs_review');
  assert.ok(saved.issues.includes('package_not_room_rate'));

  const [sheet] = listRateSheets(db);
  const html = hotelRatesMarkup({ rateSheets: [sheet] });
  assert.match(html, /Gói combo \/ dịch vụ kèm · Đoàn tập thể \(GIT\) · không phải hạng phòng/u);
  assert.match(html, /<th>Gói combo \/ dịch vụ kèm<\/th>/u);
  assert.doesNotMatch(html, /<th>Hạng phòng<\/th>/u);
  assert.doesNotMatch(html, /data-rate-action="verify"/u);

  const push = collectPushData(db, dirs);
  assert.equal(push.rateSheets.length, 0);
  assert.equal(push.localWarnings.find(w => w.kind === 'rate_sheet').code, 'RATE_SHEET_PACKAGE_NOT_ROOM');
});

test('Deluxe, extra bed and combo: DIMO gets the Deluxe rate with the extra bed in its conditions and a CSV v3 CHARGE, never the combo', async t => {
  const { root, dirs, db } = store(t);
  const doc = wordFile([
    'BẢNG GIÁ KHÁCH SẠN SÔNG XANH 2027',
    'Áp dụng từ 01/01/2027 đến 31/12/2027 · Đơn vị tính: VNĐ',
  ], [
    ['Hạng phòng', 'Giá'],
    ['Deluxe Double', '1.500.000 VNĐ/phòng/đêm'],
    ['Giường phụ (gồm ăn sáng)', '450.000 VNĐ/giường/đêm'],
    ['Combo An (từ 5 khách/phòng)', '1.190.000 VNĐ/người lớn'],
  ]);
  mail(db, dirs, root, { key: 'mail-mixed', name: 'SongXanh-2027.docx', bytes: doc,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: 'Khách sạn Sông Xanh' });
  const [file] = claimMailFiles(db).files;
  await readMailFile(db, dirs, file.mail_file_id);
  const saved = saveRateSheet(db, {
    property: { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' },
    source: { mailFileId: file.mail_file_id },
    rate_type: 'TA', title: 'Bảng giá 2027', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-12-31',
    sheet_excerpts: ['BẢNG GIÁ KHÁCH SẠN SÔNG XANH 2027', 'Áp dụng từ 01/01/2027 đến 31/12/2027 · Đơn vị tính: VNĐ'],
    lines: [
      { room: 'Deluxe Double', guests: 2, price: 1500000, currency: 'VND', unit: 'phòng/đêm',
        stay_start: '2027-01-01', stay_end: '2027-12-31', excerpt: 'Deluxe Double | 1.500.000 VNĐ/phòng/đêm' },
      { room: 'Giường phụ (gồm ăn sáng)', price: 450000, currency: 'VND', unit: 'giường/đêm',
        stay_start: '2027-01-01', stay_end: '2027-12-31', excerpt: 'Giường phụ (gồm ăn sáng) | 450.000 VNĐ/giường/đêm' },
      { room: 'Combo An (từ 5 khách/phòng)', guests: 1, price: 1190000, currency: 'VND', unit: 'khách/combo 2N1Đ',
        stay_start: '2027-01-01', stay_end: '2027-12-31', excerpt: 'Combo An (từ 5 khách/phòng) | 1.190.000 VNĐ/người lớn' },
    ],
  });
  assert.ok(saved.issues.includes('package_not_room_rate'));
  assert.ok(saved.issues.includes('surcharge_not_room_rate'));
  // The sheet stays a room rate sheet: room table, combo and surcharge rows tagged, verify button available.
  const html = hotelRatesMarkup({ rateSheets: listRateSheets(db) });
  assert.match(html, /<th>Hạng phòng<\/th>/u);
  assert.match(html, /Gói combo · không phải hạng phòng/u);
  assert.match(html, /Phụ thu \/ dịch vụ kèm/u);
  assert.match(html, /data-rate-action="verify"/u);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });

  const push = collectPushData(db, dirs);
  assert.equal(push.rateSheets.length, 1, JSON.stringify(push.localWarnings));
  assert.deepEqual(push.rateSheets[0].lines.map(line => line.room), ['Deluxe Double']);
  assert.equal(push.rateSheets[0].lines[0].conditions.extra_bed, 'Giường phụ (gồm ăn sáng): 450.000 ₫/giường/đêm');
  const [chunk] = buildPushChunks({ client_run_id: 'r1', namespace: 'ns', dry_run: true, hotels: push.hotels,
    contracts: [], rate_sheets: push.rateSheets });
  assert.equal(pushPayloadSchema.parse(chunk).rate_sheets[0].lines[0].conditions.extra_bed, 'Giường phụ (gồm ăn sáng): 450.000 ₫/giường/đêm');
  const warning = push.localWarnings.find(w => w.code === 'RATE_SHEET_PACKAGE_LINES_SKIPPED');
  assert.match(warning.message, /1 dòng là gói combo[\s\S]*Combo An/u);
  assert.doesNotMatch(warning.message, /Giường phụ/u);

  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh_dn', expectedName: 'Khách sạn Sông Xanh' });
  assert.equal(exported.ok, true, JSON.stringify(exported.validation.issues));
  const records = validateCsvText(exported.csv).records;
  const rates = records.filter(r => r.record_type === 'ROOM_RATE');
  assert.deepEqual(rates.map(r => r.payload.amount), ['1500000']);
  assert.ok(rates.every(r => !/combo|giường phụ/iu.test(JSON.stringify(r.payload))), 'no ROOM_RATE for the combo or extra bed');
  const charges = records.filter(r => r.record_type === 'CHARGE');
  assert.equal(charges.length, 1);
  assert.equal(charges[0].payload.charge_type, 'EXTRA_BED');
  assert.equal(charges[0].payload.amount, '450000');
  assert.equal(charges[0].payload.charge_unit, 'PER_BED_PER_NIGHT');
  assert.equal(charges[0].payload.effective_state, 'CANDIDATE');
  assert.equal(charges[0].payload.source_excerpt, 'Giường phụ (gồm ăn sáng) | 450.000 VNĐ/giường/đêm');
  // The combo is a REVIEW_ITEM of kind SCOPE: subject and description_vi say it was left out.
  const comboReview = records.find(r => r.record_type === 'REVIEW_ITEM' && /Gói combo/u.test(r.payload.subject));
  assert.equal(comboReview.payload.kind, 'SCOPE');
  assert.match(comboReview.payload.description_vi, /Combo An[\s\S]*không được xuất thành dòng giá phòng/u);
  // DIMO's own validator (vendor/dimo/hotel_contract_v3.py) accepts the file.
  const python = detectPython();
  if (!python) t.diagnostic('Python 3 not installed: DIMO validator not run');
  else {
    const [checked] = runVendorValidator(python, [{ name: 'deluxe-extra-bed-combo', csv: exported.csv }]);
    assert.deepEqual(checked.issues, []);
    assert.equal(checked.records, records.length);
  }
});

test('hotelRatesMarkup merges split-season rows with identical price into one visual row and drops redundant season dates', () => {
  const html = hotelRatesMarkup({
    rateSheets: [{
      id: 7, rate_type: 'CONTRACT', title: 'Bảng giá 2027', file_name: 'tgt.jpg', version: 1, verification: 'verified', issues: [],
      lines: [
        { room: 'Superior Double', guests: null, occupancy: '1 giường 1.6m', meal_plan: 'BB', price: 620000, currency: 'VND', unit: 'phòng/đêm',
          stay_start: '2027-01-01', stay_end: '2027-04-24', season: 'Thấp điểm (01/01-24/04/2027)', day_type: 'all', days: null,
          conditions: {}, excerpt: 'SUPERIOR DOUBLE | 620.000 | 850.000', status: 'ok', issues: [] },
        { room: 'Superior Double', guests: null, occupancy: '1 giường 1.6m', meal_plan: 'BB', price: 850000, currency: 'VND', unit: 'phòng/đêm',
          stay_start: '2027-04-25', stay_end: '2027-08-31', season: 'Cao điểm (25/04-31/08/2027)', day_type: 'all', days: null,
          conditions: {}, excerpt: 'SUPERIOR DOUBLE | 620.000 | 850.000', status: 'ok', issues: [] },
        { room: 'Superior Double', guests: null, occupancy: '1 giường 1.6m', meal_plan: 'BB', price: 620000, currency: 'VND', unit: 'phòng/đêm',
          stay_start: '2027-09-01', stay_end: '2027-12-31', season: 'Thấp điểm (01/09-31/12/2027)', day_type: 'all', days: null,
          conditions: {}, excerpt: 'SUPERIOR DOUBLE | 620.000 | 850.000', status: 'ok', issues: [] },
      ],
    }],
  });
  const bodyRows = html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].match(/<tr(?:\s|>)/g) ?? [];
  assert.equal(bodyRows.length, 2, 'split Low Season merges into one row beside High Season');
  assert.match(html, /01\/01\/2027 – 24\/04\/2027<br>01\/09\/2027 – 31\/12\/2027<br><small class="subtle">Thấp điểm<\/small>/u);
  assert.match(html, /25\/04\/2027 – 31\/08\/2027<br><small class="subtle">Cao điểm<\/small>/u);
  assert.doesNotMatch(html, /Thấp điểm \(01\/01/u);
  assert.doesNotMatch(html, /Cao điểm \(25\/04/u);
});

const priceMessage = [
  '🏨 KHÁCH SẠN SÔNG XANH - 5⭐', '📅 Giai đoạn lưu trú: 01/11/2026 - 31/12/2027',
  '💰 BẢNG GIÁ THẤP ĐIỂM (Giá phòng/đêm Trong tuần / Thứ 6,7):', '🔹 Deluxe King/Twin: 1.400k | 1.700k',
  '🔹 Deluxe Suite: 1.900k | 2.200k', '• Ăn sáng buffet, đã gồm VAT',
].join('\n');
const messageLines = ['Deluxe King/Twin: 1.400k | 1.700k', 'Deluxe Suite: 1.900k | 2.200k'].flatMap((excerpt, index) =>
  [['weekday', 'Trong tuần', [1400000, 1900000]], ['weekend', 'Thứ 6, 7', [1700000, 2200000]]].map(([day_type, days, prices]) =>
    ({ room: excerpt.split(':')[0], price: prices[index], unit: 'phòng/đêm', day_type, days, excerpt })));
async function messageStore(t, text = priceMessage) {
  const { addGroup, ingest } = await import('../src/database.mjs');
  const { dirs, db } = store(t);
  addGroup(db, { id: 'agency', name: 'Nhóm đại lý mẫu', openApproved: true });
  const group = db.prepare("SELECT * FROM groups WHERE id='agency'").get();
  ingest(db, dirs, group, { checkpoint: { tail: 'm1' }, events: [{ source: 'mock', accountId: 'synthetic', groupId: 'agency', sourceId: 'm1',
    kind: 'text', text, sentAt: '2026-11-24T04:00:00.000Z', attachments: [] }] });
  const messageId = db.prepare('SELECT id FROM messages').get().id;
  return { dirs, db, messageId, input: { groupId: 'agency', source: { messageId }, property: { name: 'Khách sạn Sông Xanh', province_city: 'Ninh Bình' },
    rate_type: 'TA', currency: 'VND', stay_start: '2026-11-01', stay_end: '2027-12-31',
    sheet_excerpts: ['Giai đoạn lưu trú: 01/11/2026 - 31/12/2027', 'Giá phòng/đêm Trong tuần / Thứ 6,7'],
    conditions: { inclusions: 'Ăn sáng buffet', taxes_fees: 'Đã gồm VAT' }, lines: messageLines } };
}

test('prices typed in a Zalo message become a rate sheet that reaches DIMO through CSV v3', async t => {
  const { dirs, db, messageId, input } = await messageStore(t);
  assert.throws(() => saveRateSheet(db, { ...input, groupId: 'other' }), /EVIDENCE_SCOPE_MISMATCH/u);
  assert.throws(() => saveRateSheet(db, { ...input, lines: [{ ...messageLines[0], excerpt: 'Deluxe King/Twin: 1.300k' }] }), /EVIDENCE_EXCERPT_MISMATCH/u);
  const saved = saveRateSheet(db, input);
  assert.equal(saved.verification, 'unverified', JSON.stringify(saved.issues));
  assert.equal(saveRateSheet(db, input).change, 'unchanged');
  const [sheet] = listRateSheets(db);
  assert.deepEqual([sheet.sources.length, sheet.sources[0].source_kind, sheet.sources[0].message_id], [1, 'message', messageId]);
  assert.equal(sheet.file_name, 'Tin nhắn Zalo 24-11-2026.txt');
  assert.deepEqual([rateSheetMessage(db, sheet).text, rateSheetMessage(db, sheet).changed], [priceMessage, false]);

  // The API needs a file for every rate sheet, so the push leaves it out and says which way it goes.
  const push = collectPushData(db, dirs);
  assert.equal(push.rateSheets.length, 0);
  assert.ok(push.localWarnings.some(item => item.code === 'RATE_SHEET_FROM_MESSAGE'));

  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
  assert.equal(exported.ok, true, JSON.stringify(exported.validation?.issues ?? exported.preErrors));
  const records = validateCsvText(exported.csv).records;
  assert.deepEqual(records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.payload.amount).sort(), ['1400000', '1700000', '1900000', '2200000']);
  assert.equal(records.find(r => r.record_type === 'SOURCE_DOCUMENT').payload.source_url, 'zl-dimo://message/' + messageId);

  const html = hotelRatesMarkup({ rateSheets: [{ ...sheet, message: rateSheetMessage(db, sheet) }] });
  assert.match(html, /Tin nhắn gốc[\s\S]*Giai đoạn lưu trú/u);
  assert.match(html, /Xác nhận đúng với tin nhắn/u);
  assert.doesNotMatch(html, /data-file-open|style=/u);
});

test('a message that does not state the unit goes out per room per night with a note (DIMO 15/12/2026), and an edited message updates its own sheet', async t => {
  const { db, input } = await messageStore(t, priceMessage.replace('Giá phòng/đêm', 'Giá'));
  const unclear = { ...input, sheet_excerpts: input.sheet_excerpts.slice(0, 1) };
  const saved = saveRateSheet(db, unclear);
  assert.equal(saved.verification, 'needs_review');
  assert.deepEqual(saved.issues, ['unit_not_stated']);
  db.prepare('UPDATE messages SET body=?,revision=revision+1').run(priceMessage);
  assert.equal(rateSheetMessage(db, listRateSheets(db)[0]).changed, true);
  // DIMO's rule of 15/12/2026: a room price with no unit is per room per night, with that said in its conditions.
  const rates = () => {
    const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
    assert.equal(exported.ok, true, JSON.stringify(exported.validation?.issues ?? exported.preErrors));
    const records = validateCsvText(exported.csv).records;
    const roomRates = records.filter(r => r.record_type === 'ROOM_RATE');
    return { states: [...new Set(roomRates.map(r => r.payload.effective_state))],
      days: [...new Set(roomRates.map(r => r.payload.days_of_week))],
      unit: roomRates.every(r => r.payload.charge_unit === 'ROOM_NIGHT' && /Hợp đồng không ghi đơn vị, mặc định phòng\/đêm\./u.test(r.payload.conditions)),
      note: records.some(r => r.record_type === 'REVIEW_ITEM' && /người vận hành xác nhận/u.test(r.payload.subject)) };
  };
  assert.deepEqual(rates(), { states: ['CANDIDATE'], days: [null, 'FRI,SAT'], unit: true, note: false });
  verifyRateSheet(db, { id: saved.id, version: 1, confirmed: true });
  assert.deepEqual(rates(), { states: ['CANDIDATE'], days: [null, 'FRI,SAT'], unit: true, note: true });
  const updated = saveRateSheet(db, input);
  assert.deepEqual([updated.id, updated.change, updated.version, updated.verification], [saved.id, 'updated', 2, 'needs_review']);
  assert.equal(listRateSheets(db).length, 1);
  assert.equal(rateSheetMessage(db, listRateSheets(db)[0]).changed, false);
});

test('a price with no currency is VND from 10.000 up, with a note; a smaller amount stays blocked (DIMO 17/12/2026)', async t => {
  const text = priceMessage + '\n🔹 Phòng Mẫu: 45';
  const { db, input } = await messageStore(t, text);
  const saved = saveRateSheet(db, { ...input, currency: null,
    lines: [...messageLines.map(line => ({ ...line, currency: null })),
      { room: 'Phòng Mẫu', price: 45, unit: 'phòng/đêm', day_type: 'weekday', days: 'Trong tuần', excerpt: 'Phòng Mẫu: 45' }] });
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
  assert.equal(exported.ok, true, JSON.stringify(exported.validation?.issues ?? exported.preErrors));
  const rates = validateCsvText(exported.csv).records.filter(record => record.record_type === 'ROOM_RATE');
  const row = amount => rates.find(rate => rate.payload.amount === amount).payload;
  for (const amount of ['1400000', '1700000', '1900000', '2200000']) {
    assert.deepEqual([row(amount).effective_state, row(amount).currency], ['CANDIDATE', 'VND'], amount);
    assert.match(row(amount).conditions, /Hợp đồng không ghi đơn vị tiền; DIMO coi là VND\./u);
    assert.ok(row(amount).raw_amount_text, 'the amount as written is kept');
  }
  assert.equal(row('45').effective_state, 'BLOCKED', 'an amount under 10.000 may be USD');
  assert.match(row('45').blocked_reason, /đơn vị tiền tệ/u);
  assert.doesNotMatch(row('45').conditions ?? '', /DIMO coi là VND/u);
});

test('the CSV of a message sheet has every field DIMO requires and ties its notes to the price rows', async t => {
  const { db, input } = await messageStore(t, priceMessage.replace('📅 Giai đoạn lưu trú: 01/11/2026 - 31/12/2027\n', '').replace('Giá phòng/đêm', 'Giá'));
  const saved = saveRateSheet(db, { ...input, stay_start: null, stay_end: null, rate_type: 'CONTRACT', sheet_excerpts: ['Giá Trong tuần / Thứ 6,7'] });
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true });
  const read = () => {
    const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
    assert.equal(exported.ok, true, JSON.stringify(exported.validation?.issues ?? exported.preErrors));
    const records = validateCsvText(exported.csv).records;
    const of = type => records.filter(record => record.record_type === type);
    return { source: of('SOURCE_DOCUMENT')[0], rates: of('ROOM_RATE'), reviews: of('REVIEW_ITEM') };
  };
  const { source, rates, reviews } = read();
  const { page_count, sequence_no, title, language, validity_note, signed_status, inclusion, market_scope, document_kind } = source.payload;
  assert.deepEqual({ page_count, sequence_no, language, validity_note, signed_status, inclusion, document_kind }, { page_count: 1, sequence_no: 1, language: 'vi',
    validity_note: 'Tin nhắn không ghi thời hạn', signed_status: 'NOT_A_CONTRACT', inclusion: 'IMPORTABLE', document_kind: 'RATE_SHEET' });
  assert.ok(title);
  assert.notEqual(market_scope, 'FOREIGN_MARKET');

  const ids = list => list.map(record => record.record_id).sort();
  const weekdays = rates.filter(rate => rate.payload.day_applicability === 'WEEKDAY');
  const related = pattern => reviews.find(review => pattern.test(review.payload.subject))?.payload.related_records.filter(id => id !== source.record_id).sort();
  assert.ok(rates.every(rate => rate.payload.source_excerpt));
  assert.deepEqual(related(/người vận hành xác nhận/u), ids(rates));
  assert.deepEqual(related(/chưa nêu thứ cụ thể/u), ids(weekdays));
  assert.match(reviews.find(review => /chưa nêu thứ/u.test(review.payload.subject)).payload.description_vi, /mọi đêm, kể cả cuối tuần/u);
  assert.ok(weekdays.every(rate => rate.payload.days_of_week === null));
  assert.ok(rates.every(rate => /stay_period_missing/u.test(rate.payload.blocked_reason)), 'a price without dates stays blocked even when confirmed');

  // The operator says what "trong tuần" means; the answer holds for this version of the sheet only.
  const shown = () => hotelRatesMarkup({ rateSheets: [getRateSheet(db, saved.id)] });
  assert.match(shown(), /data-weekday="1"/u);
  verifyRateSheet(db, { id: saved.id, version: saved.version, confirmed: true, weekdaySunThu: true });
  const answered = read();
  assert.deepEqual([...new Set(answered.rates.map(rate => rate.payload.day_applicability + ' ' + rate.payload.days_of_week))].sort(),
    ['WEEKDAY SUN,MON,TUE,WED,THU', 'WEEKEND FRI,SAT']);
  assert.ok(!answered.reviews.some(review => /chưa nêu thứ/u.test(review.payload.subject)));
  assert.doesNotMatch(shown(), /data-weekday/u);
  db.prepare('UPDATE rate_sheets SET version=version+1 WHERE id=?').run(saved.id);
  assert.equal(getRateSheet(db, saved.id).weekday_days, null);
});

test('prices in a message for foreign guests are not exported', async t => {
  const { db, input } = await messageStore(t, priceMessage + '\nChỉ áp dụng khách quốc tế');
  const saved = saveRateSheet(db, input);
  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: 'h_song_xanh', expectedName: 'Khách sạn Sông Xanh' });
  const records = validateCsvText(exported.csv).records;
  assert.ok(!records.some(record => ['SOURCE_DOCUMENT', 'ROOM_RATE'].includes(record.record_type)));
  assert.ok(records.some(record => record.record_type === 'REVIEW_ITEM' && /khách nước ngoài/u.test(record.payload.subject)));
});

test('a new hotel with no approved price, contract or offer stays local; a hotel DIMO already has is still updated', async t => {
  const { dirs, db } = store(t);
  const { ensureProperty } = await import('../src/properties.mjs');
  const hotel = ensureProperty(db, { name: 'Khách sạn Chưa Giá', province_city: 'Ninh Bình' });
  const data = () => collectPushData(db, dirs);
  const warning = () => data().localWarnings.find(item => item.code === 'HOTEL_WITHOUT_PRICE');
  const ref = 'prop:' + hotel.property_key;
  assert.match(warning().message, /^1 khách sạn mới chưa gửi lên DIMO[\s\S]*Khách sạn Chưa Giá[\s\S]*Duyệt bảng giá rồi đẩy lại/u);
  assert.equal(data().hotels.some(item => item.ref === ref), false, 'the empty hotel is not sent');
  // An offer post tied to the hotel is something to show: the hotel goes.
  db.exec('PRAGMA foreign_keys=OFF');
  db.prepare(`INSERT INTO offer_posts(group_id,post_key,first_message_id,sent_at,selection,text_verbatim,content_sha256,state,ai_label,
    ai_confidence,hotel_hints,created_at,updated_at) VALUES ('g','p',1,'2026-12-17T00:00:00Z','{}','x','x','ready','offer',0.9,?,'2026-12-17T00:00:00Z','2026-12-17T00:00:00Z')`)
    .run(JSON.stringify([{ name: hotel.name, property_id: hotel.id }]));
  assert.equal(data().hotels.some(item => item.ref === ref), true, 'a hotel with an offer goes');
  db.prepare('DELETE FROM offer_posts').run();
  db.exec('PRAGMA foreign_keys=ON');
  // Once DIMO has answered about the hotel, it is a known hotel and its profile is updated as before.
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','CREATED','h_1','2026-12-11T00:00:00.000Z')")
    .run(ref);
  assert.equal(warning(), undefined);
  assert.equal(data().hotels.some(item => item.ref === ref), true);
});

test('migration 13 keeps the sources of the rate sheets already saved', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-rates-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const dirs = paths('mock', root);
  let db = openStore(dirs);
  mail(db, dirs, root, { key: 'old', name: 'gia.docx', bytes: clearSheet,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  const mailFileId = db.prepare('SELECT id FROM supplier_mail_files').get().id;
  await readMailFile(db, dirs, mailFileId);
  saveRateSheet(db, sheetInput(mailFileId));
  const before = db.prepare('SELECT * FROM rate_sheet_sources').all().map(row => ({ ...row }));
  // Back to the schema 12 table, with its narrower check, then reopen the store.
  db.exec(`ALTER TABLE rate_sheet_sources RENAME TO later; DROP INDEX rate_sheet_sources_attachment; DROP INDEX rate_sheet_sources_mail_file;
    DROP INDEX rate_sheet_sources_message;
    CREATE TABLE rate_sheet_sources (sheet_id INTEGER NOT NULL REFERENCES rate_sheets(id) ON DELETE CASCADE,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('attachment','mail_file')), group_id TEXT, message_id INTEGER REFERENCES messages(id),
      attachment_id INTEGER REFERENCES attachments(id), mail_file_id INTEGER REFERENCES supplier_mail_files(id), saved_at TEXT NOT NULL);
    INSERT INTO rate_sheet_sources SELECT * FROM later; DROP TABLE later;
    CREATE UNIQUE INDEX rate_sheet_sources_attachment ON rate_sheet_sources(sheet_id, attachment_id) WHERE attachment_id IS NOT NULL;
    CREATE UNIQUE INDEX rate_sheet_sources_mail_file ON rate_sheet_sources(sheet_id, mail_file_id) WHERE mail_file_id IS NOT NULL;
    PRAGMA user_version=12`);
  db.close();
  db = openStore(dirs);
  try {
    assert.equal(before.length, 1);
    assert.deepEqual(db.prepare('SELECT * FROM rate_sheet_sources').all().map(row => ({ ...row })), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

test('a day list that writes "Thứ" once keeps every day', () => {
  for (const [text, days] of [['Thứ 6, 7', 'FRI,SAT'], ['T6,7', 'FRI,SAT'], ['CN, T2-5', 'SUN,MON,TUE,WED,THU'], ['Đầu tuần (CN-T5)', 'SUN,MON,TUE,WED,THU'],
    ['6, 7', null], ['24/11/2027', null], ['T6, 02/7', 'FRI']]) assert.equal(normalizeDaysOfWeek(text), days, text);
});

test('a Maps app short link is opened to the place link it points to; anything else stays as typed', async () => {
  const { expandMapsShortLink } = await import('../src/property-maps.mjs');
  const place = 'https://www.google.com/maps/place/Khach+San+Thu/@16.0544,108.2022,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x1!8m2!3d16.05!4d108.20';
  const hops = new Map([
    ['https://maps.app.goo.gl/AbCdEf123', 'https://goo.gl/maps/hop2'],
    ['https://goo.gl/maps/hop2', place + '?entry=tts&g_ep=Eg&skid=x-y'],
    ['https://maps.app.goo.gl/loop', 'https://maps.app.goo.gl/loop'],
    ['https://maps.app.goo.gl/elsewhere', 'https://example.test/maps/place/x'],
  ]);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options.redirect]);
    const location = hops.get(url);
    return { status: location ? 302 : 404, headers: { get: name => name === 'location' ? location ?? null : null } };
  };
  const expanded = await expandMapsShortLink('https://maps.app.goo.gl/AbCdEf123', { fetchImpl });
  assert.equal(expanded, place, 'share tracking is dropped');
  assert.equal(placeUrlIssue(expanded), null);
  assert.ok(calls.every(([, redirect]) => redirect === 'manual'), 'each hop is checked before it is followed');
  for (const link of ['https://maps.app.goo.gl/loop', 'https://maps.app.goo.gl/elsewhere', 'https://maps.app.goo.gl/missing']) {
    await assert.rejects(expandMapsShortLink(link, { fetchImpl }), /MAPS_SHORT_LINK_UNRESOLVED/u, link);
  }
  await assert.rejects(expandMapsShortLink('https://maps.app.goo.gl/x', { fetchImpl: async () => { throw new Error('offline'); } }),
    /MAPS_SHORT_LINK_UNRESOLVED/u);
  calls.length = 0;
  assert.equal(await expandMapsShortLink(place, { fetchImpl }), place);
  assert.equal(await expandMapsShortLink('không phải link', { fetchImpl }), 'không phải link');
  assert.equal(calls.length, 0, 'only short links are opened');
});
