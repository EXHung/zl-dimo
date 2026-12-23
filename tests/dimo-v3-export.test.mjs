import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { openStore } from '../src/database.mjs';
import { skipAutoTours } from './tour-helper.mjs';
import { detectPython, runVendorValidator } from './dimo-v3-python.mjs';
import { looksLikeCode } from '../frontend/friendly-text.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';
import { claimMailFiles, listRateSheets, readMailFile, saveRateSheet, setMailAi } from '../src/rate-sheets.mjs';
import { ensureProperty, propertyRef } from '../src/properties.mjs';
import { paths, project } from '../src/runtime.mjs';
import {
  HEADER, SCHEMA_VERSION, VENDOR_SPEC_SHA256, checkCrossDocumentRateOverlap, checkPolicyGroupConsistency,
  checkZlDimoWarnings, dumpsPayload, parseCsvText, parseRows, serializeCsvRows, validateCsvText,
  validateForZlDimoExport,
} from '../src/dimo-v3-validate.mjs';
import {
  assignPolicyGroupCodes, buildReplacementList, exportHotelsV3Csv, exportHotelV3Csv, findPreviousIdCollisions,
  formatReplacementsMarkdown, listV3ExportCandidates, parseCancellationClauses, replacementsFilenameFor,
} from '../src/dimo-v3-export.mjs';

const VENDOR_PY = join(project, 'vendor', 'dimo', 'hotel_contract_v3.py');
const runPythonParity = (python, cases) => runVendorValidator(python, cases);
const SAMPLE_CSV = join(project, 'tests', 'fixtures', 'sample_hotel_contract_v3.csv');

// Helper to build minimal valid stored .docx bytes for synthetic rate sheets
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

function wordFile(paragraphs, rows) {
  const para = t => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const cell = t => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
  const body = paragraphs.map(para).join('') + '<w:tbl>' + rows.map(r => '<w:tr>' + r.map(cell).join('') + '</w:tr>').join('') + '</w:tbl>';
  return zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>` });
}

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-v3-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return { root, dirs, db };
}

function importDocx(db, dirs, root, { key, name, bytes, body, subject = 'Bảng giá 2027' }) {
  const filePath = join(root, key + '-' + name);
  writeFileSync(filePath, bytes);
  return importSupplierMail(db, dirs, {
    mailbox: 'ops@example.test',
    messageId: key,
    sender: 'sales@hotel.example.test',
    subject,
    receivedAt: '2026-12-01T03:00:00.000Z',
    body,
    files: [{ key: 'file', name, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', path: filePath, bytes: bytes.length }],
    records: [],
  });
}

function linkHotel(db, propertyKey, dimoId) {
  db.prepare(`INSERT OR REPLACE INTO dimo_item_results(ref, kind, external_id, result, dimo_id, updated_at)
    VALUES (?, 'hotel', NULL, 'LINKED', ?, '2026-12-02T00:00:00.000Z')`)
    .run(propertyRef(propertyKey), dimoId);
}

test('vendored vendor/dimo/hotel_contract_v3.py matches pinned sha256 byte-for-byte', () => {
  const bytes = readFileSync(VENDOR_PY);
  const actual = createHash('sha256').update(bytes).digest('hex');
  assert.equal(actual, VENDOR_SPEC_SHA256);
});

test('JS validator matches Python hotel_contract_v3.py on sample CSV and every validation rule', () => {
  const sampleText = readFileSync(SAMPLE_CSV, 'utf8');
  const sampleRes = validateCsvText(sampleText);
  assert.equal(sampleRes.records.length, 9);
  assert.equal(sampleRes.issues.length, 0);

  // Parse sample rows as a clean mutable template to generate targeted negative & edge cases
  const baseRows = parseCsvText(sampleText);
  const cloneRows = () => baseRows.map(r => [...r]);
  const mutateRow = (idx, fn) => {
    const rows = cloneRows();
    const payload = JSON.parse(rows[idx][5]);
    fn(payload, rows[idx], rows);
    rows[idx][5] = dumpsPayload(payload);
    return serializeCsvRows(rows);
  };
  const appendRecord = (rtype, rid, op, payload, href = 'lanrung') => {
    const rows = cloneRows();
    rows.push([SCHEMA_VERSION, rtype, rid, href, op, dumpsPayload(payload)]);
    return serializeCsvRows(rows);
  };

  // Row indices in sample_hotel_contract_v3.csv:
  // 0: header, 1: HOTEL_LINK, 2: SOURCE_DOCUMENT, 3: ROOM_CATEGORY, 4: RATE_PLAN,
  // 5: PERIOD, 6: ROOM_RATE, 7: CHARGE, 8: POLICY, 9: REVIEW_ITEM
  const cases = [
    { name: 'valid_sample', expectValid: true, csv: sampleText },
    {
      name: 'bad_header',
      expectValid: false,
      csv: 'schema_version,record_type,record_id,hotel_ref,operation,wrong_col\n',
    },
    {
      name: 'wrong_column_count',
      expectValid: false,
      csv: HEADER.join(',') + '\n3.0.0,HOTEL_LINK,link,lanrung,LINK\n',
    },
    {
      name: 'bad_schema_version',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[1][0] = '2.0.0'; return serializeCsvRows(r); })(),
    },
    {
      name: 'unknown_record_type',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[6][1] = 'MYSTERY_TYPE'; return serializeCsvRows(r); })(),
    },
    {
      name: 'bad_record_id',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[6][2] = 'bad id with spaces'; return serializeCsvRows(r); })(),
    },
    {
      name: 'bad_hotel_ref',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[1][3] = 'bad.ref.dot'; return serializeCsvRows(r); })(),
    },
    {
      name: 'wrong_operation_for_link',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[1][4] = 'CREATE'; return serializeCsvRows(r); })(),
    },
    {
      name: 'payload_too_long',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[6][5] = '{"a":"' + 'x'.repeat(20005) + '"}'; return serializeCsvRows(r); })(),
    },
    {
      name: 'invalid_json',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[6][5] = '{not json'; return serializeCsvRows(r); })(),
    },
    {
      name: 'json_float_rejected_fraction',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[6][5] = r[6][5].replace('"1850000"', '1850000.5'); return serializeCsvRows(r); })(),
    },
    {
      name: 'json_float_rejected_dot_zero',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[3][5] = r[3][5].replace('"max_adults":2', '"max_adults":2.0'); return serializeCsvRows(r); })(),
    },
    {
      name: 'json_float_rejected_exponent',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r[3][5] = r[3][5].replace('"max_adults":2', '"max_adults":1e2'); return serializeCsvRows(r); })(),
    },
    {
      name: 'duplicate_record_id',
      expectValid: false,
      csv: (() => { const r = cloneRows(); r.push([...r[6]]); return serializeCsvRows(r); })(),
    },
    {
      name: 'unknown_extra_field',
      expectValid: false,
      csv: mutateRow(6, p => { p.extra_secret = 'x'; }),
    },
    {
      name: 'missing_optional_field',
      expectValid: false,
      csv: mutateRow(6, p => { delete p.segment_rule; }),
    },
    {
      name: 'required_field_null',
      expectValid: false,
      csv: mutateRow(6, p => { p.raw_amount_text = null; }),
    },
    {
      name: 'blank_string_rejected',
      expectValid: false,
      csv: mutateRow(3, p => { p.original_name = '   '; }),
    },
    {
      name: 'control_char_rejected',
      expectValid: false,
      csv: mutateRow(3, p => { p.original_name = 'Deluxe\x07Room'; }),
    },
    {
      name: 'negative_int_rejected',
      expectValid: false,
      csv: mutateRow(2, p => { p.page_count = -1; }),
    },
    {
      name: 'bool_for_int_rejected',
      expectValid: false,
      csv: mutateRow(2, p => { p.page_count = true; }),
    },
    {
      name: 'decimal_more_than_2_places',
      expectValid: false,
      csv: mutateRow(6, p => { p.amount = '1850000.123'; }),
    },
    {
      name: 'decimal_negative_rejected',
      expectValid: false,
      csv: mutateRow(6, p => { p.amount = '-500'; }),
    },
    {
      name: 'bad_date_format',
      expectValid: false,
      csv: mutateRow(5, p => { p.start_date = '01/01/2027'; }),
    },
    {
      name: 'nonexistent_calendar_date',
      expectValid: false,
      csv: mutateRow(5, p => { p.start_date = '2027-02-29'; }),
    },
    {
      name: 'bad_bool_type',
      expectValid: false,
      csv: mutateRow(7, p => { p.age_max_inclusive = 'true'; }),
    },
    {
      name: 'bad_list_empty_element',
      expectValid: false,
      csv: mutateRow(7, p => { p.applies_to_rooms = ['']; }),
    },
    {
      name: 'unknown_enum_meal_basis',
      expectValid: false,
      csv: mutateRow(4, p => { p.meal_basis = 'BREAKFAST'; }),
    },
    {
      name: 'unknown_enum_currency',
      expectValid: false,
      csv: mutateRow(6, p => { p.currency = 'USD'; }),
    },
    {
      name: 'bad_sha256_uppercase',
      expectValid: false,
      csv: mutateRow(2, p => { p.sha256 = 'A'.repeat(64); }),
    },
    // ROOM_RATE cross-field rules
    {
      name: 'rate_blocked_without_reason',
      expectValid: false,
      csv: mutateRow(6, p => { p.effective_state = 'BLOCKED'; p.blocked_reason = null; }),
    },
    {
      name: 'rate_candidate_without_amount',
      expectValid: false,
      csv: mutateRow(6, p => { p.amount = null; }),
    },
    {
      name: 'rate_candidate_zero_amount',
      expectValid: false,
      csv: mutateRow(6, p => { p.amount = '0'; }),
    },
    {
      name: 'rate_foreign_market_candidate',
      expectValid: false,
      csv: mutateRow(6, p => { p.market_scope = 'FOREIGN_MARKET'; }),
    },
    // CHARGE cross-field rules
    {
      name: 'charge_blocked_without_reason',
      expectValid: false,
      csv: mutateRow(7, p => { p.effective_state = 'BLOCKED'; p.blocked_reason = null; }),
    },
    {
      name: 'charge_candidate_no_amount_or_percent',
      expectValid: false,
      csv: mutateRow(7, p => { p.amount = null; p.percent = null; }),
    },
    {
      name: 'charge_room_upgrade_missing_rooms',
      expectValid: false,
      csv: mutateRow(7, p => { p.charge_type = 'ROOM_UPGRADE'; p.from_room_ref = null; p.to_room_ref = null; }),
    },
    {
      name: 'charge_age_min_gt_max',
      expectValid: false,
      csv: mutateRow(7, p => { p.age_min = 12; p.age_max = 6; }),
    },
    // POLICY cross-field rules
    {
      name: 'policy_blocked_without_reason',
      expectValid: false,
      csv: mutateRow(8, p => { p.effective_state = 'BLOCKED'; p.blocked_reason = null; }),
    },
    {
      name: 'policy_days_before_min_gt_max',
      expectValid: false,
      csv: mutateRow(8, p => { p.days_before_min = 10; p.days_before_max = 3; }),
    },
    {
      name: 'policy_penalty_gt_100',
      expectValid: false,
      csv: mutateRow(8, p => { p.penalty_percent = '120'; }),
    },
    // PERIOD cross-field rules
    {
      name: 'period_start_after_end',
      expectValid: false,
      csv: mutateRow(5, p => { p.start_date = '2027-07-01'; p.end_date = '2027-06-01'; }),
    },
    {
      name: 'period_exact_missing_end',
      expectValid: false,
      csv: mutateRow(5, p => { p.end_date = null; p.date_status = 'EXACT'; }),
    },
    // SOURCE_DOCUMENT cross-field rules
    {
      name: 'source_excluded_missing_reason',
      expectValid: false,
      csv: mutateRow(2, p => { p.inclusion = 'EXCLUDED_OTHER'; p.exclusion_reason = null; }),
    },
    {
      name: 'source_foreign_market_importable',
      expectValid: false,
      csv: mutateRow(2, p => { p.market_scope = 'FOREIGN_MARKET'; p.inclusion = 'IMPORTABLE'; }),
    },
    // GEO cross-field rules
    {
      name: 'geo_valid_beach_access',
      expectValid: true,
      csv: appendRecord('GEO', 'geo_beach', 'CREATE', {
        assertion: 'BEACH_ACCESS', value: 'TRUE', scope: 'hotel', distance_m: 150,
        evidence: 'Cách biển 150m theo trang chính thức', evidence_urls: ['https://example.test'], apply_to_hotel_if_null: true,
      }),
    },
    {
      name: 'geo_distance_on_non_beach',
      expectValid: false,
      csv: appendRecord('GEO', 'geo_view', 'CREATE', {
        assertion: 'SEA_VIEW', value: 'TRUE', scope: 'hotel', distance_m: 100,
        evidence: 'Hướng biển', evidence_urls: ['https://example.test'], apply_to_hotel_if_null: false,
      }),
    },
    {
      name: 'geo_distance_zero',
      expectValid: false,
      csv: appendRecord('GEO', 'geo_zero', 'CREATE', {
        assertion: 'BEACH_ACCESS', value: 'TRUE', scope: 'hotel', distance_m: 0,
        evidence: 'Mặt biển', evidence_urls: ['https://example.test'], apply_to_hotel_if_null: false,
      }),
    },
    {
      name: 'geo_empty_evidence_urls',
      expectValid: false,
      csv: appendRecord('GEO', 'geo_nourl', 'CREATE', {
        assertion: 'SEA_VIEW', value: 'TRUE', scope: 'hotel', distance_m: null,
        evidence: 'Hướng biển', evidence_urls: [], apply_to_hotel_if_null: false,
      }),
    },
    // HOTEL_CORRECTION cross-field + graph rules
    {
      name: 'correction_valid_star_rating',
      expectValid: true,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_star', 'UPDATE', {
        target_hotel_id: 'h_lan_rung_retreat', target_table: 'hotels', target_row_id: 'h_lan_rung_retreat',
        field: 'star_rating', expected_before: 4, after: 5, expected_hotel_rowversion: 2,
        evidence: 'Trang chính thức ghi 5 sao', evidence_urls: ['https://example.test'],
        root_cause: 'Dữ liệu cũ chưa cập nhật', reason_vi: 'Cập nhật hạng sao theo trang chính thức',
      }),
    },
    {
      name: 'correction_disallowed_field',
      expectValid: false,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_badfield', 'UPDATE', {
        target_hotel_id: 'h_lan_rung_retreat', target_table: 'hotels', target_row_id: 'h_lan_rung_retreat',
        field: 'name', expected_before: 'A', after: 'B', expected_hotel_rowversion: 1,
        evidence: 'e', evidence_urls: ['https://example.test'], root_cause: 'r', reason_vi: 'v',
      }),
    },
    {
      name: 'correction_no_change',
      expectValid: false,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_same', 'UPDATE', {
        target_hotel_id: 'h_lan_rung_retreat', target_table: 'hotels', target_row_id: 'h_lan_rung_retreat',
        field: 'star_rating', expected_before: 5, after: 5, expected_hotel_rowversion: 1,
        evidence: 'e', evidence_urls: ['https://example.test'], root_cause: 'r', reason_vi: 'v',
      }),
    },
    {
      name: 'correction_bad_star_rating',
      expectValid: false,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_star6', 'UPDATE', {
        target_hotel_id: 'h_lan_rung_retreat', target_table: 'hotels', target_row_id: 'h_lan_rung_retreat',
        field: 'star_rating', expected_before: null, after: 6, expected_hotel_rowversion: 1,
        evidence: 'e', evidence_urls: ['https://example.test'], root_cause: 'r', reason_vi: 'v',
      }),
    },
    {
      name: 'correction_bad_decimal_price_range',
      expectValid: false,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_pr', 'UPDATE', {
        target_hotel_id: 'h_lan_rung_retreat', target_table: 'hotels', target_row_id: 'h_lan_rung_retreat',
        field: 'price_range_min', expected_before: null, after: '-100', expected_hotel_rowversion: 1,
        evidence: 'e', evidence_urls: ['https://example.test'], root_cause: 'r', reason_vi: 'v',
      }),
    },
    {
      name: 'correction_wrong_hotel_id_vs_link',
      expectValid: false,
      csv: appendRecord('HOTEL_CORRECTION', 'cor_other', 'UPDATE', {
        target_hotel_id: 'h_other_hotel', target_table: 'hotels', target_row_id: 'h_other_hotel',
        field: 'star_rating', expected_before: 4, after: 5, expected_hotel_rowversion: 1,
        evidence: 'e', evidence_urls: ['https://example.test'], root_cause: 'r', reason_vi: 'v',
      }),
    },
    // Graph rules
    {
      name: 'graph_two_hotel_links',
      expectValid: false,
      csv: appendRecord('HOTEL_LINK', 'link2', 'LINK', JSON.parse(baseRows[1][5])),
    },
    {
      name: 'graph_missing_hotel_link',
      expectValid: false,
      csv: serializeCsvRows([baseRows[0], ...baseRows.slice(2)]),
    },
    {
      name: 'graph_broken_room_ref',
      expectValid: false,
      csv: mutateRow(6, p => { p.room_ref = 'room_nonexistent'; }),
    },
    {
      name: 'graph_broken_period_group',
      expectValid: false,
      csv: mutateRow(6, p => { p.period_group = 'HIGH_MISSING'; }),
    },
    {
      name: 'graph_charge_unknown_room',
      expectValid: false,
      csv: mutateRow(7, p => { p.applies_to_rooms = ['room_missing']; }),
    },
    {
      name: 'graph_review_unknown_related',
      expectValid: false,
      csv: mutateRow(9, p => { p.related_records = ['missing_rec']; }),
    },
    {
      name: 'graph_excluded_source_with_candidate_rate',
      expectValid: false,
      csv: mutateRow(2, p => {
        p.market_scope = 'FOREIGN_MARKET';
        p.inclusion = 'EXCLUDED_FOREIGN_MARKET';
        p.exclusion_reason = 'Foreign market only';
      }),
    },
    {
      name: 'graph_duplicate_candidate_rate_scope',
      expectValid: false,
      csv: appendRecord('ROOM_RATE', 'rate_dlx_low_wd_dup', 'CREATE', JSON.parse(baseRows[6][5])),
    },
    {
      name: 'graph_distinct_days_of_week_is_valid',
      expectValid: true,
      csv: appendRecord('ROOM_RATE', 'rate_dlx_low_we', 'CREATE', {
        ...JSON.parse(baseRows[6][5]),
        day_applicability: 'WEEKEND',
        days_of_week: 'FRI,SAT',
        amount: '2150000',
        raw_amount_text: '2.150.000',
      }),
    },
  ];

  // Validate every case with JS first
  const jsResults = cases.map(c => {
    const res = validateCsvText(c.csv);
    if (c.expectValid) {
      assert.equal(res.issues.length, 0, `${c.name}: expected 0 JS issues, got ${JSON.stringify(res.issues)}`);
    } else {
      assert.ok(res.issues.length > 0, `${c.name}: expected JS issues, got 0`);
      for (const issue of res.issues) {
        assert.ok(typeof issue.message_vi === 'string' && issue.message_vi.length > 0, `${c.name}: missing Vietnamese message`);
      }
    }
    return {
      name: c.name,
      records: res.records.length,
      issues: res.issues.map(({ row_number, record_id, message }) => ({ row_number, record_id, message })),
    };
  });

  // Cross-check EVERY single test case against vendor/dimo/hotel_contract_v3.py if Python 3 is installed
  const normalizeSyntaxMsg = m => m.startsWith('payload_json invalid:') && !m.includes('floats are not allowed')
    ? 'payload_json invalid:<syntax>'
    : m;
  const normalizeForParity = r => ({
    ...r,
    issues: r.issues.map(i => ({ ...i, message: normalizeSyntaxMsg(i.message) })),
  });
  const python = detectPython();
  if (python) {
    const pyResults = runPythonParity(python, cases.map(({ name, csv }) => ({ name, csv })));
    assert.equal(pyResults.length, jsResults.length);
    for (let i = 0; i < jsResults.length; i++) {
      assert.deepEqual(normalizeForParity(jsResults[i]), normalizeForParity(pyResults[i]),
        `JS vs Python mismatch on case "${cases[i].name}"`);
    }
  }
});

test('v3 exporter normalizes rate sheets, charges, policies, versions, foreign-market blocking and aliases with Python parity', async t => {
  const { root, dirs, db } = makeStore(t);

  // 1. Standard domestic TA sheet with weekday/weekend, extra bed, child policy+charge, cancellation, VAT
  const sheetV1Bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN BIỂN XANH ĐÀ NẴNG (THỊ TRƯỜNG NỘI ĐỊA)',
    'Áp dụng lưu trú từ 01/01/2027 đến 30/06/2027. Thời gian đặt từ 01/12/2026 đến 31/05/2027.',
    'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ. Không áp dụng ngày lễ.',
    'Phụ thu giường phụ: 600.000 VNĐ/đêm (đã gồm ăn sáng).',
    'Trẻ em dưới 6 tuổi miễn phí ngủ chung bố mẹ; trẻ 6-11 tuổi phụ thu 250.000 VNĐ/đêm.',
    'Hủy trước 7 ngày miễn phí; hủy trong vòng 7 ngày tính phí 1 đêm.',
  ], [
    ['Hạng phòng', 'Khách', 'Ngày', 'Giá'],
    ['Deluxe Double', '2', 'Đầu tuần (CN-T5)', '1.850.000'],
    ['Deluxe Double', '2', 'Cuối tuần (T6-T7)', '2.150.000'],
    ['PHÒNG DELUXE DOUBLE', '2', 'Đầu tuần (CN-T5)', '1.900.000'],
  ]);
  importDocx(db, dirs, root, {
    key: 'mail-v1',
    name: 'BangGia-BienXanh-2027.docx',
    bytes: sheetV1Bytes,
    body: 'Khách sạn Biển Xanh Đà Nẵng gửi bảng giá TA 2027 nội địa.',
  });

  // 2. Foreign market sheet (must be EXCLUDED_FOREIGN_MARKET and all rates/charges/policies BLOCKED)
  const foreignBytes = wordFile([
    'BẢNG GIÁ THỊ TRƯỜNG NƯỚC NGOÀI 2027 - KHÁCH SẠN BIỂN XANH ĐÀ NẴNG',
    'Áp dụng lưu trú từ 01/01/2027 đến 30/06/2027. Đơn vị tính: VNĐ, giá phòng/đêm.',
  ], [
    ['Hạng phòng', 'Khách', 'Giá'],
    ['Ocean Suite', '2', '3.500.000'],
  ]);
  importDocx(db, dirs, root, {
    key: 'mail-foreign',
    name: 'BangGia-Foreign-2027.docx',
    bytes: foreignBytes,
    body: 'Foreign market rate sheet for Khách sạn Biển Xanh Đà Nẵng.',
  });

  const files = claimMailFiles(db, { limit: 5 }).files;
  for (const f of files) await readMailFile(db, dirs, f.mail_file_id);

  const savedV1 = saveRateSheet(db, {
    source: { mailFileId: files[0].mail_file_id },
    property: { name: 'Khách sạn Biển Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'TA',
    title: 'Bảng giá TA 2027 nội địa - Biển Xanh',
    currency: 'VND',
    booking_start: '2026-12-01',
    booking_end: '2027-05-31',
    stay_start: '2027-01-01',
    stay_end: '2027-06-30',
    sheet_excerpts: [
      'Áp dụng lưu trú từ 01/01/2027 đến 30/06/2027. Thời gian đặt từ 01/12/2026 đến 31/05/2027.',
      'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ. Không áp dụng ngày lễ.',
    ],
    conditions: {
      inclusions: 'Đã bao gồm ăn sáng',
      taxes_fees: 'Đã bao gồm VAT và phí phục vụ',
      extra_bed: 'Giường phụ: 600.000 VNĐ/đêm (đã gồm ăn sáng).',
      children: 'Trẻ em dưới 6 tuổi miễn phí ngủ chung bố mẹ; trẻ 6-11 tuổi phụ thu 250.000 VNĐ/đêm.',
      cancellation: 'Hủy trước 7 ngày miễn phí; hủy trong vòng 7 ngày tính phí 1 đêm.',
    },
    lines: [
      { room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 1850000, unit: 'phòng/đêm', day_type: 'weekday', days: 'CN-T5', excerpt: 'Deluxe Double | 2 | Đầu tuần (CN-T5) | 1.850.000' },
      { room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 2150000, unit: 'phòng/đêm', day_type: 'weekend', days: 'T6-T7', excerpt: 'Deluxe Double | 2 | Cuối tuần (T6-T7) | 2.150.000' },
      // Same canonical room with alias spelling & same scope as line 1 -> triggers alias consolidation + overlap blocking
      { room: 'PHÒNG DELUXE DOUBLE', guests: 2, meal_plan: 'BB', price: 1900000, unit: 'phòng/đêm', day_type: 'weekday', days: 'CN-T5', excerpt: 'PHÒNG DELUXE DOUBLE | 2 | Đầu tuần (CN-T5) | 1.900.000' },
    ],
  }, { engine: 'codex' });

  saveRateSheet(db, {
    source: { mailFileId: files[1].mail_file_id },
    property: { name: 'Khách sạn Biển Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'CONTRACT',
    title: 'Bảng giá thị trường nước ngoài 2027',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-06-30',
    sheet_excerpts: ['Áp dụng lưu trú từ 01/01/2027 đến 30/06/2027. Đơn vị tính: VNĐ, giá phòng/đêm.'],
    lines: [
      { room: 'Ocean Suite', guests: 2, price: 3500000, unit: 'phòng/đêm', excerpt: 'Ocean Suite | 2 | 3.500.000' },
    ],
  }, { engine: 'codex' });

  // Unlinked hotel must be refused with Vietnamese error
  const unlinkedRes = exportHotelV3Csv(db, savedV1.property_id);
  assert.equal(unlinkedRes.ok, false);
  assert.equal(unlinkedRes.csv, null);
  assert.match(unlinkedRes.validation.issues[0].message_vi, /chưa có mã liên kết trên DIMO/u);

  // Link hotel to DIMO and export
  const prop = db.prepare('SELECT * FROM properties WHERE id=?').get(savedV1.property_id);
  linkHotel(db, prop.property_key, 'h_bien_xanh_dn');
  assert.equal(listV3ExportCandidates(db)[0].linked, true);

  const exp1 = exportHotelV3Csv(db, savedV1.property_id);
  assert.equal(exp1.ok, true, JSON.stringify(exp1.validation.issues));
  assert.equal(exp1.validation.issues.length, 0);

  // Idempotency: re-export produces byte-identical CSV
  const exp1Again = exportHotelV3Csv(db, savedV1.property_id);
  assert.equal(exp1Again.csv, exp1.csv);

  const parsed1 = validateCsvText(exp1.csv);
  assert.equal(parsed1.issues.length, 0);

  const byType = type => parsed1.records.filter(r => r.record_type === type);
  assert.equal(byType('HOTEL_LINK').length, 1);
  assert.equal(byType('HOTEL_LINK')[0].payload.target_hotel_id, 'h_bien_xanh_dn');
  assert.equal(byType('SOURCE_DOCUMENT').length, 2);

  const foreignDoc = byType('SOURCE_DOCUMENT').find(r => r.payload.market_scope === 'FOREIGN_MARKET');
  assert.ok(foreignDoc);
  assert.equal(foreignDoc.payload.inclusion, 'EXCLUDED_FOREIGN_MARKET');
  assert.ok(foreignDoc.payload.exclusion_reason);

  // Alias consolidation: Deluxe Double + PHÒNG DELUXE DOUBLE -> one ROOM_CATEGORY with alias_evidence
  const dlxRoom = byType('ROOM_CATEGORY').find(r => r.payload.normalized_name === 'Deluxe Double');
  assert.ok(dlxRoom);
  assert.match(dlxRoom.payload.alias_evidence, /PHÒNG DELUXE DOUBLE/u);

  // Rates: foreign rate is BLOCKED, duplicate-scope rate is BLOCKED with OVERLAP REVIEW_ITEM, weekday/weekend have days_of_week
  const rates = byType('ROOM_RATE');
  const foreignRate = rates.find(r => r.payload.source_ref === foreignDoc.record_id);
  assert.equal(foreignRate.payload.effective_state, 'BLOCKED');
  const wdRate = rates.find(r => r.payload.amount === '1850000');
  assert.equal(wdRate.payload.day_applicability, 'WEEKDAY');
  assert.equal(wdRate.payload.days_of_week, 'SUN,MON,TUE,WED,THU');
  assert.equal(wdRate.payload.holiday_rule, 'EXCLUDES_HOLIDAYS');
  assert.equal(wdRate.payload.tax_status, 'INCLUDED');
  assert.equal(wdRate.payload.service_charge_status, 'INCLUDED');
  assert.equal(wdRate.payload.raw_amount_text, '1.850.000');
  assert.equal(wdRate.payload.conditions, null, 'charges and policies must not be dumped into ROOM_RATE.conditions');

  const weRate = rates.find(r => r.payload.amount === '2150000');
  assert.equal(weRate.payload.day_applicability, 'WEEKEND');
  assert.equal(weRate.payload.days_of_week, 'FRI,SAT');

  // Charges separated cleanly
  const chgs = byType('CHARGE');
  assert.ok(chgs.some(c => c.payload.charge_type === 'EXTRA_BED' && c.payload.amount === '600000' && c.payload.charge_unit === 'PER_BED_PER_NIGHT'));
  assert.ok(chgs.some(c => c.payload.charge_type === 'CHILD_CHARGE' && c.payload.amount === '250000' && c.payload.age_min === 6 && c.payload.age_max === 11));

  // Policies separated cleanly
  const pols = byType('POLICY');
  assert.ok(pols.some(p => p.payload.policy_type === 'CHILD' && p.payload.age_max === 6));
  assert.ok(pols.some(p => p.payload.policy_type === 'CANCELLATION' && p.payload.days_before_min === 7 && p.payload.penalty_percent === '0'));
  assert.ok(pols.some(p => p.payload.policy_type === 'CANCELLATION' && p.payload.days_before_max === 6 && p.payload.penalty_basis === 'ONE_NIGHT'));

  // Review items created for overlap & foreign market
  const reviews = byType('REVIEW_ITEM');
  assert.ok(reviews.some(r => r.payload.kind === 'OVERLAP' && r.payload.severity === 'BLOCKER'));
  assert.ok(reviews.some(r => r.payload.kind === 'SCOPE'));

  // Version bump: updating the rate sheet creates new _v2_ record_ids so DIMO won't raise CONFLICT
  const savedV2 = saveRateSheet(db, {
    source: { mailFileId: files[0].mail_file_id },
    property: { name: 'Khách sạn Biển Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'TA',
    title: 'Bảng giá TA 2027 nội địa - Biển Xanh',
    currency: 'VND',
    booking_start: '2026-12-01',
    booking_end: '2027-05-31',
    stay_start: '2027-01-01',
    stay_end: '2027-06-30',
    sheet_excerpts: [
      'Áp dụng lưu trú từ 01/01/2027 đến 30/06/2027. Thời gian đặt từ 01/12/2026 đến 31/05/2027.',
      'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ. Không áp dụng ngày lễ.',
    ],
    conditions: { inclusions: 'Đã bao gồm ăn sáng', taxes_fees: 'Đã bao gồm VAT và phí phục vụ' },
    lines: [
      { room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 2150000, unit: 'phòng/đêm', day_type: 'weekend', days: 'T6-T7', excerpt: 'Deluxe Double | 2 | Cuối tuần (T6-T7) | 2.150.000' },
    ],
  }, { engine: 'codex' });
  assert.equal(savedV2.version, 2);

  const exp2 = exportHotelV3Csv(db, savedV1.property_id);
  assert.equal(exp2.ok, true);
  const parsed2 = validateCsvText(exp2.csv);
  const v2RateIds = parsed2.records.filter(r => r.record_type === 'ROOM_RATE').map(r => r.record_id);
  assert.ok(v2RateIds.some(id => id.includes('_v2_')), `expected _v2_ suffix in ${v2RateIds.join(', ')}`);

  // Cross-check both exported CSVs against Python vendor/dimo/hotel_contract_v3.py
  const python = detectPython();
  if (python) {
    const pyCheck = runPythonParity(python, [
      { name: 'export_v1', csv: exp1.csv },
      { name: 'export_v2', csv: exp2.csv },
    ]);
    for (const r of pyCheck) {
      assert.equal(r.issues.length, 0, `Python rejected ${r.name}: ${JSON.stringify(r.issues)}`);
    }
    assert.equal(pyCheck[0].records, parsed1.records.length);
    assert.equal(pyCheck[1].records, parsed2.records.length);
  }
});

test('dashboard "Xuất CSV v3 cho DIMO" lets operator pick hotels, shows validation before saving and downloads valid CSV', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-v3-ui-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  let dashboard = null;
  let browser = null;

  t.after(async () => {
    try { await browser?.close(); } catch {}
    try { await dashboard?.close(); } catch {}
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  skipAutoTours(db);

  const sheetBytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG XANH',
    'Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.',
  ], [
    ['Hạng phòng', 'Số khách', 'Giá'],
    ['Deluxe Double', '2', '1.850.000'],
  ]);
  importDocx(db, dirs, root, { key: 'ui-1', name: 'BangGia-SongXanh.docx', bytes: sheetBytes, body: 'Khách sạn Sông Xanh' });
  importDocx(db, dirs, root, { key: 'ui-2', name: 'BangGia-ChuaLienKet.docx', bytes: sheetBytes, body: 'Khách sạn Chưa Liên Kết' });
  const files = claimMailFiles(db, { limit: 5 }).files;
  for (const f of files) await readMailFile(db, dirs, f.mail_file_id);

  const pLinked = saveRateSheet(db, {
    source: { mailFileId: files[0].mail_file_id },
    property: { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'TA', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-04-30',
    sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT' },
    lines: [{ room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 1850000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 2 | 1.850.000' }],
  });
  const pUnlinked = saveRateSheet(db, {
    source: { mailFileId: files[1].mail_file_id },
    property: { name: 'Khách sạn Chưa Liên Kết', province_city: 'Huế' },
    rate_type: 'TA', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-04-30',
    sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.'],
    lines: [{ room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 1850000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 2 | 1.850.000' }],
  });
  const linkedRow = db.prepare('SELECT property_key FROM properties WHERE id=?').get(pLinked.property_id);
  linkHotel(db, linkedRow.property_key, 'h_song_xanh_dn');

  dashboard = await startDashboard(dirs, { port: 0 });
  const parsedUrl = new URL(dashboard.url);
  const origin = parsedUrl.origin;
  const sessionToken = new URLSearchParams(parsedUrl.hash.slice(1)).get('session');
  const headers = { 'x-dimo-session': sessionToken, origin, 'content-type': 'application/json' };

  // API checks
  const candRes = await fetch(origin + '/api/dimo/v3-candidates', { headers: { 'x-dimo-session': sessionToken } });
  assert.equal(candRes.status, 200);
  const candJson = await candRes.json();
  assert.equal(candJson.hotels.length, 2);

  const badApi = await fetch(origin + '/api/dimo/v3-export', {
    method: 'POST', headers, body: JSON.stringify({ propertyIds: [pUnlinked.property_id] }),
  });
  const badJson = await badApi.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.csv, null);
  assert.ok(badJson.validation.issues.length > 0);

  const okApi = await fetch(origin + '/api/dimo/v3-export', {
    method: 'POST', headers, body: JSON.stringify({ propertyIds: [pLinked.property_id] }),
  });
  const okJson = await okApi.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.validation.issues.length, 0);
  assert.equal(validateCsvText(okJson.csv).issues.length, 0);

  if (process.env.DIMO_TEST_BROWSER !== '1') return;
  const { chromium } = await import('playwright');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  await page.goto(dashboard.url, { waitUntil: 'networkidle' });

  // Dismiss preflight if shown
  const skipBtn = page.locator('#preflight-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }

  // Open "Xuất CSV v3 cho DIMO" from Thao tác
  await page.getByRole('button', { name: 'Xuất CSV v3 cho DIMO' }).click();
  await page.locator('#dimo-v3-export-dialog[open]').waitFor();

  // Select unlinked hotel only -> check fails in Vietnamese and download button stays disabled
  await page.locator(`#dimo-v3-hotels input[value="${pLinked.property_id}"]`).uncheck();
  await page.locator(`#dimo-v3-hotels input[value="${pUnlinked.property_id}"]`).check();
  await page.locator('#dimo-v3-check').click();
  await page.locator('#dimo-v3-result .notice.error').waitFor();
  assert.equal(await page.locator('#dimo-v3-download').isDisabled(), true);

  // Switch to linked hotel -> check passes with 0 errors and enables download
  await page.locator(`#dimo-v3-hotels input[value="${pUnlinked.property_id}"]`).uncheck();
  await page.locator(`#dimo-v3-hotels input[value="${pLinked.property_id}"]`).check();
  await page.locator('#dimo-v3-check').click();
  await page.locator('#dimo-v3-result .notice.success').waitFor();
  const resultText = await page.locator('#dimo-v3-result').innerText();
  assert.match(resultText, /Kiểm tra đạt \(0 lỗi\)/u);
  assert.equal(await page.locator('#dimo-v3-download').isDisabled(), false);

  // Click download and verify exported CSV file content (also records export snapshot on backend)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#dimo-v3-download').click(),
  ]);
  const dlPath = join(root, download.suggestedFilename());
  await download.saveAs(dlPath);
  const downloadedCsv = readFileSync(dlPath, 'utf8');
  assert.equal(validateForZlDimoExport(downloadedCsv).canExport, true);

  // Wait briefly for POST /api/dimo/v3-record-export to persist round1 snapshot
  await page.waitForTimeout(250);

  const python = detectPython();
  if (python) {
    const [pyRes] = runPythonParity(python, [{ name: 'downloaded', csv: downloadedCsv }]);
    assert.equal(pyRes.issues.length, 0);
  }

  // Update the linked hotel's price to v2 and re-check in UI: dialog must display
  // "Dòng cũ cần từ chối trên DIMO" and enable downloading the companion -thay-the.md file
  const prevDocText = db.prepare('SELECT text FROM mail_file_analysis WHERE mail_file_id=?').get(files[0].mail_file_id).text;
  db.prepare('UPDATE mail_file_analysis SET text=? WHERE mail_file_id=?')
    .run(prevDocText + '\nDeluxe Double | 2 | 1.950.000', files[0].mail_file_id);
  saveRateSheet(db, {
    source: { mailFileId: files[0].mail_file_id },
    property: { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'TA', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-04-30',
    sheet_excerpts: ['Áp dụng từ 01/01/2027 đến 30/04/2027. Đơn vị tính: VNĐ, giá phòng/đêm, đã gồm ăn sáng và VAT.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT' },
    lines: [{ room: 'Deluxe Double', guests: 2, meal_plan: 'BB', price: 1950000, unit: 'phòng/đêm', excerpt: 'Deluxe Double | 2 | 1.950.000' }],
  });

  await page.locator('#dimo-v3-check').click();
  await page.locator('#dimo-v3-result .dimo-v3-replacements').waitFor();
  const v2ResultText = await page.locator('#dimo-v3-result').innerText();
  assert.match(v2ResultText, /Dòng cũ cần từ chối trên DIMO \(1\)/u);
  assert.match(v2ResultText, /Deluxe Double/u);
  // Old and new rows read as room · period · price; record ids only live in the downloaded file.
  assert.match(v2ResultText, /Deluxe Double · Kỳ lưu trú 01\/01\/2027 – 30\/04\/2027 · 1\.850\.000 ₫ \(nguồn: 1\.850\.000\)/u);
  assert.match(v2ResultText, /1\.950\.000 ₫ \(nguồn: 1\.950\.000\)/u);
  assert.doesNotMatch(v2ResultText, /_v1_l1|_v2_l1/u);
  assert.equal(await page.locator('#dimo-v3-download-replacements').isVisible(), true);

  const [repDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#dimo-v3-download-replacements').click(),
  ]);
  assert.match(repDownload.suggestedFilename(), /-thay-the\.md$/u);
  const repPath = join(root, repDownload.suggestedFilename());
  await repDownload.saveAs(repPath);
  const repContent = readFileSync(repPath, 'utf8');
  assert.match(repContent, /# Dòng cũ cần từ chối trên DIMO/u);
  assert.match(repContent, /1\.850\.000 → 1\.950\.000/u);

  // Check responsive layout at 390px mobile (including replacement table)
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false, 'CSV v3 export dialog must not overflow at 390px');
  await page.locator('#dimo-v3-cancel').click();
});

test('exported fixture passes JS and Python, unreadable rate stays BLOCKED beside CANDIDATE rates, and previousCsv bumps only the changed rate', async t => {
  const sampleExport = readFileSync(join(project, 'tests', 'fixtures', 'dimo-v3', 'sample-export-v3.csv'), 'utf8');
  assert.equal(validateCsvText(sampleExport).issues.length, 0);

  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN HẢI ÂU (NỘI ĐỊA)',
    'Mùa thấp điểm 01/01/2027 – 30/04/2027; Mùa cao điểm 01/05/2027 – 31/08/2027.',
    'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ. Không áp dụng ngày lễ.',
  ], [
    ['Hạng phòng', 'Mùa', 'Ngày', 'Giá'],
    ['Deluxe', 'Thấp điểm', 'Đầu tuần (CN-T5)', '1.850.000'],
    ['Deluxe', 'Thấp điểm', 'Cuối tuần (T6-T7)', '2.150.000'],
    ['Suite', 'Cao điểm', 'Tất cả các ngày', '3.xxx.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-blk', name: 'BangGia-HaiAu-2027.docx', bytes, body: 'Khách sạn Hải Âu' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);

  const baseInput = {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Hải Âu', province_city: 'Đà Nẵng' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-08-31',
    sheet_excerpts: [
      'Mùa thấp điểm 01/01/2027 – 30/04/2027; Mùa cao điểm 01/05/2027 – 31/08/2027.',
      'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ. Không áp dụng ngày lễ.',
    ],
    conditions: {
      inclusions: 'Đã bao gồm ăn sáng',
      taxes_fees: 'Đã bao gồm VAT và phí phục vụ',
      extra_bed: 'Giường phụ: 650.000 VNĐ/đêm.',
      children: 'Trẻ 6-11 tuổi phụ thu 250.000 VNĐ/đêm.',
      cancellation: 'Hủy trong vòng 7 ngày tính phí 1 đêm.',
    },
    lines: [
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1850000, unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', season: 'Thấp điểm 2027', day_type: 'weekday', days: 'CN-T5', excerpt: 'Deluxe | Thấp điểm | Đầu tuần (CN-T5) | 1.850.000' },
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 2150000, unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', season: 'Thấp điểm 2027', day_type: 'weekend', days: 'T6-T7', excerpt: 'Deluxe | Thấp điểm | Cuối tuần (T6-T7) | 2.150.000' },
      { room: 'Suite', guests: 2, meal_plan: 'BB', price: null, unit: 'phòng/đêm', stay_start: '2027-05-01', stay_end: '2027-08-31', season: 'Cao điểm 2027', day_type: 'all', excerpt: 'Suite | Cao điểm | Tất cả các ngày | 3.xxx.000', unclear: 'Số bị che dấu x' },
    ],
  };
  const s1 = saveRateSheet(db, baseInput, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(s1.property_id);
  linkHotel(db, prop.property_key, 'h_hai_au_dn');

  const round1 = exportHotelV3Csv(db, s1.property_id);
  assert.equal(round1.ok, true, JSON.stringify(round1.validation.issues));
  assert.equal(round1.summary.candidateRates, 2);
  assert.equal(round1.summary.blockedRates, 1);
  assert.ok(round1.summary.reviewWarnings >= 1, 'EXCLUDES_HOLIDAYS should emit a WARNING review item');
  const parsed1 = validateCsvText(round1.csv);
  const blockedRate = parsed1.records.find(r => r.record_type === 'ROOM_RATE' && r.payload.effective_state === 'BLOCKED');
  assert.equal(blockedRate.payload.amount, null);
  assert.equal(blockedRate.payload.raw_amount_text, '3.xxx.000');

  // Bump ONLY line 1 price in v2 (using same source + previousCsv): only 1 row changes, all other rows identical!
  const v2Lines = baseInput.lines.map((l, idx) => idx === 0 ? { ...l, price: 1950000, excerpt: 'Deluxe | Thấp điểm | Đầu tuần (CN-T5) | 1.950.000' } : l);
  // Write updated doc text into mail_file_analysis for v2 excerpt verification
  const prevText = db.prepare('SELECT text FROM mail_file_analysis WHERE mail_file_id=?').get(f.mail_file_id).text;
  db.prepare('UPDATE mail_file_analysis SET text=? WHERE mail_file_id=?')
    .run(prevText + '\nDeluxe | Thấp điểm | Đầu tuần (CN-T5) | 1.950.000', f.mail_file_id);
  const s2 = saveRateSheet(db, { ...baseInput, lines: v2Lines }, { engine: 'codex' });
  assert.equal(s2.version, 2);

  const round2 = exportHotelV3Csv(db, s1.property_id, { previousCsv: round1.csv });
  assert.equal(round2.ok, true, JSON.stringify(round2.validation.issues));
  assert.equal(round2.validation.warnings.length, 0);
  const rows1 = round1.csv.trim().split('\n').slice(1);
  const rows2 = round2.csv.trim().split('\n').slice(1);
  assert.equal(rows2.length, rows1.length);
  const unchanged = rows2.filter(r => rows1.includes(r));
  const added = rows2.filter(r => !rows1.includes(r));
  assert.equal(unchanged.length, rows1.length - 2, 'every unchanged record must be byte-identical for SKIP');
  // The holiday note names the price rows it is about, so it follows the changed row.
  assert.equal(added.length, 2, 'only the changed ROOM_RATE and the note that points at it should be new');
  assert.match(added[1], /,REVIEW_ITEM,[\s\S]*_v2_l1/u);
  assert.match(added[0], /,ROOM_RATE,rate_[0-9a-f]+_v2_l1,/u);
  assert.match(added[0], /""amount"":""1950000""/u);

  // Replacement list for round2 must report exactly the 1 replaced Deluxe weekday rate
  assert.equal(round2.replacements.length, 1);
  const [rep] = round2.replacements;
  assert.equal(rep.record_type, 'ROOM_RATE');
  assert.equal(rep.room, 'Deluxe');
  assert.match(rep.period, /Thấp điểm 2027/u);
  assert.equal(rep.day_applicability, 'WEEKDAY');
  assert.equal(rep.days_of_week, 'SUN,MON,TUE,WED,THU');
  assert.equal(rep.old_value, '1.850.000');
  assert.equal(rep.new_value, '1.950.000');
  assert.match(rep.old_record_id, /^rate_[0-9a-f]+_v1_l1$/u);
  assert.match(rep.new_record_id, /^rate_[0-9a-f]+_v2_l1$/u);
  assert.equal(round2.replacementsFilename, replacementsFilenameFor(round2.filename));
  assert.match(round2.replacementsFilename, /-thay-the\.md$/u);
  assert.match(round2.replacementsMarkdown, /# Dòng cũ cần từ chối trên DIMO/u);
  assert.match(round2.replacementsMarkdown, new RegExp(rep.old_record_id));
  assert.match(round2.replacementsMarkdown, new RegExp(rep.new_record_id));
  assert.match(round2.replacementsMarkdown, /1\.850\.000 → 1\.950\.000/u);

  // CLI export-v3 --previous writes both CSV and companion -thay-the.md file
  const cliPrevPath = join(root, 'cli-round1.csv');
  const cliOutPath = join(root, 'cli-round2.csv');
  writeFileSync(cliPrevPath, round1.csv, 'utf8');
  const cliJson = JSON.parse(execFileSync(process.execPath, [
    join(project, 'src', 'cli.mjs'),
    'dimo', 'export-v3', '--data-dir', root, '--id', String(s1.property_id),
    '--previous', cliPrevPath, '--out', cliOutPath,
  ], { encoding: 'utf8' }));
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.replacementsFile, join(root, 'cli-round2-thay-the.md'));
  assert.equal(cliJson.replacements.length, 1);
  assert.match(readFileSync(cliJson.replacementsFile, 'utf8'), /1\.850\.000 → 1\.950\.000/u);

  const python = detectPython();
  if (python) {
    const pyRes = runPythonParity(python, [
      { name: 'fixture', csv: sampleExport },
      { name: 'round1', csv: round1.csv },
      { name: 'round2', csv: round2.csv },
    ]);
    for (const r of pyRes) assert.equal(r.issues.length, 0, `${r.name}: ${JSON.stringify(r.issues)}`);
  }
});

test('zl-dimo guard blocks export when BLOCKER REVIEW_ITEM targets shared records and passes when targeting blocked ROOM_RATE only', async t => {
  const sampleText = readFileSync(SAMPLE_CSV, 'utf8');
  const baseRows = parseCsvText(sampleText);

  // Case 1: BLOCKER targeting shared ROOM_CATEGORY (and SOURCE_DOCUMENT / RATE_PLAN / PERIOD) -> 0 v3 errors, >=1 zl-dimo warning -> export BLOCKED
  for (const [label, targetId, expectedType] of [
    ['ROOM_CATEGORY', 'room_dlx', 'ROOM_CATEGORY'],
    ['SOURCE_DOCUMENT', 'src1', 'SOURCE_DOCUMENT'],
    ['RATE_PLAN', 'plan_bb', 'RATE_PLAN'],
    ['PERIOD', 'per_low', 'PERIOD'],
  ]) {
    const rows = baseRows.map(r => [...r]);
    rows.push([SCHEMA_VERSION, 'REVIEW_ITEM', `rv_bad_${label.toLowerCase()}`, 'lanrung', 'CREATE', dumpsPayload({
      kind: 'DATA_QUALITY',
      severity: 'BLOCKER',
      related_records: [targetId],
      subject: `Lỗi dùng chung ${label}`,
      description_vi: 'Mục chặn trỏ nhầm bản ghi dùng chung.',
      source_values: 'raw',
      source_ref: 'src1',
      page_ref: 'p1',
    })]);
    const csv = serializeCsvRows(rows);
    const res = validateForZlDimoExport(csv);
    assert.equal(res.issues.length, 0, `${label}: must remain 0 v3 schema errors for Python parity`);
    assert.equal(res.warnings.length, 1, `${label}: must emit zl-dimo warning`);
    assert.equal(res.warnings[0].code, 'BLOCKER_TARGETS_SHARED_RECORD');
    assert.equal(res.warnings[0].target_type, expectedType);
    assert.equal(res.warnings[0].target_id, targetId);
    assert.equal(res.canExport, false, `${label}: export must be blocked`);
    assert.equal(res.ok, false);
  }

  // Case 2: Current D5-style file — WARNING on shared SOURCE_DOCUMENT + BLOCKER targeting ONLY blocked Ocean Suite ROOM_RATE -> PASSES
  const passRows = baseRows.map(r => [...r]);
  passRows.push([SCHEMA_VERSION, 'ROOM_CATEGORY', 'room_ocean_suite', 'lanrung', 'CREATE', dumpsPayload({
    ...JSON.parse(baseRows[3][5]),
    original_name: 'Ocean Suite',
    normalized_name: 'Ocean Suite',
  })]);
  passRows.push([SCHEMA_VERSION, 'ROOM_RATE', 'rate_ocean_high_blocked', 'lanrung', 'CREATE', dumpsPayload({
    ...JSON.parse(baseRows[6][5]),
    room_ref: 'room_ocean_suite',
    day_applicability: 'ALL_DAYS',
    days_of_week: null,
    amount: null,
    raw_amount_text: '3.xxx.000',
    effective_state: 'BLOCKED',
    blocked_reason: 'Số tiền bị che bằng dấu x (3.xxx.000).',
  })]);
  passRows.push([SCHEMA_VERSION, 'REVIEW_ITEM', 'rv_ocean_blocked', 'lanrung', 'CREATE', dumpsPayload({
    kind: 'DATA_QUALITY',
    severity: 'BLOCKER',
    related_records: ['rate_ocean_high_blocked'],
    subject: 'Dòng giá bị chặn (Ocean Suite)',
    description_vi: 'Số tiền bị che bằng dấu x (3.xxx.000).',
    source_values: 'Ocean Suite | Cao điểm | 3.xxx.000',
    source_ref: 'src1',
    page_ref: 'p1',
  })]);
  passRows.push([SCHEMA_VERSION, 'REVIEW_ITEM', 'rv_holiday_warn', 'lanrung', 'CREATE', dumpsPayload({
    kind: 'AMBIGUITY',
    severity: 'WARNING',
    related_records: ['src1', 'room_dlx'],
    subject: 'Cảnh báo dùng chung hợp lệ',
    description_vi: 'WARNING không chặn duyệt nên được trỏ tới bản ghi dùng chung.',
    source_values: 'Không áp dụng lễ',
    source_ref: 'src1',
    page_ref: 'p1',
  })]);
  const passCsv = serializeCsvRows(passRows);
  const passRes = validateForZlDimoExport(passCsv);
  assert.equal(passRes.issues.length, 0, JSON.stringify(passRes.issues));
  assert.equal(passRes.warnings.length, 0, JSON.stringify(passRes.warnings));
  assert.equal(passRes.canExport, true);
  assert.equal(checkZlDimoWarnings(passRes.records).length, 0);

  // Case 3: Exporter obeys BLOCKER-scope rule on conflicting PERIOD dates and non-VND / per-guest lines
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN CÁT TRẮNG (NỘI ĐỊA)',
    'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng và VAT.',
  ], [
    ['Hạng phòng', 'Kỳ', 'Giá'],
    ['Deluxe', '01/01/2027 - 30/04/2027', '1.800.000'],
    ['Suite', '01/09/2027 - 01/05/2027', '2.500.000'],
    ['Villa', '01/01/2027 - 30/04/2027', '150 USD'],
    ['Dorm', '01/01/2027 - 30/04/2027', '500.000 / khách'],
  ]);
  importDocx(db, dirs, root, { key: 'm-scope', name: 'BangGia-CatTrang-2027.docx', bytes, body: 'Khách sạn Cát Trắng' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);

  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Cát Trắng', province_city: 'Đà Nẵng' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-04-30',
    sheet_excerpts: ['Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng và VAT.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT' },
    lines: [
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1800000, unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', excerpt: 'Deluxe | 01/01/2027 - 30/04/2027 | 1.800.000' },
      { room: 'Suite', guests: 2, meal_plan: 'BB', price: 2500000, unit: 'phòng/đêm', stay_start: '2027-05-01', stay_end: '2027-09-01', excerpt: 'Suite | 01/09/2027 - 01/05/2027 | 2.500.000' },
      { room: 'Villa', guests: 2, meal_plan: 'BB', price: 150, currency: 'USD', unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', excerpt: 'Villa | 01/01/2027 - 30/04/2027 | 150 USD' },
      { room: 'Dorm', guests: 1, meal_plan: 'BB', price: 500000, unit: 'khách/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', excerpt: 'Dorm | 01/01/2027 - 30/04/2027 | 500.000 / khách' },
    ],
  }, { engine: 'codex' });
  // Simulate inverted period dates in DB (e.g., from legacy import) to verify CONFLICT handling
  db.prepare("UPDATE rate_sheet_lines SET stay_start='2027-09-01', stay_end='2027-05-01' WHERE sheet_id=? AND room='Suite'")
    .run(saved.id);
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, 'h_cat_trang_dn');

  const exp = exportHotelV3Csv(db, saved.property_id);
  assert.equal(exp.ok, true, JSON.stringify(exp.validation));
  assert.equal(exp.validation.issues.length, 0);
  assert.equal(exp.validation.warnings.length, 0);

  const parsed = validateForZlDimoExport(exp.csv);
  assert.equal(parsed.canExport, true);
  // Deluxe VND rate stays CANDIDATE, Suite with conflicted PERIOD dates is BLOCKED
  const dlxRate = parsed.records.find(r => r.record_type === 'ROOM_RATE' && r.payload.amount === '1800000');
  const suiteRate = parsed.records.find(r => r.record_type === 'ROOM_RATE' && r.payload.amount === '2500000');
  assert.equal(dlxRate.payload.effective_state, 'CANDIDATE');
  assert.equal(suiteRate.payload.effective_state, 'BLOCKED');
  // Every BLOCKER REVIEW_ITEM targets ONLY ROOM_RATE/CHARGE/POLICY (never shared records)
  const recordTypeById = new Map(parsed.records.map(r => [r.record_id, r.record_type]));
  const blockers = parsed.records.filter(r => r.record_type === 'REVIEW_ITEM' && r.payload.severity === 'BLOCKER');
  assert.ok(blockers.length >= 1, 'blocked Suite rate should have its own BLOCKER review item');
  for (const b of blockers) {
    for (const rel of b.payload.related_records) {
      assert.ok(['ROOM_RATE', 'CHARGE', 'POLICY'].includes(recordTypeById.get(rel)),
        `BLOCKER ${b.record_id} must not target ${recordTypeById.get(rel)} (${rel})`);
    }
  }
  // Conflicted PERIOD + USD + per-guest warnings exist at WARNING level (not BLOCKER)
  const warnReviews = parsed.records.filter(r => r.record_type === 'REVIEW_ITEM' && r.payload.severity === 'WARNING');
  assert.ok(warnReviews.some(r => r.payload.kind === 'CONFLICT'), 'conflicted period emits WARNING');
  assert.ok(warnReviews.some(r => r.payload.kind === 'SCOPE' && /USD/u.test(r.payload.description_vi)), 'USD emits WARNING');
  assert.ok(warnReviews.some(r => r.payload.kind === 'SCOPE' && /ROOM_NIGHT/u.test(r.payload.description_vi)), 'per-guest emits WARNING');

  const python = detectPython();
  if (python) {
    const pyRes = runPythonParity(python, [
      { name: 'pass_case', csv: passCsv },
      { name: 'exporter_scope_case', csv: exp.csv },
    ]);
    for (const r of pyRes) assert.equal(r.issues.length, 0, `${r.name}: ${JSON.stringify(r.issues)}`);
  }
});

test('buildReplacementList detects versioned ROOM_RATE, CHARGE, and POLICY replacements accurately', async () => {
  const sampleText = readFileSync(SAMPLE_CSV, 'utf8');
  const prevRows = parseCsvText(sampleText);
  const currRows = prevRows.map(r => [...r]);

  // Replace ROOM_RATE (row 6): 1.850.000 -> 1.950.000 (and update REVIEW_ITEM ref on row 9)
  const ratePayload = JSON.parse(currRows[6][5]);
  currRows[6][2] = 'rate_dlx_low_wd_v2';
  currRows[6][5] = dumpsPayload({ ...ratePayload, amount: '1950000', raw_amount_text: '1.950.000' });
  const revPayload = JSON.parse(currRows[9][5]);
  currRows[9][5] = dumpsPayload({ ...revPayload, related_records: ['rate_dlx_low_wd_v2'] });

  // Replace CHARGE (row 7): child surcharge 250.000 -> 300.000
  const chgPayload = JSON.parse(currRows[7][5]);
  currRows[7][2] = 'chg_child_v2';
  currRows[7][5] = dumpsPayload({ ...chgPayload, amount: '300000', raw_amount_text: '300.000' });

  // Replace POLICY (row 8): cancellation 7 days -> 5 days
  const polPayload = JSON.parse(currRows[8][5]);
  currRows[8][2] = 'pol_cancel_v2';
  currRows[8][5] = dumpsPayload({
    ...polPayload,
    days_before_max: 4,
    penalty_percent: '50',
    normalized_rule_vi: 'Hủy trong vòng 5 ngày trước ngày đến: phạt 50% tổng đặt phòng.',
  });

  const currCsv = serializeCsvRows(currRows);
  assert.equal(validateForZlDimoExport(currCsv).canExport, true);

  const list = buildReplacementList(sampleText, currCsv);
  assert.equal(list.length, 3);

  const rateRep = list.find(x => x.record_type === 'ROOM_RATE');
  assert.equal(rateRep.old_record_id, 'rate_dlx_low_wd');
  assert.equal(rateRep.new_record_id, 'rate_dlx_low_wd_v2');
  assert.equal(rateRep.room, 'Deluxe Double');
  assert.match(rateRep.period, /Thấp điểm 2027/u);
  assert.equal(rateRep.day_type, 'WEEKDAY (SUN,MON,TUE,WED,THU)');
  assert.equal(rateRep.old_value, '1.850.000');
  assert.equal(rateRep.new_value, '1.950.000');

  const chgRep = list.find(x => x.record_type === 'CHARGE');
  assert.equal(chgRep.old_record_id, 'chg_child');
  assert.equal(chgRep.new_record_id, 'chg_child_v2');
  assert.equal(chgRep.old_value, '250.000');
  assert.equal(chgRep.new_value, '300.000');

  const polRep = list.find(x => x.record_type === 'POLICY');
  assert.equal(polRep.old_record_id, 'pol_cancel');
  assert.equal(polRep.new_record_id, 'pol_cancel_v2');
  assert.match(polRep.old_value, /phạt 100% đêm đầu/u);
  assert.match(polRep.new_value, /phạt 50% tổng đặt phòng/u);

  const md = formatReplacementsMarkdown(list, { csvFilename: 'lanrung-v2.csv' });
  assert.match(md, /`lanrung-v2\.csv`/u);
  assert.match(md, /rate_dlx_low_wd/u);
  assert.match(md, /chg_child_v2/u);
  assert.match(md, /pol_cancel_v2/u);

  // On screen each row reads the way DIMO's contract tab shows it: room as in the file, period with dates, price in ₫.
  assert.deepEqual(rateRep.old_line, {
    room: 'Deluxe Double',
    period: 'Thấp điểm 2027 · 01/01/2027 – 30/06/2027 · ngày thường (CN, T2, T3, T4, T5)',
    price: '1.850.000 ₫ (nguồn: 1.850.000)',
  });
  assert.equal(rateRep.new_line.price, '1.950.000 ₫ (nguồn: 1.950.000)');
  assert.match(chgRep.old_line.price, /^250\.000 ₫/u);
  const { dimoV3ResultMarkup } = await import('../frontend/dimo-ui.mjs');
  const html = dimoV3ResultMarkup({ ok: true, filename: 'lanrung-v2.csv', replacementsFilename: 'lanrung-v2-thay-the.md',
    validation: { issues: [], warnings: [] }, summary: { totalRows: 10, byType: {} },
    replacements: [...list, { ...rateRep }] });
  const text = html.replace(/<[^>]*>/gu, ' ').replace(/&quot;/gu, '"').replace(/&gt;/gu, '>').replace(/\s+/gu, ' ');
  assert.doesNotMatch(text, /rate_dlx_low_wd|chg_child|pol_cancel|room_dlx|per_low|WEEKDAY|SUN,MON|CANDIDATE|BLOCKED/u);
  assert.match(text, /Deluxe Double · Thấp điểm 2027 · 01\/01\/2027 – 30\/06\/2027 · ngày thường \(CN, T2, T3, T4, T5\) · 1\.850\.000 ₫ \(nguồn: 1\.850\.000\)/u);
  assert.match(text, /1\.950\.000 ₫/u);
  assert.match(text, /Từ chối 2 dòng giống nhau/u);
  assert.match(text, /tab Hợp đồng → mục Giá phòng .hoặc mục phụ thu. → tìm dòng cũ ở bảng dưới/u);
  assert.match(text, /Đã có bảng giá mới thay thế/u);
  assert.equal(looksLikeCode(text.replace('lanrung-v2-thay-the.md', '').replace('lanrung-v2.csv', '')), false, text);

  // Unchanged CSV produces empty replacement list
  assert.deepEqual(buildReplacementList(sampleText, sampleText), []);
  assert.equal(formatReplacementsMarkdown([]), null);

  // Cross-source matching by target_hotel_id + room name + overlapping dates, plus full step 9i markdown sections
  const crossPrev = [
    HEADER,
    ['3.0.0', 'HOTEL_LINK', '20.link', '20', 'LINK', dumpsPayload({ target_hotel_id: '20', expected_name: 'Khách sạn Biển Xanh', source_url: 'https://dimotravel.vn/admin/hotels/20', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', '20.f1.src', '20', 'CREATE', dumpsPayload({ filename: 'b.pdf', media_type: 'application/pdf', inclusion: 'IMPORTABLE', document_kind: 'CONTRACT', language: 'vi', market_scope: 'ALL_MARKETS', source_url: 'zl-dimo://a' })],
    ['3.0.0', 'ROOM_CATEGORY', '20.f1.rm.r0', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', source_excerpt: 'Deluxe', original_name: 'Deluxe Room', normalized_name: 'Deluxe Room' })],
    ['3.0.0', 'RATE_PLAN', '20.f1.plan.BB', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', source_excerpt: 'BB', code: 'BB', name: 'Phòng + ăn sáng', meal_basis: 'BB' })],
    ['3.0.0', 'PERIOD', '20.f1.per.HI', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', source_excerpt: '01/11-31/12', group_code: 'HI', label: '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', kind: 'SEASON', start_date: '2026-11-01', end_date: '2026-12-31', raw_text: '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', date_status: 'EXACT' })],
    ['3.0.0', 'ROOM_RATE', '20.f1.rm.r0.hi', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', source_excerpt: 'Deluxe 1,050,000', room_ref: '20.f1.rm.r0', rate_plan_ref: '20.f1.plan.BB', period_group: 'HI', rate_kind: 'BASE_SEASONAL', market_scope: 'ALL_MARKETS', booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', holiday_rule: 'NOT_STATED', meal_basis: 'BB', currency: 'VND', amount: '1050000', raw_amount_text: '1,050,000', charge_unit: 'ROOM_NIGHT', tax_status: 'INCLUDED', service_charge_status: 'INCLUDED', conditions: 'Cột CONTRACT RATE', effective_state: 'CANDIDATE' })],
  ];
  const crossCurr = [
    HEADER,
    ['3.0.0', 'HOTEL_LINK', 'h_20', 'h_20', 'LINK', dumpsPayload({ target_hotel_id: '20', expected_name: 'Khách sạn Biển Xanh', source_url: 'https://dimotravel.vn/admin/hotels/20', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', 'src_20', 'h_20', 'CREATE', dumpsPayload({ filename: 'b.pdf', media_type: 'application/pdf', inclusion: 'IMPORTABLE', document_kind: 'CONTRACT', language: 'vi', market_scope: 'ALL_MARKETS', source_url: 'zl-dimo://b' })],
    ['3.0.0', 'ROOM_CATEGORY', 'room_dlx', 'h_20', 'CREATE', dumpsPayload({ source_ref: 'src_20', source_excerpt: 'Deluxe Room', original_name: 'Deluxe Room', normalized_name: 'Deluxe Room' })],
    ['3.0.0', 'RATE_PLAN', 'plan_bb', 'h_20', 'CREATE', dumpsPayload({ source_ref: 'src_20', source_excerpt: 'BB', code: 'BB', name: 'Phòng + ăn sáng', meal_basis: 'BB' })],
    ['3.0.0', 'PERIOD', 'per_hi_1', 'h_20', 'CREATE', dumpsPayload({ source_ref: 'src_20', source_excerpt: '01/11-31/12', group_code: 'STAY_SPLIT', label: '01/11/2026 – 23/12/2026', kind: 'SEASON', start_date: '2026-11-01', end_date: '2026-12-23', raw_text: '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', date_status: 'EXACT' })],
    ['3.0.0', 'PERIOD', 'per_hi_2', 'h_20', 'CREATE', dumpsPayload({ source_ref: 'src_20', source_excerpt: '01/11-31/12', group_code: 'STAY_SPLIT', label: '25/12/2026 – 30/12/2026', kind: 'SEASON', start_date: '2026-12-25', end_date: '2026-12-30', raw_text: '01/11/2026 – 31/12/2026 excl. 24 & 31 Dec', date_status: 'EXACT' })],
    ['3.0.0', 'ROOM_RATE', 'rate_dlx_new', 'h_20', 'CREATE', dumpsPayload({ source_ref: 'src_20', source_excerpt: 'Deluxe 1,050,000', room_ref: 'room_dlx', rate_plan_ref: 'plan_bb', period_group: 'STAY_SPLIT', rate_kind: 'BASE_SEASONAL', market_scope: 'ALL_MARKETS', booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', holiday_rule: 'NOT_STATED', meal_basis: 'BB', currency: 'VND', amount: '1050000', raw_amount_text: '1,050,000', charge_unit: 'ROOM_NIGHT', tax_status: 'INCLUDED', service_charge_status: 'INCLUDED', conditions: null, effective_state: 'CANDIDATE' })],
    ['3.0.0', 'REVIEW_ITEM', 'rv_new', 'h_20', 'CREATE', dumpsPayload({ kind: 'MISSING', severity: 'WARNING', related_records: ['rate_dlx_new'], subject: 'Ưu đãi chưa nhập: Early bird', description_vi: 'Cần xem lại ưu đãi Early bird.' })],
  ];
  const crossList = buildReplacementList(serializeCsvRows(crossPrev), serializeCsvRows(crossCurr));
  assert.equal(crossList.length, 1);
  assert.equal(crossList[0].old_record_id, '20.f1.rm.r0.hi');
  assert.equal(crossList[0].new_record_id, 'rate_dlx_new');
  assert.match(crossList[0].old_line.period, /excl\. 24 & 31 Dec/u);
  assert.match(crossList[0].new_line.period, /01\/11\/2026 – 23\/12\/2026; 25\/12\/2026 – 30\/12\/2026/u);
  const crossParsed = parseRows(crossCurr).records;
  const crossMd = formatReplacementsMarkdown(crossList, { csvFilename: 'h20.csv', currentRecords: crossParsed });
  assert.match(crossMd, /## Bảng dòng mới \(1\)/u);
  assert.match(crossMd, /## Dòng cũ cần từ chối \(1\)/u);
  assert.match(crossMd, /1\.050\.000 ₫/u);
  assert.match(crossMd, /## Các REVIEW_ITEM mới \(1\)/u);
  assert.match(crossMd, /Ưu đãi chưa nhập: Early bird/u);
  assert.deepEqual(findPreviousIdCollisions(serializeCsvRows(crossPrev), serializeCsvRows(crossCurr)), []);
});

test('replacement CSV never collides with old record_id or source_id of the same hotel', async t => {
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÓNG BẠC (NỘI ĐỊA)',
    'Mùa thường 01/01/2027 – 31/12/2027 (trừ ngày lễ).',
    'Đơn vị tính: VNĐ, giá phòng/đêm, đã bao gồm ăn sáng, VAT và phí phục vụ.',
  ], [
    ['Hạng phòng', 'Mùa', 'Giá'],
    ['Deluxe', 'Cả năm', '1.800.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-coll', name: 'BangGia-SongBac-2027.docx', bytes, body: 'Khách sạn Sóng Bạc' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sóng Bạc', province_city: 'Đà Nẵng' },
    rate_type: 'TA', title: 'Bảng giá TA 2027', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-12-31',
    sheet_excerpts: ['Mùa thường 01/01/2027 – 31/12/2027 (trừ ngày lễ).'],
    conditions: { inclusions: 'Đã bao gồm ăn sáng', taxes_fees: 'Đã bao gồm VAT và phí phục vụ' },
    lines: [
      {
        room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1800000, unit: 'phòng/đêm',
        stay_start: '2027-01-01', stay_end: '2027-12-31', season: 'Cả năm 2027',
        conditions: { other: 'Áp dụng khách lẻ FIT.' },
        excerpt: 'Deluxe | Cả năm | 1.800.000',
      },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, '20');

  const round1 = exportHotelV3Csv(db, saved.property_id);
  assert.equal(round1.ok, true, JSON.stringify(round1.validation.issues));

  // Case A: Re-export same version=1 after a rule/conditions change with previousCsv: changed row gets a fresh record_id
  const parsed1 = validateCsvText(round1.csv);
  const mutatedOldRows = parseCsvText(round1.csv).map((row, idx) => {
    if (idx === 0 || row[1] !== 'ROOM_RATE') return row;
    const p = JSON.parse(row[5]);
    return [...row.slice(0, 5), dumpsPayload({ ...p, conditions: 'Cột CONTRACT RATE; Áp dụng khách lẻ FIT.' })];
  });
  const simulatedOldCsv = serializeCsvRows(mutatedOldRows);
  const sameVerReplace = exportHotelV3Csv(db, saved.property_id, { previousCsv: simulatedOldCsv });
  assert.equal(sameVerReplace.ok, true, JSON.stringify(sameVerReplace.validation.issues));
  assert.deepEqual(
    findPreviousIdCollisions(simulatedOldCsv, sameVerReplace.csv, { allowIdenticalUnchanged: true }),
    [],
    'changed record_id must differ from previousCsv even on version 1',
  );
  assert.equal(sameVerReplace.replacements.length, 1);
  assert.notEqual(sameVerReplace.replacements[0].old_record_id, sameVerReplace.replacements[0].new_record_id);

  // Case B: Full replacement with replaceRevision: every single record_id and source_id is brand-new (0 collisions even without allowIdenticalUnchanged)
  const fullRev = exportHotelV3Csv(db, saved.property_id, { previousCsv: round1.csv, replaceRevision: 'r12' });
  assert.equal(fullRev.ok, true, JSON.stringify(fullRev.validation.issues));
  assert.deepEqual(
    findPreviousIdCollisions(round1.csv, fullRev.csv, { allowIdenticalUnchanged: false }),
    [],
    'replaceRevision must prevent ANY record_id or source_id collision across all rows of the hotel',
  );
  const revRecords = validateCsvText(fullRev.csv).records;
  for (const r of revRecords) {
    assert.match(r.record_id, /\.r12$/u, `${r.record_type} ${r.record_id} carries .r12 suffix`);
  }

  // Case C: Cross-source collision guard remaps matching legacy IDs (e.g., 20.f1.rm.r0 or link) so old rows are never skipped
  const legacyPrev = serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', 'link', '20', 'LINK', dumpsPayload({ target_hotel_id: '20', expected_name: 'Khách sạn Sóng Bạc', source_url: 'https://dimotravel.vn/admin/hotels/20', identity_evidence: 'Khớp' })],
    ...parsed1.records.slice(1).map(r => [SCHEMA_VERSION, r.record_type, r.record_id, '20', r.operation, dumpsPayload({ ...r.payload })]),
  ]);
  const againstLegacy = exportHotelV3Csv(db, saved.property_id, { previousCsv: legacyPrev, replaceRevision: 'r12' });
  assert.equal(againstLegacy.ok, true);
  assert.deepEqual(findPreviousIdCollisions(legacyPrev, againstLegacy.csv, { allowIdenticalUnchanged: false }), []);

  const python = detectPython();
  if (python) {
    const pyRes = runPythonParity(python, [
      { name: 'same_ver_replace', csv: sameVerReplace.csv },
      { name: 'full_rev', csv: fullRev.csv },
      { name: 'against_legacy', csv: againstLegacy.csv },
    ]);
    for (const r of pyRes) assert.equal(r.issues.length, 0, `${r.name}: ${JSON.stringify(r.issues)}`);
  }
});

test('v3 export and dashboard markup distinguish ROH/group (GIT) rates from travel agent (FIT) rates', async t => {
  const { hotelRatesMarkup } = await import('../frontend/dimo-ui.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dimo-v3-roh-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => {
    try { db.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });

  const prop = ensureProperty(db, { name: 'Khu nghỉ dưỡng Kênh Gà Mẫu', province_city: 'Ninh Bình' });
  const ref = propertyRef(prop.property_key);
  db.prepare(`INSERT INTO dimo_item_results(kind,ref,external_id,dimo_id,result,updated_at)
    VALUES('hotel',?,?,?,'CREATED',?)`).run(ref, ref, '777', new Date().toISOString());

  setMailAi(db, true);
  const rawDoc = wordFile([
    'KHU NGHỈ DƯỠNG KÊNH GÀ MẪU - HỢP ĐỒNG LỮ HÀNH 2027',
    'Áp dụng 01/01/2027 - 31/12/2027. Đơn vị: VNĐ, giá phòng/đêm.',
  ], [
    ['Hạng phòng', 'Giá'],
    ['Deluxe', '2.200.000'],
    ['ROH (from 10 rooms)', '1.800.000'],
  ]);
  importDocx(db, dirs, root, {
    key: 'mail-roh-1',
    name: 'MNW-CONTRACT-2027.docx',
    bytes: rawDoc,
    body: 'Khu nghỉ dưỡng Kênh Gà Mẫu gửi hợp đồng lữ hành 2027.',
  });
  const [f1] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f1.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f1.mail_file_id },
    property: { name: 'Khu nghỉ dưỡng Kênh Gà Mẫu', province_city: 'Ninh Bình' },
    rate_type: 'CONTRACT',
    title: 'Hợp đồng lữ hành 2027',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-12-31',
    conditions: {
      other: 'Hợp đồng lữ hành 2027 tách riêng giá phòng khách lẻ (FIT <08 phòng; đặt đoàn báo giá riêng) và cột giá đoàn ROH (>=10 phòng).',
    },
    sheet_excerpts: ['Áp dụng 01/01/2027 - 31/12/2027. Đơn vị: VNĐ, giá phòng/đêm.'],
    lines: [
      {
        room: 'Deluxe', price: 2200000, currency: 'VND', unit: 'phòng/đêm',
        stay_start: '2027-01-01', stay_end: '2027-12-31',
        conditions: { other: 'Giá hợp đồng lữ hành theo hạng phòng (FIT <08 phòng).' },
        excerpt: 'Deluxe | 2.200.000',
      },
      {
        room: 'ROH (Superior/Deluxe >=10 phòng)', price: 1800000, currency: 'VND', unit: 'phòng/đêm',
        stay_start: '2027-01-01', stay_end: '2027-12-31',
        conditions: { other: 'ROH — Giá đoàn tập thể (GIT) từ 10 phòng trở lên.' },
        excerpt: 'ROH (from 10 rooms) | 1.800.000',
      },
    ],
  });

  const exp = exportHotelsV3Csv(db, { propertyIds: [prop.id] });
  assert.equal(exp.ok, true);
  const parsed = validateForZlDimoExport(exp.csv);
  assert.equal(parsed.canExport, true);
  const fitRate = parsed.records.find(r => r.record_type === 'ROOM_RATE' && r.payload.amount === '2200000');
  const rohRate = parsed.records.find(r => r.record_type === 'ROOM_RATE' && r.payload.amount === '1800000');
  assert.equal(fitRate.payload.booking_segment, 'FIT');
  assert.equal(fitRate.payload.segment_rule, 'Khách lẻ (FIT) dưới 8 phòng');
  assert.equal(rohRate.payload.booking_segment, 'GIT');
  assert.equal(rohRate.payload.segment_rule, 'ROH đoàn từ 10 phòng trở lên');

  // Verify dashboard markup visibly distinguishes mixed sheet, ROH line, and pure group-only sheet
  const [sheet] = listRateSheets(db, { propertyId: prop.id });
  const html = hotelRatesMarkup({ id: prop.id, rateSheets: [sheet] });
  assert.match(html, /Giá lữ hành \+ 1 dòng ROH\/đoàn/u);
  assert.match(html, /ROH · Đoàn tập thể/u);

  const groupOnlyHtml = hotelRatesMarkup({
    id: prop.id,
    rateSheets: [{
      ...sheet,
      id: saved.id + 1,
      title: 'Gói khu tập thể đại lý 2027',
      file_name: 'MNW COMBO TẬP THỂ 2027.pdf',
      conditions: { other: 'File giá ĐOÀN TẬP THỂ (GIT).' },
      lines: [sheet.lines[1]],
    }],
  });
  assert.match(groupOnlyHtml, /File giá ROH · Đoàn tập thể \(GIT\)/u);
});

test('open-ended "Từ 01/01/2027 · CN-T6" is written as END_UNSPECIFIED with an empty end_date, verbatim raw_text and WEEKDAY SUN–FRI', async t => {
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÓNG XANH (NỘI ĐỊA)',
    'Áp dụng từ ngày 01/01/2027 trở đi.',
    'Đơn vị tính: VNĐ, giá phòng/đêm, đã bao gồm ăn sáng, VAT và phí phục vụ.',
  ], [
    ['Hạng phòng', 'Ngày', 'Giá'],
    ['Superior', 'CN-T6', '1.200.000'],
    ['Superior', 'T7', '1.500.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-open', name: 'BangGia-SongXanh-2027.docx', bytes, body: 'Khách sạn Sóng Xanh' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sóng Xanh', province_city: 'Nha Trang' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-01-01',
    sheet_excerpts: ['Áp dụng từ ngày 01/01/2027 trở đi.', 'Đơn vị tính: VNĐ, giá phòng/đêm, đã bao gồm ăn sáng, VAT và phí phục vụ.'],
    conditions: { inclusions: 'Đã bao gồm ăn sáng', taxes_fees: 'Đã bao gồm VAT và phí phục vụ' },
    lines: [
      { room: 'Superior', guests: 2, meal_plan: 'BB', price: 1200000, unit: 'phòng/đêm', stay_start: '2027-01-01', day_type: 'weekday', days: 'CN-T6', excerpt: 'Superior | CN-T6 | 1.200.000' },
      { room: 'Superior', guests: 2, meal_plan: 'BB', price: 1500000, unit: 'phòng/đêm', stay_start: '2027-01-01', day_type: 'weekend', days: 'T7', excerpt: 'Superior | T7 | 1.500.000' },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, 'h_song_xanh');

  const result = exportHotelV3Csv(db, saved.property_id);
  assert.equal(result.ok, true, JSON.stringify(result.validation.issues));
  assert.equal(result.validation.warnings.length, 0);
  const records = validateCsvText(result.csv).records;
  const periods = records.filter(r => r.record_type === 'PERIOD');
  assert.ok(periods.length >= 1);
  for (const period of periods) {
    assert.equal(period.payload.date_status, 'END_UNSPECIFIED');
    assert.equal(period.payload.start_date, '2027-01-01');
    assert.equal(period.payload.end_date ?? null, null, 'never invents an end date');
    assert.equal(period.payload.raw_text, 'Áp dụng từ ngày 01/01/2027 trở đi', 'raw_text is the source wording');
  }
  assert.doesNotMatch(result.csv, /2027-12-31|31\/12\/2027/u);
  const rates = records.filter(r => r.record_type === 'ROOM_RATE');
  assert.equal(rates.length, 2);
  assert.ok(rates.every(r => r.payload.effective_state === 'CANDIDATE'), 'open period does not block rates: ' + JSON.stringify(rates.map(r => r.payload.blocked_reason)));
  const weekday = rates.find(r => r.payload.amount === '1200000');
  assert.equal(weekday.payload.day_applicability, 'WEEKDAY');
  assert.equal(weekday.payload.days_of_week, 'SUN,MON,TUE,WED,THU,FRI');
  const periodIds = new Set(periods.map(p => p.record_id));
  assert.ok(!records.some(r => r.record_type === 'REVIEW_ITEM' && r.payload.related_records.some(id => periodIds.has(id))),
    'no "missing date" review item for an open period');
});

test('zl-dimo guard flags an END_UNSPECIFIED period that carries an end_date or lacks its start_date', () => {
  const sample = readFileSync(SAMPLE_CSV, 'utf8');
  const rows = parseCsvText(sample);
  const index = rows.findIndex((row, i) => i > 0 && row[1] === 'PERIOD');
  assert.ok(index > 0, 'sample has a PERIOD row');
  const guard = mutate => {
    const copy = rows.map(row => [...row]);
    const payload = JSON.parse(copy[index][5]);
    mutate(payload);
    copy[index][5] = dumpsPayload(payload);
    const parsed = validateCsvText(serializeCsvRows(copy));
    return checkZlDimoWarnings(parsed.records).filter(w => w.code === 'PERIOD_DATES_DO_NOT_MATCH_STATUS');
  };
  assert.equal(guard(p => { p.date_status = 'END_UNSPECIFIED'; p.start_date = '2027-01-01'; p.end_date = null; p.raw_text = 'Từ 01/01/2027'; }).length, 0);
  assert.equal(guard(p => { p.date_status = 'END_UNSPECIFIED'; p.start_date = '2027-01-01'; p.end_date = '2027-12-31'; }).length, 1);
  assert.equal(guard(p => { p.date_status = 'END_UNSPECIFIED'; p.start_date = null; p.end_date = null; }).length, 1);
  assert.equal(guard(p => { p.date_status = 'START_UNSPECIFIED'; p.start_date = null; p.end_date = '2027-04-30'; }).length, 0);
});

test('Rule 3A: multi-clause policies of same scope share group_code, keep standalone season labels, and fail consistency check if ungrouped or split', async t => {
  // 1. parseCancellationClauses propagates season prefixes & reversed day ranges like "13-07 ngày"
  const clauses = parseCancellationClauses(
    'Mùa thường: trước 14 ngày miễn phí; 13-07 ngày phạt 50%; dưới 07 ngày phạt 100%; Mùa đỉnh điểm: trước 21 ngày miễn phí; dưới 21 ngày phạt 100%',
  );
  assert.equal(clauses.length, 5);
  assert.deepEqual(
    clauses.map(c => ({ rule: c.normalized_rule_vi, min: c.days_before_min, max: c.days_before_max, pct: c.penalty_percent })),
    [
      { rule: 'Mùa thường: trước 14 ngày miễn phí', min: 14, max: null, pct: '0' },
      { rule: 'Mùa thường: 13-07 ngày phạt 50%', min: 7, max: 13, pct: '50' },
      { rule: 'Mùa thường: dưới 07 ngày phạt 100%', min: 0, max: 6, pct: '100' },
      { rule: 'Mùa đỉnh điểm: trước 21 ngày miễn phí', min: 21, max: null, pct: '0' },
      { rule: 'Mùa đỉnh điểm: dưới 21 ngày phạt 100%', min: 0, max: 20, pct: '100' },
    ],
  );

  // 2. End-to-end export groups the 5 CANCELLATION rows under one group_code while single-row PAYMENT/TAX_SERVICE keep null
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ HỢP ĐỒNG 2026 - KHÁCH SẠN SÔNG HƯƠNG',
    'Hiệu lực: 01/01/2026 – 31/12/2026. Giá phòng/đêm gồm ăn sáng, 5% phí phục vụ và 10% VAT.',
  ], [
    ['Hạng phòng', 'Giá'],
    ['Superior', '850.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-pol3a', name: 'BangGia-SongHuong-2026.docx', bytes, body: 'Khách sạn Sông Hương' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sông Hương', province_city: 'Huế' },
    rate_type: 'CONTRACT', title: 'Hợp đồng 2026 - Sông Hương', currency: 'VND',
    stay_start: '2026-01-01', stay_end: '2026-12-31',
    sheet_excerpts: ['Hiệu lực: 01/01/2026 – 31/12/2026. Giá phòng/đêm gồm ăn sáng, 5% phí phục vụ và 10% VAT.'],
    conditions: {
      inclusions: 'Ăn sáng',
      taxes_fees: 'Đã gồm 5% phí phục vụ và 10% VAT',
      payment: 'Thanh toán 100% trước 07 ngày',
      cancellation: 'Mùa thường: trước 14 ngày miễn phí; 13-07 ngày phạt 50%; dưới 07 ngày phạt 100%; Mùa đỉnh điểm: trước 21 ngày miễn phí; dưới 21 ngày phạt 100%',
    },
    lines: [
      { room: 'Superior', guests: 2, meal_plan: 'BB', price: 850000, unit: 'phòng/đêm', stay_start: '2026-01-01', stay_end: '2026-12-31', excerpt: 'Superior | 850.000' },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, '24');

  const exp = exportHotelV3Csv(db, saved.property_id);
  assert.equal(exp.ok, true, JSON.stringify(exp.validation));
  assert.equal(exp.validation.warnings.length, 0);
  const res = validateForZlDimoExport(exp.csv);
  assert.equal(res.canExport, true);
  const cancelPols = res.records.filter(r => r.record_type === 'POLICY' && r.payload.policy_type === 'CANCELLATION');
  assert.equal(cancelPols.length, 5);
  assert.ok(cancelPols.every(p => p.payload.group_code === 'cancellation_2026'));
  assert.ok(cancelPols.slice(0, 3).every(p => p.payload.normalized_rule_vi.startsWith('Mùa thường:')));
  assert.ok(cancelPols.slice(3).every(p => p.payload.normalized_rule_vi.startsWith('Mùa đỉnh điểm:')));
  const singlePols = res.records.filter(r => r.record_type === 'POLICY' && r.payload.policy_type !== 'CANCELLATION');
  assert.equal(singlePols.length, 2);
  assert.ok(singlePols.every(p => p.payload.group_code === null));

  // 3. Rule 3A.4 guard rejects ungrouped or split-group policies sharing scope, while permitting distinct booking_segment scopes
  const rawRows = parseCsvText(exp.csv);
  const cloneAndEdit = fn => {
    const copy = rawRows.map(r => [...r]);
    fn(copy);
    return validateForZlDimoExport(serializeCsvRows(copy));
  };
  const missingGroup = cloneAndEdit(rows => {
    const idx = rows.findIndex((r, i) => i > 0 && r[1] === 'POLICY' && JSON.parse(r[5]).policy_type === 'CANCELLATION');
    const p = JSON.parse(rows[idx][5]);
    rows[idx][5] = dumpsPayload({ ...p, group_code: null });
  });
  assert.equal(missingGroup.canExport, false);
  assert.ok(missingGroup.warnings.some(w => w.code === 'POLICY_GROUP_CODE_MISSING'));

  const splitGroup = cloneAndEdit(rows => {
    const idxs = rows.map((r, i) => (i > 0 && r[1] === 'POLICY' && JSON.parse(r[5]).policy_type === 'CANCELLATION') ? i : -1).filter(i => i > 0);
    const p = JSON.parse(rows[idxs[3]][5]);
    rows[idxs[3]][5] = dumpsPayload({ ...p, group_code: 'cancellation_peak_2026' });
  });
  assert.equal(splitGroup.canExport, false);
  assert.ok(splitGroup.warnings.some(w => w.code === 'POLICY_GROUP_CODE_MISMATCH'));

  // Across the 4 singleton-group policy types (e.g. CANCELLATION, CHILD, EXTRA_BED), DIMO merges FIT and GIT
  // into ONE group per hotel + policy_type (never splitting into cancellation_fit_2026 vs cancellation_git_2026);
  // non-singleton types (MIN_STAY, PAYMENT) may still remain ungrouped across distinct scopes.
  const fitGitPolicies = [
    { payload: { policy_type: 'CANCELLATION', period_group: 'P1', rate_plan_ref: null, booking_segment: 'FIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: 'P1', rate_plan_ref: null, booking_segment: 'FIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: 'P2', rate_plan_ref: null, booking_segment: 'GIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: 'P2', rate_plan_ref: null, booking_segment: 'GIT', day_applicability: 'ALL_DAYS', group_code: null } },
  ];
  assignPolicyGroupCodes(fitGitPolicies);
  assert.ok(fitGitPolicies.every(it => it.payload.group_code === 'cancellation_group'));
  assert.equal(
    checkPolicyGroupConsistency(fitGitPolicies.map((it, idx) => ({ row_number: idx + 2, record_id: `p${idx}`, hotel_ref: 'h1', record_type: 'POLICY', payload: it.payload }))).length,
    0,
  );
  // Splitting FIT and GIT into two different group_codes fails 3A.4 mismatch; leaving CHILD or EXTRA_BED
  // ungrouped across different scopes fails 3A.4 missing; MIN_STAY across 2 scopes without group_code passes.
  const splitFitGitWarn = checkPolicyGroupConsistency([
    { row_number: 2, record_id: 'p1', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'CANCELLATION', booking_segment: 'FIT', group_code: 'cancellation_fit_2026' } },
    { row_number: 3, record_id: 'p2', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'CANCELLATION', booking_segment: 'GIT', group_code: 'cancellation_git_2026' } },
  ]);
  assert.equal(splitFitGitWarn.length, 2);
  assert.ok(splitFitGitWarn.every(w => w.code === 'POLICY_GROUP_CODE_MISMATCH'));

  const childUnGroupedWarn = checkPolicyGroupConsistency([
    { row_number: 2, record_id: 'c1', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'CHILD', period_group: 'P1', group_code: null } },
    { row_number: 3, record_id: 'c2', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'CHILD', period_group: 'P2', group_code: null } },
  ]);
  assert.equal(childUnGroupedWarn.length, 2);
  assert.ok(childUnGroupedWarn.every(w => w.code === 'POLICY_GROUP_CODE_MISSING'));

  const minStaySeparateScopes = checkPolicyGroupConsistency([
    { row_number: 2, record_id: 'm1', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'MIN_STAY', period_group: 'PK', group_code: null } },
    { row_number: 3, record_id: 'm2', hotel_ref: 'h1', record_type: 'POLICY', payload: { policy_type: 'MIN_STAY', period_group: 'HOL', group_code: null } },
  ]);
  assert.equal(minStaySeparateScopes.length, 0);

  const python = detectPython();
  if (python) {
    const [pyRes] = runPythonParity(python, [{ name: 'pol3a', csv: exp.csv }]);
    assert.equal(pyRes.issues.length, 0, JSON.stringify(pyRes.issues));
  }
});

test('Rule 3B: formatReplacementsMarkdown puts rejected source docs, unreplaced old records with REVIEW_ITEM links, and untouched docs at the top', () => {
  const prevCsv = serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', '20.link', '20', 'LINK', dumpsPayload({ target_hotel_id: '20', expected_name: 'Diamond Bay', source_url: 'https://dimotravel.vn/admin/hotels/20', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', '20.f1.src', '20', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://1', filename: 'file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 2, document_kind: 'PROMOTION', title: 'KM 2026', market_scope: 'UNSPECIFIED', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
    ['3.0.0', 'SOURCE_DOCUMENT', '20.f2.src', '20', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://2', filename: 'file_2.pdf', sha256: 'b'.repeat(64), media_type: 'application/pdf', page_count: 1, document_kind: 'OTHER', title: 'Team building', market_scope: 'UNSPECIFIED', market_note: null, language: 'vi', issue_date: null, stay_from: null, stay_to: null, booking_from: null, booking_to: null, validity_note: 'N/A', signed_status: 'NOT_A_CONTRACT', inclusion: 'EXCLUDED_OTHER', exclusion_reason: 'Vé team building', sequence_no: 2 })],
    ['3.0.0', 'ROOM_CATEGORY', '20.f1.rm.r0', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', page_ref: 'p1', source_excerpt: 'Sup', original_name: 'GARDEN SUPERIOR', normalized_name: 'Garden Superior', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
    ['3.0.0', 'RATE_PLAN', '20.f1.plan.BB', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
    ['3.0.0', 'PERIOD', '20.f1.per.Y', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', page_ref: 'p1', source_excerpt: '2026', group_code: 'Y', label: '2026', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-12-31', raw_text: '01/01/2026 – 31/12/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'ROOM_RATE', '20.f1.rm.r0.BB', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', page_ref: 'p1', source_excerpt: '1,700,000', room_ref: '20.f1.rm.r0', rate_plan_ref: '20.f1.plan.BB', period_group: 'Y', rate_kind: 'BASE_SEASONAL', market_scope: 'UNSPECIFIED', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'NOT_STATED', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1700000', raw_amount_text: '1,700,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: 'Cột CONTRACT RATE', effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'POLICY', '20.f1.pol.disc', '20', 'CREATE', dumpsPayload({ source_ref: '20.f1.src', page_ref: 'p1', source_excerpt: 'Early bird', policy_type: 'RATE_ADJUSTMENT', group_code: null, rate_plan_ref: null, period_group: null, booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', days_before_min: null, days_before_max: null, penalty_percent: null, penalty_basis: 'NOT_STATED', flat_fee: null, time_value: null, age_min: null, age_max: null, normalized_rule_vi: 'Early bird, Last minute', boundary_flags: [], effective_state: 'CANDIDATE', blocked_reason: null })],
  ]);
  const currCsv = serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', 'link', 'h20', 'LINK', dumpsPayload({ target_hotel_id: '20', expected_name: 'Diamond Bay', source_url: 'zl-dimo://20', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', 'src_new', 'h20', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://1', filename: 'hotel_20_file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 2, document_kind: 'CONTRACT', title: 'KM 2026', market_scope: 'UNSPECIFIED', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
    ['3.0.0', 'ROOM_CATEGORY', 'room_sup', 'h20', 'CREATE', dumpsPayload({ source_ref: 'src_new', page_ref: 'p1', source_excerpt: 'Sup', original_name: 'GARDEN SUPERIOR', normalized_name: 'Garden Superior', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
    ['3.0.0', 'RATE_PLAN', 'plan_bb', 'h20', 'CREATE', dumpsPayload({ source_ref: 'src_new', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
    ['3.0.0', 'PERIOD', 'per_y', 'h20', 'CREATE', dumpsPayload({ source_ref: 'src_new', page_ref: 'p1', source_excerpt: '2026', group_code: 'Y2026', label: '2026', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-12-31', raw_text: '01/01/2026 – 31/12/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'ROOM_RATE', 'rate_new', 'h20', 'CREATE', dumpsPayload({ source_ref: 'src_new', page_ref: 'p1', source_excerpt: '1,700,000', room_ref: 'room_sup', rate_plan_ref: 'plan_bb', period_group: 'Y2026', rate_kind: 'BASE_SEASONAL', market_scope: 'UNSPECIFIED', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'NOT_STATED', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1700000', raw_amount_text: '1,700,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: null, effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'REVIEW_ITEM', 'rv_missing_eb', 'h20', 'CREATE', dumpsPayload({ kind: 'MISSING', severity: 'WARNING', related_records: ['src_new', 'rate_new'], subject: 'Tệp có giá hoặc ưu đãi chưa nhập: Early bird', description_vi: 'Cần xem tệp gốc.', source_values: 'Early bird', source_ref: 'src_new', page_ref: 'p1' })],
  ]);

  const list = buildReplacementList(prevCsv, currCsv);
  const md = formatReplacementsMarkdown(list, {
    csvFilename: 'dimo-v3-20.csv',
    currentRecords: currCsv,
    previousRecords: prevCsv,
  });
  assert.match(md, /## Tài liệu cũ cần từ chối \(1\)/u);
  assert.match(md, /`20:20\.f1\.src`/u);
  assert.match(md, /file_1\.pdf/u);
  assert.match(md, /## Dòng cũ bị từ chối theo tài liệu cũ \(không có dòng thay thế\) \(1\)/u);
  assert.match(md, /`20\.f1\.pol\.disc`/u);
  assert.match(md, /`rv_missing_eb`/u);
  assert.match(md, /## Tài liệu khác của cùng khách sạn không đụng tới \(1\)/u);
  assert.match(md, /`20:20\.f2\.src`/u);
  assert.ok(md.indexOf('## Tài liệu cũ cần từ chối') < md.indexOf('## Bảng dòng mới'));
});

test('assignPolicyGroupCodes uses hotel period year fallback, and replacement matching handles holiday kind transition, unmerged rack/duplicate drops, and deduplicated split period labels', () => {
  // 1. Hotel-level year fallback when POLICY.period_group is null (FIT + GIT still share ONE group_code)
  const fitGitPolicies = [
    { payload: { policy_type: 'CANCELLATION', period_group: null, rate_plan_ref: null, booking_segment: 'FIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: null, rate_plan_ref: null, booking_segment: 'FIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: null, rate_plan_ref: null, booking_segment: 'GIT', day_applicability: 'ALL_DAYS', group_code: null } },
    { payload: { policy_type: 'CANCELLATION', period_group: null, rate_plan_ref: null, booking_segment: 'GIT', day_applicability: 'ALL_DAYS', group_code: null } },
  ];
  const periodEntries = new Map([
    ['LO', { payload: { start_date: '2026-01-01', end_date: '2026-05-31' } }],
  ]);
  assignPolicyGroupCodes(fitGitPolicies, periodEntries);
  assert.ok(fitGitPolicies.every(p => p.payload.group_code === 'cancellation_2026'));

  // 2. Replacement matching & hydration + deduplicated PERIOD labels under one group_code
  const prevCsv = serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', 'h.link', '520', 'LINK', dumpsPayload({ target_hotel_id: '520', expected_name: 'Hotel Test', source_url: 'https://dimotravel.vn/admin/hotels/520', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', '520.f1.src', '520', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://1', filename: 'file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 1, document_kind: 'CONTRACT', title: 'HD 2026', market_scope: 'DOMESTIC_VN', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
    ['3.0.0', 'SOURCE_DOCUMENT', '520.f2.src', '520', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://2', filename: 'file_2.pdf', sha256: 'b'.repeat(64), media_type: 'application/pdf', page_count: 1, document_kind: 'CONTRACT', title: 'HD 2026 B', market_scope: 'DOMESTIC_VN', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 2 })],
    ['3.0.0', 'ROOM_CATEGORY', '520.f1.rm.dlx', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'Deluxe', original_name: 'DELUXE', normalized_name: 'Deluxe', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
    ['3.0.0', 'RATE_PLAN', '520.f1.plan.BB', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.LO_1', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO', label: 'Thấp điểm 2026', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-05-31', raw_text: '01/01/2026 – 31/05/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.LO_2', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO', label: 'Thấp điểm 2026', kind: 'SEASON', start_date: '2026-09-01', end_date: '2026-12-31', raw_text: '01/09/2026 – 31/12/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.HOL', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'Lễ', group_code: 'HOL', label: 'Lễ 02/09/2026', kind: 'HOLIDAY', start_date: '2026-09-02', end_date: '2026-09-02', raw_text: '02/09/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'ROOM_RATE', '520.f1.rm.dlx.ta', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: '1,200,000', room_ref: '520.f1.rm.dlx', rate_plan_ref: '520.f1.plan.BB', period_group: 'LO', rate_kind: 'BASE_SEASONAL', market_scope: 'DOMESTIC_VN', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'EXCLUDES_HOLIDAYS', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1200000', raw_amount_text: '1,200,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: null, effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'ROOM_RATE', '520.f1.rm.dlx.pub', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'Rack 2,000,000', room_ref: '520.f1.rm.dlx', rate_plan_ref: '520.f1.plan.BB', period_group: 'LO', rate_kind: 'BASE_SEASONAL', market_scope: 'DOMESTIC_VN', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'EXCLUDES_HOLIDAYS', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '2000000', raw_amount_text: '2,000,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: 'Giá công bố', effective_state: 'BLOCKED', blocked_reason: 'Giá Công Bố / rack không nhập.' })],
    ['3.0.0', 'ROOM_RATE', '520.f1.rm.dlx.hol', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: '1,800,000', room_ref: '520.f1.rm.dlx', rate_plan_ref: '520.f1.plan.BB', period_group: 'HOL', rate_kind: 'BASE_SEASONAL', market_scope: 'DOMESTIC_VN', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'HOLIDAYS_ONLY', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1800000', raw_amount_text: '1,800,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: null, effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'POLICY', '520.f1.pol.pay', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src', page_ref: 'p1', source_excerpt: 'TT trước 7 ngày', policy_type: 'PAYMENT', group_code: null, rate_plan_ref: null, period_group: null, booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', days_before_min: null, days_before_max: null, penalty_percent: null, penalty_basis: 'NOT_STATED', flat_fee: null, time_value: null, age_min: null, age_max: null, normalized_rule_vi: 'Thanh toán trước 7 ngày', boundary_flags: [], effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'POLICY', '520.f2.pol.pay', '520', 'CREATE', dumpsPayload({ source_ref: '520.f2.src', page_ref: 'p1', source_excerpt: 'TT trước 7 ngày', policy_type: 'PAYMENT', group_code: null, rate_plan_ref: null, period_group: null, booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', days_before_min: null, days_before_max: null, penalty_percent: null, penalty_basis: 'NOT_STATED', flat_fee: null, time_value: null, age_min: null, age_max: null, normalized_rule_vi: 'Thanh toán trước 7 ngày', boundary_flags: [], effective_state: 'CANDIDATE', blocked_reason: null })],
  ]);

  const currCsv = serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', 'h.link.r12c', '520', 'LINK', dumpsPayload({ target_hotel_id: '520', expected_name: 'Hotel Test', source_url: 'https://dimotravel.vn/admin/hotels/520', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', '520.f1.src.r12c', '520', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://1', filename: 'file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 1, document_kind: 'CONTRACT', title: 'HD 2026', market_scope: 'DOMESTIC_VN', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNKNOWN', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
    ['3.0.0', 'ROOM_CATEGORY', '520.f1.rm.dlx.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'Deluxe', original_name: 'DELUXE', normalized_name: 'Deluxe', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
    ['3.0.0', 'RATE_PLAN', '520.f1.plan.BB.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.LO_1.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO', label: 'Thấp điểm 2026', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-05-31', raw_text: '01/01/2026 – 31/05/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.LO_2.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO', label: 'Thấp điểm 2026', kind: 'SEASON', start_date: '2026-09-01', end_date: '2026-12-31', raw_text: '01/09/2026 – 31/12/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'PERIOD', '520.f1.per.HOL.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'Lễ', group_code: 'HOL', label: 'Lễ 02/09/2026', kind: 'HOLIDAY', start_date: '2026-09-02', end_date: '2026-09-02', raw_text: '02/09/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'ROOM_RATE', '520.f1.rm.dlx.ta.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: '1,200,000', room_ref: '520.f1.rm.dlx.r12c', rate_plan_ref: '520.f1.plan.BB.r12c', period_group: 'LO', rate_kind: 'BASE_SEASONAL', market_scope: 'DOMESTIC_VN', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'EXCLUDES_HOLIDAYS', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1200000', raw_amount_text: '1,200,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: null, effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'ROOM_RATE', '520.f1.rm.dlx.hol.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: '1,800,000', room_ref: '520.f1.rm.dlx.r12c', rate_plan_ref: '520.f1.plan.BB.r12c', period_group: 'HOL', rate_kind: 'HOLIDAY_REPLACEMENT', market_scope: 'DOMESTIC_VN', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'ALL_DAYS', days_of_week: null, holiday_rule: 'HOLIDAYS_ONLY', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1800000', raw_amount_text: '1,800,000', charge_unit: 'ROOM_NIGHT', tax_status: 'NOT_STATED', service_charge_status: 'NOT_STATED', min_stay_nights: null, conditions: null, effective_state: 'CANDIDATE', blocked_reason: null })],
    ['3.0.0', 'POLICY', '520.f1.pol.pay.r12c', '520', 'CREATE', dumpsPayload({ source_ref: '520.f1.src.r12c', page_ref: 'p1', source_excerpt: 'TT trước 7 ngày', policy_type: 'PAYMENT', group_code: null, rate_plan_ref: null, period_group: null, booking_segment: 'UNSPECIFIED', day_applicability: 'ALL_DAYS', days_before_min: null, days_before_max: null, penalty_percent: null, penalty_basis: 'NOT_STATED', flat_fee: null, time_value: null, age_min: null, age_max: null, normalized_rule_vi: 'Thanh toán trước 7 ngày', boundary_flags: [], effective_state: 'CANDIDATE', blocked_reason: null })],
  ]);

  const reps = buildReplacementList(prevCsv, currCsv);
  const matchedOldIds = new Set(reps.map(r => r.old_record_id));
  assert.ok(matchedOldIds.has('520.f1.rm.dlx.ta'), 'TA rate should match');
  assert.ok(matchedOldIds.has('520.f1.rm.dlx.hol'), 'HOL rate transitioning BASE_SEASONAL -> HOLIDAY_REPLACEMENT must match');
  assert.ok(matchedOldIds.has('520.f1.pol.pay'), 'kept f1 policy must match');
  assert.ok(!matchedOldIds.has('520.f1.rm.dlx.pub'), 'dropped BLOCKED rack rate must NOT match TA rate');
  assert.ok(!matchedOldIds.has('520.f2.pol.pay'), 'dropped duplicate f2 policy must NOT match kept f1 policy');

  const taRep = reps.find(r => r.old_record_id === '520.f1.rm.dlx.ta');
  assert.equal(taRep.new_line.period, 'Thấp điểm 2026', 'duplicate PERIOD labels under LO must not repeat');

  const md = formatReplacementsMarkdown(reps, {
    csvFilename: 'dimo-v3-520.csv',
    currentRecords: currCsv,
    previousRecords: prevCsv,
    rejectedSources: ['520:520.f1.src', '520:520.f2.src'],
    unmatchedItems: [
      { old_record_id: '520.f1.rm.dlx.pub', reason: 'Giá công bố không nhập.' },
      { old_record_id: '520.f2.pol.pay', reason: 'Chính sách trùng lặp, gộp về f1.' },
    ],
  });
  assert.match(md, /## Dòng cũ bị từ chối theo tài liệu cũ \(không có dòng thay thế\) \(2\)/u);
  assert.doesNotMatch(md, /\| — \| `[^`]+` \| `—`/u, 'all unmatched rows must be hydrated with type, source_id, and summary');

  // 3. Rows re-sent with the same record_id are kept, never "rejected without replacement"; an explicit empty
  // rejectedSources list means no document is bulk-rejected; rows listed as dropped never appear as replaced.
  const keptMd = formatReplacementsMarkdown([], {
    csvFilename: 'dimo-v3-520-keep.csv',
    currentRecords: prevCsv,
    previousRecords: prevCsv,
    rejectedSources: ['520:520.f1.src'],
  });
  assert.match(keptMd, /## Dòng cũ bị từ chối theo tài liệu cũ \(không có dòng thay thế\) \(0\)/u);
  const noBulkMd = formatReplacementsMarkdown(reps, {
    csvFilename: 'dimo-v3-520.csv',
    currentRecords: currCsv,
    previousRecords: prevCsv,
    rejectedSources: [],
  });
  assert.match(noBulkMd, /## Tài liệu cũ cần từ chối \(0\)/u);
  assert.match(noBulkMd, /## Dòng cũ bị từ chối theo tài liệu cũ \(không có dòng thay thế\) \(0\)/u);
  const forcedPair = [...reps, { ...reps[0], old_record_id: '520.f2.pol.pay' }];
  const droppedMd = formatReplacementsMarkdown(forcedPair, {
    csvFilename: 'dimo-v3-520.csv',
    currentRecords: currCsv,
    previousRecords: prevCsv,
    rejectedSources: ['520:520.f1.src', '520:520.f2.src'],
    unmatchedItems: [{ old_record_id: '520.f2.pol.pay', reason: 'Chính sách trùng lặp, gộp về f1.' }],
  });
  assert.match(droppedMd, new RegExp(`Số dòng cần đối chiếu thay thế: \\*\\*${reps.length}\\*\\*`, 'u'));
  assert.doesNotMatch(droppedMd.split('## Bảng đối chiếu chi tiết theo mã bản ghi')[1] ?? '', /`520\.f2\.pol\.pay`/u);
});

test('Rule 4.4: checkCrossDocumentRateOverlap catches overlapping BASE_SEASONAL rates across sources and allows PROMOTIONAL, HOLIDAY_REPLACEMENT, excluded, or disjoint scopes', () => {
  const buildCsv = ({ f1Segment = 'UNSPECIFIED', f3RateKind = 'BASE_SEASONAL', f3Market = 'ALL_MARKETS', f3Segment = 'UNSPECIFIED', f3Inclusion = 'IMPORTABLE', f3State = 'CANDIDATE', f3Days = 'WEEKDAY', f3Dow = 'MON,TUE,WED,THU,SUN' } = {}) => {
    const f3PlanRate = f3Inclusion === 'IMPORTABLE' ? [[
      '3.0.0', 'ROOM_RATE', 'rate_f3', '520', 'CREATE', dumpsPayload({
        source_ref: 'src_f3', page_ref: 'p1', source_excerpt: '2,250,000',
        room_ref: 'room_f3', rate_plan_ref: 'plan_f3', period_group: 'LO_F3',
        rate_kind: f3RateKind, market_scope: f3Market, booking_segment: f3Segment,
        segment_rule: null, booking_window_group: null, day_applicability: f3Days, days_of_week: f3Dow,
        holiday_rule: 'EXCLUDES_HOLIDAYS', occupancy: null, meal_basis: 'BB', currency: 'VND',
        amount: '2250000', raw_amount_text: '2,250,000', charge_unit: 'ROOM_NIGHT',
        tax_status: 'INCLUDED', service_charge_status: 'INCLUDED', min_stay_nights: null,
        conditions: null, effective_state: f3State, blocked_reason: f3State === 'BLOCKED' ? 'blocked' : null,
      }),
    ]] : [];
    return serializeCsvRows([
      HEADER,
      ['3.0.0', 'HOTEL_LINK', 'link', '520', 'LINK', dumpsPayload({ target_hotel_id: '520', expected_name: 'Ladalat Hotel', source_url: 'zl-dimo://520', identity_evidence: 'Khớp' })],
      ['3.0.0', 'SOURCE_DOCUMENT', 'src_f1', '520', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://1', filename: 'file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 3, document_kind: 'RATE_SHEET', title: 'Bảng giá VN', market_scope: 'DOMESTIC_VN', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'NOT_A_CONTRACT', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
      ['3.0.0', 'SOURCE_DOCUMENT', 'src_f3', '520', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://3', filename: 'file_3.docx', sha256: 'b'.repeat(64), media_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', page_count: 6, document_kind: 'CONTRACT', title: 'HD All Markets', market_scope: f3Market, market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'UNSIGNED_OR_BLANK_PARTY', inclusion: f3Inclusion, exclusion_reason: f3Inclusion === 'IMPORTABLE' ? null : 'Không nhập', sequence_no: 2 })],
      ['3.0.0', 'ROOM_CATEGORY', 'room_f1', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f1', page_ref: 'p1', source_excerpt: 'City Junior Suite', original_name: 'City Junior Suite', normalized_name: 'City Junior Suite', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
      ['3.0.0', 'ROOM_CATEGORY', 'room_f3', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f3', page_ref: 'p1', source_excerpt: 'City Junior Suite', original_name: 'City Junior Suite', normalized_name: 'City Junior Suite', bed_config: null, size_m2: null, room_count: null, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
      ['3.0.0', 'RATE_PLAN', 'plan_f1', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f1', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
      ['3.0.0', 'RATE_PLAN', 'plan_f3', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f3', page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
      ['3.0.0', 'PERIOD', 'per_f1', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f1', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO_F1', label: 'Thấp điểm F1', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-05-19', raw_text: '01/01–19/05/2026', date_status: 'EXACT', note: null })],
      ['3.0.0', 'PERIOD', 'per_f3', '520', 'CREATE', dumpsPayload({ source_ref: 'src_f3', page_ref: 'p1', source_excerpt: 'Thấp điểm', group_code: 'LO_F3', label: 'Thấp điểm F3', kind: 'SEASON', start_date: '2026-01-01', end_date: '2026-05-19', raw_text: '01/01–19/05/2026', date_status: 'EXACT', note: null })],
      ['3.0.0', 'ROOM_RATE', 'rate_f1', '520', 'CREATE', dumpsPayload({
        source_ref: 'src_f1', page_ref: 'p1', source_excerpt: '1,600,000',
        room_ref: 'room_f1', rate_plan_ref: 'plan_f1', period_group: 'LO_F1',
        rate_kind: 'BASE_SEASONAL', market_scope: 'DOMESTIC_VN', booking_segment: f1Segment,
        segment_rule: null, booking_window_group: null, day_applicability: 'WEEKDAY', days_of_week: 'MON,TUE,WED,THU,SUN',
        holiday_rule: 'EXCLUDES_HOLIDAYS', occupancy: null, meal_basis: 'BB', currency: 'VND',
        amount: '1600000', raw_amount_text: '1,600,000', charge_unit: 'ROOM_NIGHT',
        tax_status: 'INCLUDED', service_charge_status: 'INCLUDED', min_stay_nights: null,
        conditions: null, effective_state: 'CANDIDATE', blocked_reason: null,
      })],
      ...f3PlanRate,
    ]);
  };

  const bad = validateForZlDimoExport(buildCsv());
  assert.equal(bad.canExport, false);
  assert.ok(bad.warnings.some(w => w.code === 'CROSS_DOCUMENT_RATE_OVERLAP'));

  for (const okCase of [
    { f3RateKind: 'PROMOTIONAL' },
    { f3RateKind: 'HOLIDAY_REPLACEMENT' },
    { f1Segment: 'FIT', f3Segment: 'GIT' },
    { f3Inclusion: 'EXCLUDED_OTHER' },
    { f3State: 'BLOCKED' },
    { f3Days: 'WEEKEND', f3Dow: 'FRI,SAT' },
  ]) {
    const res = validateForZlDimoExport(buildCsv(okCase));
    assert.equal(res.issues.length, 0, JSON.stringify(res.issues));
    assert.equal(res.warnings.filter(w => w.code === 'CROSS_DOCUMENT_RATE_OVERLAP').length, 0, JSON.stringify(okCase));
    assert.equal(res.canExport, true);
  }
  const foreignDisjoint = parseRows(parseCsvText(buildCsv({ f3Market: 'FOREIGN_MARKET' }))).records;
  assert.equal(checkCrossDocumentRateOverlap(foreignDisjoint).length, 0);
  assert.equal(checkCrossDocumentRateOverlap([]).length, 0);
});

test('Buoc 12e: WEEKDAY/WEEKEND rates missing explicit days export as CANDIDATE with null days_of_week and source wording in conditions', async t => {
  const baseRows = parseCsvText(readFileSync(SAMPLE_CSV, 'utf8'));
  const schemaRows = [
    ...baseRows.slice(0, 6),
    [SCHEMA_VERSION, 'ROOM_RATE', 'rate_dlx_low_wd', 'lanrung', 'CREATE', dumpsPayload({
      ...JSON.parse(baseRows[6][5]),
      day_applicability: 'WEEKDAY',
      days_of_week: null,
      conditions: "Bảng giá ghi 'Đầu tuần/Trong tuần', không ghi rõ là những ngày nào.",
    })],
    [SCHEMA_VERSION, 'ROOM_RATE', 'rate_dlx_low_we', 'lanrung', 'CREATE', dumpsPayload({
      ...JSON.parse(baseRows[6][5]),
      day_applicability: 'WEEKEND',
      days_of_week: null,
      amount: '2150000',
      raw_amount_text: '2.150.000',
      conditions: "Bảng giá ghi 'Cuối tuần', không ghi rõ là những ngày nào.",
    })],
    ...baseRows.slice(7),
  ];
  const schemaCheck = validateForZlDimoExport(serializeCsvRows(schemaRows));
  assert.equal(schemaCheck.issues.length, 0, JSON.stringify(schemaCheck.issues));
  assert.equal(schemaCheck.warnings.length, 0, JSON.stringify(schemaCheck.warnings));
  assert.equal(schemaCheck.canExport, true);

  const { root, dirs, db } = makeStore(t);
  const docxBytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SAO BIỂN (NỘI ĐỊA)',
    'Tháng 5 (01/05/2027 – 31/05/2027); Tháng 6 (01/06/2027 – 30/06/2027).',
    'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ.',
  ], [
    ['Hạng phòng', 'Mùa', 'Ngày', 'Giá'],
    ['Deluxe', 'Tháng 5', 'Đầu tuần', '1.600.000'],
    ['Deluxe', 'Tháng 5', 'Cuối tuần', '2.000.000'],
    ['Deluxe', 'Tháng 6', 'Cuối tuần (T6-T7)', '2.400.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-dow', name: 'BangGia-SaoBien-2027.docx', bytes: docxBytes, body: 'Khách sạn Sao Biển' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);

  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sao Biển', province_city: 'Quảng Bình' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-05-01', stay_end: '2027-06-30',
    sheet_excerpts: [
      'Tháng 5 (01/05/2027 – 31/05/2027); Tháng 6 (01/06/2027 – 30/06/2027).',
      'Đơn vị tính: VNĐ, giá phòng/đêm (VND/phòng/đêm), đã bao gồm ăn sáng, VAT và phí phục vụ.',
    ],
    conditions: { inclusions: 'Đã bao gồm ăn sáng', taxes_fees: 'Đã bao gồm VAT và phí phục vụ' },
    lines: [
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1600000, unit: 'phòng/đêm', stay_start: '2027-05-01', stay_end: '2027-05-31', season: 'Tháng 5', day_type: 'weekday', days: 'Đầu tuần', excerpt: 'Deluxe | Tháng 5 | Đầu tuần | 1.600.000' },
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 2000000, unit: 'phòng/đêm', stay_start: '2027-05-01', stay_end: '2027-05-31', season: 'Tháng 5', day_type: 'weekend', days: 'Cuối tuần', excerpt: 'Deluxe | Tháng 5 | Cuối tuần | 2.000.000' },
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 2400000, unit: 'phòng/đêm', stay_start: '2027-06-01', stay_end: '2027-06-30', season: 'Tháng 6', day_type: 'weekend', days: 'T6-T7', excerpt: 'Deluxe | Tháng 6 | Cuối tuần (T6-T7) | 2.400.000' },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, '28');

  const exported = exportHotelV3Csv(db, saved.property_id, { targetHotelId: '28', expectedName: 'Khách sạn Sao Biển' });
  assert.equal(exported.ok, true, JSON.stringify({ issues: exported.validation.issues, warnings: exported.validation.warnings }));
  const parsed = validateCsvText(exported.csv);
  const rates = parsed.records.filter(r => r.record_type === 'ROOM_RATE');
  assert.equal(rates.length, 3);
  const wdUnspec = rates.find(r => r.payload.day_applicability === 'WEEKDAY');
  const weUnspec = rates.find(r => r.payload.day_applicability === 'WEEKEND' && r.payload.amount === '2000000');
  const weExplicit = rates.find(r => r.payload.day_applicability === 'WEEKEND' && r.payload.amount === '2400000');

  assert.equal(wdUnspec.payload.effective_state, 'CANDIDATE');
  assert.equal(wdUnspec.payload.blocked_reason, null);
  assert.equal(wdUnspec.payload.days_of_week, null);
  assert.match(wdUnspec.payload.conditions, /Đầu tuần/u);
  assert.match(wdUnspec.payload.conditions, /không ghi rõ là những ngày nào/u);

  assert.equal(weUnspec.payload.effective_state, 'CANDIDATE');
  assert.equal(weUnspec.payload.blocked_reason, null);
  assert.equal(weUnspec.payload.days_of_week, null);
  assert.match(weUnspec.payload.conditions, /Cuối tuần/u);
  assert.match(weUnspec.payload.conditions, /không ghi rõ là những ngày nào/u);

  assert.equal(weExplicit.payload.effective_state, 'CANDIDATE');
  assert.equal(weExplicit.payload.days_of_week, 'FRI,SAT');
  assert.equal(weExplicit.payload.conditions, null);

  const reviews = parsed.records.filter(r => r.record_type === 'REVIEW_ITEM');
  assert.equal(reviews.filter(r => r.payload.severity === 'BLOCKER').length, 0);
  const srcId = parsed.records.find(r => r.record_type === 'SOURCE_DOCUMENT').record_id;
  const dowWarnings = reviews.filter(r => r.payload.kind === 'AMBIGUITY' && r.payload.severity === 'WARNING' && /chưa nêu thứ cụ thể/u.test(r.payload.subject));
  assert.equal(dowWarnings.length, 1);
  assert.deepEqual(dowWarnings[0].payload.related_records, [srcId, wdUnspec.record_id, weUnspec.record_id]);

  // Replacement pairing matches legacy .r12c BLOCKED ('(không định nghĩa)') with .r12e CANDIDATE (null)
  const makePairCsv = ({ suffix, dow, eff, blockedReason, cond }) => serializeCsvRows([
    HEADER,
    ['3.0.0', 'HOTEL_LINK', `28.link.${suffix}`, '28', 'LINK', dumpsPayload({ target_hotel_id: '28', expected_name: 'Sea Star Quảng Bình', source_url: 'https://dimotravel.vn/admin/hotels/28', identity_evidence: 'Khớp' })],
    ['3.0.0', 'SOURCE_DOCUMENT', `28.f1.src.${suffix}`, '28', 'CREATE', dumpsPayload({ source_url: 'zl-dimo://28', filename: 'file_1.pdf', sha256: 'a'.repeat(64), media_type: 'application/pdf', page_count: 1, document_kind: 'RATE_SHEET', title: 'SeaStar 2026', market_scope: 'UNSPECIFIED', market_note: null, language: 'vi', issue_date: null, stay_from: '2026-01-01', stay_to: '2026-12-31', booking_from: null, booking_to: null, validity_note: '2026', signed_status: 'NOT_A_CONTRACT', inclusion: 'IMPORTABLE', exclusion_reason: null, sequence_no: 1 })],
    ['3.0.0', 'ROOM_CATEGORY', `28.f1.rm.dkob.${suffix}`, '28', 'CREATE', dumpsPayload({ source_ref: `28.f1.src.${suffix}`, page_ref: 'p1', source_excerpt: 'Deluxe Ocean', original_name: 'Deluxe Ocean', normalized_name: 'Deluxe Ocean', bed_config: null, size_m2: null, room_count: 30, max_adults: null, max_children: null, max_occupancy: null, view_note: null, features: null, same_category_as: null, alias_evidence: null })],
    ['3.0.0', 'RATE_PLAN', `28.f1.plan.BB.${suffix}`, '28', 'CREATE', dumpsPayload({ source_ref: `28.f1.src.${suffix}`, page_ref: 'p1', source_excerpt: 'BB', code: 'BB', name: 'BB', meal_basis: 'BB', inclusions: null, package_conditions: null })],
    ['3.0.0', 'PERIOD', `28.f1.per.M1.${suffix}`, '28', 'CREATE', dumpsPayload({ source_ref: `28.f1.src.${suffix}`, page_ref: 'p1', source_excerpt: '3/5-17/5', group_code: 'M1', label: '3/5/2026 đến 17/5/2026', kind: 'SEASON', start_date: '2026-05-03', end_date: '2026-05-17', raw_text: '3/5/2026 đến 17/5/2026', date_status: 'EXACT', note: null })],
    ['3.0.0', 'ROOM_RATE', `28.f1.rm.dkob.m1wd.${suffix}`, '28', 'CREATE', dumpsPayload({ source_ref: `28.f1.src.${suffix}`, page_ref: 'p1', source_excerpt: '1,600,000', room_ref: `28.f1.rm.dkob.${suffix}`, rate_plan_ref: `28.f1.plan.BB.${suffix}`, period_group: 'M1', rate_kind: 'BASE_SEASONAL', market_scope: 'UNSPECIFIED', booking_segment: 'UNSPECIFIED', segment_rule: null, booking_window_group: null, day_applicability: 'WEEKDAY', days_of_week: dow, holiday_rule: 'NOT_STATED', occupancy: null, meal_basis: 'BB', currency: 'VND', amount: '1600000', raw_amount_text: '1,600,000', charge_unit: 'ROOM_NIGHT', tax_status: 'INCLUDED', service_charge_status: 'INCLUDED', min_stay_nights: null, conditions: cond, effective_state: eff, blocked_reason: blockedReason })],
  ]);
  const prev28 = makePairCsv({ suffix: 'r12c', dow: '(không định nghĩa)', eff: 'BLOCKED', blockedReason: 'Không rõ thứ', cond: 'Giá lữ hành.' });
  const curr28 = makePairCsv({ suffix: 'r12e', dow: null, eff: 'CANDIDATE', blockedReason: null, cond: "Giá lữ hành. Bảng giá ghi 'Đầu tuần/Trong tuần' và 'Cuối tuần', không ghi rõ là những ngày nào." });
  const reps = buildReplacementList(prev28, curr28);
  assert.equal(reps.length, 1);
  assert.equal(reps[0].old_record_id, '28.f1.rm.dkob.m1wd.r12c');
  assert.equal(reps[0].new_record_id, '28.f1.rm.dkob.m1wd.r12e');
});

test('Buoc 12f: year-only contract period ("Hợp đồng 2026") exports 2026-01-01..2026-12-31 as EXACT with decision note and CANDIDATE rates, while undated without year stays TBA and BLOCKED', async t => {
  const { root, dirs, db } = makeStore(t);
  const expectedNote = 'Hợp đồng chỉ ghi năm 2026, không ghi thời hạn; DIMO tạm áp dụng 01/01/2026–31/12/2026 theo quyết định ngày 10/12/2026.';

  // Case A: Year-only contract ("Hợp đồng 2026 (không ghi thời hạn); không áp dụng Lễ, Tết, lễ hội địa phương")
  const docxYear = wordFile([
    'HỢP ĐỒNG PHỤC VỤ KHÁCH LƯU TRÚ 2026 - KHÁCH SẠN SƠN CA NINH BÌNH',
    'Hợp đồng 2026 (không ghi thời hạn); không áp dụng Lễ, Tết, lễ hội địa phương.',
    'Đơn vị tính: VNĐ/phòng/đêm, đã gồm buffet sáng; chưa gồm VAT.',
  ], [
    ['Hạng phòng', 'Ngày', 'Giá'],
    ['Superior Twin', 'Trong tuần (CN-T5)', '700.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-y2026', name: 'HD-SonCa-2026.docx', bytes: docxYear, body: 'Khách sạn Sơn Ca Ninh Bình' });
  const [fA] = claimMailFiles(db).files;
  await readMailFile(db, dirs, fA.mail_file_id);

  const savedA = saveRateSheet(db, {
    source: { mailFileId: fA.mail_file_id },
    property: { name: 'Khách sạn Sơn Ca Ninh Bình', province_city: 'Ninh Bình' },
    rate_type: 'TA', title: 'Hợp đồng phục vụ khách lưu trú 2026', currency: 'VND',
    stay_start: null, stay_end: null,
    sheet_excerpts: [
      'Hợp đồng 2026 (không ghi thời hạn); không áp dụng Lễ, Tết, lễ hội địa phương.',
      'Đơn vị tính: VNĐ/phòng/đêm, đã gồm buffet sáng; chưa gồm VAT.',
    ],
    conditions: { inclusions: 'Gồm buffet sáng', taxes_fees: 'Chưa gồm VAT' },
    lines: [
      {
        room: 'Superior Twin', guests: 2, meal_plan: 'BB', price: 700000, unit: 'phòng/đêm',
        stay_start: null, stay_end: null,
        season: 'Hợp đồng 2026 (không ghi thời hạn); không áp dụng Lễ, Tết, lễ hội địa phương',
        day_type: 'weekday', days: 'CN-T5',
        conditions: { other: 'Chưa gồm VAT; không áp dụng Lễ, Tết, lễ hội địa phương.' },
        excerpt: 'Superior Twin | Trong tuần (CN-T5) | 700.000',
      },
    ],
  }, { engine: 'codex' });
  const propA = db.prepare('SELECT property_key FROM properties WHERE id=?').get(savedA.property_id);
  linkHotel(db, propA.property_key, '64');

  const expA = exportHotelV3Csv(db, savedA.property_id, { targetHotelId: '64', expectedName: 'Khách sạn Sơn Ca Ninh Bình' });
  assert.equal(expA.ok, true, JSON.stringify({ issues: expA.validation.issues, warnings: expA.validation.warnings }));
  assert.equal(expA.validation.issues.length, 0);
  assert.equal(expA.validation.warnings.length, 0);
  const parsedA = validateCsvText(expA.csv);
  const periodsA = parsedA.records.filter(r => r.record_type === 'PERIOD' && r.payload.kind === 'SEASON');
  assert.equal(periodsA.length, 1);
  assert.equal(periodsA[0].payload.start_date, '2026-01-01');
  assert.equal(periodsA[0].payload.end_date, '2026-12-31');
  assert.equal(periodsA[0].payload.date_status, 'EXACT');
  assert.equal(periodsA[0].payload.raw_text, 'Hợp đồng 2026 (không ghi thời hạn); không áp dụng Lễ, Tết, lễ hội địa phương');
  assert.equal(periodsA[0].payload.note, expectedNote);

  const ratesA = parsedA.records.filter(r => r.record_type === 'ROOM_RATE');
  assert.equal(ratesA.length, 1);
  assert.equal(ratesA[0].payload.effective_state, 'CANDIDATE');
  assert.equal(ratesA[0].payload.blocked_reason, null);
  assert.equal(ratesA[0].payload.holiday_rule, 'EXCLUDES_HOLIDAYS');
  assert.ok(ratesA[0].payload.conditions.includes('Chưa gồm VAT; không áp dụng Lễ, Tết, lễ hội địa phương.'));
  assert.ok(ratesA[0].payload.conditions.includes(expectedNote));

  const python = detectPython();
  if (python) {
    const [pyRes] = runVendorValidator(python, [{ name: 'buoc12f-year-only', csv: expA.csv }]);
    assert.deepEqual(pyRes.issues, []);
  }

  // Case B: Undated period without a year stays TBA and the rate stays BLOCKED
  const { root: rootB, dirs: dirsB, db: dbB } = makeStore(t);
  const docxUndated = wordFile([
    'BẢNG GIÁ NỘI ĐỊA - KHÁCH SẠN KHÔNG NĂM',
    'Chưa ghi thời hạn áp dụng. Đơn vị tính: VNĐ/phòng/đêm, đã gồm ăn sáng và VAT.',
  ], [
    ['Hạng phòng', 'Kỳ', 'Giá'],
    ['Deluxe', 'Chưa ghi thời hạn', '1.200.000'],
  ]);
  importDocx(dbB, dirsB, rootB, { key: 'm-noyear', name: 'BG-KhongNam.docx', bytes: docxUndated, body: 'Khách sạn Không Năm' });
  const [fB] = claimMailFiles(dbB).files;
  await readMailFile(dbB, dirsB, fB.mail_file_id);

  const savedB = saveRateSheet(dbB, {
    source: { mailFileId: fB.mail_file_id },
    property: { name: 'Khách sạn Không Năm', province_city: 'Đà Nẵng' },
    rate_type: 'TA', title: 'Bảng giá nội địa', currency: 'VND',
    stay_start: null, stay_end: null,
    sheet_excerpts: ['Chưa ghi thời hạn áp dụng. Đơn vị tính: VNĐ/phòng/đêm, đã gồm ăn sáng và VAT.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT' },
    lines: [
      {
        room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1200000, unit: 'phòng/đêm',
        stay_start: null, stay_end: null,
        season: 'Chưa ghi thời hạn',
        day_type: 'all',
        excerpt: 'Deluxe | Chưa ghi thời hạn | 1.200.000',
      },
    ],
  }, { engine: 'codex' });
  const propB = dbB.prepare('SELECT property_key FROM properties WHERE id=?').get(savedB.property_id);
  linkHotel(dbB, propB.property_key, '998');

  const expB = exportHotelV3Csv(dbB, savedB.property_id, { targetHotelId: '998', expectedName: 'Khách sạn Không Năm' });
  assert.equal(expB.ok, true, JSON.stringify({ issues: expB.validation.issues, warnings: expB.validation.warnings }));
  const parsedB = validateCsvText(expB.csv);
  const periodsB = parsedB.records.filter(r => r.record_type === 'PERIOD');
  assert.ok(periodsB.every(p => p.payload.date_status === 'TBA' && p.payload.start_date === null && p.payload.end_date === null));
  const ratesB = parsedB.records.filter(r => r.record_type === 'ROOM_RATE');
  assert.equal(ratesB.length, 1);
  assert.equal(ratesB[0].payload.effective_state, 'BLOCKED');
});

test('Rule 15/12/2026: a room rate with no unit is per room per night with a note; a stated other unit still blocks', async t => {
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG MẪU (NỘI ĐỊA)',
    'Áp dụng 01/01/2027 - 31/12/2027. Giá đã bao gồm ăn sáng và VAT. Đơn vị tiền: VNĐ.',
  ], [
    ['Hạng phòng', 'Giá'],
    ['Deluxe', '1.800.000'],
    ['Suite cuối tuần', '2.500.000'],
    ['Family Suite', '3.200.000 / tuần'],
  ]);
  importDocx(db, dirs, root, { key: 'm-unit', name: 'BangGia-SongMau-2027.docx', bytes, body: 'Khách sạn Sông Mẫu' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sông Mẫu', province_city: 'Ninh Bình' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-12-31',
    sheet_excerpts: ['Áp dụng 01/01/2027 - 31/12/2027. Giá đã bao gồm ăn sáng và VAT. Đơn vị tiền: VNĐ.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT' },
    lines: [
      { room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1800000, unit: 'phòng/đêm', excerpt: 'Deluxe | 1.800.000' },
      { room: 'Suite', guests: 2, meal_plan: 'BB', price: 2500000, unit: 'phòng/đêm', day_type: 'weekend', days: 'Cuối tuần', excerpt: 'Suite cuối tuần | 2.500.000' },
      { room: 'Family Suite', guests: 4, meal_plan: 'BB', price: 3200000, unit: 'phòng/tuần', excerpt: 'Family Suite | 3.200.000 / tuần' },
    ],
  }, { engine: 'codex' });
  // As stored by an extraction that found no unit in the contract (573 such lines in the live store).
  db.prepare("UPDATE rate_sheet_lines SET unit=NULL WHERE sheet_id=? AND room IN ('Deluxe','Suite')").run(saved.id);
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, 'h_song_mau_nb');

  const exp = exportHotelV3Csv(db, saved.property_id);
  assert.equal(exp.ok, true, JSON.stringify(exp.validation));
  const rates = validateForZlDimoExport(exp.csv).records.filter(r => r.record_type === 'ROOM_RATE');
  const by = amount => rates.find(r => r.payload.amount === amount).payload;
  for (const amount of ['1800000', '2500000']) {
    assert.equal(by(amount).charge_unit, 'ROOM_NIGHT');
    assert.equal(by(amount).effective_state, 'CANDIDATE', by(amount).blocked_reason);
    assert.match(by(amount).conditions, /Hợp đồng không ghi đơn vị, mặc định phòng\/đêm\./u);
  }
  assert.equal(by('1800000').source_excerpt, 'Deluxe | 1.800.000', 'source wording kept');
  assert.match(by('2500000').conditions, /cuối tuần/iu, 'the unnamed weekend days keep their wording too');
  assert.equal(by('3200000').effective_state, 'BLOCKED');
  assert.match(by('3200000').blocked_reason, /Đơn vị tính "phòng\/tuần"/u);
  assert.doesNotMatch(by('3200000').conditions ?? '', /mặc định phòng\/đêm/u);
});

test('Rule 15/12/2026: a surcharge that states no unit is BLOCKED with its amount and wording kept; one with a unit stays CANDIDATE', async t => {
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile([
    'BẢNG GIÁ TA 2027 - KHÁCH SẠN SÔNG MẪU (NỘI ĐỊA)',
    'Áp dụng 01/01/2027 - 31/12/2027. Giá phòng/đêm, đã bao gồm ăn sáng và VAT. Đơn vị tiền: VNĐ.',
    'Người lớn thứ 3 - kèm extrabed: 400k',
    'Trẻ em từ 6-11 tuổi: 150.000 VNĐ/người/đêm',
  ], [
    ['Hạng phòng', 'Giá'],
    ['Deluxe', '1.800.000'],
  ]);
  importDocx(db, dirs, root, { key: 'm-charge', name: 'BangGia-SongMau-PhuThu-2027.docx', bytes, body: 'Khách sạn Sông Mẫu' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const saved = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id },
    property: { name: 'Khách sạn Sông Mẫu', province_city: 'Ninh Bình' },
    rate_type: 'TA', title: 'Bảng giá TA 2027 nội địa', currency: 'VND',
    stay_start: '2027-01-01', stay_end: '2027-12-31',
    sheet_excerpts: ['Áp dụng 01/01/2027 - 31/12/2027. Giá phòng/đêm, đã bao gồm ăn sáng và VAT. Đơn vị tiền: VNĐ.'],
    conditions: { inclusions: 'Ăn sáng', taxes_fees: 'Đã gồm VAT',
      extra_bed: 'Người lớn thứ 3 - kèm extrabed: 400k', children: 'Trẻ em từ 6-11 tuổi: 150.000 VNĐ/người/đêm' },
    lines: [{ room: 'Deluxe', guests: 2, meal_plan: 'BB', price: 1800000, unit: 'phòng/đêm', excerpt: 'Deluxe | 1.800.000' }],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(saved.property_id);
  linkHotel(db, prop.property_key, 'h_song_mau_nb');
  const exp = exportHotelV3Csv(db, saved.property_id);
  assert.equal(exp.ok, true, JSON.stringify(exp.validation));
  const charges = validateForZlDimoExport(exp.csv).records.filter(r => r.record_type === 'CHARGE').map(r => r.payload);
  const bed = charges.find(c => c.amount === '400000');
  const child = charges.find(c => c.amount === '150000');
  assert.deepEqual([bed.charge_unit, bed.effective_state, bed.blocked_reason], ['UNSPECIFIED', 'BLOCKED', 'Phụ thu không ghi đơn vị']);
  assert.match(bed.source_excerpt, /kèm extrabed: 400k/u);
  assert.equal(bed.raw_amount_text, '400k');
  assert.deepEqual([child.charge_unit, child.effective_state], ['PER_PERSON_PER_NIGHT', 'CANDIDATE']);
});

test('contract CSV v3 push previews first, sends "verified" only after a person looked, and imports exactly the previewed file', async t => {
  const { pushContractV3, contractV3PushInfo } = await import('../src/dimo-v3-push.mjs');
  const { verifyRateSheet } = await import('../src/rate-sheets.mjs');
  const { contractPushFormMarkup, contractPushResultMarkup } = await import('../frontend/contract-push-ui.mjs');
  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile(['HỢP ĐỒNG 2027 - KHÁCH SẠN SÓNG BIỂN', 'Áp dụng 01/01/2027 – 31/12/2027. Giá VND/phòng/đêm, gồm ăn sáng.'],
    [['Hạng phòng', 'Giá'], ['Deluxe Ocean', '1.500.000'], ['Suite Ocean', '2.500.000']]);
  importDocx(db, dirs, root, { key: 'm-push', name: 'HopDong-SongBien-2027.docx', bytes, body: 'Khách sạn Sóng Biển' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const sheet = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id }, property: { name: 'Khách sạn Sóng Biển', province_city: 'Khánh Hòa' },
    rate_type: 'CONTRACT', title: 'Hợp đồng 2027', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-12-31',
    sheet_excerpts: ['Áp dụng 01/01/2027 – 31/12/2027. Giá VND/phòng/đêm, gồm ăn sáng.'],
    lines: [
      { room: 'Deluxe Ocean', guests: 2, meal_plan: 'BB', price: 1500000, unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-12-31', day_type: 'all', excerpt: 'Deluxe Ocean | 1.500.000' },
      { room: 'Suite Ocean', guests: 2, meal_plan: 'BB', price: 2500000, unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-12-31', day_type: 'all', excerpt: 'Suite Ocean | 2.500.000' },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(sheet.property_id);
  linkHotel(db, prop.property_key, '9001');

  const calls = [];
  const clientFactory = () => ({ pushContractV3: async payload => {
    calls.push(payload);
    return payload.dry_run
      ? { kind: 'contract_v3', ref: payload.filename, dry_run: true, result: 'WOULD_IMPORT', message: 'Sẽ nhập 2 dòng mới.', new_rows: 2,
        already_on_dimo: 0, blocked_rows: 0, blocked_reasons: {}, review_items: 0, hotels: [{ hotel_id: '9001', name: 'Sóng Biển' }], secret: 'x' }
      : { kind: 'contract_v3', ref: payload.filename, dry_run: false, result: 'IMPORTED', message: 'Đã nhập 2 dòng mới, đã duyệt 2 dòng.',
        approved_rows: 2, left_waiting: [], price_status: { 9001: 'Giá áp dụng đến 31/12/2027.' } };
  } });
  const secretStore = { read: async () => 'synthetic-key' };
  let clock = Date.parse('2026-12-16T10:00:00.000Z');
  const push = input => pushContractV3(db, secretStore, { property_id: sheet.property_id, sheet_ids: [sheet.id], ...input }, { clientFactory, at: clock });

  const info = contractV3PushInfo(db, sheet.property_id);
  assert.equal(info.dimo_hotel_id, '9001');
  assert.deepEqual(info.sheets.map(s => [s.id, s.verification]), [[sheet.id, 'unverified']]);
  assert.match(contractPushFormMarkup(info), /mã 9001[\s\S]*Chưa xác nhận trong tool/u);
  assert.match(contractPushFormMarkup({ ...info, dimo_hotel_id: null }), /chưa gắn với khách sạn nào trên DIMO/u);

  await assert.rejects(push({ reviewed: true, dry_run: false, sha256: 'a'.repeat(64), confirmed: true }), /CONTRACT_V3_PREVIEW_REQUIRED/u);
  assert.throws(() => contractV3PushInfo(db, 999999), /PROPERTY_NOT_FOUND/u);
  await assert.rejects(pushContractV3(db, secretStore, { property_id: sheet.property_id, sheet_ids: [999999], reviewed: false, dry_run: true },
    { clientFactory }), /RATE_SHEET_NOT_FOUND/u);
  assert.equal(calls.length, 0, 'nothing reaches DIMO before a valid request');

  // The operator ticked "I looked at it", but the sheet itself was never confirmed in the tool: still unverified.
  const early = await push({ reviewed: true, dry_run: true });
  assert.equal(early.verification, 'unverified');
  assert.match(early.verification_reason, new RegExp('#' + sheet.id));
  assert.equal(calls[0].dry_run, true);
  assert.equal(calls[0].verification, 'unverified');
  assert.equal(early.dimo.secret, undefined, 'only the documented fields are kept');

  verifyRateSheet(db, { id: sheet.id, version: sheet.version, confirmed: true });
  const unchecked = await push({ reviewed: false, dry_run: true });
  assert.equal(unchecked.verification, 'unverified', 'no tick, no "verified"');
  const preview = await push({ reviewed: true, dry_run: true });
  assert.equal(preview.verification, 'verified');
  assert.equal(preview.dimo.result, 'WOULD_IMPORT');
  assert.equal(calls.at(-1).csv, calls[0].csv, 'the same data gives the same file');
  assert.equal(preview.sha256, createHash('sha256').update(calls.at(-1).csv, 'utf8').digest('hex'));
  assert.match(calls.at(-1).csv, /Deluxe Ocean/u);
  const html = contractPushResultMarkup(preview);
  assert.match(html, /Xem thử: nhập được[\s\S]*Sẽ nhập 2 dòng mới[\s\S]*Sóng Biển \(mã 9001\)/u);
  // The file code is read as words: its first 8 characters and what they are for; the full value is folded away.
  assert.ok(html.includes('Mã tệp: <strong>' + preview.sha256.slice(0, 8) + '</strong>. Mỗi nội dung tệp có một mã riêng'));
  assert.ok(html.includes('<summary>Mã đầy đủ (gửi DIMO khi cần)</summary><p><code>' + preview.sha256 + '</code>'));
  assert.doesNotMatch(html, /sha256:|>verified<|>unverified</u);
  assert.match(html, /Đã xem trong tool, DIMO duyệt ngay/u);

  await assert.rejects(push({ reviewed: true, dry_run: false, sha256: 'b'.repeat(64), confirmed: true }), /CONTRACT_V3_PREVIEW_REQUIRED/u);
  await assert.rejects(push({ reviewed: false, dry_run: false, sha256: preview.sha256, confirmed: true }), /CONTRACT_V3_FILE_CHANGED/u);
  await assert.rejects(push({ reviewed: true, dry_run: false, sha256: preview.sha256 }), /CONTRACT_V3_CONFIRM_REQUIRED/u);
  clock += 2 * 60 * 60 * 1000;
  await assert.rejects(push({ reviewed: true, dry_run: false, sha256: preview.sha256, confirmed: true }), /CONTRACT_V3_PREVIEW_REQUIRED/u,
    'an old preview must be repeated');
  const fresh = await push({ reviewed: true, dry_run: true });
  const sent = calls.length;
  const done = await push({ reviewed: true, dry_run: false, sha256: fresh.sha256, confirmed: true });
  assert.equal(calls.length, sent + 1);
  assert.deepEqual({ dry_run: calls.at(-1).dry_run, verification: calls.at(-1).verification }, { dry_run: false, verification: 'verified' });
  assert.equal(calls.at(-1).csv, calls.at(-2).csv, 'the import sends exactly the previewed file');
  assert.equal(done.dimo.result, 'IMPORTED');
  assert.match(contractPushResultMarkup(done), /Đã duyệt<\/dt><dd>2[\s\S]*Giá áp dụng đến 31\/12\/2027/u);
  assert.deepEqual(contractV3PushInfo(db, sheet.property_id).history.map(item => [item.result, item.verification]), [['IMPORTED', 'verified']]);
  const [kept] = contractV3PushInfo(db, sheet.property_id).history;
  assert.equal(kept.message, done.dimo.message, 'the import keeps DIMO\'s own words');
  assert.ok(contractPushFormMarkup(contractV3PushInfo(db, sheet.property_id))
    .includes('Đã xem trong tool, DIMO duyệt ngay · DIMO báo: ' + done.dimo.message + ' · mã tệp ' + fresh.sha256.slice(0, 8)));
  await assert.rejects(push({ reviewed: true, dry_run: false, sha256: fresh.sha256, confirmed: true }), /CONTRACT_V3_PREVIEW_REQUIRED/u,
    'a preview allows one import');

  const blocked = contractPushResultMarkup({ ok: true, filename: 'a.csv', bytes: 10, sha256: 'c'.repeat(64), verification: 'verified',
    dimo: { result: 'IMPORTED', blocked_rows: 1, blocked_reasons: { 'Phụ thu không ghi đơn vị': 1 },
      left_waiting: [{ hotel_id: '9001', kind: 'giá phòng', id: 'r1', reasons: ['Có điểm cần xem <BLOCKER>'] }] } });
  assert.match(blocked, /Phụ thu không ghi đơn vị: 1/u);
  assert.match(blocked, /Còn chờ duyệt trên web \(1\)[\s\S]*&lt;BLOCKER&gt;/u);
});

test('a "from N nights" offer beside the normal price of the same room and period is its own PROMOTIONAL rate plan, not a blocked duplicate', async t => {
  const { detectStayOffer } = await import('../src/dimo-v3-rules.mjs');
  assert.deepEqual(detectStayOffer({ season: 'Mùa thấp điểm - Offer từ 2 đêm', conditions: 'Áp dụng cho đặt phòng từ 2 đêm trở lên.' }),
    { name: 'Offer từ 2 đêm', code: 'OFFER_2N', minNights: 2, packageConditions: 'Áp dụng cho đặt phòng từ 2 đêm trở lên.' });
  assert.equal(detectStayOffer({ season: 'Mùa thấp điểm - Giá 1 đêm' }), null);
  assert.equal(detectStayOffer({ season: 'Trẻ em từ 6 tuổi' }), null);
  assert.equal(detectStayOffer({ season: 'Cao điểm', conditions: 'Minimum stay 3 nights' }).minNights, 3);
  assert.deepEqual(detectStayOffer({ season: 'Early bird 2027' }), { name: 'Early bird 2027', code: 'OFFER', minNights: null, packageConditions: 'Early bird 2027' });

  const { root, dirs, db } = makeStore(t);
  const bytes = wordFile(['BẢNG GIÁ TA 2027 - KHÁCH SẠN NẮNG MAI', 'Mùa thấp điểm 01/01/2027 – 30/04/2027. Giá VND/phòng/đêm, gồm ăn sáng.',
    'Áp dụng cho đặt phòng từ 2 đêm trở lên.'],
    [['Hạng phòng', 'Mùa', 'Giá'], ['Deluxe', 'Mùa thấp điểm - Giá 1 đêm', '550.000'], ['Deluxe', 'Mùa thấp điểm - Offer từ 2 đêm', '480.000'],
      ['Suite', 'Mùa thấp điểm - Offer từ 2 đêm', '900.000']]);
  importDocx(db, dirs, root, { key: 'm-offer', name: 'BangGia-NangMai-2027.docx', bytes, body: 'Khách sạn Nắng Mai' });
  const [f] = claimMailFiles(db).files;
  await readMailFile(db, dirs, f.mail_file_id);
  const base = { guests: 2, meal_plan: 'BB', unit: 'phòng/đêm', stay_start: '2027-01-01', stay_end: '2027-04-30', day_type: 'all' };
  const offerNote = 'Áp dụng cho đặt phòng từ 2 đêm trở lên.';
  const sheet = saveRateSheet(db, {
    source: { mailFileId: f.mail_file_id }, property: { name: 'Khách sạn Nắng Mai', province_city: 'Bình Định' },
    rate_type: 'TA', title: 'Bảng giá TA 2027', currency: 'VND', stay_start: '2027-01-01', stay_end: '2027-04-30',
    sheet_excerpts: ['Mùa thấp điểm 01/01/2027 – 30/04/2027. Giá VND/phòng/đêm, gồm ăn sáng.'],
    lines: [
      { ...base, room: 'Deluxe', price: 550000, season: 'Mùa thấp điểm - Giá 1 đêm', excerpt: 'Deluxe | Mùa thấp điểm - Giá 1 đêm | 550.000' },
      { ...base, room: 'Deluxe', price: 480000, season: 'Mùa thấp điểm - Offer từ 2 đêm', conditions: { other: offerNote }, excerpt: 'Deluxe | Mùa thấp điểm - Offer từ 2 đêm | 480.000' },
      // An offer with no normal price beside it keeps the normal plan.
      { ...base, room: 'Suite', price: 900000, season: 'Mùa thấp điểm - Offer từ 2 đêm', conditions: { other: offerNote }, excerpt: 'Suite | Mùa thấp điểm - Offer từ 2 đêm | 900.000' },
    ],
  }, { engine: 'codex' });
  const prop = db.prepare('SELECT property_key FROM properties WHERE id=?').get(sheet.property_id);
  linkHotel(db, prop.property_key, 'h_nang_mai');

  const out = exportHotelV3Csv(db, sheet.property_id);
  assert.equal(out.ok, true, JSON.stringify(out.validation.issues));
  assert.equal(out.summary.blockedRates, 0);
  const records = validateCsvText(out.csv).records;
  const plans = records.filter(r => r.record_type === 'RATE_PLAN');
  const offerPlan = plans.find(r => r.payload.code === 'OFFER_2N');
  assert.ok(offerPlan, JSON.stringify(plans.map(r => r.payload.code)));
  assert.equal(offerPlan.payload.name, 'Offer từ 2 đêm');
  assert.equal(offerPlan.payload.package_conditions, offerNote);
  const normalPlan = plans.find(r => r !== offerPlan);
  assert.equal(offerPlan.payload.meal_basis, normalPlan.payload.meal_basis);
  const rates = records.filter(r => r.record_type === 'ROOM_RATE');
  const byAmount = amount => rates.find(r => r.payload.amount === amount).payload;
  assert.deepEqual([byAmount('480000').rate_plan_ref, byAmount('480000').rate_kind, byAmount('480000').min_stay_nights, byAmount('480000').effective_state],
    [offerPlan.record_id, 'PROMOTIONAL', 2, 'CANDIDATE']);
  assert.equal(byAmount('480000').conditions, offerNote);
  assert.deepEqual([byAmount('550000').rate_plan_ref, byAmount('550000').rate_kind, byAmount('550000').min_stay_nights],
    [normalPlan.record_id, 'BASE_SEASONAL', null]);
  assert.deepEqual([byAmount('900000').rate_plan_ref, byAmount('900000').rate_kind], [normalPlan.record_id, 'BASE_SEASONAL']);
  assert.match(rates.find(r => r.payload.amount === '480000').record_id, /_v1_l2$/u, 'record ids still follow the line');

  const python = detectPython();
  if (python) {
    const [check] = runPythonParity(python, [{ name: 'stay_offer', csv: out.csv }]);
    assert.equal(check.issues.length, 0, `Python rejected the file: ${JSON.stringify(check.issues)}`);
  }
});
