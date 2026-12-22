import test from 'node:test';
import assert from 'node:assert/strict';
import { screenSaleQuote } from '../src/sale-quote-guard.mjs';

const from = '2027-03-01', to = '2027-03-02';
const night = (date = from, price = 900000, min = 1) => ({ date, hit: { price, period: { min } } });
function sample({ stay = {}, room = {}, quote = {}, rules = {}, offer = {} } = {}) {
  return screenSaleQuote({
    stay: { qty: 1, adults: 2, kids: [], from, to, ...stay }, room: { adults: 2, ...room },
    quote: { fees: [], priced: [night()], roomTotal: (stay.qty ?? 1) * 900000, ...quote }, rules, offer,
  });
}

test('Phải đủ điều kiện thị trường, ngày, số phòng và đặt ăn mới áp giá đoàn', () => {
  const offer={minRooms:3,maxRooms:5,markets:['VN','TW'],mealBooking:true,packageOnly:true};
  const stay={qty:3,adults:6,market:'VN',mealBooking:true,packaged:true};
  assert.equal(sample({stay,offer}).total,null);
  assert.equal(sample({stay,offer,rules:{closedNights:[to]},quote:{mealCostVerified:true}}).total,2700000);
  for (const change of [{qty:2},{qty:6},{market:null},{market:'KR'},{mealBooking:false},{packaged:false}]) {
    assert.equal(sample({stay:{...stay,...change},offer}).subtotal,null);
  }
  assert.equal(sample({stay,offer,rules:{excludedMarkets:['VN']}}).subtotal,null);
  assert.equal(sample({stay:{kids:[11]},rules:{uncertainAges:[11]}}).total,null);
  assert.equal(sample({rules:{closedNights:[from]}}).subtotal,null);
  for (const flags of [{effective_state:'BLOCKED'},{day_applicability:'WEEKDAY',days_of_week:null},
    {day_applicability:'WEEKEND',days_of_week:'FRI,SAT'}]) {
    const row=night();
    Object.assign(row.hit,flags);
    assert.equal(sample({quote:{priced:[row]}}).subtotal,null);
  }
});

test('Tách giá có căn cứ, phí chưa chọn và yêu cầu hỏi lại', () => {
  const fees = [{ value: 500000, extra: { confirm: 'Hỏi giường phụ' } },
    { value: 75000, dates: [from] }, { value: 0, unknown: 'phí bắt buộc' }];
  const seen = sample({ quote: { fees } });
  assert.equal(seen.total, null);
  assert.equal(seen.subtotal, 975000);
  assert.deepEqual(seen.fees, [fees[1]]);
  assert.equal(fees.length, 3);
  assert.equal(sample({ quote: { fees: [{ value: 0 }] } }).total, 900000);
  assert.equal(sample({ rules: { review: ['Hỏi thị trường'] } }).total, null);
  assert.equal(sample({ quote: { fees: [{ value: 500000, dates: [to] }] } }).subtotal, 900000);
});

test('Không tính tiền nếu vượt quỹ, cấu hình, tuổi hoặc số giường', () => {
  const rules = { allowed: ['2A2C', '3A0C'], maxBeds: 1, bedFrom: 6 };
  for (const stay of [{ adults: 4 }, { adults: 3, kids: [1] }, { kids: [6, 9], bedding: 'bed' },
    { kids: [1, 2, 3] }, { kids: [-1] }, { adults: 0 }, { kids: [12] }]) {
    assert.equal(sample({ stay, rules }).subtotal, null);
  }
  assert.equal(sample({ stay: { kids: [12] }, rules: { ...rules, maxChildAge: 12 } }).total, 900000);
  assert.equal(sample({ rules, stay: { adults: 3 } }).total, 900000);
  assert.equal(sample({ stay: { qty: 2 }, room: { stock: 1 } }).subtotal, null);
  assert.equal(sample({ room: { noExtraBed: true }, stay: { kids: [8], bedding: 'bed' } }).subtotal, null);
  const mix = sample({ rules, stay: { qty: 2, adults: 5, kids: [5, 8] } });
  assert.equal(mix.subtotal, 1800000);
  assert.equal(mix.total, null);
  assert.equal(sample({ rules, stay: { qty: 2, adults: 5, kids: [5, 8, 9] } }).subtotal, null);
});

test('Đối chiếu ngày đặt, trạng thái đặt mới và quyền cộng ưu đãi riêng với ngày ở', () => {
  const offer = { booking: ['2027-01-01', '2027-02-28'], newOnly: true, exclusive: true };
  const stay = { bookedOn: '2027-02-28', newBooking: true, combined: false };
  assert.equal(sample({ offer }).total, null);
  assert.equal(sample({ offer, stay }).total, 900000);
  for (const change of [{ bookedOn: from }, { bookedOn: '2027-02-29' }, { newBooking: false }, { combined: true }]) {
    assert.equal(sample({ offer, stay: { ...stay, ...change } }).subtotal, null);
  }
});

test('Không báo giá cho kỳ bị cấm, đêm trùng, tiền lệch, đêm thiếu hoặc lưu trú quá ngắn', () => {
  for (const rules of [{ noArrival: [from] }, { noDeparture: [to] }]) assert.equal(sample({ rules }).subtotal, null);
  for (const quote of [{ priced: [night(from, 900000, 2)] }, { priced: [night(to)] },
    { priced: [night(), night()], roomTotal: 1800000 }, { roomTotal: 90000 }, { fees: [{ value: 50000, extra: { min: 2 } }] }]) {
    assert.equal(sample({ quote }).subtotal, null);
  }
  const partial = sample({ stay: { to: '2027-03-03' } });
  assert.equal(partial.subtotal, 900000);
  assert.equal(partial.total, null);
  assert.equal(sample({ quote: { priced: [], roomTotal: 0 } }).subtotal, null);
});
