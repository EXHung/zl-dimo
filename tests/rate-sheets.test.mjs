import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { openStore, setSetting } from '../src/database.mjs';
import { buildPushChunks, collectPushData, decideDimoPending, pushPayloadSchema, pushToDimo, readCachedPending } from '../src/dimo-sync.mjs';
import { dimoPendingPageMarkup, dimoPushResultMarkup, hotelRatesMarkup } from '../frontend/dimo-ui.mjs';
import { pendingCount } from '../src/manual-scans.mjs';
import { mapsForSync, placeUrlIssue, savePropertyLocation, confirmPropertyLocation } from '../src/property-maps.mjs';
import { amountsIn, claimMailFiles, completeMailFile, listRateSheets, mailAiAllowed, mailPendingCount,
  getRateSheet, rateSheetMessage, readMailFile, saveRateSheet, setMailAi, verifyRateSheet } from '../src/rate-sheets.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';
import { paths, sha256 } from '../src/runtime.mjs';
import { exportHotelV3Csv } from '../src/dimo-v3-export.mjs';
import { normalizeDaysOfWeek } from '../src/dimo-v3-rules.mjs';
import { validateCsvText } from '../src/dimo-v3-validate.mjs';
import { rateLineKind } from '../frontend/rate-line-kind.mjs';
import { detectPython, runVendorValidator } from './dimo-v3-python.mjs';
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

test('the push warns before it creates a hotel on DIMO that has no price', async t => {
  const { dirs, db } = store(t);
  const { ensureProperty } = await import('../src/properties.mjs');
  const hotel = ensureProperty(db, { name: 'Khách sạn Chưa Giá', province_city: 'Ninh Bình' });
  const warning = () => collectPushData(db, dirs).localWarnings.find(item => item.code === 'HOTEL_WITHOUT_PRICE');
  assert.match(warning().message, /^1 khách sạn mới[\s\S]*Khách sạn Chưa Giá/u);
  // Once DIMO has answered about the hotel, the push no longer creates it.
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','CREATED','h_1','2026-12-11T00:00:00.000Z')")
    .run('prop:' + hotel.property_key);
  assert.equal(warning(), undefined);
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
