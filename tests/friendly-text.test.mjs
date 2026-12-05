import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dateText, daysText, fieldText, friendlyErrorText, httpErrorText, looksLikeCode, moneyText, recordTypeText,
  STATUS_TEXT, statusText } from '../frontend/friendly-text.mjs';
import { translateIssueVi } from '../src/dimo-v3-validate.mjs';

test('every status code reads as plain words that never contain the code itself', () => {
  for (const [code, text] of Object.entries(STATUS_TEXT)) {
    assert.ok(text && !text.includes(code), code + ' -> ' + text);
    assert.equal(looksLikeCode(text), false, code + ' -> ' + text);
  }
  assert.equal(statusText('CANDIDATE'), 'chờ duyệt');
  assert.equal(statusText('pending'), 'chờ duyệt');
  assert.equal(statusText('APPROVED'), 'đã duyệt');
  assert.equal(statusText('REJECTED'), 'đã từ chối');
  assert.equal(statusText('START_UNSPECIFIED'), 'thiếu ngày bắt đầu');
  assert.equal(statusText('END_UNSPECIFIED'), 'thiếu ngày kết thúc');
  assert.equal(statusText('TBA'), 'khách sạn chưa công bố ngày');
  assert.equal(statusText('SOMETHING_NEW'), 'chưa rõ');
});

test('every HTTP status and a lost connection become a sentence saying what to do, without the number', () => {
  const expected = {
    401: 'Phiên đăng nhập DIMO đã hết. Hãy đăng nhập lại.',
    409: 'Dữ liệu vừa được người khác sửa. Hãy tải lại rồi làm lại.',
    422: 'Có thông tin chưa đúng. Hãy kiểm tra lại các ô được đánh dấu.',
  };
  for (const status of [0, 400, 401, 403, 404, 409, 413, 422, 429, 500, 502, 503, 504]) {
    const text = httpErrorText(status);
    assert.ok(!text.includes(String(status)) || status === 0, status + ' -> ' + text);
    assert.equal(looksLikeCode(text), false, status + ' -> ' + text);
    if (expected[status]) assert.equal(text, expected[status]);
  }
  assert.match(httpErrorText(403), /không có quyền/u);
  assert.match(httpErrorText(503), /Không kết nối được DIMO\. Hãy thử lại sau ít phút/u);
  assert.match(httpErrorText(0), /Không kết nối được DIMO/u);
  // A sentence DIMO wrote for people is kept; a code-like message falls back to the status sentence.
  assert.equal(friendlyErrorText({ message: 'Khách sạn đã bị gộp, hãy chọn khách sạn khác.', status: 409 }), 'Khách sạn đã bị gộp, hãy chọn khách sạn khác.');
  assert.equal(friendlyErrorText({ message: 'price_status chỉ nhận: CURRENT, EXPIRING', status: 422 }), expected[422]);
  assert.equal(friendlyErrorText({ message: 'INVALID_PRICE_STATUS', status: 422 }), expected[422]);
});

test('dates, money, weekdays, fields and record types are written for people', () => {
  assert.equal(dateText('2026-12-06'), '06/12/2026');
  assert.equal(dateText(null), '');
  assert.equal(moneyText(3500000), '3.500.000 ₫');
  assert.equal(moneyText('1111000'), '1.111.000 ₫');
  assert.equal(daysText('SUN,MON,TUE,WED,THU,FRI'), 'CN, T2, T3, T4, T5, T6');
  assert.equal(fieldText('start_date'), 'ngày bắt đầu');
  assert.equal(fieldText('target_hotel_id'), 'mã khách sạn trên DIMO');
  assert.equal(fieldText('rowversion'), 'một ô thông tin');
  assert.equal(recordTypeText('ROOM_RATE'), 'dòng giá phòng');
});

test('CSV v3 checks read as plain Vietnamese with column names, never field names or codes', () => {
  const messages = [
    'start_date must be YYYY-MM-DD', 'end_date is not a real date', 'start_date is required', 'amount must be a decimal string',
    'target_hotel_id must be a non-empty string or null', "unknown fields: 'package_not_room_rate'", 'raw_text missing (use null for unknown)',
    'date_status must be one of EXACT, START_UNSPECIFIED, END_UNSPECIFIED, CONFLICT, TBA', 'view_has_sea must be true/false',
    'BLOCKED rate needs blocked_reason', 'a CANDIDATE rate needs an amount (or BLOCKED)', 'foreign-market rates cannot be CANDIDATE',
    'WEEKDAY/WEEKEND needs days_of_week from the source', 'EXACT period needs both dates', 'start_date after end_date',
    'period_group=STAY_X does not reference a PERIOD of the same hotel', 'records from an excluded source must be BLOCKED',
    'source_ref must be a lowercase sha256', 'header must be exactly: a,b', 'wrong column count', 'payload_json invalid: x',
    'only one HOTEL_LINK per hotel', 'hotel_ref has no HOTEL_LINK record', 'something nobody planned for',
  ];
  for (const message of messages) {
    const text = translateIssueVi(message);
    assert.equal(looksLikeCode(text), false, message + ' -> ' + text);
  }
  assert.equal(translateIssueVi('start_date is required'), 'Thiếu ngày bắt đầu.');
  assert.match(translateIssueVi("unknown fields: 'package_not_room_rate'"), /Có ô không thuộc mẫu/u);
});
