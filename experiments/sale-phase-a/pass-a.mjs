import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../../src/database.mjs';
import { paths } from '../../src/runtime.mjs';
import { importSupplierMail } from '../../src/supplier-mail.mjs';
import { claimMailFiles, readMailFile, saveRateSheet } from '../../src/rate-sheets.mjs';
import { extractDocumentText } from '../../src/documents.mjs';
import { exportHotelsV3Csv } from '../../src/dimo-v3-export.mjs';
import { HEADER, SCHEMAS, SCHEMA_VERSION, dumpsPayload, serializeCsvRows, validateForZlDimoExport } from '../../src/dimo-v3-validate.mjs';
import { sha } from './intake.mjs';

export const csvOf = records => serializeCsvRows([HEADER, ...records.map(r => [
  SCHEMA_VERSION, r.record_type, r.record_id, r.hotel_ref, r.operation, dumpsPayload(r.payload),
])]);
const date = s => s.split('/').reverse().join('-');
const vnd = s => s.replaceAll('.', '');

// Only the synthetic mail item goes through SQLite. No live configuration or browser.
async function baseExport(root, bytes) {
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  try {
    const name = 'RATES.docx';
    const path = join(root, name);
    writeFileSync(path, bytes);
    importSupplierMail(db, dirs, {
      mailbox: 'in@example.test', messageId: 'fake-1', sender: 'out@example.test',
      subject: 'Bảng giá mẫu', receivedAt: '2026-12-18T07:00:00Z', records: [],
      files: [{ key: 'rates', name, path, bytes: bytes.length,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
    });
    const id = claimMailFiles(db).files[0].mail_file_id;
    const read = await readMailFile(db, dirs, id);
    if (read.next_offset !== null) throw Error('Nguồn mẫu dài ngoài dự kiến');
    const [title, tax, heading, ...body] = read.text.split('\n');
    const [from, to] = title.split(' | ')[1].split(' đến hết ').map(date);
    const ta = heading.split(' | ').indexOf('TA');
    if (ta < 0 || !title.includes('VND/phòng/đêm') || !title.includes('2 người lớn')) throw Error('Thiếu tiêu đề giá');
    const rows = body.map((excerpt, i) => {
      const values = excerpt.split(' | ');
      if (values.length !== 7) return null;
      const [site, room, meal_plan, first, last] = values;
      return { site, loc: 'T1!' + String.fromCharCode(65 + ta) + (i + 2),
        line: { room, meal_plan, guests: 2, price: Number(vnd(values[ta])), unit: 'phòng/đêm', day_type: 'all',
          stay_start: date(first), stay_end: date(last), excerpt } };
    }).filter(Boolean);
    const sheets = [], targetOverrides = {};
    for (const site of new Set(rows.map(r => r.site))) {
      const sheet = saveRateSheet(db, {
        source: { mailFileId: id }, property: { name: site }, rate_type: 'CONTRACT', title: 'RATES v1',
        currency: 'VND', stay_start: from, stay_end: to, sheet_excerpts: [title, tax],
        conditions: { inclusions: tax, taxes_fees: tax },
        lines: rows.filter(r => r.site === site).map(r => r.line),
      });
      if (sheet.verification === 'verified') throw Error('Không được tự duyệt');
      sheets.push(sheet);
      targetOverrides[sheet.property_id] = { targetHotelId: site };
    }
    const out = exportHotelsV3Csv(db, { propertyIds: sheets.map(s => s.property_id),
      targetOverrides, includePromotions: false, includeSupplierUpdates: false });
    if (!out.ok) throw Error(JSON.stringify(out.validation));
    const records = validateForZlDimoExport(out.csv).records;
    // DOCX has no stable physical page. Preserve logical locators, not the exporter fallback p1.
    for (const { payload: p, record_type } of records) {
      if (record_type === 'SOURCE_DOCUMENT') {
        p.source_url = 'fixture:///RATES.docx';
        p.validity_note += '. DOCX đếm phần thân, không xác định trang vật lý.';
      }
      if (!p.page_ref) continue;
      const row = rows.find(r => r.line.excerpt === p.source_excerpt);
      p.page_ref = row?.loc ?? (p.source_excerpt === title ? 'P1' : p.source_excerpt === tax ? 'P2' : 'UNKNOWN');
    }
    return { before: out.csv, records, sheets };
  } finally { db.close(); }
}

function append(records, hotel_ref, record_type, record_id, fields) {
  const empty = Object.fromEntries(SCHEMAS[record_type].map(f => [f.name, null]));
  records.push({ hotel_ref, record_type, record_id, operation: 'CREATE', payload: { ...empty, ...fields } });
}

function supplement(records, hotel, entry, bytes, pages, media) {
  append(records, hotel, 'SOURCE_DOCUMENT', entry.id, {
    source_url: 'fixture:///' + entry.file, filename: entry.file, sha256: sha(bytes), media_type: media,
    page_count: pages, document_kind: 'AMENDMENT', title: entry.id + ' v' + entry.version,
    market_scope: 'UNSPECIFIED', language: entry.id === 'MEALS' ? 'vi' : 'en',
    validity_note: entry.id === 'MEALS' ? 'Phụ lục RATES. XLSX đếm tab, không xác định trang vật lý.' : 'Phụ lục mẫu của RATES',
    signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', sequence_no: 2,
  });
}

// Template reader for this synthetic appendix only. Workbook text omits empty cells.
// Reject unexpected shapes instead of shifting a price into a neighbouring column.
function meals(records, hotel, text) {
  const [scope, header, child, upgrade, free, breakfast, adult, kid, exception, eve, plans, late, waiver] =
    text.split('=== Trang tính: Meals ===\n')[1].split('\n\n')[0].split('\n');
  if (!scope.startsWith('DEMO_A | TA | Deluxe Garden | ') || !scope.includes(' | VND | ') ||
      header !== 'Điều kiện | BB | HB | AI' || !upgrade.startsWith('Cộng vào BB, VND/phòng/đêm') ||
      child.split(' | ').length !== 4 || upgrade.split(' | ').length !== 3) throw Error('Cần kiểm tra bố cục bảng gói');
  const local = records.filter(r => r.hotel_ref === hotel);
  const base = local.find(r => r.record_type === 'RATE_PLAN').record_id;
  const room = local.find(r => r.record_type === 'ROOM_CATEGORY').record_id;
  const period = local.find(r => r.record_type === 'PERIOD' && r.payload.kind === 'CONTRACT_VALIDITY').payload.group_code;
  const add = (type, id, cell, excerpt, fields) => append(records, hotel, type, id, {
    source_ref: 'MEALS', page_ref: 'Meals!' + cell, source_excerpt: excerpt, ...fields,
  });
  const general = { booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', period_group: period };
  function eventPeriod(cell, line) {
    const raw = line.match(/\d\d\/\d\d\/\d{4}/u)?.[0];
    if (!raw) throw Error('Không xác định được ngày sự kiện');
    const day = date(raw), group = 'meal_' + day.replaceAll('-', '');
    add('PERIOD', group, cell, line, { group_code: group, kind: 'FESTIVAL', label: raw,
      start_date: day, end_date: day, date_status: 'EXACT', raw_text: raw });
    return group;
  }
  const dinnerPeriod = eventPeriod('A7', adult);
  const evePeriod = eventPeriod('A10', eve);
  for (const plan of ['HB', 'AI']) add('RATE_PLAN', plan, 'A11', plans,
    { code: plan, name: plan, meal_basis: plan, inclusions: plans, package_conditions: upgrade.split(' | ')[0] });
  function charge(id, cell, line, charge_type, charge_unit, raw, extra = {}) {
    const blocked = charge_unit === 'UNSPECIFIED';
    add('CHARGE', id, cell, line, {
      ...general, charge_type, charge_unit, applies_to_rooms: [room], currency: 'VND',
      amount: raw ? vnd(raw) : null, raw_amount_text: raw ?? 'Chưa rõ', conditions: line,
      effective_state: blocked ? 'BLOCKED' : 'CANDIDATE',
      blocked_reason: blocked ? (raw ? 'V3 chưa có đơn vị tương ứng, xem điều kiện gốc' : 'Thiếu số tiền và đơn vị') : null,
      ...extra,
    });
  }
  const ages = { age_min: 6, age_max: 12, age_max_inclusive: false };
  const price = line => line.match(/\d{1,3}(?:\.\d{3})+/u)?.[0];
  for (const [i, plan] of ['BB', 'HB', 'AI'].entries()) {
    const col = 'BCD'[i];
    const ref = plan === 'BB' ? base : plan;
    charge('child_' + plan, col + '3', child, 'CHILD_CHARGE', 'PER_PERSON_PER_NIGHT',
      child.split(' | ')[i + 1], { rate_plan_ref: ref, includes: 'Ăn sáng', max_quantity: 1, ...ages });
    if (i) charge('add_' + plan, col + '4', upgrade, 'MEAL_SUPPLEMENT', 'PER_ROOM_PER_NIGHT',
      upgrade.split(' | ')[i], { rate_plan_ref: ref });
  }
  function policy(id, cell, line, policy_type, period_group = period) {
    add('POLICY', id, cell, line, { ...general, period_group, policy_type, group_code: policy_type.toLowerCase() + '_2027',
      normalized_rule_vi: line, boundary_flags: [], penalty_basis: 'NOT_STATED', effective_state: 'CANDIDATE' });
  }
  policy('free', 'A5', free, 'CHILD');
  charge('breakfast', 'A6', breakfast, 'MEAL_SUPPLEMENT', 'UNSPECIFIED', price(breakfast));
  charge('adult', 'A7', adult, 'FESTIVAL_ADDITIVE', 'UNSPECIFIED', price(adult), { period_group: dinnerPeriod });
  charge('kid', 'A8', kid, 'FESTIVAL_ADDITIVE', 'UNSPECIFIED', price(kid), { ...ages, period_group: dinnerPeriod });
  policy('included', 'A9', exception, 'INCLUSION', dinnerPeriod);
  charge('eve', 'A10', eve, 'FESTIVAL_ADDITIVE', 'UNSPECIFIED', null, { period_group: evePeriod });
  policy('plans', 'A11', plans, 'INCLUSION');
  charge('late', 'A12', late, 'LATE_CHECKOUT', 'UNSPECIFIED', price(late));
  policy('waiver', 'A13', waiver, 'LATE_CHECK_OUT');
  append(records, hotel, 'REVIEW_ITEM', 'check_eve', {
    source_ref: 'MEALS', page_ref: 'Meals!A10',
    kind: 'MISSING', severity: 'BLOCKER', related_records: ['eve'], subject: 'Bữa 31/12',
    description_vi: 'Xin đơn vị và số tiền cho bữa bắt buộc đêm 31/12/2027.', source_values: eve,
  });
}

export async function passA(root, { ledger, files }) {
  const { before, records, sheets } = await baseExport(root, files['RATES.docx']);
  for (const entry of ledger.filter(e => e.supplements && files[e.file])) {
    const bytes = files[entry.file];
    const hotel = records.find(r => r.record_type === 'HOTEL_LINK' && r.payload.target_hotel_id === entry.hotels[0]).hotel_ref;
    const result = await extractDocumentText(bytes, entry.file);
    if (entry.id === 'MEALS') {
      supplement(records, hotel, entry, bytes, result.sections, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      meals(records, hotel, result.text);
    } else if (entry.id === 'ANNEX_B') {
      supplement(records, hotel, entry, bytes, result.pages, 'application/pdf');
      if (result.pages !== entry.expectedPages || result.sections !== result.pages) {
        append(records, hotel, 'REVIEW_ITEM', 'check_pages', {
          kind: 'MISSING', severity: 'BLOCKER', related_records: [], subject: 'Phụ lục DEMO_B',
          description_vi: 'Thiếu trang hoặc lớp chữ, cần phụ lục đầy đủ.', source_ref: entry.id,
          source_values: result.text,
        });
      }
    }
  }
  return { before, csv: csvOf(records), sheets };
}
