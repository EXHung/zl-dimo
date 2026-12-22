import { validateForZlDimoExport } from '../../src/dimo-v3-validate.mjs';
import { digest, sha } from './intake.mjs';

export const reader = 'sale-phase-a/1';
export function binding(csv, { ledger, files }, map) {
  return { reader, csvSha256: sha(csv), registerSha256: digest(ledger), layoutSha256: digest(map),
    originals: Object.fromEntries(ledger.map(e => [e.id, files[e.file] ? sha(files[e.file]) : null])) };
}

export function current(review, csv, intake, map) {
  return review.schema === 'sale-review/1' && digest(review.binding) === digest(binding(csv, intake, map))
    && review.map && digest(review.map) === review.binding.layoutSha256
    && digest(review.ledger) === review.binding.registerSha256;
}

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const target = r => ({ hotelRef: r.hotel_ref, id: r.record_id, row: r.row_number });
const isMoneyInText = (p, raw) => raw && (p.source_excerpt?.match(/\d+(?:\.\d{3})*/g) ?? []).includes(raw);

// Match by provenance FIRST. Equal numbers never establish cell identity.
function compare(c, p, pool, map) {
  const errors = [];
  const check = (ok, code) => { if (!ok) errors.push(code); };
  const plan = pool.find(r => r.record_type === 'RATE_PLAN' && r.record_id === p.rate_plan_ref);
  const periods = pool.filter(r => r.record_type === 'PERIOD' && r.payload.group_code === p.period_group);
  const room = pool.find(r => r.record_type === 'ROOM_CATEGORY' && r.payload.original_name === c.room);
  if (c.start) check(periods.length === 1 && periods[0].payload.start_date === (c.event ?? c.start) &&
    periods[0].payload.end_date === (c.event ?? c.end) && periods[0].payload.date_status === 'EXACT', 'PERIOD_MISMATCH');
  check(p.day_applicability === 'ALL_DAYS' && p.booking_segment === 'UNSPECIFIED', 'SCOPE_MISMATCH');
  if (c.kind !== 'POLICY') {
    check(p.currency === 'VND' && p.charge_unit === c.unit, 'UNIT_MISMATCH');
    check(p.amount === (c.amount === null ? null : String(c.amount)) && (!c.raw || p.raw_amount_text === c.raw),
      p.amount === null && isMoneyInText(p, c.raw) ? 'TEXT_ONLY' : 'AMOUNT_MISMATCH');
    check((plan?.payload.meal_basis ?? null) === (c.plan ?? null), 'PLAN_MISMATCH');
    check(p.effective_state === (c.unit === 'UNSPECIFIED' ? 'BLOCKED' : 'CANDIDATE'), 'STATE_MISMATCH');
  }
  if (c.kind === 'ROOM_RATE') {
    check(p.room_ref === room?.record_id && p.meal_basis === c.plan && p.occupancy === c.adults + ' khách' &&
      p.rate_kind === 'BASE_SEASONAL' && p.market_scope === 'UNSPECIFIED' &&
      !p.days_of_week && !p.booking_window_group && !p.min_stay_nights && p.holiday_rule === 'NOT_STATED', 'ROOM_SCOPE');
    check(p.tax_status === 'INCLUDED' && p.service_charge_status === 'INCLUDED', 'INCLUSION_MISMATCH');
    check(p.source_excerpt === c.rowText, 'EXCERPT_MISMATCH');
  } else if (c.kind === 'POLICY') {
    check(p.policy_type === c.policy && p.source_excerpt === c.excerpt && p.normalized_rule_vi === c.excerpt,
      /miễn/i.test(c.excerpt) && !/miễn/i.test(p.normalized_rule_vi) ? 'WAIVER_LOST' : 'POLICY_MISMATCH');
    check(p.effective_state === 'CANDIDATE' && p.flat_fee === null && p.penalty_percent === null && !p.rate_plan_ref,
      'POLICY_SCOPE');
  } else {
    check(p.charge_type === c.charge && p.percent === null, 'ROLE_MISMATCH');
    check(room && same(p.applies_to_rooms, [room.record_id]), 'ROOM_SCOPE');
    check(p.age_min === (c.age?.[0] ?? null) && p.age_max === (c.age?.[1] ?? null)
      && p.age_max_inclusive === (c.age ? false : null), 'AGE_BOUNDARY');
    check(p.max_quantity === (c.limit ?? null) && p.includes === (c.includes ? 'Ăn sáng' : null), 'INCLUSION_MISMATCH');
    const zone = map.zones.find(z => z.source === c.source && z.loc === c.loc);
    const row = zone.header ? [zone.row, ...map.zones.filter(z => z.source === c.source && z.row === zone.row)
      .map(z => z.excerpt)].join(' | ') : c.excerpt;
    check(p.source_excerpt === row && p.conditions === row, 'EXCERPT_MISMATCH');
  }
  return errors;
}

export function reviewCsv(csv, intake, map) {
  const { ledger } = intake;
  const identity = binding(csv, intake, map);
  const { records, issues, warnings } = validateForZlDimoExport(csv);
  const findings = [], links = [], reverse = [];
  function issue(code, scope, why, ask, row = null) {
    findings.push({ code, hotel: scope.hotel, source: scope.source, loc: scope.loc ?? null,
      plan: scope.plan ?? null, room: scope.room ?? null, dates: scope.event ?? [scope.start ?? null, scope.end ?? null],
      person: scope.per ?? null, reason: why, confirm: ask, row });
  }
  for (const problem of [...issues, ...warnings]) issue('INVALID_V3', {}, problem.message, 'Kiểm tra cấu trúc CSV', problem.row_number);
  const seen = new Set();
  const accept = (r, site, src, loc, status) => {
    seen.add(r.row_number);
    reverse.push({ ...target(r), hotel: site, source: src, loc, type: r.record_type, status });
  };
  for (const hotel of new Set(ledger.flatMap(e => e.hotels))) {
    const hotelLink = records.find(r => r.record_type === 'HOTEL_LINK' && r.payload.target_hotel_id === hotel);
    const pool = hotelLink ? records.filter(r => r.hotel_ref === hotelLink.hotel_ref) : [];
    if (hotelLink?.payload.expected_name === hotel) accept(hotelLink, hotel, 'RATES', 'P1', 'IDENTITY');
    else issue('HOTEL_IDENTITY', { hotel }, 'Không khớp mã hoặc tên cơ sở', 'Xác nhận đúng cơ sở trong sổ nhận');
    const sources = new Map();
    for (const e of ledger.filter(e => e.hotels.includes(hotel))) {
      const scope = { hotel, source: e.id };
      if (e.status === 'EXCLUDED') continue;
      if (e.status === 'FAILED') {
        issue('DOWNLOAD_FAILED', scope, e.reason, 'Gửi lại bản đầy đủ');
        continue;
      }
      const match = pool.filter(r => r.record_type === 'SOURCE_DOCUMENT' && r.payload.filename === e.file);
      if (!identity.originals[e.id] || !match.length) {
        issue('MISSING_DOCUMENT', scope, 'Tệp trong sổ nhận thiếu bản gốc hoặc thiếu SOURCE_DOCUMENT', 'Đối chiếu đúng tệp, phiên bản và cơ sở');
        continue;
      }
      const [r] = match, p = r.payload;
      const good = match.length === 1 && p.sha256 === e.sha256 && identity.originals[e.id] === e.sha256 &&
        p.document_kind === e.kind && p.inclusion === 'IMPORTABLE' && p.title === e.id + ' v' + e.version &&
        p.market_scope === 'UNSPECIFIED';
      if (!good) issue('SOURCE_MISMATCH', scope, 'Sai hash, phiên bản, loại, phạm vi hoặc trùng tệp', 'Chốt lại bản nguồn', r.row_number);
      else sources.set(r.record_id, e.id);
      accept(r, hotel, e.id, null, good ? 'REGISTER' : 'CONFLICT');
      if (e.expectedPages) {
        const physical = map.physicalPages[e.id];
        if (physical !== p.page_count || physical !== e.expectedPages)
          issue('PAGE_COUNT', scope, 'PDF có ' + physical + ' trang, sổ nhận ghi ' + e.expectedPages, 'Xin đủ phụ lục và đối chiếu lại số trang');
        for (let i = 1; i <= e.expectedPages; i++) {
          const loc = 'p' + i;
          const zone = map.zones.find(z => z.source === e.id && z.page === i);
          if (!zone) issue('MISSING_PAGE', { ...scope, loc }, 'Không nhận được trang', 'Xin đúng trang và kiểm tra phụ thu');
          else if (zone.state !== 'READ') issue('UNREADABLE', { ...scope, loc }, zone.flags.join(', '), 'Kiểm tra bảng, ảnh và phần tiếp trang');
        }
      }
    }
    for (const z of map.zones) {
      for (const [site, ref] of z.references ?? []) {
        if (site === hotel && ![...sources.values()].includes(ref))
          issue('APPENDIX_REFERENCE', { hotel, source: z.source, loc: z.loc }, 'Thiếu phụ lục ' + ref, 'Bổ sung tệp mà hợp đồng dẫn chiếu');
      }
      if (z.state === 'PARTIAL' && z.reason && [...sources.values()].includes(z.source))
        issue('UNKNOWN_CLAUSE', { hotel, source: z.source, loc: z.loc }, z.reason, 'Đọc lại điều khoản');
    }
    const claims = map.claims.filter(c => c.hotel === hotel);
    for (const c of claims) {
      const candidates = pool.filter(r => r.record_type === c.kind && sources.get(r.payload.source_ref) === c.source);
      const rows = candidates.filter(r => r.payload.page_ref === c.loc);
      const link = { ...c, target: rows.map(target), errors: [] };
      links.push(link);
      const zone = map.zones.find(z => z.source === c.source && z.loc === c.loc);
      if (!zone || zone.state !== 'READ') {
        link.status = 'UNREADABLE';
        issue(link.status, c, 'Thiếu vùng bằng chứng', 'Đọc lại vị trí gốc');
        continue;
      }
      if (!rows.length) {
        // A quoted multi-price row is evidence only for that row. A coincidental number
        // elsewhere (e.g. breakfast vs a shared bed) is not a surviving quotation.
        const context = c.rowText ?? zone.row ?? c.excerpt;
        const related = candidates.filter(r => r.payload.source_excerpt?.includes(context));
        const sameClaim = related.some(r => r.payload.amount === (c.raw ? String(c.amount) : undefined));
        const inText = related.some(r => isMoneyInText(r.payload, c.raw));
        const other = candidates.some(r => c.raw && r.payload.amount === String(c.amount));
        link.status = sameClaim ? 'LOCATOR_MISMATCH' : inText ? 'TEXT_ONLY' : other ? 'DIFFERENT_ROLE' : 'MISSING';
        issue(link.status, c, 'Thiếu dòng riêng đúng ô và vai trò ' + c.role, 'Đối chiếu tiêu đề, vị trí và điều kiện');
        continue;
      }
      if (rows.length !== 1) link.errors.push('DUPLICATE');
      for (const r of rows) link.errors.push(...compare(c, r.payload, pool, map));
      const p = rows[0].payload;
      link.status = link.errors.length ? 'CONFLICT' : p.effective_state === 'BLOCKED' ? 'BLOCKED' : 'MAPPED_FOR_TEST';
      for (const code of new Set(link.errors)) issue(code, c, 'Không khớp nguồn ' + c.role, 'Kiểm tra lại quy tắc và phạm vi tại ô gốc', rows[0].row_number);
      if (link.status === 'BLOCKED') issue(c.reason ? 'UNKNOWN_UNIT' : 'V3_UNIT_LIMIT', c, c.reason ?? p.blocked_reason,
        c.reason ? 'Xin số tiền, đơn vị và đối tượng' : 'Duyệt cách biểu diễn chu kỳ ' + c.cycle + ' và đơn vị ' + c.per, rows[0].row_number);
      for (const r of rows) accept(r, hotel, c.source, c.loc, link.status);
    }
    // Independently check shared metadata and any extra rows that have no source claim.
    for (const r of pool.filter(r => !seen.has(r.row_number))) {
      const p = r.payload, src = sources.get(p.source_ref), loc = p.page_ref;
      const zone = map.zones.find(z => z.source === src && z.loc === loc);
      const basis = claims.find(c => c.source === src && c.loc === loc);
      let ok = false;
      if (zone && p.source_excerpt === (zone.rowText ?? zone.excerpt)) {
        if (r.record_type === 'PERIOD') {
          const [start,end] = zone.excerpt.match(/\d\d\/\d\d\/\d{4}/g)?.map(s => s.split('/').reverse().join('-')) ?? [];
          ok = p.date_status === 'EXACT' && p.start_date === (basis?.event ?? basis?.start ?? start) &&
            p.end_date === (basis?.event ?? basis?.end ?? end) &&
            p.kind === (basis?.event ? 'FESTIVAL' : loc === 'P1' ? 'CONTRACT_VALIDITY' : 'SEASON');
        }
        if (r.record_type === 'ROOM_CATEGORY') ok = basis?.room === p.original_name && p.normalized_name === p.original_name;
        if (r.record_type === 'RATE_PLAN') ok = (basis?.role === 'TAX' ? ['BB'] : basis?.plans ?? []).includes(p.meal_basis)
          && p.inclusions === zone.excerpt;
      }
      if (r.record_type === 'REVIEW_ITEM') ok = p.severity === 'BLOCKER' && p.kind === 'MISSING' &&
        ((src === 'MEALS' && basis?.role === 'EVE' && p.source_values === zone.excerpt && p.related_records.includes('eve'))
        || (src === 'ANNEX_B' && findings.some(f => f.hotel === hotel && f.code === 'MISSING_PAGE')));
      if (ok) accept(r, hotel, src, loc, 'EVIDENCE');
    }
  }
  for (const r of records.filter(r => !seen.has(r.row_number))) {
    const hotel = records.find(h => h.hotel_ref === r.hotel_ref && h.record_type === 'HOTEL_LINK')?.payload.target_hotel_id;
    const scope = { hotel, source: r.payload.source_ref, loc: r.payload.page_ref };
    issue('UNBACKED', scope, 'Dòng ' + r.record_type + ' không có căn cứ đúng vị trí hoặc phạm vi', 'Tìm bản gốc, không dùng dòng suy diễn', r.row_number);
    accept(r, hotel, scope.source, scope.loc, 'UNBACKED');
  }
  return { schema: 'sale-review/1', verification: 'unverified', binding: identity, ledger, map, links,
    reverse: reverse.sort((a,b) => a.row - b.row), findings, validation: { records: records.length, issues, warnings } };
}
