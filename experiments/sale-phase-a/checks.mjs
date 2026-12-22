import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { validateForZlDimoExport } from '../../src/dimo-v3-validate.mjs';
import { csvOf } from './pass-a.mjs';
import { reviewCsv, current } from './review.mjs';
import { simulate } from './simulate.mjs';
import { py } from './intake.mjs';

const scenarios = JSON.parse(readFileSync(new URL('scenarios.json', import.meta.url)));
export function sales(review) {
  return scenarios.map(({ expected, ...request }) => {
    const actual = simulate(review, request);
    const pass = ['room','child','event','total'].every(key => actual[key] === expected[key])
      && isDeepStrictEqual(actual.days?.map(d => d.room), expected.nights)
      && (!expected.note || actual.notes.includes(expected.note))
      && (expected.review ? actual.action === 'REQUEST_CHECK_ONLY' && actual.reasons.includes(expected.review)
        : actual.action === 'SIMULATION_ONLY' && !actual.reasons.length);
    return { request, expected, actual, pass };
  });
}

export function probes({ intake, csv, review, masked }) {
  const { map } = review;
  const rows = validateForZlDimoExport(csv).records;
  const checks = [];
  function check(name, expected, actual, evidence) {
    checks.push({ name, expected, actual, pass: isDeepStrictEqual(expected, actual), evidence });
  }
  function detect(name, expected, result, loc) {
    const matches = result.findings.filter(f => !loc || f.loc === loc);
    const found = matches.find(f => f.code === expected);
    check(name, expected, found?.code ?? 'NOT_DETECTED', found ?? matches[0]);
  }
  function mutate(name, code, loc, change) {
    const copy = structuredClone(rows);
    const lookup = id => copy.find(r => r.record_id === id);
    const drop = r => copy.splice(copy.indexOf(r), 1);
    const rate = cell => copy.find(r => r.record_type === 'ROOM_RATE' && r.payload.page_ref === cell);
    change({ copy, lookup, drop, rate });
    detect(name, code, reviewCsv(csvOf(copy), intake, map), loc);
  }
  detect('Ẩn cả MEALS trước khi lượt A đọc', 'MISSING_DOCUMENT', reviewCsv(masked.csv, intake, map));
  const noPage = structuredClone(map);
  noPage.zones = noPage.zones.filter(z => z.loc !== 'p2');
  detect('Che trang ảnh khỏi bản đồ', 'MISSING_PAGE', reviewCsv(csv, intake, noPage), 'p2');
  const ambiguous = py('blind.py', py('fixtures.py', { ambiguous:true }));
  check('Đến 12 tuổi không đồng nghĩa dưới 12', [0,3], [ambiguous.counts.CHILD ?? 0,
    ambiguous.zones.filter(z => z.state === 'PARTIAL' && z.reason.includes('biên tuổi')).length]);
  const noCell = structuredClone(map);
  noCell.zones = noCell.zones.filter(z => z.loc !== 'T1!F2');
  detect('Che ô TA khỏi bản đồ dù giá trực tiếp giống hệt', 'UNREADABLE', reviewCsv(csv, intake, noCell), 'T1!F2');
  mutate('Che ô TA khi cột trực tiếp cùng giá', 'DIFFERENT_ROLE', 'T1!F2', ({ drop, rate }) => drop(rate('T1!F2')));
  mutate('Đảo hai kỳ có cùng giá', 'PERIOD_MISMATCH', 'T1!F2', ({ rate }) => {
    const a = rate('T1!F2').payload, b = rate('T1!F4').payload;
    [a.period_group,b.period_group] = [b.period_group,a.period_group];
  });
  mutate('Áp sai đêm cho bữa bắt buộc', 'PERIOD_MISMATCH', 'Meals!A7', ({ lookup }) => {
    lookup('adult').payload.period_group = lookup('eve').payload.period_group;
  });
  mutate('Đổi kênh dù cùng tiền', 'UNBACKED', 'T1!G2', ({ rate }) => { rate('T1!F2').payload.page_ref = 'T1!G2'; });
  mutate('Mất gói HB, còn giá trong chữ của BB và AI', 'TEXT_ONLY', 'Meals!C3', ({ drop, lookup }) => drop(lookup('child_HB')));
  mutate('Chỉ còn chữ trong dòng bị chặn', 'TEXT_ONLY', 'Meals!D3', ({ lookup }) => {
    Object.assign(lookup('child_AI').payload, { amount: null, effective_state: 'BLOCKED', blocked_reason: 'Thiếu số' });
  });
  mutate('Bỏ hẳn bữa bắt buộc sau bảng', 'MISSING', 'Meals!A7', ({ drop, lookup }) => drop(lookup('adult')));
  mutate('Đuôi số trong giá khác không chứng minh có bữa bắt buộc', 'MISSING', 'Meals!A7', ({ drop, lookup }) => {
    drop(lookup('adult'));
    lookup('breakfast').payload.source_excerpt += ' 1.420.000';
  });
  mutate('Cùng 180.000 nhưng khác dịch vụ', 'DIFFERENT_ROLE', 'Meals!A6', ({ drop, lookup }) => drop(lookup('breakfast')));
  mutate('Mất từ miễn trả trễ', 'WAIVER_LOST', 'Meals!A13', ({ lookup }) => {
    const p = lookup('waiver').payload;
    p.normalized_rule_vi = p.source_excerpt = p.source_excerpt.replace('Miễn ', '');
  });
  mutate('Đảo thuế đã gồm', 'INCLUSION_MISMATCH', 'T1!F2', ({ rate }) => { rate('T1!F2').payload.tax_status = 'EXCLUDED'; });
  mutate('Đổi người/đêm sang phòng/lần', 'UNIT_MISMATCH', 'Meals!B3', ({ lookup }) => {
    Object.assign(lookup('child_BB').payload, { charge_unit: 'PER_BOOKING', conditions: 'Mỗi phòng một lần' });
  });
  mutate('Mở rộng phụ thu sang mọi phòng', 'ROOM_SCOPE', 'Meals!C3', ({ lookup }) => { lookup('child_HB').payload.applies_to_rooms = ['ALL']; });
  mutate('Đổi dưới 12 thành đến hết 12', 'AGE_BOUNDARY', 'Meals!B3', ({ lookup }) => { lookup('child_BB').payload.age_max_inclusive = true; });
  mutate('Nhân đôi phụ thu', 'DUPLICATE', 'Meals!B3', ({ lookup, copy }) => copy.push({ ...lookup('child_BB'), record_id: 'duplicate' }));
  mutate('Tự đặt 0 cho khoản chưa biết', 'AMOUNT_MISMATCH', 'Meals!A10', ({ lookup }) => { lookup('eve').payload.amount = '0'; });
  mutate('Bỏ quyền lợi bữa sáng', 'INCLUSION_MISMATCH', 'Meals!B3', ({ lookup }) => { lookup('child_BB').payload.includes = null; });
  mutate('Sai hash nguồn', 'SOURCE_MISMATCH', null, ({ lookup }) => { lookup('MEALS').payload.sha256 = 'a'.repeat(64); });
  mutate('Đổi phiên bản', 'SOURCE_MISMATCH', null, ({ lookup }) => { lookup('MEALS').payload.title = 'MEALS v2'; });
  mutate('Dùng số trang có chữ thay số trang PDF', 'PAGE_COUNT', null, ({ lookup }) => { lookup('ANNEX_B').payload.page_count = 1; });
  mutate('Thiếu nguồn cho một cơ sở dù trùng hash', 'MISSING_DOCUMENT', null, ({ copy, drop, rate }) => {
    const site = rate('T1!F5').hotel_ref;
    drop(copy.find(r => r.hotel_ref === site && r.payload.filename === 'RATES.docx'));
  });
  mutate('Tự thêm cột payload V3', 'INVALID_V3', null, ({ lookup }) => { lookup('adult').payload.event_date = '2027-12-24'; });
  mutate('Sai enum V3', 'INVALID_V3', null, ({ lookup }) => { lookup('adult').payload.charge_unit = 'PER_ADULT_ONCE'; });
  mutate('Đưa phí vào sai gói', 'PLAN_MISMATCH', 'Meals!B3', ({ lookup }) => { lookup('child_BB').payload.rate_plan_ref = 'HB'; });
  const original = { ...intake, files: { ...intake.files, 'RATES.docx': Buffer.from('other') } };
  check('Báo cũ khi đổi tệp', false, current(review,csv,original,map));
  check('Báo cũ khi đổi CSV', false, current(review,csv + '\n',intake,map));
  check('Báo cũ khi đổi bản đồ', false, current(review,csv,intake,noPage));
  check('Báo cũ khi đổi bộ đọc', false, current({ ...review, binding: { ...review.binding, reader: 'old' } },csv,intake,map));
  const base = { hotel:'DEMO_A', in:'2027-06-15', out:'2027-06-17', plan:'BB', children:[8] };
  function quote(name, change, expected) {
    const result = simulate(review,{...base,...change});
    const value = typeof expected === 'string' ? (result.total === null && result.action === 'REQUEST_CHECK_ONLY' ? result.reasons[0] : 'UNSAFE_TOTAL') : result.total;
    check(name,expected,value,result.evidence ?? result.days?.[0]?.evidence);
  }
  quote('Đúng sinh nhật 6', { children:[{ birth:'2021-06-15' }] }, 3920000);
  quote('Sinh nhật giữa kỳ', { children:[{ birth:'2021-06-16' }] }, 3740000);
  quote('Đúng sinh nhật 12', { children:[{ birth:'2015-06-15' }] }, 'AGE_OUTSIDE_SOURCE');
  quote('Hai trẻ chung phòng', { children:[4,8] }, 'CHILD_LIMIT');
  quote('Chiều cao chưa đủ căn cứ', { children:[{birth:'2019-06-15',height:120}] }, 'HEIGHT_BOUNDARY_UNKNOWN');
  quote('Mốc giờ chồng nhau', { timeBands:[['12:00','15:00'],['14:00','17:00']] }, 'TIME_OVERLAP');
  quote('Cố định và phần trăm thiếu căn cứ', { formula:{flat:100000,percent:15} }, 'PERCENT_BASIS_MISSING');
  quote('Một đêm chưa biết lấy đêm nào', { formula:{nights:1} }, 'NIGHT_BASIS_MISSING');
  quote('Không đổi kênh khi tra giá', { channel:'DIRECT' }, 'CHANNEL_UNSUPPORTED');
  quote('Phụ lục thay thế một phần', { amendment:{scope:['HB','2027-06-15']} }, 'PARTIAL_REPLACEMENT_UNRESOLVED');
  quote('Hai phòng khác nhóm khách', { rooms:[{adults:2, children:[8]},{adults:1, children:[]}] }, 'ROOM_GROUPS_NEED_SEPARATE_RULES');
  quote('Trả trễ một giờ', { late:{at:'13:00',notice:false} }, 4020000);
  quote('Miễn trả trễ có xác nhận', { late:{at:'13:00',notice:true,confirmed:true} }, 3920000);
  quote('Báo trước chưa có xác nhận', { late:{at:'13:00',notice:true} }, 'CONFIRMATION_MISSING');
  quote('Trọn gói, không thu lại bữa tối', { in:'2027-12-24',out:'2027-12-25',plan:'AI' }, 3190000);
  quote('Miễn bữa cho trẻ nhỏ', { in:'2027-12-24',out:'2027-12-25', children:[4] }, 2380000);
  quote('Hết hợp đồng', { in:'2028-01-01',out:'2028-01-02' }, 'NO_RATE');
  return checks;
}
