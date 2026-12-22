import test from 'node:test';
import assert from 'node:assert/strict';
import { childBoundary, fitLimit, marketLimits, mealBookingVariant, saleRestrictions, sourceFeeIssues, stayExclusions } from '../src/rate-scope.mjs';
import { detectMarketScope, detectSegmentRule, groupQuoteMinimum } from '../src/dimo-v3-export.mjs';
import { splitPeriodByLabel, subtractStayDates } from '../src/dimo-v3-rules.mjs';
import { checkCalendar } from '../experiments/sale-phase-b/calendar.mjs';

test('Giới hạn quốc tịch không lẫn với ngoại lệ, phụ thu hay tên tệp nội địa', () => {
  const scope = (...args)=>detectMarketScope(...args).market_scope;
  assert.equal(scope('Domestic', 'Chỉ áp dụng thị trường Đài Loan & Trung Quốc (INBOUND).'), 'FOREIGN_MARKET');
  assert.equal(scope('Thị trường Nội địa & Đông Nam Á'), 'DOMESTIC_VN');
  assert.equal(scope('Nội địa. Khách Hàn Quốc phụ thu thêm 10%.'), 'DOMESTIC_VN');
  assert.equal(scope('Áp dụng cho mọi thị trường trừ Hàn Quốc.'), 'UNSPECIFIED');
  assert.equal(scope('All markets, excluding Korean market'), 'UNSPECIFIED');
  assert.equal(scope('World wide Market'), 'ALL_MARKETS');
  assert.equal(scope('Áp dụng cho tất cả các thị trường'), 'ALL_MARKETS');
  assert.equal(scope('Chỉ áp dụng thị trường Nội địa & Trung Quốc'), 'DOMESTIC_VN');
  assert.equal(marketLimits('Lưu trú tại Hàn Quốc').exception, false);
  assert.equal(scope('INBOUND'), 'UNSPECIFIED');
});

test('Số phòng của giá FIT độc lập với bữa ăn, ưu đãi, FOC và điều kiện hủy', () => {
  for (const [s,n] of [['FIT tối đa 15 phòng/đêm (từ 16 phòng là khách đoàn)',15],
    ['Đặt lẻ tối đa 5 phòng',5],['Đơn lẻ từ 09 phòng trở xuống',9],['Đặt 1–8 phòng/đêm',8]]) {
    assert.equal(fitLimit(s),n);
    assert.equal(detectSegmentRule('FIT',s),'Khách lẻ (FIT) 1–'+n+' phòng');
  }
  assert.equal(groupQuoteMinimum('Đoàn >=10 phòng liên hệ trực tiếp'),10);
  assert.match(mealBookingVariant('GIT từ 12 phòng · ROH có đặt ăn'),/mức tối thiểu/u);
  assert.match(mealBookingVariant('GIT từ 12 phòng · ROH không đặt ăn'),/không đặt bữa/u);
  assert.equal(mealBookingVariant('BB có ăn sáng'),null);
  for (const s of ['Hủy FIT tối đa 5 phòng', 'Đặt sớm FIT tối đa 3 phòng', 'FOC FIT tối đa 02 phòng',
    'Bữa tối FIT tối đa 4 phòng','FIT tối đa 5 phòng. FIT tối đa 8 phòng.']) assert.equal(fitLimit(s),null);
});

test('Chỉ trừ đêm ở đủ căn cứ, giữ nguyên mùa và phân biệt ngày trả phòng', () => {
  const start='2027-01-01', end='2027-12-31';
  const split=splitPeriodByLabel({label:'Tháng 1, 2, 6, 12',start,end});
  const closed = stayExclusions('Lịch đóng phòng dịp Tết: từ đêm 04/02/2027 đến hết 07/02/2027, mở lại 08/02/2027.');
  assert.deepEqual(subtractStayDates(split,start,end,closed).segments.map(s=>[s.start,s.end]),
    [['2027-01-01','2027-02-03'],['2027-02-08','2027-02-28'],['2027-06-01','2027-06-30'],['2027-12-01','2027-12-31']]);
  for (const note of ['Đặt sớm giảm 5%, không áp dụng ngày 01/01.', 'Không trả phòng ngày 31/12/2027.',
    'Không áp dụng cho ngày đặt 02/01/2027.', 'Phụ thu bữa không áp dụng ngày 02/01.']) assert.deepEqual(stayExclusions(note),[]);
  for (const dates of ['29/02/2027', '02/01, chưa rõ', '01/01/2027-31/12/2027','03/01-02/01']) {
    assert.equal(subtractStayDates({kind:'none'},start,end,[dates]).kind,'unresolved');
  }
  assert.equal(subtractStayDates({kind:'none'},'2026-12-01',end,['01/01']).kind,'unresolved');
  assert.deepEqual(saleRestrictions('Thanh toán trước, không hoàn hủy. Không áp dụng cùng khuyến mại khác.',
    'Gala bắt buộc. Không trả phòng ngày 31/12/2027.'),
    ['Thanh toán trước, không hoàn hủy.','Không kết hợp ưu đãi khác.','Không trả phòng ngày 31/12/2027.']);
});

test('Phí trẻ, giường, đơn vị theo người và ngưỡng sinh nhật cần đủ căn cứ', () => {
  assert.match(childBoundary('Trẻ 6-<11 tuổi ngủ chung. Trẻ >=12 tuổi không giường phụ.'),/thiếu mức tại tuổi 11/iu);
  assert.match(childBoundary('6–12 tuổi phụ thu. Từ 12 tuổi tính như người lớn.'),/cùng áp dụng tại tuổi 12/u);
  assert.equal(childBoundary('6–11 tuổi phụ thu. Từ 12 tuổi tính như người lớn.'),null);
  const check=(s,t='CHILD_CHARGE',c='')=>sourceFeeIssues(s,t,300000,'PER_PERSON_PER_NIGHT',{},c).join(' ');
  assert.match(check('Phụ thu trẻ em 300,000 300,000 350,000'),/cột mùa/u);
  assert.match(check('Giường phụ (≥ 12 tuổi)\n350.000 300.000','EXTRA_BED'),/tuổi tối thiểu/u);
  assert.match(check('Phụ thu trẻ 300.000 VND/trẻ'),/theo đêm/u);
  assert.match(check('Trẻ 300.000 VND/trẻ/đêm','CHILD_CHARGE','Trẻ thứ 2 bắt buộc giường phụ'),/thứ hai/u);
  assert.equal(check('Phụ thu trẻ 300.000 VND/trẻ/đêm'), '');
});

test('Lịch kiểm cả đêm ở giữa kỳ, tách gói và giá lễ bị chặn', () => {
  const d=n=>'2027-01-0'+n;
  const row={sheet:1,room:'A',day:'ALL_DAYS',id:'a',planRef:'BB',state:'CANDIDATE',
    originalRange:[d(1),d(5)],ranges:[[d(1),d(2)],[d(4),d(5)]],issues:[]};
  const extra={...row,id:'b',ranges:[[d(3),d(3)]]};
  const state=(...rows)=>checkCalendar(rows).checks[0].runs[0]?.state;
  assert.equal(state(row), 'CHECK_GAP');
  assert.equal(state(row,extra),undefined);
  for (const field of ['planRef','occupancy','bookingWindow','market','segment','sheet','minNights']) {
    assert.equal(state(row,{...extra,[field]:'other'}),'CHECK_GAP');
  }
  assert.equal(state(row,{...extra,holiday:'HOLIDAYS_ONLY'}),'HOLIDAY_ONLY');
  assert.equal(state(row,{...extra,holiday:'HOLIDAYS_ONLY',state:'BLOCKED'}),'HELD_HOLIDAY');
  assert.equal(state(row,{...extra,ranges:[[d(2),d(3)]]}),'OVERLAP');
  assert.equal(checkCalendar([{...row,day:'WEEKDAY'}]).unresolved.length,1);
});
