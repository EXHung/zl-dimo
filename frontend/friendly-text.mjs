// The one place that turns codes into plain Vietnamese for people reading the dashboard, reports and messages.
// Readers are operations staff and Sale, not developers: no field names, status codes, HTTP codes, ids, hashes or JSON.
// Payloads sent to DIMO, technical logs, tests and model prompts keep the codes; only what people read goes through here.
// Shared by the browser (served as /friendly-text.mjs) and the server (imported from ../frontend/).

// Record and sync states, CSV v3 date states and rate states.
export const STATUS_TEXT = Object.freeze({
  CANDIDATE: 'chờ duyệt',
  PENDING: 'chờ duyệt',
  APPROVED: 'đã duyệt',
  REJECTED: 'đã từ chối',
  BLOCKED: 'đang bị giữ lại',
  CREATED: 'đã tạo mới',
  LINKED: 'đã liên kết',
  UPDATED: 'đã cập nhật',
  OVERWRITTEN: 'đã ghi đè',
  UNCHANGED: 'không đổi',
  SKIPPED: 'đã bỏ qua',
  DUPLICATE: 'đã có sẵn',
  INVALID: 'chưa hợp lệ',
  EXACT: 'đủ ngày bắt đầu và kết thúc',
  START_UNSPECIFIED: 'thiếu ngày bắt đầu',
  END_UNSPECIFIED: 'thiếu ngày kết thúc',
  OPEN_ENDED: 'áp dụng từ ngày bắt đầu trở đi',
  TBA: 'khách sạn chưa công bố ngày',
  CONFLICT: 'ngày bắt đầu và kết thúc mâu thuẫn',
  WEEKDAY: 'ngày thường',
  WEEKEND: 'cuối tuần',
  ALL_DAYS: 'mọi ngày',
  FIT: 'khách lẻ',
  GIT: 'khách đoàn',
  ALL: 'khách lẻ và khách đoàn',
  UNSPECIFIED: 'chưa ghi rõ',
});

export function statusText(code, fallback = 'chưa rõ') {
  return STATUS_TEXT[String(code ?? '').toUpperCase()] ?? fallback;
}

const WEEKDAY_TEXT = { SUN: 'CN', MON: 'T2', TUE: 'T3', WED: 'T4', THU: 'T5', FRI: 'T6', SAT: 'T7' };
// "SUN,MON,TUE,WED,THU,FRI" -> "CN, T2, T3, T4, T5, T6"
export function daysText(list) {
  if (!list) return '';
  return String(list).split(',').map(day => WEEKDAY_TEXT[day.trim().toUpperCase()] ?? '').filter(Boolean).join(', ');
}

// Network failures and HTTP answers, in words that say what happened and what to do next.
export function httpErrorText(status) {
  const code = Number(status);
  if (code === 401) return 'Phiên đăng nhập DIMO đã hết. Hãy đăng nhập lại.';
  if (code === 403) return 'Tài khoản này không có quyền làm việc này. Nếu cần quyền, hãy báo người quản lý.';
  if (code === 404) return 'Không tìm thấy dữ liệu cần mở. Hãy tải lại trang rồi thử lại.';
  if (code === 409) return 'Dữ liệu vừa được người khác sửa. Hãy tải lại rồi làm lại.';
  if (code === 413) return 'Dữ liệu gửi đi quá lớn. Hãy gửi ít mục hơn mỗi lần.';
  if (code === 422 || code === 400) return 'Có thông tin chưa đúng. Hãy kiểm tra lại các ô được đánh dấu.';
  if (code === 429) return 'Đang gửi quá nhiều yêu cầu. Hãy đợi một phút rồi thử lại.';
  return 'Không kết nối được DIMO. Hãy thử lại sau ít phút; nếu vẫn lỗi, báo người quản lý.';
}

// Picks a readable sentence for an error: a message already written for people wins, then the HTTP status.
export function friendlyErrorText({ message = null, status = 0 } = {}, fallback = null) {
  if (message && !looksLikeCode(message)) return message;
  if (Number(status) >= 400) return httpErrorText(status);
  return fallback ?? httpErrorText(0);
}

// CSV v3 columns and payload fields, named the way the operator sees them in the admin.
export const FIELD_TEXT = Object.freeze({
  schema_version: 'phiên bản tệp', record_type: 'loại bản ghi', record_id: 'mã bản ghi', hotel_ref: 'mã khách sạn trong tệp',
  operation: 'thao tác', payload_json: 'nội dung',
  target_hotel_id: 'mã khách sạn trên DIMO', expected_name: 'tên khách sạn', source_url: 'đường dẫn nguồn',
  identity_evidence: 'căn cứ khớp khách sạn', filename: 'tên tệp', sha256: 'mã kiểm tra tệp', media_type: 'loại tệp',
  page_count: 'số trang', document_kind: 'loại tài liệu', title: 'tiêu đề', market_scope: 'thị trường', market_note: 'ghi chú thị trường',
  language: 'ngôn ngữ', issue_date: 'ngày phát hành', stay_from: 'ngày ở từ', stay_to: 'ngày ở đến', booking_from: 'ngày đặt từ',
  booking_to: 'ngày đặt đến', validity_note: 'ghi chú hiệu lực', signed_status: 'tình trạng ký', inclusion: 'phạm vi nhập',
  exclusion_reason: 'lý do không nhập', sequence_no: 'số thứ tự', source_ref: 'tài liệu nguồn', page_ref: 'trang',
  source_excerpt: 'đoạn trích nguồn', original_name: 'tên hạng phòng gốc', normalized_name: 'tên hạng phòng', bed_config: 'loại giường',
  size_m2: 'diện tích', room_count: 'số phòng', max_adults: 'số người lớn tối đa', max_children: 'số trẻ em tối đa',
  max_occupancy: 'số khách tối đa', view_note: 'hướng nhìn', features: 'tiện ích', same_category_as: 'cùng hạng với',
  alias_evidence: 'căn cứ tên gọi khác', code: 'mã gói', name: 'tên', meal_basis: 'bữa ăn', inclusions: 'bao gồm',
  package_conditions: 'điều kiện gói', group_code: 'mã kỳ', label: 'tên kỳ', kind: 'loại kỳ', start_date: 'ngày bắt đầu',
  end_date: 'ngày kết thúc', raw_text: 'chữ gốc của kỳ', date_status: 'tình trạng ngày', note: 'ghi chú', room_ref: 'hạng phòng',
  rate_plan_ref: 'gói giá', period_group: 'kỳ áp dụng', rate_kind: 'loại giá', booking_segment: 'đối tượng khách',
  segment_rule: 'điều kiện đối tượng', booking_window_group: 'kỳ đặt phòng', day_applicability: 'loại ngày',
  days_of_week: 'các thứ áp dụng', holiday_rule: 'quy định ngày lễ', occupancy: 'số khách', currency: 'tiền tệ', amount: 'số tiền',
  raw_amount_text: 'số tiền ghi trong nguồn', charge_unit: 'đơn vị tính', tax_status: 'thuế', service_charge_status: 'phí phục vụ',
  min_stay_nights: 'số đêm tối thiểu', conditions: 'điều kiện', effective_state: 'trạng thái', blocked_reason: 'lý do giữ lại',
  charge_type: 'loại phụ thu', applies_to_rooms: 'hạng phòng áp dụng', from_room_ref: 'hạng phòng gốc', to_room_ref: 'hạng phòng nâng lên',
  age_min: 'tuổi từ', age_max: 'tuổi đến', percent: 'phần trăm', policy_type: 'loại chính sách', days_before_min: 'số ngày báo trước từ',
  days_before_max: 'số ngày báo trước đến', penalty_percent: 'phần trăm phạt', severity: 'mức độ', related_records: 'bản ghi liên quan',
  subject: 'tiêu đề', description_vi: 'mô tả', source_values: 'giá trị trong nguồn', assertion: 'nội dung khẳng định',
  distance_m: 'khoảng cách', evidence_urls: 'nguồn chứng cứ', star_rating: 'hạng sao', price_segment: 'phân khúc giá',
});

export function fieldText(name) {
  return FIELD_TEXT[String(name ?? '')] ?? 'một ô thông tin';
}

export const RECORD_TYPE_TEXT = Object.freeze({
  HOTEL_LINK: 'liên kết khách sạn', HOTEL_CORRECTION: 'sửa thông tin khách sạn', SOURCE_DOCUMENT: 'tài liệu nguồn',
  ROOM_CATEGORY: 'hạng phòng', RATE_PLAN: 'gói giá', PERIOD: 'kỳ áp dụng', ROOM_RATE: 'dòng giá phòng', CHARGE: 'phụ thu',
  POLICY: 'chính sách', REVIEW_ITEM: 'mục cần xem lại', GEO: 'thông tin vị trí',
});

export function recordTypeText(type) {
  return RECORD_TYPE_TEXT[String(type ?? '').toUpperCase()] ?? 'bản ghi';
}

// 2026-12-06 -> 06/12/2026; anything else is returned as an empty string rather than raw text.
export function dateText(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(String(iso ?? ''));
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

// 2026-12-05T03:04:00Z -> "05/12/2026 10:04" in Vietnam time; anything unreadable becomes an empty string.
export function timeText(iso) {
  const date = new Date(String(iso ?? ''));
  if (!iso || Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

// Promotion states and how far a promotion has been checked, as stored by the extraction step.
export const PROMOTION_STATUS_TEXT = Object.freeze({
  active: 'Còn hiệu lực', expired: 'Hết hạn', cancelled: 'Đã hủy', stop_sell: 'Đóng bán', sold_out: 'Hết phòng', unknown: 'Chưa rõ',
});
export const VERIFICATION_TEXT = Object.freeze({
  verified: 'Đã xác minh', unverified: 'Chưa xác minh', needs_review: 'Cần xác minh',
});
export function promotionStatusText(code) {
  return PROMOTION_STATUS_TEXT[String(code ?? '').toLowerCase()] ?? (code ? 'Chưa rõ' : '');
}
export function verificationText(code) {
  return VERIFICATION_TEXT[String(code ?? '').toLowerCase()] ?? (code ? 'Chưa rõ' : '');
}

// 3500000 -> "3.500.000 ₫"
export function moneyText(amount) {
  const value = typeof amount === 'string' ? Number(amount) : amount;
  if (!Number.isFinite(value)) return '';
  return Math.round(value).toLocaleString('vi-VN').replace(/,/gu, '.') + ' ₫';
}

// True when a text still shows something only a developer reads: CODE_NAMES, snake_case fields, true/false/null,
// HTTP codes next to an error word, ids like rate_..., hashes or JSON braces.
export function looksLikeCode(text) {
  const value = String(text ?? '');
  return /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/u.test(value) ||
    /\b[a-z]+_[a-z0-9_]+\b/u.test(value) ||
    /\b(?:true|false|null|undefined)\b/u.test(value) ||
    /\b(?:HTTP\s*)?(?:400|401|403|404|409|413|422|429|5\d\d)\b/u.test(value) ||
    /\b[0-9a-f]{32,64}\b/u.test(value) ||
    /[{}]/u.test(value);
}
