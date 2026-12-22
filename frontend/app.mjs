import { httpErrorText, looksLikeCode } from './friendly-text.mjs';
import { createTour } from './tour.mjs';
import { pendingTour, tours } from './tours.mjs';
import { offerPostsPageMarkup } from './offer-posts-ui.mjs';
import { contractPushFormMarkup, contractPushResultMarkup } from './contract-push-ui.mjs';
import { albumFieldError, dimoConnectMarkup, dimoOfferCell, dimoPendingPageMarkup, dimoSyncPanelBody, dimoV3HotelsMarkup, dimoV3ResultMarkup,
  priceLabelsMarkup,
  driveConnectionMarkup, hotelAlbumMarkup, hotelContractsMarkup, hotelMapsMarkup, hotelRatesMarkup, roomPhotoErrors, roomPhotosMarkup } from './dimo-ui.mjs';

const byId = id => document.getElementById(id);
const views = {
  operations: ['Thao tác', 'Quét Zalo, Gmail, sao chép thông báo và đẩy dữ liệu lên DIMO.'],
  offers: ['Ưu đãi phòng', 'Ưu đãi còn hiệu lực từ Zalo và email.'],
  'offer-posts': ['Bài ưu đãi', 'Ưu đãi đối tác lưu nguyên văn kèm ảnh, tệp và tự đăng lên mục Ưu đãi của DIMO.'],
  hotels: ['Khách sạn', 'Hồ sơ khách sạn cục bộ, hợp đồng, bằng chứng thông tin và gộp hồ sơ trùng.'],
  'dimo-pending': ['Chờ xác nhận ghi đè', 'Các mục trùng khách sạn, ưu đãi và hợp đồng do DIMO yêu cầu xác nhận.'],
  rates: ['Giá TA', 'Bảng giá đối tác, chính sách và đối chiếu giá.'],
  messages: ['Tin đã quét', 'Tin Zalo và email nhà cung cấp đã lưu.'],
  expired: ['Hết hạn', 'Ưu đãi Zalo và email đã hết hạn.'],
  groups: ['Nhóm và lượt quét', 'Phạm vi quét Zalo, Gmail và nhóm theo dõi.'],
  report: ['Báo cáo', 'Kết quả và độ phủ dữ liệu theo kỳ.'],
};
const content = byId('content');
const notice = byId('notice');
const dialog = byId('confirm-dialog');
const scanDialog = byId('scan-groups-dialog');
const scanForm = byId('scan-groups-form');
const mailCustomDialog = byId('mail-custom-scan-dialog');
const mailCustomForm = byId('mail-custom-scan-form');
const mailCustomUnit = byId('mail-custom-unit');
const mailCustomValue = byId('mail-custom-value');
const mailCustomWarning = byId('mail-custom-warning');
const mailCustomAckWrap = byId('mail-custom-ack-wrap');
const mailCustomAck = byId('mail-custom-ack');
const mailCustomSubmit = byId('mail-custom-submit');
const v3Dialog = byId('dimo-v3-export-dialog');
const v3Form = byId('dimo-v3-export-form');
const v3HotelsBox = byId('dimo-v3-hotels');
const v3ResultBox = byId('dimo-v3-result');
const v3CheckBtn = byId('dimo-v3-check');
const v3DownloadBtn = byId('dimo-v3-download');
const v3DownloadReplacementsBtn = byId('dimo-v3-download-replacements');
let v3LastExport = null;
const pushDialog = byId('dimo-contract-push-dialog');
const pushForm = byId('dimo-contract-push-form');
const pushBody = byId('dimo-contract-push-body');
const pushResult = byId('dimo-contract-push-result');
const pushPreviewBtn = byId('dimo-contract-push-preview');
const pushConfirmBtn = byId('dimo-contract-push-confirm');
// The preview the operator saw: the confirm button sends exactly this file (same sheets, same verification, same sha256).
let pushPreview = null;
const nav = [...byId('navigation').querySelectorAll('button')];
const launch = new URLSearchParams(location.hash.slice(1));
const fragment = launch.get('session');
const launchPreflight = launch.get('preflight') === '1';
if (fragment && /^[0-9a-f]{64}$/.test(fragment)) {
  sessionStorage.setItem('dimo-session', fragment);
  const view = launch.get('view');
  history.replaceState(null, '', '#' + (Object.hasOwn(views, view) ? view : 'operations'));
} else if (launchPreflight) {
  const view = launch.get('view');
  history.replaceState(null, '', '#' + (Object.hasOwn(views, view) ? view : 'operations'));
}
const session = sessionStorage.getItem('dimo-session');
const startPage = () => Object.hasOwn(views, location.hash.slice(1)) ? location.hash.slice(1) : 'operations';
const state = { view: startPage(), overview: null, filters: {}, selected: new Map(), data: null, version: 0 };
const dateFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' });
const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const day = value => value ? value.split('-').reverse().join('/') : '—';
const at = value => value && Number.isFinite(Date.parse(value)) ? dateFmt.format(new Date(value)) : '—';
const normalized = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ','d');
// A 1–1 chat with a person shows as "Liên hệ · name" wherever a source conversation is named.
const sourceName = id => {
  const group = state.overview?.groups.find(item => item.id === id);
  return group ? (group.kind === 'contact' ? 'Liên hệ · ' : '') + group.name : '—';
};
const statusLabels = {
  active: ['Còn hiệu lực','success'], expired: ['Hết hạn','warning'], paused: ['Tạm dừng','warning'],
  running: ['Đang chạy','success'], retrying: ['Đang thử kết nối','warning'], connecting: ['Đang kết nối','info'],
  stopped: ['Đã dừng','warning'], unknown: ['Chưa rõ','warning'], verified: ['Đã xác minh','success'],
  unverified: ['Chưa xác minh','info'], needs_review: ['Cần xác minh','warning'], cancelled: ['Đã hủy','error'],
  stop_sell: ['Đóng bán','error'], sold_out: ['Hết phòng','warning'],
  never_started: ['Chưa chạy','info'], waiting_groups: ['Chờ nhóm','info'], heartbeat_stale: ['Cần kiểm tra','warning'],
  manual_only: ['Quét khi bấm nút','info'],
  action_required: ['Cần thao tác','warning'], crashed: ['Đã gặp lỗi','error'],
  done: ['Đã xong','success'], failed: ['Chưa hoàn tất','warning'], queued: ['Đã xếp hàng','info'],
};
const badge = (value, label) => {
  const [text, tone] = statusLabels[value] ?? ['Chưa rõ','info'];
  return '<span class="badge ' + tone + '">' + escape(label ?? text) + '</span>';
};
const button = (label, action, tone = 'outline', extra = '') =>
  '<button type="button" class="button ' + tone + '" data-action="' + action + '" ' + extra + '>' + escape(label) + '</button>';
const panel = (title, content, style = '', tour = '') =>
  '<section class="panel ' + style + '"' + (tour ? ' data-tour="' + tour + '"' : '') + '><div class="panel-head"><h2>' +
  escape(title) + '</h2></div>' + content + '</section>';
const empty = message => '<p class="empty">' + escape(message) + '</p>';
function table(headers, rows, css = '') {
  let index = 0;
  const labeled = css === 'offer-table' ? rows.replace(/<td>/g, () =>
    '<td><span class="cell-label" aria-hidden="true">' + escape(headers[index++ % headers.length]) + '</span>') : rows;
  return '<div class="table-scroll" tabindex="0" aria-label="Bảng dữ liệu có thể cuộn">' +
    '<table class="' + css + '"><thead><tr>' + headers.map(header => '<th scope="col">' + escape(header) + '</th>').join('') +
    '</tr></thead><tbody>' + labeled + '</tbody></table></div>';
}
const cells = (...items) => '<tr>' + items.map(item => '<td>' + item + '</td>').join('') + '</tr>';
const money = (price, currency) => {
  if (!Number.isFinite(price) || !currency) return '—';
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency }).format(price);
};
const amount = item => item.conditions?.discount_percent != null ? 'Giảm ' + item.conditions.discount_percent + '%'
  : item.rates?.length === 1 ? money(item.rates[0].price, item.rates[0].currency)
    : item.rates?.length ? item.rates.length + ' mức giá' : 'Chưa có giá';
const keyTerms = /(\d+(?:[.,]\d+)?\s*%|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:trên|từ|tối thiểu)\s+\d+\s+khách|\b\d+[\d.,]*\s*(?:VND|VNĐ|đồng|₫)|lưu trú và tiệc)/giu;
const emphasize = text => String(text ?? '—').split(keyTerms).map((part, index) =>
  index % 2 ? '<mark>' + escape(part) + '</mark>' : escape(part)).join('');

function dateRange(from, through) {
  if (from && through && from !== through) return day(from) + ' – ' + day(through);
  return from && !through ? 'Từ ' + day(from) : through && !from ? 'Đến ' + day(through) : day(from);
}

function scanScope(scan) {
  return '<div class="scan-scope"><strong>' + escape(dateRange(scan.from, scan.through)) + '</strong>' +
    '<span><b>' + scan.group_count + '</b> nhóm đã quét</span><span><b>' + scan.messages_in_scope +
    '</b> tin trong kỳ</span><span><b>' + scan.visually_checked_images + '</b> ảnh đã xem</span></div>';
}

function scannedGroups(scan) {
  if (!scan) return empty('Chưa có báo cáo lượt quét tuần.');
  const statuses = { scanned: ['active','Đã quét'], partial: ['unknown','Quét một phần'], unavailable: ['cancelled','Chưa đọc được'] };
  const rows = scan.group_results?.map(group => {
    const [tone, label] = statuses[group.status];
    return cells('<strong>' + escape(group.name) + '</strong>', badge(tone, label),
      '<span class="numbers">' + (group.status === 'unavailable' ? '—' : group.messages) + '</span>');
  }).join('');
  return scanScope(scan) + (rows ? '<details class="fold"><summary>Kết quả từng nhóm (' + scan.group_results.length + ')</summary>' +
    table(['Tên nhóm','Kết quả','Tin trong kỳ'], rows, 'offer-table') + '</details>'
    : empty('Báo cáo lượt quét này chưa lưu danh sách tên nhóm.'));
}

const dayTypeLabels = { weekday: 'Đầu tuần', weekend: 'Cuối tuần', holiday: 'Ngày lễ', all: 'Tất cả các ngày' };
const promoTypeLabels = {
  PERCENT_OFF: 'Giảm theo %',
  SPECIAL_RATE: 'Giá phòng ưu đãi',
  EARLY_BIRD: 'Đặt sớm',
  LAST_MINUTE: 'Phút chót',
  LONG_STAY: 'Ở dài ngày',
  FREE_NIGHT: 'Tặng đêm',
  PACKAGE: 'Combo / gói',
  OTHER: 'Khác',
};
const rateDayLabel = conditions => {
  const type = dayTypeLabels[conditions?.day_type] ?? null;
  const days = conditions?.days ? String(conditions.days).trim() : null;
  return type && days ? type + ' (' + days + ')' : (type ?? days ?? '');
};

function sourceDetail({ versions, sources }) {
  const snapshot = versions[0]?.snapshot;
  const rules = snapshot?.conditions ?? {};
  const rate = snapshot?.rates?.length === 1 ? snapshot.rates[0] : null;
  const dates = [
    ['Thời gian áp dụng', rules.offer_valid_from, rules.offer_valid_through],
    ['Thời gian đặt', snapshot?.booking_start, snapshot?.booking_end],
    ['Thời gian lưu trú', rate?.stay_start ?? snapshot?.stay_start, rate?.stay_end ?? snapshot?.stay_end],
  ].filter(([, from, through]) => from || through);
  const fact = (label, value, style = '') => '<div class="offer-fact ' + style + '"><dt>' + label + '</dt><dd>' + value + '</dd></div>';
  const conditions = [['Điều kiện', rules.other], ['Thuế phí', rules.taxes_fees ?? rate?.conditions?.taxes_fees],
    ['Quyền lợi', rules.inclusions ?? rate?.conditions?.inclusions], ['Hủy phòng', rules.cancellation ?? rate?.conditions?.cancellation]]
    .filter(([, value]) => value);
  const rateRows = snapshot?.rates?.length > 1 ? snapshot.rates.map(item => {
    const note = [rateDayLabel(item.conditions), item.conditions?.guest_count ? item.conditions.guest_count + ' khách' : '',
      item.conditions?.other].filter(Boolean).join(' · ');
    const stay = item.stay_start || item.stay_end ? dateRange(item.stay_start, item.stay_end) : '—';
    const price = money(item.price, item.currency) + (item.unit ? ' / ' + item.unit : '');
    return cells('<strong>' + escape(item.room || 'Chưa nêu hạng') + '</strong>', escape(note || '—'),
      escape(stay), '<strong class="amount">' + escape(price) + '</strong>');
  }).join('') : '';
  const overview = snapshot ? '<h3 class="offer-property">' + escape(snapshot.property) + '</h3><p>' + escape(snapshot.title) + '</p>' +
    '<dl class="offer-facts">' + fact('Mức ưu đãi', escape(amount(snapshot)), 'offer-fact-price') +
    (snapshot.promo_type ? fact('Loại ưu đãi', escape(promoTypeLabels[snapshot.promo_type] ?? snapshot.promo_type)) : '') +
    (dates.map(([label, from, through]) => fact(label, escape(dateRange(from, through)))).join('') || fact('Thời hạn', 'Chưa nêu')) +
    (rules.min_nights ? fact('Ở tối thiểu', escape(rules.min_nights) + ' đêm') : '') +
    (rules.minimum_guests ? fact('Quy mô đoàn', 'Từ ' + escape(rules.minimum_guests) + ' khách') : '') +
    (rate?.room ? fact('Hạng phòng', escape(rate.room)) : '') +
    (rateDayLabel(rate?.conditions) ? fact('Ngày áp dụng', escape(rateDayLabel(rate.conditions))) : '') + '</dl>' +
    (rateRows ? table(['Hạng phòng', 'Áp dụng', 'Lưu trú', 'Giá'], rateRows, 'offer-table') : '') +
    (conditions.length ? '<dl class="offer-conditions">' + conditions.map(([label, value]) => fact(label, emphasize(value))).join('') + '</dl>' : '') : '';
  const excerpts = sources.map(source => '<div class="entry"><div class="entry-top"><strong>' +
    escape(sourceName(source.group_id)) + '</strong><time>' + escape(at(source.sent_at)) +
    '</time></div><p class="quote">' + emphasize(source.excerpt) + '</p></div>').join('');
  return '<div class="panel-body offer-detail">' + overview +
    '<details class="source-section"><summary>Trích đoạn tin Zalo (' + sources.length + ')</summary>' +
    (excerpts || empty('Chưa có tin nguồn.')) + '</details>' +
    (versions.length ? '<details class="source-section"><summary>Lịch sử gói giá (' + versions.length + ')</summary><ul>' +
      versions.map(item => '<li>V' + item.version + ' · ' + escape(at(item.recorded_at)) + ' · ' +
        escape(amount(item.snapshot)) + '</li>').join('') + '</ul></details>' : '') + '</div>';
}
const pager = next => next ? '<div class="table-footer">' + button('Trang tiếp', 'next', 'outline', 'data-next="' + next + '"') +
  (state.filters.after ? button('Về trang đầu', 'first') : '') + '</div>'
  : state.filters.after ? '<div class="table-footer">' + button('Về trang đầu','first') + '</div>' : '';

function announce(text, tone = '') {
  notice.hidden = !text;
  notice.textContent = text;
  notice.className = 'notice ' + tone;
}

async function request(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'x-dimo-session': session ?? '', ...options.headers } });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: 'DASHBOARD_ERROR' }));
    const err = new Error(payload.error ?? 'DASHBOARD_ERROR');
    err.status = response.status;
    if (payload.message) err.dimoMessage = payload.message;
    if (payload.detail) err.detail = payload.detail;
    throw err;
  }
  return response;
}

function query(view, filters = {}) {
  return '/api/data?' + new URLSearchParams({ view, ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value)) });
}
const read = async (view, filters) => (await request(query(view, filters))).json();
const notices = {
  HOTEL_HOLD_NOT_FOUND: 'Danh sách khách sạn gần giống tên đã thay đổi. Bấm Xem trước để kiểm tra lại.',
  HOTEL_NEEDS_DIMO_MERGE: 'Khách sạn này đã có hai hồ sơ trên DIMO. Hãy báo DIMO mã đúng để gộp.',
  GEMINI_LOCKED_ON_MACOS: 'Gemini (lệnh agy) tạm khóa trên macOS. Hãy chọn Codex.',
  VISION_NOTHING_WAITING: 'Không còn tin nào chờ đọc ảnh gốc.',
  CODEX_QUOTA_EXHAUSTED: 'Codex đã hết quota 5 giờ hoặc 1 tuần. Tin chờ được giữ nguyên; bấm Tiếp tục khi quota mở lại.',
  ANALYSIS_NOTHING_PENDING: 'Không còn tin nào chờ phân tích.',
  ANALYSIS_IN_PROGRESS: 'Lượt quét Zalo đang phân tích tin. Chờ lượt đó xong rồi thử lại.',
  ANALYSIS_FAILED: 'Lượt phân tích chưa hoàn tất. Tin chờ được giữ nguyên; bấm Tiếp tục phân tích để chạy lại.',
  VISION_PASS_FAILED: 'Lượt Codex chưa hoàn tất. Các tin chờ được giữ nguyên; bấm Tiếp tục bằng Codex để chạy lại.',
  PARTNER_AI_APPROVAL_REQUIRED: 'Chưa có quyền phân tích dữ liệu đối tác bằng AI.',
  FORBIDDEN: 'Phiên xem đã hết hạn. Mở lại Dimo Travel từ biểu tượng trên máy.',
  NOT_FOUND: 'Máy chủ dashboard đang chạy bản cũ hơn giao diện. Hãy mở lại Dimo Travel từ biểu tượng trên máy.',
  INVALID_ARGUMENTS: 'Kiểm tra lại bộ lọc và ngày nhập.',
  INVALID_DATE_RANGE: 'Ngày kết thúc phải từ ngày bắt đầu trở đi. Kỳ tối đa là một năm.',
  FROM_DATE_REQUIRED: 'Chọn ngày bắt đầu trước khi chọn ngày kết thúc.',
  PROMOTION_VERSION_CONFLICT: 'Ưu đãi vừa thay đổi. Làm mới rồi thử lại.',
  PROMOTION_NOT_EXPIRED: 'Ưu đãi hiện vẫn còn hiệu lực.',
  INVALID_SHEET_LINK: 'Liên kết Google Sheets chưa đúng dạng.',
  LIVE_MODE_REQUIRED: 'Thao tác này chỉ dùng được với dữ liệu thật.',
  SCAN_COLLECTOR_REQUIRED: 'Bộ quét nền Zalo chưa sẵn sàng. Kiểm tra tác vụ chạy nền hoặc phiên Zalo.',
  INSTALLER_UNSUPPORTED: 'Hệ điều hành này chưa hỗ trợ cài tự động. Hãy cài thủ công theo hướng dẫn trong README.',
  SYSTEM_REQUIREMENTS_MISSING: 'Máy còn thiếu thành phần cần thiết. Xem bước Môi trường máy.',
  COLLECTOR_SERVICE_UNAVAILABLE: 'Đã đăng nhập Zalo nhưng chưa bật lại được quét nền. Hãy chạy lệnh bật quét nền trong thư mục deploy của DIMO rồi bấm Thử lại.',
  SCAN_IN_PROGRESS: 'Đang có một lượt quét. Hãy chờ lượt đó xong.',
  SCAN_CATALOG_EXPIRED: 'Danh sách nhóm đã cũ. Bấm Quét nhóm để lấy lại.',
  SCAN_GROUP_NOT_IN_CATALOG: 'Danh sách nhóm đã thay đổi. Bấm Quét nhóm rồi chọn lại.',
  SCAN_NO_FAILED_GROUPS: 'Không còn nhóm lỗi đang theo dõi để quét lại.',
  CODEX_CLI_UNAVAILABLE: 'Không tìm thấy hoặc không khởi chạy được Codex hoặc Gemini trên máy này.',
  CODEX_MODEL_SCAN_FAILED: 'Không quét được danh sách model từ Codex hoặc Gemini. Kiểm tra đăng nhập rồi thử lại.',
  GEMINI_CLI_UNAVAILABLE: 'Không tìm thấy công cụ Gemini trên máy này.',
  GEMINI_MODEL_SCAN_FAILED: 'Không quét được danh sách model từ Gemini. Kiểm tra đăng nhập rồi thử lại.',
  CODEX_MODEL_NOT_IN_CATALOG: 'Model này chưa có trong danh sách đã quét. Hãy bấm Quét model trước.',
  LOGIN_REQUIRED: 'Phiên Zalo đã hết hạn, cần đăng nhập lại.',
  ACCOUNT_RESTRICTED: 'Tài khoản Zalo đang bị giới hạn truy cập.',
  ACCOUNT_MISMATCH: 'Tài khoản Zalo đang mở không khớp với tài khoản đã cấu hình.',
  READ_APPROVAL_REQUIRED: 'Nhóm này chưa được cấp quyền mở để đọc tin.',
  WEB_SELECTORS_REQUIRED: 'Thiếu cấu hình nhận diện giao diện Zalo Web.',
  WEB_LAYOUT_CHANGED: 'Giao diện Zalo Web vừa thay đổi nên chưa đọc được tin.',
  WEB_ORIGIN_UNEXPECTED: 'Trình duyệt đang ở trang khác, không phải Zalo Web.',
  WEB_APP_NOT_READY: 'Zalo Web chưa tải xong, hệ thống sẽ thử lại.',
  BROWSER_CLOSED: 'Cửa sổ trình duyệt nền đã bị đóng.',
  BROWSER_UNAVAILABLE: 'Không mở được trình duyệt Chrome của hệ thống.',
  BROWSER_PROFILE_IN_USE: 'Một cửa sổ Chrome DIMO cũ vẫn đang giữ hồ sơ. Thoát hẳn Chrome đó (Cmd+Q) rồi bấm lại shortcut Dimo Travel.',
  BROWSER_LAUNCH_TIMEOUT: 'Chrome DIMO khởi động quá lâu. Đợi máy rảnh hơn rồi thử lại.',
  GROUP_UNAVAILABLE: 'Zalo Web chưa tìm hoặc chưa mở được nhóm này.',
  GROUP_ID_MISMATCH: 'Khung chat đang mở không khớp đúng nhóm đã chọn.',
  GROUP_HISTORY_NOT_VISIBLE: 'Đã mở đúng nhóm nhưng Zalo Web chưa hiển thị tin nhắn.',
  GROUP_WEB_HISTORY_LIMIT: 'Zalo Web chỉ hiển thị tin nhắn khoảng 14 ngày gần đây; cần mở Zalo PC để xem tin cũ hơn.',
  OFFLINE: 'Máy tính hoặc Zalo Web đang mất kết nối mạng.',
  MESSAGE_ID_UNAVAILABLE: 'Không đọc được mã định danh tin nhắn trên Zalo Web.',
  COLLECTOR_ERROR: 'Hệ thống gặp sự cố tạm thời khi đọc nhóm này.',
  SCAN_CATALOG_INCOMPLETE: 'Chưa cuộn hết danh sách nhóm trên Zalo Web.',
  SCAN_INTERRUPTED: 'Lượt quét bị dừng giữa chừng.',
  SCAN_NO_PREVIOUS_MARK: 'Nhóm chưa có mốc lần quét trước. Hãy chạy Quét tin nhóm đã lưu trước.',
  CHECKPOINT_OUTSIDE_VIEWPORT: 'Mốc tin lần trước đã trôi khỏi khung hiển thị hiện tại.',
  EMPTY_VIEWPORT_WITH_CHECKPOINT: 'Khung chat tạm thời không hiển thị tin nhắn dù trước đó đã có mốc.',
  COLLECTOR_STOPPED: 'Hệ thống quét nền đã được dừng.',
  COLLECTOR_INTERRUPTED: 'Hệ thống quét nền bị gián đoạn.',
  COLLECTOR_CRASH: 'Hệ thống quét nền dừng đột ngột.',
  HEARTBEAT_INTERRUPTED: 'Tín hiệu hoạt động của hệ thống quét bị gián đoạn.',
  ACTION_REQUIRED: 'Hệ thống tạm dừng vì cần bạn kiểm tra hoặc đăng nhập lại.',
  GROUP_PAUSED: 'Nhóm đang tạm dừng theo dõi.',
  GROUP_REMOVED: 'Nhóm đã được gỡ khỏi danh sách theo dõi.',
  WORK_BROWSER_BUSY: 'Chrome Gmail DIMO đang mở hoặc đang bận quét nền. Nếu đang đăng nhập Gmail DIMO, hãy đóng cửa sổ đó rồi thử lại.',
  WORK_BROWSER_SCAN_BUSY: 'Đang có lượt quét Gmail chạy nền. Chờ lượt này xong rồi mở Gmail DIMO.',
  WORK_CHROME_UNAVAILABLE: 'Không khởi chạy được Chrome cho Gmail DIMO. Hãy kiểm tra Google Chrome trên máy rồi thử lại.',
  MAIL_ACCOUNT_REQUIRED: 'Chưa cấu hình hộp thư Gmail công việc trong DIMO.',
  MAIL_LOGIN_REQUIRED: 'Phiên Gmail DIMO đã hết hạn hoặc chưa đăng nhập. Hãy bấm Mở Gmail DIMO để đăng nhập lại.',
  MAIL_ACCOUNT_MISMATCH: 'Chrome Gmail DIMO đang đăng nhập sai tài khoản. Hãy bấm Mở Gmail DIMO để đổi đúng hộp thư.',
  MAIL_SCAN_NO_PREVIOUS_MARK: 'Chưa có mốc lần quét Gmail trước. Hãy chạy Quét trong ngày hoặc Quét tùy chỉnh trước.',
  MAIL_SCAN_RANGE_LIMIT: 'Phạm vi quét Gmail tùy chỉnh tối đa là 30 ngày (720 giờ).',
  MAIL_SCAN_FAILED: 'Lượt quét Gmail chạy nền chưa hoàn tất. Hãy thử lại sau ít phút.',
  MAIL_SOURCE_NOT_AVAILABLE: 'Email này chưa lưu liên kết Gmail gốc.',
  MAIL_FILE_NOT_FOUND: 'Không tìm thấy tệp gốc trong kho DIMO.',
  MAIL_FILE_INTEGRITY_ERROR: 'Tệp gốc trong kho không khớp kiểm tra toàn vẹn.',
  FILE_NOT_FOUND: 'Không tìm thấy tệp gốc trong kho DIMO.',
  FILE_INTEGRITY_ERROR: 'Tệp gốc trong kho không khớp kiểm tra toàn vẹn.',
  FILE_TICKET_EXPIRED: 'Liên kết xem tệp tạm đã hết hạn. Hãy bấm Mở tệp gốc lại.',
  MAIL_FILE_TYPE_MISMATCH: 'Tệp đính kèm không đúng định dạng đã khai báo.',
  MAIL_FILE_SIZE_MISMATCH: 'Kích thước tệp đính kèm không khớp.',
  ATTACHMENT_CARD_NOT_FOUND: 'Không tìm thấy tệp đính kèm trong thư.',
  ATTACHMENT_DOWNLOAD_BUTTON_NOT_FOUND: 'Không tìm thấy nút tải tệp trong thư.',
  READ_FAILED: 'Không đọc được nội dung thư.',
  DOWNLOAD_FAILED: 'Không tải được tệp đính kèm.',
  IMPORT_FAILED: 'Không nhập được tệp vào kho DIMO.',
  ACCESS_DENIED: 'Chưa có quyền xem bảng Google Sheets này.',
  NOT_A_GOOGLE_SHEET: 'Liên kết không phải bảng Google Sheets.',
  SHEET_CHECK_FAILED: 'Chưa kiểm tra được bảng Google Sheets.',
  MAIL_NEVER_SCANNED: 'Hộp thư Gmail chưa có lượt quét nào.',
  MAIL_NOT_SCANNED_TO_END: 'Gmail chưa được quét tới cuối kỳ; email sau mốc quét gần nhất chưa được nhập.',
  MAIL_READ_FAILED: 'Lượt quét Gmail gần nhất có thư chưa đọc được.',
  MAIL_DOWNLOAD_FAILED: 'Lượt quét Gmail gần nhất có tệp đính kèm chưa tải được.',
  MAIL_SCAN_INTERRUPTED: 'Lượt quét Gmail gần nhất bị dừng giữa chừng.',
  LISTING_TRUNCATED: 'Danh sách thư dài hơn giới hạn số trang nên chưa liệt kê hết. Hãy quét khoảng ngắn hơn.',
  MAIL_DATE_UNREADABLE: 'Không đọc được ngày gửi của thư nên chưa lưu được.',
  PROPERTY_NOT_FOUND: 'Không tìm thấy hồ sơ khách sạn này. Hãy làm mới rồi thử lại.',
  PROPERTY_KEY_CONFLICT: 'Đã có một hồ sơ khách sạn trùng tên và tỉnh thành này. Hãy dùng tính năng Gộp hồ sơ trùng.',
  PROPERTY_NAME_REQUIRED: 'Tên khách sạn không được để trống.',
  PROPERTIES_NOT_AVAILABLE: 'Kho dữ liệu chưa nâng cấp bảng khách sạn. Hãy mở lại qua lệnh mới nhất.',
  DIMO_KEY_FORMAT_INVALID: 'Khóa API chưa đúng dạng zlk_<16 ký tự hex>.<bí mật>.',
  DIMO_KEY_REQUIRED: 'Hãy dán khóa API DIMO trước khi kiểm tra.',
  DIMO_URL_INVALID: 'Địa chỉ máy chủ DIMO chưa hợp lệ.',
  DIMO_URL_HTTPS_REQUIRED: 'Địa chỉ DIMO phải dùng HTTPS.',
  DIMO_NOT_CONNECTED: 'Chưa kết nối khóa API DIMO trên máy này.',
  INVALID_PRICE_STATUS: 'DIMO không nhận trạng thái giá đã chọn.',
  GROUP_READ_APPROVAL_REQUIRED: 'Nhóm này chưa được duyệt đọc nên chưa bật tự đăng được.',
  OFFER_POST_NOT_FOUND: 'Không tìm thấy bài ưu đãi này. Hãy làm mới rồi thử lại.',
  OFFER_POST_NOT_STOPPABLE: 'Bài này không còn ở trạng thái dừng được.',
  OFFER_POST_NOT_PUBLISHABLE: 'Bài này không ở trạng thái đăng thủ công được.',
  OFFER_POST_ALREADY_RETRACTED: 'Bài này đã được thu hồi.',
  ATTACHMENT_NOT_AVAILABLE: 'Không đọc được ảnh hoặc tệp này trong kho cục bộ.',
  DATABASE_MIGRATION_REQUIRED: 'Kho dữ liệu chưa nâng cấp. Hãy mở lại qua lệnh mới nhất.',
  DIMO_PUSH_IN_PROGRESS: 'Đang có một lượt đẩy lên DIMO. Hãy chờ lượt đó hoàn tất.',
  DIMO_NETWORK_ERROR: 'Không kết nối được tới máy chủ DIMO. Kiểm tra mạng rồi thử lại.',
  DIMO_TIMEOUT: 'Kết nối tới DIMO quá thời gian chờ (20 giây).',
  SECRET_STORAGE_FAILED: 'Không lưu được khóa API vào kho bảo mật của hệ điều hành.',
  SECRET_STORAGE_READ_FAILED: 'Không đọc được khóa API từ kho bảo mật của hệ điều hành.',
  SECRET_STORAGE_UNSUPPORTED: 'Hệ điều hành này chưa hỗ trợ lưu khóa bảo mật tự động.',
  CONTRACT_FILE_NOT_AVAILABLE: 'Không tìm thấy tệp gốc trong kho để gắn hợp đồng.',
  CONTRACTS_NOT_AVAILABLE: 'Kho dữ liệu chưa nâng cấp bảng hợp đồng.',
  MAPS_URL_NOT_PLACE: 'Link này không trỏ thẳng tới một địa điểm. Trên Google Maps, mở đúng khách sạn rồi chép link trên thanh địa chỉ (dạng https://www.google.com/maps/place/...).',
  MAPS_SHORT_LINK_UNRESOLVED: 'Không mở được link rút gọn này. Hãy mở link trên Google Maps rồi chép link đầy đủ trên thanh địa chỉ (dạng https://www.google.com/maps/place/...).',
  CONTRACT_V3_PREVIEW_REQUIRED: 'Hãy bấm Xem thử trên DIMO trước; lần xem thử quá 1 giờ thì cần xem thử lại.',
  CONTRACT_V3_FILE_CHANGED: 'Dữ liệu hoặc lựa chọn đã đổi sau lần xem thử. Hãy xem thử lại trước khi xác nhận.',
  CONTRACT_V3_PREVIEW_NOT_IMPORTABLE: 'Lần xem thử không cho kết quả nhập được nên chưa thể xác nhận.',
  CONTRACT_V3_TOO_LARGE: 'Tệp CSV v3 vượt 2 MB. Hãy chọn ít bảng giá hơn cho mỗi lần đẩy.',
  RATE_SHEET_NOT_FOUND: 'Không tìm thấy bảng giá này. Hãy làm mới rồi thử lại.',
};
const humanNotice = (code, fallback = 'Có sự cố tạm thời. Hãy làm mới trang rồi thử lại; nếu vẫn lỗi, báo người quản lý.') =>
  notices[String(code ?? '').toUpperCase()] ?? fallback;
// A sentence DIMO already wrote for people wins; a known code gets its notice; otherwise the HTTP status says what to do.
const displayError = error => {
  if (error?.dimoMessage && !looksLikeCode(error.dimoMessage)) return error.dimoMessage;
  const known = notices[String(error?.message ?? '').toUpperCase()];
  if (known) return known;
  return Number(error?.status) >= 400 ? httpErrorText(error.status)
    : 'Không tải được dữ liệu hoặc không thể áp dụng thao tác. Hãy làm mới rồi thử lại.';
};

const dimoState = {
  status: null,
  priceLabels: null,
  lastPush: null,
  pushing: false,
  progress: null,
  error: null,
  connectError: null,
  pending: null,
  pendingTab: 'hotel',
  selectedPending: new Set(),
  hotelSearch: new Map(),
};

function updatePendingBadge(count) {
  const el = byId('dimo-pending-badge');
  if (!el) return;
  const n = Number(count) || 0;
  el.textContent = String(n);
  el.hidden = n <= 0;
}

function renderDimoSyncBox() {
  const box = byId('dimo-sync-body');
  if (!box) return;
  box.innerHTML = dimoSyncPanelBody(dimoState.status, dimoState.lastPush, {
    pushing: dimoState.pushing,
    progress: dimoState.progress,
    error: dimoState.error,
    promoTypeLabels,
  });
}

function renderPreflightDimo() {
  const box = byId('preflight-dimo');
  if (!box) return;
  box.innerHTML = dimoConnectMarkup(dimoState.status, { error: dimoState.connectError });
}

async function loadDimoStatus() {
  try {
    const status = await (await request('/api/dimo/status')).json();
    dimoState.status = status;
    dimoState.pushing = Boolean(status.pushing);
    dimoState.progress = status.progress ?? null;
    updatePendingBadge(status.pendingCount ?? 0);
    renderDimoSyncBox();
    renderPreflightDimo();
  } catch {}
}

async function submitDimoConnect(form, { inPreflight = false } = {}) {
  const raw = Object.fromEntries(new FormData(form));
  const submitter = form.querySelector('button[type="submit"]');
  if (submitter) submitter.disabled = true;
  dimoState.connectError = null;
  dimoState.error = null;
  try {
    const status = await (await request('/api/dimo/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: raw.baseUrl, apiKey: raw.apiKey || null, confirmed: true }),
    })).json();
    dimoState.status = status;
    updatePendingBadge(status.pendingCount ?? 0);
    renderDimoSyncBox();
    renderPreflightDimo();
    if (!inPreflight) announce('Đã kết nối khóa DIMO "' + (status.name || status.keyId) + '".', 'success');
  } catch (error) {
    const msg = displayError(error);
    if (inPreflight) {
      dimoState.connectError = msg;
      renderPreflightDimo();
    } else {
      dimoState.error = msg;
      renderDimoSyncBox();
      announce(msg, 'error');
    }
  } finally {
    if (submitter?.isConnected) submitter.disabled = false;
  }
}

async function runDimoPush(dryRun) {
  if (dimoState.pushing) return;
  dimoState.pushing = true;
  dimoState.error = null;
  dimoState.progress = { stage: 'push', done: 0, total: 1 };
  renderDimoSyncBox();
  try {
    const result = await (await request('/api/dimo/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: Boolean(dryRun), confirmed: true }),
    })).json();
    dimoState.lastPush = result;
    updatePendingBadge(result.pending?.length ?? 0);
    await loadDimoStatus();
    announce(dryRun ? 'Đã xem trước kết quả đẩy lên DIMO (chưa ghi dữ liệu).' : 'Đã hoàn tất lượt đẩy dữ liệu lên DIMO.', 'success');
  } catch (error) {
    dimoState.error = displayError(error);
    announce(dimoState.error, 'error');
  } finally {
    dimoState.pushing = false;
    dimoState.progress = null;
    renderDimoSyncBox();
  }
}

// DIMO's refusal of a decision: DIMO's own words when it gave any, else what the HTTP status means. The code and status
// are kept in the tool's log (logs/dimo-decisions.log), not on screen.
function decisionError(reply, status) {
  const code = reply?.error ?? reply?.error_code ?? 'DASHBOARD_ERROR';
  const err = new Error(code);
  err.status = status;
  if (reply?.detail) err.detail = reply.detail;
  if (reply?.message && !looksLikeCode(reply.message)) err.dimoMessage = reply.message;
  else if (!notices[String(code).toUpperCase()]) {
    err.dimoMessage = 'DIMO chưa nhận quyết định này nên chưa có gì thay đổi. ' + (Number(status) >= 500
      ? 'Máy chủ DIMO báo lỗi khi xử lý; chi tiết đã ghi vào nhật ký của tool để báo DIMO.'
      : httpErrorText(status));
  }
  return err;
}

async function decideOnePending(pendingId, action, rowversion, dimoHotelId = null) {
  const response = await fetch('/api/dimo/decide', {
    method: 'POST',
    headers: { 'x-dimo-session': session ?? '', 'content-type': 'application/json' },
    body: JSON.stringify({
      pendingId,
      action,
      seenRowversion: rowversion !== undefined && rowversion !== '' ? Number(rowversion) : null,
      dimoHotelId: dimoHotelId || null,
      confirmed: true,
    }),
  });
  const reply = await response.json().catch(() => ({ error: 'DASHBOARD_ERROR' }));
  if (response.status === 409 && reply.stale) {
    if (reply.pending && dimoState.pending?.items) {
      const idx = dimoState.pending.items.findIndex(item => item.pending_id === pendingId);
      if (idx >= 0) {
        // The stored file the old copy pointed to still applies while DIMO's new copy names the same file.
        const old = dimoState.pending.items[idx];
        const hash = item => item?.incoming?.sha256 ?? item?.incoming?.file?.sha256 ?? null;
        const sameFile = old.local_file && hash(old) && hash(old) === hash(reply.pending);
        dimoState.pending.items[idx] = { ...reply.pending, ...(sameFile ? { local_file: old.local_file } : {}), _stale: true };
      }
    }
    announce(reply.message || 'Dữ liệu DIMO vừa thay đổi. Xem lại bản so sánh mới rồi bấm lại.', 'warning');
    if (state.view === 'dimo-pending') renderPendingView();
    return;
  }
  if (!response.ok) throw decisionError(reply, response.status);
  dimoState.selectedPending.delete(pendingId);
  const nextItems = Array.isArray(reply.pending) ? reply.pending : (dimoState.pending?.items ?? []).filter(i => i.pending_id !== pendingId);
  dimoState.pending = { ...(dimoState.pending ?? {}), items: nextItems, offline: false };
  updatePendingBadge(nextItems.length);
  const messages = (reply.results ?? []).map(item => item.message).filter(Boolean);
  announce(messages.join(' · ') || 'Đã áp dụng quyết định trên DIMO.', 'success');
  if (state.view === 'dimo-pending') renderPendingView();
}

function renderPendingView() {
  content.innerHTML = dimoPendingPageMarkup(dimoState.pending, {
    tab: dimoState.pendingTab,
    selectedIds: dimoState.selectedPending,
    hotelSearch: dimoState.hotelSearch,
    promoTypeLabels,
  });
}

const scanKinds={catalog:'Quét nhóm',contacts:'Quét người',next:'Quét tin tiếp',history:'Quét tin tất cả',saved:'Quét tin nhóm đã lưu',retry:'Quét lại nhóm lỗi'};
const listScan=kind=>kind==='catalog' || kind==='contacts';
const scanLabels={queued:'Đã xếp hàng',running:'Đang quét',analyzing:'Đang phân tích bằng AI',done:'Đã xong',failed:'Lượt quét bị gián đoạn'};
const scanActive=job=>['queued','running','analyzing'].includes(job?.status);
const analysisLabels={approval_required:'Đã lưu tin cục bộ. Codex đang chờ quyền phân tích dữ liệu đối tác.',
  processed:'Đã phân tích xong hàng đợi.',pending:'Đã phân tích, hàng đợi còn tin.',no_pending:'Không có tin chờ phân tích.',
  image_required:'Đã phân tích phần đọc được từ chữ và OCR. Còn tin cần đọc ảnh gốc, xem mục Tin chờ đọc ảnh gốc.',
  failed:'Đã lưu tin cục bộ. Phân tích chưa hoàn tất; tin chờ được giữ nguyên. Bấm Tiếp tục phân tích ở mục Phân tích AI.',
  quota_exhausted:'Đã lưu tin cục bộ. Phân tích dừng vì Codex hết quota; tin chờ được giữ nguyên. Xem mục Phân tích AI để tiếp tục khi quota mở lại.'};
const analysisCut=job=>job?.status==='done' && ['failed','quota_exhausted'].includes(job.analysis);
let scanTimer;
let openCatalogAfter;
let selectedCatalog;

function scanSummary(job,aiReady) {
  if(!job) return '';
  const remaining=job.errors.length;
  const successful=Math.max(0,job.done-job.partial-remaining);
  const label=analysisCut(job) ? 'Đã quét xong, phân tích bị gián đoạn' :
    job.status==='done' && (remaining || job.partial) ? 'Kết thúc, còn nhóm chưa quét đủ' : scanLabels[job.status];
  const counts=listScan(job.kind) ? (job.status==='done' ? ' · ' + job.groups + (job.kind==='contacts' ? ' liên hệ' : ' nhóm') + ' chưa theo dõi' : '') :
    ' · Đã thử ' + job.done + '/' + job.groups + ' hội thoại · ' + successful + ' hội thoại quét thành công · ' + job.saved + ' bản ghi mới hoặc đổi' +
    (job.partial ? ' · ' + job.partial + ' hội thoại quét một phần' : '') + (job.errors.length ? ' · ' + job.errors.length + ' hội thoại lỗi' : '');
  const analysis=job.analysis==='processed' && (remaining || job.partial) ?
    'Codex đã xử lý tin có sẵn trong hàng đợi. Các nhóm chưa quét đủ cần được kiểm tra riêng.' : job.analysis==='approval_required' && aiReady ?
    'Đã lưu quyền phân tích. Codex sẽ dùng quyền này trong lượt quét tin tiếp theo.' : analysisLabels[job.analysis];
  return '<p class="notice ' + (job.status==='failed' || remaining || job.partial || analysisCut(job) ? 'warning' : 'info') + '"><strong>' + escape(scanKinds[job.kind]) + ' · ' +
    escape(label) + '</strong>' + escape(counts) +
    (analysis ? '<br>' + escape(analysis) : '') +
    (job.error ? '<br>' + escape(humanNotice(job.error)) : '') + '</p>';
}

// Phân tích AI: the pending backlog, the Codex 5-hour and weekly quota windows and "Tiếp tục phân tích".
const analysisActive = job => ['queued','running'].includes(job?.status);
const quotaWindowNames = { '5h': '5 giờ', '1w': '1 tuần' };
const windowName = kind => quotaWindowNames[kind] ?? kind;
const anyScanActive = result => scanActive(result?.job) || mailScanActive(result?.mailScan) ||
  visionActive(result?.vision?.job) || analysisActive(result?.analysis?.job);
let quotaTick;

function untilText(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 'đã đến giờ mở lại';
  const minutes = Math.ceil(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return 'còn ' + ([days ? days + ' ngày' : '', hours ? hours + ' giờ' : '', !days && rest ? rest + ' phút' : ''].filter(Boolean).join(' ') || '1 phút');
}

const liveQuotaBlock = analysis => {
  const block = analysis?.block;
  return block && (!block.resetsAt || Date.parse(block.resetsAt) > Date.now()) ? block : null;
};

const percent = value => Number(value).toLocaleString('vi-VN', { maximumFractionDigits: 2 });

// Estimated from earlier Codex runs: percent of each window one message used, so how many messages the rest covers.
function forecastText(analysis) {
  const forecast = analysis?.forecast;
  if (!forecast) return 'Chưa đủ dữ liệu để ước tính số tin còn xử lý được; hệ thống tự đo sau mỗi lượt phân tích bằng Codex.';
  const rates = 'Mỗi tin tốn khoảng ' + forecast.windows.map(item => percent(item.perMessage) + '% quota ' + windowName(item.kind)).join(' và ') + '.';
  const basis = ' Ước tính từ ' + forecast.samples + ' lượt gần nhất; dùng Codex ở nơi khác cùng tài khoản cũng làm thay đổi số này.';
  // A used-up window: say what one fresh window covers instead of "0 tin".
  if (!forecast.capacity) {
    return rates + ' Khi quota mở lại, ' + forecast.windows.map(item =>
      'một chu kỳ ' + windowName(item.kind) + ' đủ cho khoảng ' + Math.floor(100 / item.perMessage) + ' tin').join(', ') +
      '; đang chờ ' + forecast.pending + ' tin.' + basis;
  }
  return rates + ' Quota còn lại đủ cho khoảng ' + forecast.capacity + ' tin, ' +
    (forecast.enough ? 'đủ cho ' : 'chưa đủ cho ') + forecast.pending + ' tin đang chờ.' + basis;
}

function quotaMarkup(analysis) {
  if (analysis?.engine !== 'codex') return '<p class="subtle">Model phân tích đang chọn là Gemini; quota Codex không áp dụng cho lượt phân tích.</p>';
  const quota = analysis.quota;
  if (!quota?.windows?.length) return '<p class="subtle">Chưa đọc được quota Codex. Bấm Kiểm tra lại quota.</p>';
  const rows = quota.windows.map(item => {
    const left = quotaLeft(item);
    return '<div class="quota-row" data-window="' + escape(item.kind) + '"><span class="quota-name">' + escape(windowName(item.kind)) + '</span>' +
      '<span class="quota-meter' + leftTone(left) + '" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + escape(left) +
      '" aria-label="Quota ' + escape(windowName(item.kind)) + ' còn lại"><i data-pct="' + escape(left) + '"></i></span>' +
      '<span class="quota-value">Còn lại ' + escape(left) + '% · đặt lại ' + escape(at(item.resetsAt)) + '</span></div>';
  }).join('');
  return '<div class="quota" data-tour="codex-quota"><p class="quota-head"><strong>Quota Codex</strong> · cập nhật ' + escape(at(quota.checkedAt)) + '</p>' + rows +
    '<p class="subtle quota-forecast">' + escape(forecastText(analysis)) + '</p></div>';
}

function analysisSummary(analysis) {
  const job = analysis?.job;
  if (analysisActive(job)) {
    return '<p class="notice info"><strong>Đang phân tích ' + escape(job.pendingBefore) + ' tin chờ…</strong>' +
      (job.processed ? ' Đã xử lý ' + escape(job.processed) + ' tin.' : '') + '</p>';
  }
  if (job?.status === 'done') {
    const ok = ['processed', 'no_pending', 'image_required'].includes(job.analysis);
    return '<p class="notice ' + (ok ? 'success' : 'warning') + '"><strong>Lượt tiếp tục phân tích · ' + escape(at(job.finishedAt)) + '</strong><br>' +
      'Đã xử lý ' + escape(job.processed) + ' tin, còn ' + escape(job.remaining) + ' tin chờ. ' + escape(analysisLabels[job.analysis] ?? '') + '</p>';
  }
  if (job?.status === 'interrupted') {
    return '<p class="notice warning">Lượt phân tích trước bị dừng giữa chừng vì dashboard đã đóng. Tin chờ được giữ nguyên; bấm Tiếp tục phân tích để chạy tiếp.</p>';
  }
  if (job?.status === 'failed') return '<p class="notice warning">' + escape(humanNotice(job.error ?? 'ANALYSIS_FAILED')) + '</p>';
  return '';
}

function analysisBody(result) {
  const analysis = result?.analysis;
  if (!analysis) return '';
  const pending = analysis.pending ?? 0;
  const block = liveQuotaBlock(analysis);
  const scanJob = result.job;
  const cut = ['failed', 'quota_exhausted'].includes(scanJob?.analysis) &&
    !(analysis.job?.finishedAt && Date.parse(analysis.job.finishedAt) > Date.parse(scanJob.updatedAt));
  const head = block
    ? '<p class="notice warning" data-quota-blocked="' + escape(block.window ?? 'unknown') + '"><strong>Codex đã hết quota' +
      (block.window ? ' ' + escape(windowName(block.window)) : '') + '. Phân tích đang tạm dừng.</strong><br>' + escape(pending) +
      ' tin chờ được giữ nguyên, không mất dữ liệu. ' + escape(block.resetsAt
        ? 'Quota mở lại lúc ' + at(block.resetsAt) + ' (' + untilText(block.resetsAt) + '); khi đó nút Tiếp tục phân tích tự bật.'
        : 'Chưa rõ giờ mở lại; bấm Kiểm tra lại quota sau.') + '</p>'
    : pending
      ? '<p class="notice ' + (cut ? 'warning' : 'info') + '" data-analysis-pending="' + escape(pending) + '"><strong>' + escape(pending) + ' tin chờ phân tích.</strong>' +
        (cut ? '<br>Lượt phân tích sau lần quét lúc ' + escape(at(scanJob.updatedAt)) + ' bị gián đoạn. Bấm Tiếp tục phân tích để chạy tiếp mà không quét lại Zalo.' : '') + '</p>'
      : '<p class="subtle">Không còn tin chờ phân tích.</p>';
  const disabled = !pending || !!block || analysisActive(analysis.job) || scanActive(scanJob) || !result.aiReady;
  return head + quotaMarkup(analysis) + '<div class="actions">' +
    button('Tiếp tục phân tích', 'analysis-continue', 'secondary', 'id="analysis-continue"' + (disabled ? ' disabled' : '')) +
    (analysis.engine === 'codex' ? button('Kiểm tra lại quota', 'quota-refresh', 'outline', 'id="quota-refresh"') : '') + '</div>' +
    '<div id="analysis-status" class="scan-progress" role="status">' + analysisSummary(analysis) + '</div>';
}

function analysisPanel(result) {
  if (!result?.analysis) return '';
  return panel('Phân tích AI', '<div class="panel-body"><div id="analysis-body">' + analysisBody(result) + '</div>' +
    '<div id="analysis-scene" class="scene-slot"></div></div>', 'major', 'ai-analysis');
}

function fillMeters(root) {
  for (const bar of root?.querySelectorAll('[data-pct]') ?? []) bar.style.width = Math.min(100, Number(bar.dataset.pct) || 0) + '%';
}

function applyAnalysisStatus(result) {
  const target = byId('analysis-body');
  if (!target || !result?.analysis) return;
  target.innerHTML = analysisBody(result);
  fillMeters(target);
  const job = result.analysis.job;
  setScene('analysis-scene', analysisActive(job) ? { kind: 'ai', done: job.processed ?? 0, total: job.pendingBefore, unit: 'tin' } : null);
  renderBuddy(result.analysis);
  clearInterval(quotaTick);
  if (result.analysis.block) {
    // Keep the countdown current and turn the button on once the window has reset.
    quotaTick = setInterval(() => {
      if (state.view !== 'operations' || !byId('analysis-body')) return clearInterval(quotaTick);
      const wasBlocked = byId('analysis-body').querySelector('[data-quota-blocked]');
      applyAnalysisStatus(state.data);
      if (wasBlocked && !liveQuotaBlock(state.data?.analysis)) void refreshQuota(false);
    }, 30000);
  }
}

async function refreshQuota(manual) {
  const control = byId('quota-refresh');
  if (control) control.disabled = true;
  try {
    const analysis = await (await request('/api/codex-quota/refresh', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: !!manual }) })).json();
    applyQuota(analysis);
    if (manual) announce(analysis.checked ? 'Đã đọc lại quota Codex.' : 'Chế độ này không đọc quota Codex.', analysis.checked ? 'success' : '');
  } catch (error) {
    if (manual) announce(displayError(error), 'error');
  } finally {
    const again = byId('quota-refresh');
    if (again) again.disabled = false;
  }
}

// Quota figures shared by the Phân tích AI panel and the bubble in the corner.
function applyQuota(analysis) {
  if (!analysis) return;
  if (state.view === 'operations' && state.data?.analysis) {
    state.data.analysis = { ...state.data.analysis, ...analysis };
    applyAnalysisStatus(state.data);
  } else renderBuddy(analysis);
}

// Quota bubble: a little jar in the bottom-right corner of every page, filled to the Codex quota left (the lower of the
// 5-hour and weekly windows), with a face that changes with the level. It reads the cached figures every minute and
// asks Codex again when the last reading is over a minute old or a window has reset since; a click opens details.
const buddy = byId('quota-buddy');
const buddyOrb = byId('quota-orb');
const buddyPop = byId('quota-pop');
let quotaState = null;
let buddyTimer;
const quotaLeft = item => Math.max(0, 100 - (Number(item?.usedPercent) || 0));
const leftTone = left => left <= 0 ? ' quota-empty' : left < 20 ? ' quota-low' : left < 50 ? ' quota-mid' : '';

function buddyDetails() {
  const analysis = quotaState;
  const quota = analysis?.quota;
  const block = liveQuotaBlock(analysis);
  const rows = (quota?.windows ?? []).map(item => {
    const left = quotaLeft(item);
    return '<div class="pop-row" data-window="' + escape(item.kind) + '"><div class="pop-row-head"><strong>' + escape(windowName(item.kind)) +
      '</strong><span>Còn ' + escape(left) + '%</span></div><span class="quota-meter' + leftTone(left) + '"><i data-pct="' + escape(left) + '"></i></span>' +
      '<small>Đặt lại ' + escape(at(item.resetsAt)) + (item.resetsAt ? ' · ' + escape(untilText(item.resetsAt)) : '') + '</small></div>';
  }).join('');
  const status = block
    ? '<p class="pop-status blocked">Đang hết quota' + escape(block.window ? ' ' + windowName(block.window) : '') + '. Phân tích tạm dừng' +
      escape(block.resetsAt ? ' tới ' + at(block.resetsAt) : '') + '.</p>'
    : '<p class="pop-status">Codex sẵn sàng phân tích' + (analysis?.pending ? ' · ' + escape(analysis.pending) + ' tin chờ' : '') + '.</p>';
  return '<div class="pop-head"><strong>Quota Codex còn lại</strong><button type="button" class="pop-close" data-buddy="close" aria-label="Đóng">×</button></div>' +
    status + (rows || '<p class="subtle">Chưa đọc được quota Codex.</p>') +
    '<p class="subtle pop-forecast">' + escape(forecastText(analysis)) + '</p>' +
    '<div class="pop-foot"><small>Cập nhật ' + escape(at(quota?.checkedAt)) + '</small>' +
    (analysis?.readable ? '<button type="button" class="button outline" data-buddy="refresh">Kiểm tra lại</button>' : '') + '</div>';
}

function renderBuddy(analysis) {
  if (analysis) quotaState = { ...quotaState, ...analysis };
  if (!buddy) return;
  const windows = quotaState?.quota?.windows ?? [];
  if (!windows.length && !quotaState?.readable) { buddy.hidden = true; return; }
  buddy.hidden = false;
  const left = windows.length ? Math.min(...windows.map(quotaLeft)) : null;
  const blocked = !!liveQuotaBlock(quotaState);
  buddy.dataset.mood = left === null ? 'unknown' : blocked || left <= 0 ? 'empty' : left < 20 ? 'low' : left < 50 ? 'mid' : 'ok';
  byId('quota-orb-value').textContent = left === null ? '?' : left + '%';
  buddy.querySelector('.orb-liquid').style.height = (left ?? 0) + '%';
  const label = 'Quota Codex còn lại ' + (left === null ? 'chưa rõ' : left + '%') + '. Bấm để xem chi tiết.';
  buddyOrb.setAttribute('aria-label', label);
  buddyOrb.title = label;
  if (!buddyPop.hidden) { buddyPop.innerHTML = buddyDetails(); fillMeters(buddyPop); }
}

function setBuddyOpen(open) {
  buddyPop.hidden = !open;
  buddyOrb.setAttribute('aria-expanded', String(open));
  if (open) { buddyPop.innerHTML = buddyDetails(); fillMeters(buddyPop); }
}

async function pollQuota() {
  clearTimeout(buddyTimer);
  try {
    let analysis = await (await request('/api/codex-quota')).json();
    const quota = analysis.quota;
    const checked = Date.parse(quota?.checkedAt ?? '');
    const resetSince = (quota?.windows ?? []).some(item => Date.parse(item.resetsAt) <= Date.now() && Date.parse(item.resetsAt) > checked);
    if (analysis.readable && document.visibilityState === 'visible' && (!(Date.now() - checked < 55000) || resetSince)) {
      analysis = await (await request('/api/codex-quota/refresh', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: resetSince }) })).json();
    }
    applyQuota(analysis);
  } catch {}
  buddyTimer = setTimeout(pollQuota, 60000);
}

buddyOrb?.addEventListener('click', () => setBuddyOpen(buddyPop.hidden));
buddyPop?.addEventListener('click', async event => {
  const action = event.target.closest('[data-buddy]')?.dataset.buddy;
  if (action === 'close') { setBuddyOpen(false); buddyOrb.focus(); }
  if (action === 'refresh') {
    event.target.disabled = true;
    await refreshQuota(true);
  }
});
document.addEventListener('click', event => {
  if (buddyPop && !buddyPop.hidden && !event.target.closest('#quota-buddy')) setBuddyOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && buddyPop && !buddyPop.hidden) { setBuddyOpen(false); buddyOrb.focus(); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void pollQuota(); });

async function startAnalysis() {
  const control = byId('analysis-continue');
  if (control) control.disabled = true;
  await request('/api/analysis/continue', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true }) });
  await refresh();
}

// Scan scenes: a small animated card while Zalo, Gmail or an AI pass runs. The card is built once per kind; polling
// only changes its numbers, so the animation does not restart every two seconds. When a run ends, a short "done" card
// plays once. Reduced-motion settings turn the animation off (see dashboard.css).
const sceneCaptions = {
  zalo: ['Đang ghé từng nhóm Zalo đã duyệt…', 'Lướt tin mới, bỏ qua tin đã có…', 'Gom ảnh và tệp bảng giá vào kho…', 'Giữ đúng mốc quét của từng nhóm…'],
  ai: ['AI đang đọc tin và bảng giá…', 'Tách ưu đãi khỏi tin trò chuyện…', 'Đối chiếu giá với lịch sử ưu đãi…', 'Gắn nguồn cho từng dòng giá…'],
  mail: ['Mở hộp thư nhà cung cấp…', 'Lật từng chuỗi thư xin giá…', 'Cất tệp bảng giá vào kho…', 'Kiểm tra liên kết Google Sheets…'],
  done: ['Đã xong, xem kết quả ngay bên dưới.'],
};
const sceneTitles = { zalo: 'Đang quét Zalo', ai: 'AI đang phân tích', mail: 'Đang quét Gmail', done: 'Xong rồi!' };
const sceneArt = {
  zalo: '<div class="art-phone"><i class="bubble b1"></i><i class="bubble b2"></i><i class="bubble b3"></i></div><i class="art-lens"></i>',
  ai: '<div class="art-chip"><span class="art-dots"><i></i><i></i><i></i></span></div><i class="art-spark s1">✦</i><i class="art-spark s2">✦</i><i class="art-spark s3">✦</i>',
  mail: '<div class="art-envelope"><i class="letter"></i><i class="pocket"></i><i class="flap"></i></div><i class="art-fly f1"></i><i class="art-fly f2"></i>',
  done: '<div class="art-check"></div>' + Array.from({ length: 8 }, (_, index) => '<i class="confetti c' + index + '"></i>').join(''),
};
const sceneState = new Map();
const sceneCelebrate = new Map();

function sceneMarkup(kind) {
  return '<div class="scan-scene" data-scene="' + kind + '" aria-hidden="true"><div class="scene-art">' + sceneArt[kind] + '</div>' +
    '<div class="scene-text"><div class="scene-title"><span>' + escape(sceneTitles[kind]) + '</span><span class="scene-count"></span></div>' +
    (kind === 'done' ? '' : '<div class="scene-bar"><i class="scene-fill"></i></div>') +
    '<div class="scene-caption">' + escape(sceneCaptions[kind][0]) + '</div></div></div>';
}

function clearSlot(slot) {
  slot.innerHTML = '';
  delete slot.dataset.scene;
}

function setScene(slotId, spec) {
  const slot = byId(slotId);
  const prior = sceneState.get(slotId);
  if (!spec) {
    if (prior) {
      clearInterval(prior.timer);
      sceneState.delete(slotId);
      sceneCelebrate.set(slotId, Date.now() + 4200);
    }
    if (!slot) return;
    const until = sceneCelebrate.get(slotId) ?? 0;
    if (until <= Date.now()) {
      sceneCelebrate.delete(slotId);
      if (slot.dataset.scene) clearSlot(slot);
      return;
    }
    if (slot.dataset.scene !== 'done') {
      slot.innerHTML = sceneMarkup('done');
      slot.dataset.scene = 'done';
      setTimeout(() => { if (slot.isConnected && slot.dataset.scene === 'done') clearSlot(slot); }, until - Date.now());
    }
    return;
  }
  if (!slot) return;
  if (slot.dataset.scene !== spec.kind) {
    clearInterval(prior?.timer);
    slot.innerHTML = sceneMarkup(spec.kind);
    slot.dataset.scene = spec.kind;
    const entry = { kind: spec.kind, step: 1 };
    entry.timer = setInterval(() => {
      const node = slot.isConnected ? slot.querySelector('.scene-caption') : null;
      if (!node) return clearInterval(entry.timer);
      const list = sceneCaptions[spec.kind];
      node.textContent = list[entry.step++ % list.length];
      node.classList.remove('swap');
      void node.offsetWidth;
      node.classList.add('swap');
    }, 3200);
    sceneState.set(slotId, entry);
  }
  const bar = slot.querySelector('.scene-bar');
  const fill = slot.querySelector('.scene-fill');
  const known = spec.total > 0;
  bar?.classList.toggle('indeterminate', !known);
  if (fill) fill.style.width = known ? Math.min(100, Math.round(100 * (spec.done ?? 0) / spec.total)) + '%' : '';
  const count = slot.querySelector('.scene-count');
  if (count) count.textContent = known ? (spec.done ?? 0) + '/' + spec.total + (spec.unit ? ' ' + spec.unit : '') : '';
}

// Messages Gemini left for a model that can read images, and the pass the user starts with "Tiếp tục bằng Codex".
const visionActive = job => ['queued','running'].includes(job?.status);
const visionReasons = { evidence: 'Chữ OCR chưa đủ để xác minh giá hoặc điều kiện trong ảnh' };
const visionBlocked = {
  CODEX_CLI_UNAVAILABLE: 'Máy này chưa có Codex CLI.',
  CODEX_MODEL_SCAN_FAILED: 'Codex chưa đăng nhập hoặc chưa có model sẵn sàng.',
  CODEX_QUOTA_EXHAUSTED: 'Codex đã hết quota 5 giờ hoặc 1 tuần.',
};

function visionSummary(vision) {
  const job = vision?.job;
  const waiting = vision?.waiting ?? 0;
  const lines = [];
  if (visionActive(job)) {
    lines.push('<p class="notice info"><strong>Codex đang đọc ảnh gốc…</strong>' +
      (job.processed || job.needsReview ? ' Đã xử lý ' + escape(job.processed) + ' tin' + (job.needsReview ? ', ' + escape(job.needsReview) + ' tin cần người duyệt' : '') + '.' : '') + '</p>');
  } else if (job?.status === 'done') {
    lines.push('<p class="notice ' + (job.remaining ? 'warning' : 'success') + '"><strong>Codex đã xử lý ' + escape(job.processed) +
      ' tin, còn ' + escape(job.remaining) + ' tin chờ.</strong>' +
      (job.needsReview ? '<br>' + escape(job.needsReview) + ' tin Codex vẫn không đọc rõ ảnh đã chuyển sang cần người duyệt.' : '') + '</p>');
  } else if (job?.status === 'blocked') {
    lines.push('<p class="notice warning"><strong>Chưa chạy được Codex.</strong> ' + escape(visionBlocked[job.error] ?? humanNotice(job.error)) +
      (job.error === 'CODEX_QUOTA_EXHAUSTED'
        ? ' Các tin chờ được giữ nguyên. Xem giờ mở lại ở mục Phân tích AI, rồi bấm Tiếp tục bằng Codex.</p>'
        : ' Các tin chờ được giữ nguyên. Mở Kiểm tra hệ thống để cài hoặc đăng nhập Codex, rồi bấm Tiếp tục bằng Codex.</p>' +
          '<div class="actions">' + button('Mở Kiểm tra hệ thống', 'open-preflight', 'outline') + '</div>'));
  } else if (job?.status === 'interrupted' || job?.status === 'failed') {
    lines.push('<p class="notice warning">' + escape(job.status === 'interrupted'
      ? 'Lượt Codex trước bị dừng giữa chừng. Các tin chờ được giữ nguyên; bấm Tiếp tục bằng Codex để chạy tiếp.'
      : humanNotice(job.error ?? 'VISION_PASS_FAILED')) + '</p>');
  }
  return lines.join('');
}

function visionPanel(vision) {
  if (!vision?.available || (!vision.waiting && !vision.job)) return '';
  const reasons = (vision.reasons ?? []).map(item => '<li>' + escape((visionReasons[item.reason] ?? item.reason) +
    (item.count > 1 ? ' (' + item.count + ' tin)' : '')) + '</li>').join('');
  const head = vision.waiting
    ? '<p class="notice warning" data-vision-waiting="' + escape(vision.waiting) + '"><strong>Có ' + escape(vision.waiting) +
      ' tin cần đọc ảnh gốc. Đổi sang Codex để xử lý tiếp.</strong><br>Gemini đã xử lý các tin đọc được từ chữ và OCR. ' +
      'Lượt Codex chỉ lấy các tin đang chờ đọc ảnh và không đổi model mặc định.</p>' +
      (reasons ? '<details class="fold"><summary>Lý do chờ</summary><ul>' + reasons + '</ul></details>' : '')
    : '<p class="subtle">Không còn tin chờ đọc ảnh gốc.</p>';
  return panel('Tin chờ đọc ảnh gốc', '<div class="panel-body">' + head +
    '<div class="actions">' + button('Tiếp tục bằng Codex', 'vision-continue', 'secondary',
      'id="vision-continue"' + (!vision.waiting || visionActive(vision.job) ? ' disabled' : '')) + '</div>' +
    '<div id="vision-status" class="scan-progress" role="status">' + visionSummary(vision) + '</div>' +
    '<div id="vision-scene" class="scene-slot"></div></div>', 'major', 'vision-queue');
}

function applyVisionStatus(vision) {
  const target = byId('vision-status');
  if (target) target.innerHTML = visionSummary(vision);
  const control = byId('vision-continue');
  if (control) control.disabled = !vision?.waiting || visionActive(vision?.job);
  const job = vision?.job;
  setScene('vision-scene', visionActive(job) ? { kind: 'ai', done: (job.processed ?? 0) + (job.needsReview ?? 0), total: job.waitingBefore, unit: 'tin' } : null);
}

async function startVision() {
  const control = byId('vision-continue');
  if (control) control.disabled = true;
  await request('/api/vision/continue', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true }) });
  await refresh();
}

// The list a Quét nhóm or Quét người pass found. Two people with the same display name are told apart by the end of
// their conversation id, which is what DIMO tracks them by.
function showCatalog(catalog) {
  if(!catalog || scanDialog.open) return;
  selectedCatalog=catalog.id;
  const people=catalog.kind==='contact';
  const names=new Map();
  for(const row of catalog.rows) names.set(row.name,(names.get(row.name) ?? 0)+1);
  byId('scan-groups-title').textContent=people ? 'Liên hệ chưa theo dõi' : 'Nhóm chưa theo dõi';
  byId('scan-groups-intro').textContent=people
    ? 'Chọn cuộc trò chuyện 1–1 cho phép DIMO mở và đọc khi bạn bấm các nút quét tin. DIMO chỉ đọc: không gửi tin, không thả cảm xúc. Mở hội thoại có thể khiến người kia thấy “Đã xem”.'
    : 'Chọn nhóm cho phép hệ thống mở và đọc định kỳ. Mở nhóm có thể đổi trạng thái đã đọc.';
  byId('scan-groups-add').textContent=people ? 'Thêm vào theo dõi' : 'Thêm nhóm đã chọn';
  byId('scan-groups-options').innerHTML=catalog.rows.length ? catalog.rows.map(row=>
    '<label><input type="checkbox" name="ids" value="'+escape(row.id)+'"> '+escape(row.name)+
    (names.get(row.name)>1 ? ' <span class="subtle">· mã …'+escape(row.id.slice(-4))+'</span>' : '')+'</label>').join('') :
    empty(people ? 'Không có liên hệ mới để thêm.' : 'Không có nhóm mới để thêm.');
  byId('scan-groups-add').disabled=true;
  scanDialog.showModal();
}

const mailScanActive=job=>['queued','running'].includes(job?.status) || !!job?.busy;

const chip = (value, label) => '<span><b>' + escape(value ?? 0) + '</b> ' + escape(label) + '</span>';
const chips = items => '<p class="chips">' + items.filter(Boolean).join('') + '</p>';

function mailScanFacts(r) {
  return chips([chip(r.threadsInWindow, 'cuộc hội thoại'), chip(r.incomingMessagesInWindow, 'thư đến'),
    chip(r.messagesRead, 'thư đã đọc'), chip(r.relevantMessages, 'thư có dữ liệu'),
    chip('+' + (r.newRecords ?? 0), 'bản ghi mới'), chip('+' + (r.newFiles ?? 0), 'tệp mới'),
    r.updatedRateSources ? chip(r.updatedRateSources, 'bảng Sheets cập nhật') : '',
    r.priceRequestThreads ? chip(r.priceRequestsAnswered + '/' + r.priceRequestThreads, 'chuỗi xin giá có trả lời') : '',
    r.driveLinks ? chip(r.driveLinks, 'liên kết Drive cần mở tay') : '']);
}

function mailScanIssues(r) {
  const sheets = (r.sheets ?? []).map(item => '<li>' + escape((item.title || 'Bảng Google Sheets') + ' · ' +
    (item.accessible ? 'đọc được, ' + (item.tabCount ?? 0) + ' tab' : humanNotice(item.reason ?? 'ACCESS_DENIED'))) + '</li>').join('');
  const issues = (r.failedReads?.length ?? 0) + (r.failedDownloads?.length ?? 0);
  const errors = [
    ...(r.failedReads ?? []).map(e => '<li>Đọc thư: ' + escape((e.subject || 'Thư không có tiêu đề') + ' · ' + humanNotice(e.reason, 'Không đọc được thư.')) + '</li>'),
    ...(r.failedDownloads ?? []).map(e => '<li>Tải tệp: ' + escape((e.file || 'Tệp đính kèm') + ' · ' + humanNotice(e.reason, 'Không tải được tệp.')) + '</li>'),
  ].join('');
  return (sheets ? '<details class="fold"><summary>Google Sheets đã kiểm tra (' + r.sheets.length + ')</summary><ul>' + sheets + '</ul></details>' : '') +
    (errors ? '<details class="fold" open><summary>Lỗi đọc hoặc tải (' + issues + ')</summary><ul>' + errors + '</ul></details>' : '');
}

function mailScanSummary(job, browser) {
  if (browser?.interactiveOpen) {
    return '<p class="notice warning"><strong>Cửa sổ Gmail DIMO đang mở</strong><br>Đăng nhập xong thì đóng cửa sổ đó rồi bấm quét Gmail. Hệ thống không tự đóng trình duyệt của bạn.</p>';
  }
  if (!job || !job.status) return '<p class="subtle">Chưa có lượt quét Gmail.</p>';
  const modeLabel = job.label ?? job.result?.label ?? 'Quét Gmail';
  if (mailScanActive(job)) {
    return '<p class="notice info"><strong>' + escape(modeLabel) + ' · Đang chạy</strong>' +
      (job.queuedNext ? ' · Đã xếp hàng thêm 1 lượt tiếp theo' : '') +
      '<br>' + escape(job.detail ?? 'Đang quét Gmail chạy nền…') + '</p>';
  }
  if (job.status === 'failed') {
    return '<p class="notice warning"><strong>' + escape(modeLabel) + ' · Chưa hoàn tất</strong><br>' +
      escape(humanNotice(job.error ?? 'MAIL_SCAN_FAILED')) + '</p>';
  }
  const r = job.result;
  if (!r) return '<p class="notice info"><strong>' + escape(modeLabel) + ' · Đã xong</strong></p>';
  const issues = (r.failedReads?.length ?? 0) + (r.failedDownloads?.length ?? 0);
  return '<p class="notice ' + (issues ? 'warning' : 'success') + '"><strong>' + escape(modeLabel) + ' · Đã xong</strong>' +
    (job.finishedAt ? ' · ' + escape(at(job.finishedAt)) : '') +
    '<br>Phạm vi ' + escape(at(r.windowStart) + ' – ' + at(r.windowEnd)) + '</p>' + mailScanFacts(r) + mailScanIssues(r);
}

function applyMailScanStatus(result) {
  const target = byId('mail-scan-status');
  if (!target) return;
  target.innerHTML = mailScanSummary(result.mailScan, result.mailBrowser);
  const markEl = byId('mail-last-mark');
  if (markEl) {
    markEl.textContent = result.mailLastMark?.at
      ? 'Mốc quét gần nhất: ' + at(result.mailLastMark.at)
      : 'Chưa có mốc quét trước';
  }
  const openBtn = byId('open-work-gmail');
  if (openBtn) openBtn.disabled = mailScanActive(result.mailScan);
  const mail = result.mailScan;
  setScene('mail-scene', mailScanActive(mail) && !result.mailBrowser?.interactiveOpen
    ? { kind: 'mail', done: mail.threadsRead ?? 0, total: mail.threadsTotal ?? 0, unit: 'chuỗi thư' } : null);
}

function applyScanStatus(result) {
  const target=byId('manual-scan-status');
  if(!target) return;
  target.innerHTML=scanSummary(result.job,result.aiReady);
  const job=result.job;
  setScene('zalo-scene',!scanActive(job) ? null : job.status==='analyzing' ? {kind:'ai'} :
    {kind:'zalo',done:job.done ?? 0,total:job.kind==='catalog' ? 0 : job.groups ?? 0,unit:'nhóm'});
  applyMailScanStatus(result);
  applyVisionStatus(result.vision);
  applyAnalysisStatus(result);
  const issues=byId('manual-scan-errors');
  const rows=result.failures?.rows ?? [];
  const wasOpen=issues.querySelector('details')?.open;
  issues.innerHTML=rows.length ? '<details '+(wasOpen ? 'open' : '')+'><summary>Xem nhóm gặp lỗi ('+rows.length+')</summary><ul>' +
    rows.map(row=>'<li>'+escape(row.name+' · '+humanNotice(row.code))+'</li>').join('') + '</ul>' +
    button(scanKinds.retry,'manual-scan','secondary','data-scan-kind="retry"') + '</details>' : '';
  for(const control of content.querySelectorAll('[data-scan-kind]')) control.disabled=scanActive(result.job);
  byId('show-scan-catalog').hidden=!result.catalog;
  if(result.catalog) byId('show-scan-catalog').textContent=result.catalog.kind==='contact' ? 'Chọn liên hệ từ lượt quét' : 'Chọn nhóm từ lượt quét';
  if(openCatalogAfter && result.job?.id===openCatalogAfter && result.job.status==='done' && result.catalog?.id===openCatalogAfter) {
    openCatalogAfter=null;
    showCatalog(result.catalog);
  }
}

function pollScan(result) {
  clearTimeout(scanTimer);
  if(!anyScanActive(result)) return;
  scanTimer=setTimeout(async()=>{
    if(state.view!=='operations') return;
    try {
      const next=await read('scan');
      if(state.view!=='operations') return;
      state.data={...state.data,...next};
      applyScanStatus(state.data);
      if(anyScanActive(next)) pollScan(next);
      else await refresh();
    } catch(error) { announce(displayError(error),'error'); }
  },2000);
}

async function startScan(kind) {
  const job=await (await request('/api/scan',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({kind,confirmed:true})})).json();
  if(listScan(kind)) openCatalogAfter=job.id;
  await refresh();
}

byId('scan-groups-cancel').addEventListener('click',()=>scanDialog.close());
scanForm.addEventListener('change',()=>{byId('scan-groups-add').disabled=!scanForm.querySelector('input:checked');});
scanForm.addEventListener('submit',async event=>{
  event.preventDefault();
  const ids=new FormData(scanForm).getAll('ids');
  byId('scan-groups-add').disabled=true;
  try {
    const result=await (await request('/api/scan-enroll',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({catalogId:selectedCatalog,ids,confirmed:true})})).json();
    scanDialog.close();
    await refresh();
    announce('Đã thêm '+result.added+(result.kind==='contact' ? ' liên hệ' : ' nhóm')+' vào danh sách theo dõi.','success');
  } catch(error) { scanDialog.close(); announce(displayError(error),'error'); }
});

function groupOptions() {
  return '<option value="">Tất cả nhóm</option>' + (state.overview?.groups ?? [])
    .filter(g => g.state === 'active').map(g =>
      '<option value="' + escape(g.id) + '"' + (g.id === state.filters.group ? ' selected' : '') + '>' + escape(sourceName(g.id)) + '</option>').join('');
}

function filters(fields, submit = 'Áp dụng') {
  const controls = {
    term: '<label class="wide">' + ({ offers:'Tìm khách sạn',rates:'Tìm khách sạn hoặc nguồn' }[state.view] ?? 'Tìm trong nội dung') +
      '<input type="search" name="term" maxlength="120" value="' + escape(state.filters.term ?? '') +
      '" placeholder="Nhập từ khóa"></label>',
    group: '<label>Nhóm<select name="group">' + groupOptions() + '</select></label>',
    from: '<label>Từ ngày<input name="from" type="date" value="' + escape(state.filters.from ?? '') + '"></label>',
    through: '<label>' + (state.view === 'offers' ? 'Kỳ quét đến ngày' : 'Đến ngày') +
      '<input name="through" type="date" value="' + escape(state.filters.through ?? '') + '"></label>',
    archived: '<label>Trạng thái<select name="archived"><option value="">Hết hạn</option><option value="1"' +
      (state.filters.archived ? ' selected' : '') + '>Đã lưu trữ</option></select></label>',
  };
  return '<form class="filters" data-form="filter" data-tour="filters">' + fields.map(key => controls[key]).join('') +
    '<button class="button" type="submit">' + submit + '</button></form>';
}

function summary() {
  const overview = state.overview;
  const mail = overview.mail ?? {};
  const cap = count => count > 100 ? '100+' : count;
  const programs = mail.programs ?? {};
  const records = mail.records ?? {};
  const stats = [
    ['Ưu đãi còn hiệu lực', cap(overview.active + (programs.active ?? 0)), 'Zalo ' + cap(overview.active) + ' · Email ' + (programs.active ?? 0)],
    ['Giá tham khảo email', mail.referenceHotels ?? 0, 'khách sạn'],
    ['Bảng giá & chính sách email', (records.rate_sheet ?? 0) + (records.policy ?? 0),
      (records.rate_sheet ?? 0) + ' bảng giá · ' + (records.policy ?? 0) + ' chính sách'],
    ['Nguồn Google Sheets', overview.sheets?.sources ?? 0, (overview.sheets?.tabs ?? 0) + ' tab đã lập chỉ mục'],
    ['Đã hết hạn', cap(overview.expired + (programs.expired ?? 0)), 'Zalo ' + cap(overview.expired) + ' · Email ' + (programs.expired ?? 0)],
    ['Kết quả quét tuần', cap(overview.weekly), 'Zalo'],
  ];
  return '<div class="overview">' + stats.map(([title, count, detail]) =>
    '<div class="stat"><strong class="numbers">' + escape(count) + '</strong><span>' + escape(title) + '</span>' +
    '<small>' + escape(detail) + '</small></div>').join('') + '</div>';
}

function hasSharedMailPriceBasis(items) {
  const { currency, unit } = items[0];
  return items.every(item => item.price != null && item.discount == null && !item.priceBasis && item.currency === currency && item.unit === unit);
}

function mailOfferList(items, { expired = false } = {}) {
  const hotels = new Map();
  for (const item of items) {
    const key = normalized(item.property.trim());
    if (!hotels.has(key)) hotels.set(key, []);
    hotels.get(key).push(item);
  }
  return [...hotels.values()].map(items => {
    const programs = new Map();
    for (const item of items) {
      const [program, ...room] = item.title.split(' · ');
      const key = JSON.stringify([item.mailId, item.sourceFile, program,
        item.bookingFrom, item.bookingThrough, item.stayFrom, item.stayThrough]);
      if (!programs.has(key)) programs.set(key, []);
      programs.get(key).push({ ...item, program, room: room.join(' · ') || item.title });
    }
    const first = items[0];
    const reference = first.priceBasis === 'starting_price';
    const comparable = hasSharedMailPriceBasis(items);
    const sameDiscount = first.discount != null && items.every(item => item.discount === first.discount);
    const count = programs.size > 1 ? programs.size + ' chương trình' : items.length + (comparable ? ' mức giá' : ' mức ưu đãi');
    let headline = sameDiscount ? 'Giảm ' + first.discount + '%' : count;
    if (comparable) {
      const prices = items.map(item => item.price);
      const low = Math.min(...prices), high = Math.max(...prices);
      headline = low === high ? money(low, first.currency)
        : new Intl.NumberFormat('vi-VN', { style: 'currency', currency: first.currency }).formatRange(low, high).replace(/(?<=\d)-(?=\d)/u, ' – ');
    }
    if (reference) headline = 'Từ ' + money(first.price, first.currency);
    const priceNote = reference ? 'Giá trong thư gần nhất' : comparable ? first.unit + ' · ' + count
      : headline === count || items.length === 1 ? '' : count;
    const senders = new Set(items.map(item => item.sender));
    const today = state.overview?.today ?? '';
    const bookingClosed = expired && first.bookingThrough && first.bookingThrough < today;
    const expiry = expired && !bookingClosed ? first.stayThrough ?? first.bookingThrough : first.bookingThrough ?? first.stayThrough;
    const sameExpiry = expiry && items.every(item => (expired && !bookingClosed ? item.stayThrough ?? item.bookingThrough
      : item.bookingThrough ?? item.stayThrough) === expiry && Boolean(item.bookingThrough) === Boolean(first.bookingThrough));
    const expiryLabel = expired ? (bookingClosed ? 'Hết hạn đặt' : 'Hết kỳ lưu trú') : first.bookingThrough ? 'Hạn đặt' : 'Hạn lưu trú';
    const undated = items.every(item => !item.bookingThrough && !item.stayThrough);
    return '<details class="mail-hotel"><summary class="mail-hotel-summary"><span class="mail-hotel-name">' +
      '<strong>' + escape(first.property) + '</strong><small>' + escape(senders.size === 1 ? first.sender : senders.size + ' nhà cung cấp') + '</small></span>' +
      '<span class="mail-hotel-price"><strong class="amount">' + escape(headline) + '</strong>' +
      (priceNote ? '<small>' + escape(priceNote) + '</small>' : '') + '</span>' +
      '<span class="mail-hotel-expiry">' + (reference ? '<small>Ngày gửi</small><time>' + escape(at(first.received_at)) + '</time>'
        : sameExpiry ? '<small>' + expiryLabel + '</small><time datetime="' + escape(expiry) + '">' + escape(day(expiry)) + '</time>'
          : undated ? '<small>Chưa nêu hạn</small>' : '<small>Xem hạn từng chương trình</small>') + '</span>' +
      '<span class="mail-hotel-toggle"><span class="when-collapsed">Xem chi tiết</span><span class="when-expanded">Thu gọn</span></span></summary>' +
      '<div class="mail-hotel-detail">' + [...programs.values()].map(program => mailOfferProgram(program, senders.size > 1)).join('') + '</div></details>';
  }).join('');
}

function mailOfferProgram(items, showSender) {
  const first = items[0];
  const conditions = new Map(items.map(item => [item, new Set((item.conditions ?? '').split(/\r?\n+|(?<=\.)\s+/u).map(text => text.trim()).filter(Boolean))]));
  const shared = [...conditions.get(first)].filter(text => items.every(item => conditions.get(item).has(text)));
  const sameBasis = hasSharedMailPriceBasis(items);
  const rooms = sameBasis ? [...items].sort((a, b) => a.price - b.price) : items;
  const rows = rooms.map(item => {
    const details = [...conditions.get(item)].filter(text => !shared.includes(text));
    const price = item.discount != null ? 'Giảm ' + item.discount + '%'
      : (item.priceBasis === 'starting_price' ? 'Từ ' : '') + money(item.price, item.currency);
    return cells('<strong>' + escape(item.room) + '</strong>' + details.map(text => '<p>' + emphasize(text) + '</p>').join(''),
      '<strong class="amount">' + escape(price) + '</strong>' +
      (!sameBasis && item.unit ? '<small>' + escape(item.unit) + '</small>' : ''));
  }).join('');
  const facts = [['Thời gian đặt', first.bookingFrom, first.bookingThrough], ['Lưu trú', first.stayFrom, first.stayThrough]];
  const files = [...new Map(items.flatMap(item => item.files ?? []).map(file => [file.id, file])).values()];
  const heading = items.length > 1 || first.program !== first.room ? '<h3>' + escape(first.program) + '</h3>' : '';
  const sender = showSender ? '<small>' + escape(first.sender) + '</small>' : '';
  return '<section class="mail-program">' + (heading || sender ? '<div class="mail-program-head">' + heading + sender + '</div>' : '') +
    '<dl class="mail-program-dates">' + facts.filter(([, from, through]) => from || through)
      .map(([label, from, through]) => '<div><dt>' + label + '</dt><dd>' + escape(dateRange(from, through)) + '</dd></div>').join('') + '</dl>' +
    table(first.priceBasis === 'starting_price' ? ['Bản tin', 'Giá quảng cáo']
      : ['Hạng phòng / Ưu đãi', sameBasis && first.unit ? 'Giá ưu đãi · ' + first.unit : 'Mức ưu đãi'], rows, 'mail-program-rates') +
    (shared.length ? '<div class="mail-program-terms"><h3>Điều kiện áp dụng</h3><ul>' + shared.map(text => '<li>' +
      emphasize(text) + '</li>').join('') + '</ul></div>' : '') +
    '<div class="mail-program-source">' + mailEvidence({ ...first, files }, [...new Set(items.map(item => item.evidence))]) + '</div></section>';
}

function offers(result) {
  const rows = result.rows.map(item => cells(
    '<strong>' + escape(item.property) + '</strong>',
    escape(item.supplier || sourceName(item.group_id)),
    '<strong class="amount">' + escape(amount(item)) + '</strong>',
    escape(day(item.expires_on)),
    dimoOfferCell(item, promoTypeLabels),
    button('Xem chi tiết','history','outline','data-id="' + item.id + '"'),
    '<label class="subtle"><input type="checkbox" data-compare="' + item.id + '"' +
      (state.selected.has(item.id) ? ' checked' : '') + ' aria-label="' + escape('Chọn so sánh ' + item.property + ', ' +
        (item.supplier || sourceName(item.group_id))) + '"> So sánh</label>',
  )).join('');
  const term = normalized(state.filters.term);
  const weeklyRows = result.weekly.filter(item => normalized(item.property).includes(term)).map(item => cells(
    '<strong>' + escape(item.property) + '</strong><p>' + escape(item.location) + '</p>',
    '<strong class="amount">Giảm ' + escape(item.discount_percent) + '%</strong>',
    escape(item.source_group),
    item.expires_on ? escape(day(item.expires_on)) : 'Chưa nêu hạn',
    '<details><summary>Xem chi tiết</summary><p>' + emphasize(item.basis) + '</p><time>' + escape(item.source_local_time) + '</time></details>',
  )).join('');
  const mailList = mailOfferList(result.mailOffers ?? []);
  const pending = result.mailPending ?? [];
  const pendingList = pending.length ? '<details class="fold"><summary>Chưa mở đặt hoặc chưa nêu hạn (' + pending.length +
    ')</summary>' + mailOfferList(pending) + '</details>' : '';
  const references = mailOfferList(result.mailReferencePrices ?? []);
  return summary() + filters(['term','group','through'], 'Tìm') + '<div class="stack">' + panel('Ưu đãi đang dùng',
    result.rows.length ? table(['Khách sạn','Nhà cung cấp','Mức ưu đãi','Hết hạn','DIMO','Chi tiết','Chọn'], rows,'offer-table') + pager(result.next)
      : empty('Chưa có ưu đãi phù hợp với bộ lọc.') + pager(result.next), 'major') +
    '<div id="comparison"></div>' +
    (mailList || pendingList ? panel('Ưu đãi từ email', (mailList || empty('Chưa có ưu đãi email đang áp dụng.')) + pendingList, 'cyan') : '') +
    (references ? panel('Giá tham khảo từ email', references) : '') +
    panel('Ưu đãi từ lượt quét tuần', (weeklyRows
      ? table(['Khách sạn','Mức ưu đãi','Nguồn Zalo','Hạn áp dụng','Chi tiết'], weeklyRows,'offer-table')
      : empty(state.filters.group ? 'Bỏ lọc nhóm để xem kết quả quét tuần.' : 'Chưa có kết quả quét tuần phù hợp.')), 'cyan') + '</div>';
}

const policyNames = { inclusions:'Đã bao gồm',children:'Trẻ em',holiday:'Lễ và sự kiện',cancellation:'Đổi và hủy',
  payment:'Thanh toán',reservation:'Đặt phòng',other:'Điều kiện khác' };
const quoteUnits = { room_night:'phòng/đêm',guest_night:'khách/đêm',room_stay:'phòng/kỳ',guest_stay:'khách/kỳ' };

function mailEvidence(item, excerpts) {
  return '<p><strong>Email</strong> · '+escape(item.subject)+' · '+escape(at(item.received_at))+'</p>'+
    (excerpts ? '<details><summary>Vị trí trong tài liệu</summary><ul>' + excerpts.map(text => '<li>' + emphasize(text) + '</li>').join('') + '</ul></details>'
      : '<p class="quote">'+emphasize(item.evidence)+'</p>')+
    (item.source_url && item.mailId ? '<p>'+button('Mở email nguồn','open-mail','outline','data-id="'+item.mailId+'"')+'</p>' : '')+
    '<div class="actions">'+(item.files ?? []).map(file=>button('Tải '+file.name,'mail-file','outline',
      'data-id="'+file.id+'" data-name="'+escape(file.name)+'"')).join('')+'</div>';
}

function ratePage({ sheets, comparisons, sources,mailRates=[],mailPolicies=[] }) {
  sheets=[...sheets,...mailRates.map(item=>({...item,supplier:item.sender,sourceDate:item.received_at.slice(0,10),email:item}))]
    .sort((a,b)=>b.sourceDate.localeCompare(a.sourceDate));
  const entries = sheets.map(item => {
    const seasons = [...new Set(item.seasons.map(season=>season.name))];
    const prices = item.rates.flatMap(rate=>Object.values(rate.prices));
    const low=Math.min(...prices), high=Math.max(...prices);
    const price = money(low,item.currency) + (low!==high ? ' – ' + money(high,item.currency) : '');
    const rows = item.rates.map(rate=>cells(escape(rate.room),...seasons.map(season=>escape(money(rate.prices[season],item.currency))))).join('');
    return '<article class="entry"><div class="entry-top"><h3>' + escape(item.property) + '</h3><strong class="amount">' + escape(price) +
      '</strong></div><p>' + escape(item.supplier) + ' · ' + item.rates.length + ' hạng phòng · ' + escape(day(item.sourceDate)) + '</p>' +
      '<details><summary>Xem chi tiết</summary><p>' + escape(item.unit ?? 'Đơn vị chưa ghi rõ trong nguồn') + '</p><ul>' +
      item.seasons.map(season=>'<li>' + escape(season.name + ' · ' + dateRange(season.from,season.through)) + '</li>').join('') + '</ul>' +
      table(['Hạng phòng',...seasons],rows) + (item.policies.length ? '<dl>' + item.policies.map(policy=>
        '<dt><strong>' + escape(policyNames[policy.category]) + '</strong></dt><dd>' + emphasize(policy.detail) + '</dd>').join('') + '</dl>' : '') +
      (item.email ? mailEvidence(item.email) : '<p class="subtle">Nguồn: tin Zalo của ' + escape(item.supplier) + ' ngày ' +
        escape(day(item.sourceDate)) + (item.source.attachmentId ? ', có tệp đính kèm' : '') + '</p>' +
        (item.source.attachmentId ? '<div class="actions"><button type="button" class="button outline" data-file-open data-file-kind="attachment" data-file-id="' +
          item.source.attachmentId + '">Mở tệp gốc</button></div>' : '')) + '</details></article>';
  }).join('');
  const compared = comparisons.map(item=>{
    const label=item.outcome==='incomparable' ? 'Chưa đủ điều kiện so sánh' : item.outcome==='equal' ? 'Hai giá bằng nhau' :
      (item.outcome==='received' ? item.provider : item.source) + ' rẻ hơn ' + money(Math.abs(item.difference),item.received.currency);
    return '<article class="entry"><div class="entry-top"><h3>' + escape(item.property) + '</h3>' +
      badge(item.outcome==='incomparable'?'unknown':'active',label) + '</div><p>' + escape(item.received.room) + ' · ' +
      escape(dateRange(item.received.from,item.received.through)) + '</p><details><summary>Xem chi tiết</summary><ul>' +
      [[item.provider,item.received],[item.source,item.baseline]].map(([name,quote])=>'<li><strong>' + escape(name) + '</strong> · ' +
        escape(money(quote.price,quote.currency) + '/' + quoteUnits[quote.unit] + ' · ' + quote.room + ' · ' + quote.occupancy + ' khách · ' +
          dateRange(quote.from,quote.through) + ' · ' + (quote.conditions ?? 'Chưa rõ điều kiện')) + '</li>').join('') +
      '</ul><p>Tra nguồn ' + escape(at(item.readAt)) + ' · theo tin Zalo của ' + escape(item.provider) + '</p><a href="' + escape(item.sourceUrl) +
      '" target="_blank" rel="noreferrer">' + escape(item.tabName + ' · ' + item.range) + '</a></details></article>';
  }).join('');
  const registered = sources.map(source=>'<article class="entry"><div class="entry-top"><h3>' + escape(source.provider) +
    '</h3><a href="' + escape(source.url) + '" target="_blank" rel="noreferrer">Mở Google Sheets</a></div>' +
    (source.title || source.tabCount ? '<p>' + escape(source.title ?? '') + (source.tabCount ? ' · ' + source.tabCount + ' tab cơ sở' : '') + '</p>' : '') +
    '</article>').join('');
  const form='<form class="filters source-form" data-form="rate-source"><label>Nhà cung cấp<input name="provider" required maxlength="180"></label>' +
    '<label>Tên khác, cách nhau bằng dấu phẩy<input name="aliases" maxlength="500"></label>' +
    '<label class="wide">Google Sheets<input name="url" type="url" required maxlength="500"></label>' +
    '<button class="button" type="submit">Lưu nguồn</button></form>';
  return filters(['term'],'Tìm') + '<div class="stack">' +
    panel('Bảng giá TA đã nhận',entries || empty('Chưa có bảng giá phù hợp.'),'major') +
    (mailPolicies.length ? panel('Cập nhật chính sách từ email',mailPolicies.map(item=>'<article class="entry"><h3>'+escape(item.property)+
      '</h3><details><summary>'+escape(policyNames[item.category])+'</summary><p>'+emphasize(item.detail)+'</p>'+mailEvidence(item)+
      '</details></article>').join(''),'cyan') : '') +
    panel('Kết quả đối chiếu giá',compared || empty('Chưa có đối chiếu đã lưu.'),'cyan') +
    panel('Nguồn giá Google Sheets','<div class="panel-body"><details><summary>Thêm nguồn giá</summary>' + form + '</details></div>' +
      (registered || empty('Chưa lưu nguồn Google Sheets.'))) + '</div>';
}

function compare() {
  const target = byId('comparison');
  if (!target) return;
  const [left, right] = state.selected.values();
  if (!left) { target.hidden = true; target.innerHTML = ''; return; }
  target.hidden = false;
  if (!right) {
    target.innerHTML = panel('So sánh giá', empty('Chọn ưu đãi thứ hai của cùng khách sạn.'));
    return;
  }
  const comparable = left.rates.length === 1 && right.rates.length === 1 &&
    left.conditions?.discount_percent == null && right.conditions?.discount_percent == null;
  const a = comparable ? left.rates[0] : {};
  const b = comparable ? right.rates[0] : {};
  const basis = ['room','unit','currency','stay_start','stay_end'];
  const termsMatch = comparable && basis.every(key => a[key] && a[key] === b[key]) &&
    (a.conditions?.day_type ?? null) === (b.conditions?.day_type ?? null) &&
    normalized(a.conditions?.days) === normalized(b.conditions?.days) &&
    Number.isFinite(a.price) && Number.isFinite(b.price) && typeof left.conditions?.taxes_fees === 'string' &&
    normalized(left.conditions.taxes_fees) === normalized(right.conditions?.taxes_fees);
  const difference = termsMatch ? Math.abs(a.price - b.price) : null;
  const supplier = item => item.supplier || sourceName(item.group_id);
  const detailedPrice = item => item.rates.length > 1 && item.conditions?.discount_percent == null
    ? item.rates.map(rate => [rate.room || 'Chưa nêu hạng', rateDayLabel(rate.conditions),
      money(rate.price, rate.currency)].filter(Boolean).join(' · ')).join('\n')
    : amount(item);
  const leftDays = rateDayLabel(a.conditions);
  const rightDays = rateDayLabel(b.conditions);
  const lines = [
    ['Mức ưu đãi', detailedPrice(left), detailedPrice(right)],
    ['Hạng phòng', a.room, b.room],
    ...(leftDays || rightDays ? [['Ngày áp dụng', leftDays || null, rightDays || null]] : []),
    ['Đơn vị', a.unit, b.unit],
    ['Ngày lưu trú', a.stay_start && day(a.stay_start) + ' – ' + day(a.stay_end),
      b.stay_start && day(b.stay_start) + ' – ' + day(b.stay_end)],
    ['Thuế phí', left.conditions?.taxes_fees, right.conditions?.taxes_fees],
    ['Quyền lợi', left.conditions?.inclusions, right.conditions?.inclusions],
    ['Hủy phòng', left.conditions?.cancellation, right.conditions?.cancellation],
    ['Điều kiện khác', left.conditions?.other, right.conditions?.other],
  ];
  const rows = lines.map(([label, first, second], index) =>
    '<tr' + (first !== second ? ' class="different"' : ' data-same' + (state.differencesOnly ? ' hidden' : '')) +
    '><th scope="row">' + label +
    (first !== second ? '<p class="subtle">Khác nhau</p>' : '') + '</th><td' +
    (index === 0 && difference && a.price < b.price ? ' class="cheaper"' : '') + '>' + escape(first).replaceAll('\n','<br>') + '</td><td' +
    (index === 0 && difference && b.price < a.price ? ' class="cheaper"' : '') + '>' + escape(second).replaceAll('\n','<br>') + '</td></tr>').join('');
  const conclusion = difference === null ? 'Cần khớp hạng phòng, đêm ở, đơn vị tính và thuế phí trước khi kết luận chênh lệch.'
    : difference === 0 ? 'Hai nguồn có cùng giá trên cơ sở so sánh này.'
      : supplier(a.price < b.price ? left : right) + ' thấp hơn ' + money(difference,a.currency) + ' trên cùng đơn vị tính.';
  target.innerHTML = panel('So sánh · ' + left.property,
    '<div class="panel-body"><p class="notice ' + (difference === null ? 'warning' : 'success') + '">' + escape(conclusion) +
    '</p><label><input type="checkbox" data-differences' + (state.differencesOnly ? ' checked' : '') +
    '> Chỉ xem điểm khác nhau</label></div>' + table(['Tiêu chí',supplier(left),supplier(right)],rows,'compare-table'), 'major');
}

const providerLabels = { gemini: 'Gemini', codex: 'Codex' };

function codexModelsMarkup(codex, { open = false } = {}) {
  const info = codex ?? { selected: null, selectedProvider: null, scannedAt: null, models: [] };
  const models = Array.isArray(info.models) ? info.models.map(item => ({ provider: 'codex', ...item })) : [];
  const chosenProvider = info.selected ? (info.selectedProvider ?? 'codex') : null;
  const chosen = info.selected ? models.find(item => item.id === info.selected && item.provider === chosenProvider) : null;
  // Gemini is locked on macOS for now: its models are shown but cannot be chosen, and a saved Gemini choice runs on Codex.
  const locked = !!info.geminiLocked;
  const activeLabel = info.selected && !(locked && chosenProvider === 'gemini')
    ? (providerLabels[chosenProvider] ?? 'AI') + ' · ' + (chosen?.displayName ?? info.selected)
    : 'Mặc định của Codex';
  const summaryLine = '<div class="model-summary"><p>Model đang dùng khi phân tích: ' +
    badge(info.selected ? 'active' : 'info', activeLabel) +
    (info.scannedAt ? ' <span class="subtle">· Quét lúc ' + escape(at(info.scannedAt)) + '</span>' : '') + '</p>' +
    '<div class="actions">' + button('Quét model', 'scan-codex-models', 'secondary', 'id="scan-codex-models"') + '</div></div>' +
    (locked ? '<p class="subtle" data-gemini-locked>Gemini (lệnh agy) tạm khóa trên macOS. Phân tích và lượt đọc ảnh trên máy này dùng Codex.</p>' : '');
  if (!models.length) {
    return summaryLine + '<p class="subtle">Chưa có danh sách model. Bấm Quét model để lấy danh sách model ' +
      (locked ? 'Codex' : 'Gemini và Codex') + ' hiện có trên máy.</p>';
  }
  const renderOption = item => {
    const disabled = locked && item.provider === 'gemini';
    const isChecked = !disabled && info.selected === item.id && chosenProvider === item.provider;
    const value = item.provider + ':' + item.id;
    return '<label class="model-option"><input type="radio" name="model" value="' + escape(value) + '"' +
      (isChecked ? ' checked' : '') + (disabled ? ' disabled' : '') + '><div><div class="model-option-head"><strong>' +
      escape(item.displayName) + '</strong>' + (item.isDefault ? badge('info', 'Mặc định') : '') +
      (isChecked ? badge('active', 'Đang dùng') : '') + '</div>' +
      (item.description ? '<p class="subtle">' + escape(item.description) + '</p>' : '') + '</div></label>';
  };
  const geminiModels = models.filter(item => item.provider === 'gemini');
  const codexModels = models.filter(item => item.provider === 'codex');
  const usesDefault = !info.selected || (locked && chosenProvider === 'gemini');
  const defaultOption = '<label class="model-option"><input type="radio" name="model" value=""' + (usesDefault ? ' checked' : '') + '>' +
    '<div><div class="model-option-head"><strong>Mặc định của Codex</strong>' +
    (usesDefault ? badge('active', 'Đang dùng') : '') + '</div>' +
    '<p class="subtle">Dùng model mặc định theo cấu hình hiện tại của Codex.</p></div></label>';
  const sections = [
    defaultOption,
    geminiModels.length ? '<div class="model-group"><h3 class="model-group-title">Gemini (' + geminiModels.length + ')' +
      (locked ? ' · Tạm khóa trên macOS' : '') + '</h3>' +
      '<div class="model-list">' + geminiModels.map(renderOption).join('') + '</div></div>' : '',
    codexModels.length ? '<div class="model-group"><h3 class="model-group-title">Codex (' + codexModels.length + ')</h3><div class="model-list">' +
      codexModels.map(renderOption).join('') + '</div></div>' : '',
  ].filter(Boolean).join('');
  const parts = [geminiModels.length ? geminiModels.length + ' Gemini' : '', codexModels.length ? codexModels.length + ' Codex' : ''].filter(Boolean).join(' · ');
  return summaryLine + '<details class="model-picker"' + (open ? ' open' : '') + '>' +
    '<summary>Chọn model phân tích (' + models.length + ' model' + (parts ? ' · ' + parts : '') + ')</summary>' +
    '<form class="model-form" data-form="codex-model"><div class="model-list model-scroll" role="radiogroup" aria-label="Danh sách model phân tích">' +
    sections + '</div><div class="actions"><button type="submit" class="button">Lưu model phân tích</button></div></form></details>';
}

const recordChips = (records, references, files) => {
  const offers = (records.promotion ?? 0) - (references ?? 0);
  const items = [offers ? chip(offers, 'ưu đãi') : '', references ? chip(references, 'giá tham khảo') : '',
    records.rate_sheet ? chip(records.rate_sheet, 'bảng giá') : '', records.policy ? chip(records.policy, 'chính sách') : '',
    files ? chip(files, 'tệp gốc') : ''].filter(Boolean);
  return items.length ? chips(items) : '<p class="subtle">Chưa có bản ghi giá hoặc chính sách.</p>';
};

function mailEntries(rows) {
  return rows.map(item => '<article class="entry"><div class="entry-top"><h3>' + escape(item.subject) + '</h3><time>' +
    escape(at(item.received_at)) + '</time></div><p class="subtle">' + escape(item.sender) + '</p>' +
    recordChips(item.records, item.references, item.files.length) +
    '<details><summary>Chi tiết</summary>' +
    (item.properties.length ? '<p>' + escape(item.properties.join(' · ') + (item.moreProperties ? ' · +' + item.moreProperties : '')) + '</p>' : '') +
    '<div class="actions">' + item.files.map(file => button('Tải ' + file.name, 'mail-file', 'outline',
      'data-id="' + file.id + '" data-name="' + escape(file.name) + '"')).join('') +
    (item.hasSource ? button('Mở email nguồn', 'open-mail', 'outline', 'data-id="' + item.id + '"') : '') + '</div>' +
    '</details></article>').join('');
}

function sourceTabs() {
  const current = state.filters.source || 'all';
  return '<div class="segmented" role="group" aria-label="Nguồn dữ liệu" data-tour="source-tabs">' + [['all','Tất cả'],['zalo','Zalo'],['mail','Email']]
    .map(([value, label]) => '<button type="button" class="button ' + (value === current ? '' : 'outline') + '" data-action="source" data-source="' +
      value + '" aria-pressed="' + (value === current) + '">' + label + '</button>').join('') + '</div>';
}

function zaloGroupsPanel() {
  const rows = state.overview.groups.filter(group => group.kind !== 'contact').map(group => cells(
    '<strong>' + escape(group.name) + '</strong>', badge(group.state, group.state === 'active' ? 'Đang theo dõi' : undefined),
    escape(group.supplier), '<span class="numbers">' + group.messages + '</span>', escape(at(group.last_collected_at)),
    button(group.state === 'active' ? 'Tạm dừng' : 'Tiếp tục', group.state === 'active' ? 'pause' : 'resume',
      'outline', 'data-id="' + escape(group.id) + '"'),
  )).join('');
  const count = state.overview.groups.filter(group => group.kind !== 'contact').length;
  return panel('Nhóm Zalo theo dõi định kỳ (' + count + ')',
    rows ? table(['Nhóm','Trạng thái','Nhà cung cấp','Số tin','Lần quét cuối','Thao tác'], rows,'offer-table')
      : empty('Chưa có nhóm nào được cấu hình.'), 'major');
}

// 1–1 chats the user added with Quét người. They are read only by the scan buttons, never by the background round.
function zaloContactsPanel() {
  const contacts = state.overview.groups.filter(group => group.kind === 'contact');
  const rows = contacts.map(group => cells(
    '<strong>' + escape(group.name) + '</strong> <span class="badge contact">Liên hệ</span>',
    badge(group.state, group.state === 'active' ? 'Đang theo dõi' : undefined),
    '<span class="numbers">' + group.messages + '</span>', escape(at(group.last_collected_at)),
    '<div class="actions">' + button(group.state === 'active' ? 'Tạm dừng' : 'Tiếp tục', group.state === 'active' ? 'pause' : 'resume',
      'outline', 'data-id="' + escape(group.id) + '"') + button('Bỏ theo dõi', 'remove', 'outline', 'data-id="' + escape(group.id) + '"') + '</div>',
  )).join('');
  return panel('Liên hệ Zalo 1–1 (' + contacts.length + ')', '<div class="panel-body"><p class="subtle">Liên hệ chỉ được đọc khi bạn bấm các nút quét tin ở Thao tác, ' +
    'không chạy trong quét nền. DIMO không gửi tin hay thả cảm xúc trong các hội thoại này.</p></div>' +
    (rows ? table(['Liên hệ','Trạng thái','Số tin','Lần quét cuối','Thao tác'], rows, 'offer-table')
      : empty('Chưa có liên hệ nào. Bấm Quét người ở Thao tác để chọn.')), 'major', 'zalo-contacts');
}

function gmailPanel(result) {
  const job = result.job;
  const r = job?.result;
  const stored = result.stored;
  const fact = (label, value) => '<div><dt>' + escape(label) + '</dt><dd>' + value + '</dd></div>';
  const facts = '<dl class="facts">' + fact('Hộp thư', escape(result.account ?? 'Chưa cấu hình')) +
    fact('Đã quét tới', escape(result.lastMarkAt ? at(result.lastMarkAt) : 'Chưa có mốc')) +
    fact('Lượt gần nhất', job ? escape(job.label ?? 'Quét Gmail') + ' ' +
      badge(result.scanBusy ? 'running' : job.status) : 'Chưa có') +
    (r ? fact('Phạm vi', escape(at(r.windowStart) + ' – ' + at(r.windowEnd))) : '') + '</dl>';
  const storedChips = chips([chip(stored.mails, 'email đã lưu'), chip(stored.files, 'tệp gốc'),
    chip(stored.records.promotion, 'ưu đãi'), chip(stored.records.rate_sheet, 'bảng giá'), chip(stored.records.policy, 'chính sách')]);
  const sources = result.sources.length ? '<details class="fold"><summary>Nguồn Google Sheets đã lập chỉ mục (' + result.sources.length +
    ')</summary><ul>' + result.sources.map(item => '<li><strong>' + escape(item.provider) + '</strong>' +
      escape((item.title ? ' · ' + item.title : '') + ' · ' + item.tabCount + ' tab') + '</li>').join('') + '</ul></details>' : '';
  return panel('Gmail nhà cung cấp', '<div class="panel-body">' + facts +
    (job?.status === 'failed' ? '<p class="notice warning">' + escape(humanNotice(job.error ?? 'MAIL_SCAN_FAILED')) + '</p>' : '') +
    (r ? '<h3 class="sub">Lượt quét gần nhất</h3>' + mailScanFacts(r) : '') +
    '<h3 class="sub">Đã lưu trong kho</h3>' + storedChips + (r ? mailScanIssues(r) : '') + sources + '</div>', 'cyan');
}

function reportPanel(result) {
  const zalo = [['Số nhóm','groups'],['Tin thu được','collected'],['Tin đã xử lý','processed'],['Bài ưu đãi mới','offer_posts']].map(([label,key]) => cells(label, '<span class="numbers">' + escape(result.counts[key]) + '</span>')).join('');
  const mail = result.mail;
  const email = mail ? [['Email đã nhập','imported'],['Tệp đính kèm','files'],['Ưu đãi','promotions'],['Giá tham khảo','starting_prices'],
    ['Bảng giá TA','rate_sheets'],['Chính sách','policies'],['Lỗi đọc/tải','scan_issues']]
    .map(([label,key]) => cells(label, '<span class="numbers">' + escape(mail.counts[key]) + '</span>')).join('') : '';
  const coverage = (label, value) => '<p class="notice ' + (value === 'no_gaps_recorded' ? 'success' : 'warning') + '">' + label + ': ' +
    (value === 'no_gaps_recorded' ? 'chưa ghi nhận khoảng trống trong kỳ.' : value === 'not_configured' ? 'chưa cấu hình hộp thư.' : 'kỳ này có thể thiếu dữ liệu.') + '</p>';
  return panel('Kết quả trong kỳ', '<div class="panel-body">' + coverage('Zalo', result.coverage) +
    (mail ? coverage('Gmail', mail.coverage) : '<p class="subtle">Email không gắn với nhóm Zalo nên không tính khi lọc theo nhóm.</p>') +
    '<div class="actions" data-tour="report-export">' + button('Tải CSV','csv','secondary') + button('Tải Markdown','md') + button('Tải JSON','json') + '</div></div>' +
    '<div class="report-grid">' + table(['Zalo','Số lượng'], zalo) + (mail ? table(['Email','Số lượng'], email) : '') + '</div>', 'major');
}

// Zalo's composer keeps formatting only for its own rich-text markup, observed on a formatted partner message:
// one rtf-block per line, rtf-text spans with inline styles (bold = font-weight 500, large = 18px, Zalo palette colours).
const zaloColors = { 'nm-title': 'rgb(219, 52, 46)', 'nm-price': 'rgb(21, 168, 95)' };
const zaloStyle = flags => ['white-space: pre-wrap', flags.large && 'font-size: 18px', flags.bold && 'font-weight: 500',
  flags.italic && 'font-style: italic', flags.color && 'color: ' + flags.color].filter(Boolean).join('; ') + ';';

function zaloRuns(node, flags, runs) {
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.data) runs.push({ text: node.data, flags });
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const next = { ...flags };
  if (/^(B|STRONG)$/u.test(node.tagName)) next.bold = true;
  if (/^(I|EM)$/u.test(node.tagName)) next.italic = true;
  for (const [css, color] of Object.entries(zaloColors)) if (node.classList.contains(css)) next.color = color;
  if (node.classList.contains('nm-title')) next.large = true;
  for (const child of node.childNodes) zaloRuns(child, next, runs);
}

// One block per visual line; nested lines created while editing in the box become blocks of their own.
function zaloBlocks(node, blocks = []) {
  const lines = [...node.children].filter(child => child.tagName === 'DIV');
  if (!lines.length) {
    const runs = [];
    zaloRuns(node, {}, runs);
    blocks.push(runs);
    return blocks;
  }
  for (const child of node.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'DIV') zaloBlocks(child, blocks);
    else if (child.nodeType === Node.TEXT_NODE && child.data.trim()) blocks.push([{ text: child.data, flags: {} }]);
  }
  return blocks;
}

function zaloHtml(root) {
  const span = run => '<span data-text="true" data-z-element-type="rtf-text" style="' + zaloStyle(run.flags) + '">' +
    escape(run.text) + '</span>';
  return '<div class="editor-input" data-component="rtf-container">' + zaloBlocks(root).map(runs =>
    '<div data-component="rtf-block" style="white-space: pre-wrap;">' +
      (runs.some(run => run.text.trim()) ? runs.map(span).join('') : '<br>') + '</div>').join('') + '</div>';
}
const indent = '&nbsp;&nbsp;&nbsp;';

function noticeMessage(notice) {
  const line = (content, css = '') => '<div class="nm-line' + (css ? ' ' + css : '') + '">' + content + '</div>';
  const readOnly = text => '<div class="nm-info" contenteditable="false">' + indent + escape(text) + '</div>';
  if (notice.state === 'no_new') {
    return line('<b class="nm-title">' + escape(notice.heading) + '</b>') + line('<i>' + escape(notice.empty) + '</i>');
  }
  return line('<b class="nm-title">' + escape(notice.heading) + '</b>') + notice.offers.map(item => {
    const dates = [item.booking ? '<i>' + escape(item.booking) + '</i>' : '', item.stay ? escape(item.stay) : ''].filter(Boolean).join(' · ');
    return line('<br>') +
      line('🏨 <b>' + escape(item.number + '. ' + item.property) + '</b>' + (item.title ? '<i> — ' + escape(item.title) + '</i>' : '')) +
      (item.amount ? line('💰 <b class="nm-price">' + escape(item.amount) + '</b>') : '') + (dates ? line('📅 ' + dates) : '') + readOnly(item.sourceLine);
  }).join('') + (notice.more ? line('<br>') + line('<i>' + escape('… và ' + notice.more + ' ưu đãi khác.') + '</i>') : '');
}

// Builds the clipboard copy: read-only lines are dropped; HTML follows Zalo's rich-text markup, plain text has the icons.
function noticeClipboard(box) {
  const clone = box.cloneNode(true);
  for (const node of clone.querySelectorAll('.nm-info')) node.remove();
  const holder = document.createElement('div');
  holder.className = 'nm-offscreen';
  holder.append(clone);
  document.body.append(holder);
  // Plain text: non-breaking spaces at a line start become normal spaces, and at most one blank line is kept.
  const text = clone.innerText.replace(/^\u00a0+/gmu, spaces => ' '.repeat(spaces.length))
    .replace(/\n{3,}/gu, '\n\n').replace(/\n+$/u, '');
  holder.remove();
  return { text, html: zaloHtml(clone) };
}

function dailyNoticePanel(notice) {
  if (!notice) return '';
  const scanChip = (name, scan) => scan.configured
    ? '<span>' + escape(name + ': ' + (scan.today ? 'đã quét lúc ' + at(scan.lastAt) : 'chưa quét hôm nay')) + '</span>' : '';
  const status = { new: ['active', (notice.offers.length) + ' ưu đãi mới'], no_new: ['info', 'Không có gì mới'],
    not_scanned: ['unknown', 'Chưa quét'] }[notice.state];
  const copy = extra => '<div class="actions" data-tour="notice-copy">' + button('Sao chép thông báo', 'copy-notice', 'secondary', 'id="copy-notice" ' + extra) + '</div>';
  const body = notice.state === 'not_scanned'
    ? '<p class="notice warning">' + escape(notice.reminder) + '</p>' + copy('disabled')
    : (notice.info?.pending ? '<p class="notice warning">' + escape(notice.info.pending) + ' Thông báo chỉ gồm nguồn đã quét.</p>' : '') +
      '<p class="subtle">Nội dung sao chép (có thể sửa trước khi sao chép). Dòng chữ xám chỉ để xem, không được sao chép.</p>' +
      '<div id="daily-notice-message" class="notice-message" data-tour="notice-editor" contenteditable="true" role="textbox" aria-multiline="true" ' +
      'aria-label="Nội dung thông báo" spellcheck="false">' + noticeMessage(notice) + '</div>' +
      (notice.info?.total ? '<p class="subtle notice-total">' + escape(notice.info.total) + '</p>' : '') + copy('');
  return panel('Thông báo ưu đãi hôm nay · ' + day(notice.date), '<div class="panel-body">' +
    '<div class="notice-status" data-tour="notice-status">' + badge(status[0], status[1]) + chips([scanChip('Zalo', notice.scans.zalo), scanChip('Gmail', notice.scans.gmail)]) +
    '</div>' + body + '</div>', 'major', 'daily-notice');
}

const hotelReviewLabels = { any:'Cần duyệt', rates:'Cần duyệt bảng giá', contracts:'Cần duyệt hợp đồng gợi ý', maps:'Cần duyệt Google Maps', done:'Không còn gì cần duyệt' };
const hotelDataLabels = { 'has-rates':'Có bảng giá', 'no-rates':'Chưa có bảng giá', 'no-contract':'Chưa có hợp đồng', 'no-album':'Chưa có album ảnh' };
const hotelFilterNames = ['term','province','review','has'];
const hotelsFiltered = () => hotelFilterNames.some(name => state.filters[name]);

function hotelFilters(facets = {}) {
  const pick = (name, label, all, options) => '<label>' + label + '<select name="' + name + '"><option value="">' + all + '</option>' +
    options.map(([value, text, count]) => '<option value="' + escape(value) + '"' + (state.filters[name] === value ? ' selected' : '') + '>' +
      escape(text) + ' (' + (count ?? 0) + ')</option>').join('') + '</select></label>';
  const provinces = (facets.provinces ?? []).map(({ value, count }) => [value, value === 'none' ? 'Chưa rõ tỉnh thành' : value, count]);
  // The chosen province stays listed when its last hotel was renamed or merged away.
  if (state.filters.province && !provinces.some(([value]) => value === state.filters.province)) provinces.push([state.filters.province, state.filters.province, 0]);
  return '<form class="filters" data-form="filter" data-auto-submit data-tour="filters">' +
    '<label class="wide">Tìm khách sạn<input type="search" name="term" maxlength="120" value="' + escape(state.filters.term ?? '') +
    '" placeholder="Tên, tỉnh thành, địa chỉ, điện thoại"></label>' +
    pick('review', 'Việc cần duyệt', 'Tất cả', Object.entries(hotelReviewLabels).map(([value, text]) => [value, text, facets.review?.[value]])) +
    pick('province', 'Tỉnh / thành', 'Tất cả', provinces) +
    pick('has', 'Dữ liệu', 'Tất cả', Object.entries(hotelDataLabels).map(([value, text]) => [value, text, facets.has?.[value]])) +
    '<button class="button" type="submit">Tìm</button>' +
    (hotelsFiltered() ? button('Bỏ lọc', 'clear-filters') : '') + '</form>';
}

function hotelsPage(result) {
  const rows = result.rows ?? [];
  const all = result.all ?? [];
  const optionLabel = item => item.name + (item.province_city ? ' · ' + item.province_city : '') +
    (item.promotion_count ? ' (' + item.promotion_count + ' ưu đãi)' : '');
  const options = all.map(item => '<option value="' + item.id + '">' + escape(optionLabel(item)) + '</option>').join('');
  // While filtering, the matching hotels come first; merging is back once the filters are cleared.
  const mergePanel = all.length >= 2 && !hotelsFiltered()
    ? panel('Gộp hồ sơ khách sạn trùng', '<div class="panel-body"><p class="subtle">Khi hai hồ sơ cục bộ là cùng một khách sạn, hãy gộp hồ sơ trùng vào hồ sơ chính. Mọi ưu đãi, bằng chứng và hợp đồng sẽ được chuyển sang hồ sơ giữ lại.</p>' +
      '<form class="filters hotel-merge-form" data-form="property-merge">' +
      '<label class="wide">Hồ sơ trùng (sẽ gộp đi)<select name="sourceId" required>' + options + '</select></label>' +
      '<label class="wide">Hồ sơ giữ lại<select name="targetId" required>' + options + '</select></label>' +
      '<button class="button secondary" type="submit">Gộp khách sạn</button></form></div>', 'cyan')
    : '';
  const cards = rows.map(item => {
    const facts = [
      item.province_city ? ['Tỉnh / thành', item.province_city] : null,
      item.star_rating ? ['Hạng sao', item.star_rating + '★'] : null,
      item.phone ? ['Điện thoại', item.phone] : null,
      item.email ? ['Email', item.email] : null,
      item.address ? ['Địa chỉ', item.address] : null,
      item.website_url ? ['Trang web', item.website_url] : null,
    ].filter(Boolean);
    const meta = facts.length
      ? '<dl class="facts hotel-facts">' + facts.map(([label, value]) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join('') + '</dl>'
      : '<p class="subtle">Chưa có thông tin chi tiết (địa chỉ, hạng sao, điện thoại) từ tin nguồn.</p>';
    const evList = (item.evidence ?? []).map(ev => '<li><strong>' + escape(ev.group_name ?? 'Tin nguồn') + '</strong>' +
      (ev.sent_at ? ' · <time>' + escape(at(ev.sent_at)) + '</time>' : '') +
      '<p class="quote">' + emphasize(ev.excerpt) + '</p></li>').join('');
    const editForm = '<form class="hotel-form" data-form="property-update">' +
      '<input type="hidden" name="id" value="' + item.id + '">' +
      '<label>Tên khách sạn<input name="name" required maxlength="200" value="' + escape(item.name) + '"></label>' +
      '<label>Tỉnh / thành phố<input name="province_city" maxlength="200" value="' + escape(item.province_city ?? '') + '"></label>' +
      '<label>Hạng sao (1–5)<select name="star_rating"><option value="">Chưa rõ</option>' +
      [1,2,3,4,5].map(n => '<option value="' + n + '"' + (item.star_rating === n ? ' selected' : '') + '>' + n + ' sao</option>').join('') + '</select></label>' +
      '<label>Điện thoại<input name="phone" maxlength="100" value="' + escape(item.phone ?? '') + '"></label>' +
      '<label>Email<input name="email" type="email" maxlength="200" value="' + escape(item.email ?? '') + '"></label>' +
      '<label>Trang web<input name="website_url" type="url" maxlength="500" value="' + escape(item.website_url ?? '') + '"></label>' +
      '<label class="wide">Địa chỉ<input name="address" maxlength="500" value="' + escape(item.address ?? '') + '"></label>' +
      '<div class="actions"><button type="submit" class="button">Lưu thông tin</button></div></form>';
    const waiting = [
      item.review?.rates ? item.review.rates + ' bảng giá' : '',
      item.review?.contracts ? item.review.contracts + ' hợp đồng gợi ý' : '',
      item.review?.maps ? 'Google Maps' : '',
    ].filter(Boolean).join(', ');
    return '<article class="entry hotel-card" data-property-id="' + item.id + '">' +
      '<div class="entry-top"><h3>' + escape(item.name) +
      (item.star_rating ? ' ' + badge('info', item.star_rating + '★') : '') + (waiting ? ' ' + badge('warning', 'Cần duyệt: ' + waiting) : '') + '</h3>' +
      '<div class="actions">' + chips([chip(item.promotion_count, 'ưu đãi'), item.contract_count ? chip(item.contract_count, 'hợp đồng') : '']) +
      '<button type="button" class="button outline" data-dimo-action="open-v3-export" data-property-id="' + item.id + '">Xuất CSV v3</button>' +
      '<button type="button" class="button outline" data-dimo-action="open-contract-push" data-property-id="' + item.id + '">Đẩy hợp đồng lên DIMO</button></div></div>' +
      '<div class="hotel-card-body">' + meta +
      (evList ? '<details class="fold"><summary>Bằng chứng nguồn (' + item.evidence.length + ')</summary><ul>' + evList + '</ul></details>' : '') +
      hotelMapsMarkup(item) + hotelAlbumMarkup(item) + hotelRatesMarkup(item) +
      hotelContractsMarkup(item, result.contractCandidates ?? []) +
      '<details class="fold"><summary>Sửa thông tin hồ sơ</summary>' + editForm + '</details>' +
      '</div></article>';
  }).join('');
  return hotelFilters(result.facets) +
    '<div class="actions"><button type="button" class="button outline" data-dimo-action="open-v3-export">Xuất CSV v3 cho DIMO</button></div>' +
    '<div class="stack">' + mergePanel +
    panel('Hồ sơ khách sạn cục bộ (' + (result.total ?? rows.length) + (hotelsFiltered() ? '/' + all.length : '') + ')',
      (cards ? '<div class="hotel-list">' + cards + '</div>' : empty(hotelsFiltered() ? 'Không có khách sạn nào khớp bộ lọc. Bấm Bỏ lọc để xem lại tất cả.' : 'Chưa có hồ sơ khách sạn nào. Hồ sơ tự được tạo khi phân tích ưu đãi hoặc thông tin khách sạn.')) +
      pager(result.next), 'major') + '</div>';
}

function pageMarkup(result) {
  if (state.view === 'operations') {
    const controls='<div class="panel-body"><div class="actions">' + ['catalog','contacts','next','history','saved'].map(kind=>
      button(scanKinds[kind],'manual-scan',listScan(kind)?'secondary':'outline','data-scan-kind="'+kind+'"')).join('') +
      button('Chọn nhóm từ lượt quét','scan-catalog','outline','id="show-scan-catalog" hidden') + '</div>' +
      '<div id="zalo-scene" class="scene-slot"></div>' +
      '<div id="manual-scan-status" class="scan-progress" role="status"></div><div id="manual-scan-errors"></div></div>';
    const mailControls='<div class="panel-body"><p class="subtle">Hộp thư: <strong>' +
      escape(result.mailAccount ?? 'Chưa cấu hình') + '</strong> · <span id="mail-last-mark">' +
      escape(result.mailLastMark?.at ? 'Mốc quét gần nhất: ' + at(result.mailLastMark.at) : 'Chưa có mốc quét trước') +
      '</span></p><div class="actions">' +
      button('Quét trong ngày','mail-scan','secondary','id="mail-scan-today" data-mail-mode="today"') +
      button('Quét tiếp','mail-scan','outline','id="mail-scan-next" data-mail-mode="next"') +
      button('Quét tùy chỉnh','mail-scan-custom','outline','id="mail-scan-custom"') +
      button('Mở Gmail DIMO','open-work-gmail','outline','id="open-work-gmail"') + '</div>' +
      '<div id="mail-scene" class="scene-slot"></div>' +
      '<div id="mail-scan-status" class="scan-progress" role="status"></div></div>';
    const codex='<div id="codex-models-panel" class="panel-body">' + codexModelsMarkup(result.codex) + '</div>';
    const dimoBody = '<div id="dimo-sync-body" class="panel-body">' + dimoSyncPanelBody(dimoState.status, dimoState.lastPush, {
      pushing: dimoState.pushing, progress: dimoState.progress, error: dimoState.error, promoTypeLabels,
    }) + '</div>';
    return '<div class="stack">' + dailyNoticePanel(result.notice) +
      panel('Đồng bộ lên DIMO', dimoBody, 'major', 'dimo-sync') +
      panel('Khách sạn cần tìm giá năm mới', '<div class="panel-body"><div class="actions">' +
        button('Đọc nhãn hạn giá từ DIMO', 'dimo-price-labels', 'outline', 'id="dimo-price-labels-load"' +
          (dimoState.priceLabels?.supported === false ? ' disabled' : '')) + '</div>' +
        '<div id="dimo-price-labels">' + priceLabelsMarkup(dimoState.priceLabels) + '</div></div>', 'cyan', 'dimo-price-labels') +
      '<div id="drive-connection"></div>' +
      panel('Quét Zalo theo yêu cầu',controls,'major','zalo-scan') +
      analysisPanel(result) + visionPanel(result.vision) +
      panel('Quét Gmail nhà cung cấp',mailControls,'major','gmail-scan') +
      panel('Model phân tích',codex,'cyan','ai-model') + '</div>';
  }
  if (state.view === 'offers') return offers(result);
  if (state.view === 'offer-posts') return offerPostsPageMarkup(result, { filter: state.filters.state ?? '' });
  if (state.view === 'hotels') return hotelsPage(result);
  if (state.view === 'dimo-pending') {
    return dimoPendingPageMarkup(result, {
      tab: dimoState.pendingTab, selectedIds: dimoState.selectedPending,
      hotelSearch: dimoState.hotelSearch, promoTypeLabels,
    });
  }
  if (state.view === 'rates') return ratePage(result);
  if (state.view === 'groups') {
    return '<div class="stack">' + panel('Lượt quét Zalo theo tuần', scannedGroups(state.overview.weeklyScan), 'cyan') +
      gmailPanel(result) + zaloGroupsPanel() + zaloContactsPanel() + '</div>';
  }
  if (state.view === 'messages') {
    const source = result.source ?? 'all';
    const zaloEntries = result.rows.map(item =>
      '<article class="entry"><div class="entry-top"><h3>' + escape(sourceName(item.group_id)) +
      '</h3><time>' + escape(at(item.sent_at)) + '</time></div><details><summary>Xem nội dung</summary><p class="quote">' +
      emphasize(item.body ?? 'Tin này chưa có văn bản lưu.') + '</p></details></article>').join('');
    const mailRows = result.mail?.rows ?? [];
    const zaloPanel = panel('Tin Zalo', (zaloEntries || empty('Không tìm thấy tin Zalo theo bộ lọc.')) + (source === 'zalo' || source === 'all' ? pager(result.next) : ''), 'major');
    const mailPanel = panel('Email nhà cung cấp', (mailEntries(mailRows) || empty('Không tìm thấy email theo bộ lọc.')) +
      (source === 'mail' ? pager(result.mail?.next) : result.mail?.next ? '<div class="table-footer">' +
        button('Xem tất cả email', 'source', 'outline', 'data-source="mail"') + '</div>' : ''), 'cyan');
    return sourceTabs() + filters(source === 'mail' ? ['term','from','through'] : ['term','group','from','through']) +
      '<div class="stack">' + (source !== 'mail' ? zaloPanel : '') + (source === 'all' && result.mail ? mailPanel : '') +
      (source === 'mail' ? mailPanel : '') + '</div>';
  }
  if (state.view === 'expired') {
    const rows = result.rows.map(item => cells(
      '<strong>' + escape(item.property) + '</strong><p>' + escape(item.title) + '</p>',
      badge('expired', item.archived_at ? 'Đã lưu trữ' : 'Hết hạn'), escape(day(item.expires_on)),
      '<div class="actions">' + button('Xem nguồn','history','outline','data-id="' + item.id + '"') +
      button(item.archived_at ? 'Khôi phục' : 'Lưu trữ',item.archived_at ? 'restore' : 'archive','secondary',
        'data-id="' + item.id + '" data-version="' + item.version + '"') + '</div>',
    )).join('');
    const showMail = !state.filters.archived && !state.filters.group && !state.filters.after;
    const mailExpired = result.mailExpired ?? [];
    return filters(['group','archived']) + '<div class="stack">' +
      panel(state.filters.archived ? 'Ưu đãi Zalo đã lưu trữ' : 'Ưu đãi Zalo hết hạn',
        (rows ? table(['Khách sạn / ưu đãi','Trạng thái','Hết hạn','Thao tác'],rows,'offer-table')
          : empty('Chưa có ưu đãi trong mục này.')) + pager(result.next), 'major') +
      (showMail ? panel('Ưu đãi email hết hạn (' + mailExpired.length + ')', mailExpired.length
        ? mailOfferList(mailExpired, { expired: true }) : empty('Chưa có ưu đãi email hết hạn.'), 'cyan') : '') + '</div>';
  }
  const gapRows = result.gaps.map(g => cells(escape(at(g.started_at)),escape(at(g.ended_at)),escape(humanNotice(g.reason)))).join('');
  const mailGaps = (result.mail?.gaps ?? []).map(code => '<li>' + escape(humanNotice(code)) + '</li>').join('');
  return filters(['from','through','group']) + '<div class="stack">' + reportPanel(result) +
    panel('Khoảng gián đoạn', (gapRows ? table(['Bắt đầu','Kết thúc','Lý do'], gapRows) : empty('Zalo: không có khoảng gián đoạn được ghi nhận.')) +
      (mailGaps ? '<div class="panel-body"><h3 class="sub">Gmail</h3><ul>' + mailGaps + '</ul></div>' : '')) +
    '</div>';
}

async function refresh() {
  const version = ++state.version;
  const refreshButton = byId('refresh');
  refreshButton.disabled = true;
  content.setAttribute('aria-busy','true');
  content.innerHTML = empty('Đang tải dữ liệu cục bộ…');
  try {
    const overview = await read('overview');
    if (version !== state.version) return;
    state.overview = overview;
    byId('sidebar-date').textContent = 'Ngày dữ liệu ' + day(overview.today);
    const collector = byId('collector');
    const [label,tone] = statusLabels[overview.collector] ?? ['Chưa rõ','info'];
    collector.textContent = 'Quét nền Zalo · ' + label;
    collector.className = 'badge ' + tone;
    if (state.view === 'report') state.filters.from ??= overview.today;
    updatePendingBadge(overview.dimoPending ?? 0);
    const result = state.view === 'dimo-pending'
      ? await (await request('/api/dimo/pending')).json()
      : await read(state.view === 'operations' ? 'scan' : state.view, state.filters);
    if (version !== state.version) return;
    state.data = result;
    if (state.view === 'dimo-pending') {
      dimoState.pending = result;
      updatePendingBadge(result.items?.length ?? 0);
    }
    content.innerHTML = pageMarkup(result);
    if (state.view === 'offers') compare();
    if (state.view === 'offer-posts') loadOfferImages();
    if (state.view === 'operations') { applyScanStatus(result); pollScan(result); void loadDimoStatus(); void loadDriveConnection(); }
    maybeStartTour();
  } catch (error) {
    if (version !== state.version) return;
    content.innerHTML = empty('Dữ liệu chưa sẵn sàng.');
    announce(displayError(error),'error');
  } finally {
    if (version === state.version) {
      refreshButton.disabled = false;
      content.setAttribute('aria-busy','false');
    }
  }
}

function show(view, push = false) {
  clearTimeout(scanTimer);
  state.view = view;
  state.filters = {};
  state.selected.clear();
  state.differencesOnly = false;
  announce('');
  if (push) history.pushState(null, '', '#' + view);
  const [title,subtitle] = views[view];
  byId('heading').textContent = title;
  byId('subtitle').textContent = subtitle;
  for (const item of nav) {
    if (view === item.dataset.view) item.setAttribute('aria-current','page');
    else item.removeAttribute('aria-current');
  }
  void refresh();
}

for (const item of nav) item.addEventListener('click', () => {
  if (state.view !== item.dataset.view) show(item.dataset.view, true);
});
window.addEventListener('popstate', () => show(startPage()));
byId('refresh').addEventListener('click', () => { announce(''); void refresh(); });
content.addEventListener('submit', async event => {
  if (event.target.dataset.form === 'codex-model') {
    event.preventDefault();
    const form = event.target;
    const raw = new FormData(form).get('model');
    let provider = null;
    let model = null;
    if (typeof raw === 'string' && raw) {
      const sep = raw.indexOf(':');
      if (sep > 0 && Object.hasOwn(providerLabels, raw.slice(0, sep))) {
        provider = raw.slice(0, sep);
        model = raw.slice(sep + 1);
      } else {
        model = raw;
      }
    }
    if (event.submitter) event.submitter.disabled = true;
    try {
      const codex = await (await request('/api/codex-models/select', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, provider, confirmed: true }),
      })).json();
      if (state.data) state.data.codex = codex;
      const box = byId('codex-models-panel');
      if (box) box.innerHTML = codexModelsMarkup(codex);
      const prov = codex.selectedProvider ?? 'codex';
      const chosen = codex.selected ? codex.models.find(item => item.id === codex.selected && (item.provider ?? 'codex') === prov)?.displayName ?? codex.selected : null;
      announce(chosen ? 'Đã chọn model ' + (providerLabels[prov] ?? 'AI') + ' · ' + chosen + ' để dùng khi phân tích.' : 'Đã chuyển về model mặc định của Codex.', 'success');
    } catch (error) { if (form.isConnected) announce(displayError(error), 'error'); }
    finally { if (event.submitter?.isConnected) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'rate-source') {
    event.preventDefault();
    const form = event.target;
    if (event.submitter) event.submitter.disabled = true;
    try {
      await request('/api/rate-source',{ method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify(Object.fromEntries(new FormData(form))) });
      if (form.isConnected) { await refresh(); announce('Đã lưu nguồn bảng giá.','success'); }
    } catch(error) { if(form.isConnected) announce(displayError(error),'error'); }
    finally { if (event.submitter) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'property-update') {
    event.preventDefault();
    const form = event.target;
    const raw = Object.fromEntries(new FormData(form));
    const payload = {
      id: Number(raw.id),
      name: raw.name,
      province_city: raw.province_city || null,
      address: raw.address || null,
      phone: raw.phone || null,
      email: raw.email || null,
      star_rating: raw.star_rating ? Number(raw.star_rating) : null,
      website_url: raw.website_url || null,
      confirmed: true,
    };
    if (event.submitter) event.submitter.disabled = true;
    try {
      await request('/api/properties/update', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload) });
      if (form.isConnected) { await refresh(); announce('Đã cập nhật hồ sơ khách sạn.', 'success'); }
    } catch (error) { if (form.isConnected) announce(displayError(error), 'error'); }
    finally { if (event.submitter?.isConnected) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'property-album') {
    event.preventDefault();
    const form = event.target;
    const raw = Object.fromEntries(new FormData(form));
    const problem = albumFieldError(raw.gdrive_album_url);
    const errorLine = form.querySelector('[data-album-error]');
    if (problem) { errorLine.textContent = problem; errorLine.hidden = false; return; }
    if (event.submitter) event.submitter.disabled = true;
    try {
      await request('/api/properties/album', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: Number(raw.id), gdrive_album_url: raw.gdrive_album_url.trim() || null, confirmed: true }) });
      if (form.isConnected) { await refresh(); announce('Đã lưu link album ảnh.', 'success'); }
    } catch (error) { if (form.isConnected) announce(displayError(error), 'error'); }
    finally { if (event.submitter?.isConnected) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'property-maps') {
    event.preventDefault();
    const form = event.target;
    const raw = Object.fromEntries(new FormData(form));
    if (event.submitter) event.submitter.disabled = true;
    try {
      await request('/api/properties/maps', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: Number(raw.id), google_maps_url: raw.google_maps_url || null, confirmed: true }) });
      if (form.isConnected) { await refresh(); announce('Đã lưu link Google Maps.', 'success'); }
    } catch (error) { if (form.isConnected) announce(displayError(error), 'error'); }
    finally { if (event.submitter?.isConnected) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'dimo-connect') {
    event.preventDefault();
    await submitDimoConnect(event.target, { inPreflight: false });
    return;
  }
  if (event.target.dataset.form === 'contract-attach') {
    event.preventDefault();
    const form = event.target;
    const raw = Object.fromEntries(new FormData(form));
    const [sourceKind, fileId] = String(raw.fileRef ?? '').split(':');
    if (!sourceKind || !fileId) return;
    if (event.submitter) event.submitter.disabled = true;
    try {
      const saved = await (await request('/api/contracts/confirm', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          propertyId: Number(raw.propertyId), sourceKind, fileId: Number(fileId),
          contractNumber: raw.contractNumber || null, validFrom: raw.validFrom || null, validTo: raw.validTo || null,
          confirmed: true,
        }),
      })).json();
      await refresh();
      announce(saved.formatCheck?.ok
        ? 'Đã xác nhận tệp hợp đồng cho khách sạn.'
        : 'Đã lưu hợp đồng nhưng cần đổi định dạng: ' + saved.formatCheck.message,
        saved.formatCheck?.ok ? 'success' : 'warning');
    } catch (error) { announce(displayError(error), 'error'); }
    finally { if (event.submitter?.isConnected) event.submitter.disabled = false; }
    return;
  }
  if (event.target.dataset.form === 'property-merge') {
    event.preventDefault();
    const raw = Object.fromEntries(new FormData(event.target));
    const sourceId = Number(raw.sourceId);
    const targetId = Number(raw.targetId);
    if (!sourceId || !targetId || sourceId === targetId) {
      announce('Hãy chọn hai hồ sơ khách sạn khác nhau để gộp.', 'warning');
      return;
    }
    const all = state.data?.all ?? [];
    const source = all.find(item => item.id === sourceId);
    const target = all.find(item => item.id === targetId);
    pendingAction = { action: 'property-merge', sourceId, targetId };
    byId('confirm-text').textContent = 'Gộp hồ sơ "' + (source?.name ?? sourceId) + '" vào "' + (target?.name ?? targetId) +
      '"? Toàn bộ ưu đãi, bằng chứng và hợp đồng sẽ chuyển sang hồ sơ giữ lại và xóa hồ sơ trùng.';
    byId('confirm-button').className = 'button';
    dialog.returnValue = '';
    dialog.showModal();
    return;
  }
  if (event.target.dataset.form !== 'filter') return;
  event.preventDefault();
  state.filters = { ...Object.fromEntries(new FormData(event.target)), ...(state.filters.source ? { source: state.filters.source } : {}) };
  state.selected.clear();
  announce('');
  void refresh();
});
content.addEventListener('change', ({ target }) => {
  if (target instanceof HTMLSelectElement && target.form?.hasAttribute('data-auto-submit')) return target.form.requestSubmit();
  if (target.hasAttribute('data-pending-select')) {
    const id = target.dataset.pendingSelect;
    if (target.checked) dimoState.selectedPending.add(id);
    else dimoState.selectedPending.delete(id);
    if (state.view === 'dimo-pending') renderPendingView();
    return;
  }
  if (target.hasAttribute('data-pending-select-all')) {
    const items = (dimoState.pending?.items ?? []).filter(item => item.kind === dimoState.pendingTab && item.kind !== 'hotel_album' &&
      Array.isArray(item.actions) && (item.actions.includes('OVERWRITE') || item.actions.includes('REPLACE')));
    for (const item of items) {
      if (target.checked) dimoState.selectedPending.add(item.pending_id);
      else dimoState.selectedPending.delete(item.pending_id);
    }
    if (state.view === 'dimo-pending') renderPendingView();
    return;
  }
  if (target.hasAttribute('data-differences')) {
    state.differencesOnly = target.checked;
    for (const row of byId('comparison').querySelectorAll('[data-same]')) row.hidden = target.checked;
    return;
  }
  if (!target.hasAttribute('data-compare')) return;
  const item = state.data.rows.find(row => row.id === Number(target.dataset.compare));
  if (!item) return;
  const [first] = state.selected.values();
  if (target.checked && first && (state.selected.size >= 2 || !item.property ||
      normalized(item.property) !== normalized(first.property) ||
      normalized(item.supplier || item.group_id) === normalized(first.supplier || first.group_id))) {
    target.checked = false;
    announce('Chọn tối đa hai ưu đãi của cùng khách sạn từ hai nguồn khác nhau.','warning');
    return;
  }
  if (target.checked) state.selected.set(item.id,item);
  else state.selected.delete(item.id);
  announce('');
  compare();
});

const confirmations = {
  archive: 'Chuyển ưu đãi hết hạn vào lưu trữ? Tin nguồn và lịch sử được giữ lại.',
  restore: 'Đưa ưu đãi ra khỏi lưu trữ?',
  pause: 'Tạm dừng theo dõi hội thoại này?',
  resume: 'Tiếp tục theo dõi hội thoại này theo cấu hình đã có?',
  remove: 'Bỏ theo dõi liên hệ này? DIMO sẽ không mở hội thoại này nữa. Tin đã lưu vẫn ở trong kho trên máy.',
};
let pendingAction;
const installLabels = { codex: 'Cài Codex CLI', gemini: 'Cài Gemini', deps: 'Cài thư viện' };
const installNames = { codex: 'Codex CLI', gemini: 'Gemini (lệnh agy)', deps: 'thư viện DIMO' };
const terminalName = /mac/iu.test(navigator.userAgentData?.platform || navigator.platform || '') ? 'Terminal' : 'PowerShell';

async function openToolInstaller({ tool, control }) {
  control.disabled = true;
  try {
    await request('/api/tools/install', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, confirmed: true }) });
    // Kept in the preflight state so a check that is still running does not overwrite it.
    preflightState.installNotice = 'Đã mở cửa sổ cài ' + (installNames[tool] ?? 'công cụ') + '. Cài xong, quay lại đây và bấm Thử lại.';
    renderPreflight();
  } catch (error) {
    byId('preflight-caption').textContent = displayError(error);
  } finally { control.disabled = false; }
}

function confirmAction(action, id, version) {
  pendingAction = { action, id: ['pause','resume','remove'].includes(action) ? id : Number(id), confirmed: true };
  if (action === 'archive') pendingAction.version = Number(version);
  byId('confirm-text').textContent = confirmations[action];
  byId('confirm-button').className = action === 'archive' ? 'button destructive' : 'button';
  dialog.returnValue = '';
  dialog.showModal();
}

dialog.addEventListener('close', async () => {
  const action = pendingAction;
  pendingAction = null;
  if (dialog.returnValue !== 'confirm' || !action) return;
  try {
    if(action.action==='manual-scan') { await startScan(action.kind); return; }
    if(action.action==='vision-continue') { await startVision(); return; }
    if(action.action==='analysis-continue') { await startAnalysis(); return; }
    if(action.action==='install-tool') { await openToolInstaller(action); return; }
    if(action.action==='property-merge') {
      const merged = await (await request('/api/properties/merge', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId: action.sourceId, targetId: action.targetId, confirmed: true }) })).json();
      await refresh();
      announce('Đã gộp hồ sơ khách sạn và chuyển ' + (merged.movedPromotions ?? 0) + ' ưu đãi.', 'success');
      return;
    }
    if(action.action==='dimo-disconnect') {
      const status = await (await request('/api/dimo/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: true }) })).json();
      dimoState.status = status;
      dimoState.lastPush = null;
      dimoState.connectError = null;
      dimoState.error = null;
      renderDimoSyncBox();
      renderPreflightDimo();
      announce('Đã xóa khóa API DIMO khỏi máy này.', 'info');
      return;
    }
    if(action.action==='dimo-batch-decide') {
      const reply = await (await request('/api/dimo/decide-batch', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisions: action.decisions, confirmed: true }) })).json();
      const staleCount = (reply.items ?? []).filter(item => item.error?.error === 'STALE').length;
      const okCount = (reply.items ?? []).filter(item => Array.isArray(item.results)).length;
      const refused = (reply.items ?? []).filter(item => item.error && item.error.error !== 'STALE');
      dimoState.selectedPending.clear();
      dimoState.pending = { ...(dimoState.pending ?? {}), items: reply.pending ?? [], offline: false };
      updatePendingBadge(dimoState.pending.items.length);
      if (state.view === 'dimo-pending') renderPendingView();
      const refusedText = refused.length ? ' · DIMO chưa nhận ' + refused.length + ' mục: ' + [...new Set(refused.map(item =>
        item.error.message && !looksLikeCode(item.error.message) ? item.error.message : 'mã ' + (item.error.error ?? 'không rõ')))].slice(0, 3).join('; ') : '';
      announce('Đã xử lý ' + okCount + ' mục' + (staleCount ? ' · ' + staleCount + ' mục vừa thay đổi trên DIMO cần xem lại' : '') + refusedText + '.',
        refused.length ? 'error' : staleCount ? 'warning' : 'success');
      return;
    }
    await request('/api/action', { method:'POST', headers:{ 'content-type':'application/json' }, body: JSON.stringify(action) });
    await refresh();
    announce('Đã cập nhật dữ liệu cục bộ.','success');
  } catch (error) { announce(displayError(error),'error'); }
});

async function startMailScan(spec) {
  const job = await (await request('/api/mail-scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...spec, confirmed: true }),
  })).json();
  if (state.data) state.data.mailScan = job;
  applyMailScanStatus(state.data ?? { mailScan: job });
  pollScan({...state.data, mailScan: job});
  announce(job.queuedNext
    ? 'Đang có lượt quét Gmail chạy nền. Hệ thống đã xếp hàng thêm 1 lượt quét tiếp theo.'
    : 'Đã bắt đầu ' + (job.label ?? 'quét Gmail').toLowerCase() + ' chạy nền.', 'info');
}

function updateMailCustomWarning() {
  if (!mailCustomUnit || !mailCustomValue || !mailCustomWarning) return;
  const unit = mailCustomUnit.value === 'hours' ? 'hours' : 'days';
  const maxVal = unit === 'hours' ? 720 : 30;
  mailCustomValue.max = String(maxVal);
  const raw = Number(mailCustomValue.value);
  const valid = Number.isInteger(raw) && raw >= 1 && raw <= maxVal;
  const totalHours = valid ? (unit === 'days' ? raw * 24 : raw) : 0;
  const veryHeavy = valid && totalHours > 336;
  const heavy = valid && totalHours > 168 && totalHours <= 336;

  if (!valid) {
    mailCustomWarning.className = 'notice error';
    mailCustomWarning.textContent = unit === 'days'
      ? 'Nhập số ngày từ 1 đến 30.'
      : 'Nhập số giờ từ 1 đến 720.';
    mailCustomAckWrap.hidden = true;
    mailCustomSubmit.disabled = true;
    return;
  }
  if (veryHeavy) {
    mailCustomWarning.className = 'notice error';
    mailCustomWarning.textContent = 'Quét ' + (unit === 'days' ? raw + ' ngày' : raw + ' giờ') +
      ' đọc rất nhiều thư và tệp, sẽ tiêu tốn một lượng token rất lớn và chạy lâu hơn. Nên thu hẹp nếu không thật cần.';
    mailCustomAckWrap.hidden = false;
    mailCustomSubmit.disabled = !mailCustomAck.checked;
    return;
  }
  mailCustomAckWrap.hidden = true;
  mailCustomAck.checked = false;
  mailCustomSubmit.disabled = false;
  if (heavy) {
    mailCustomWarning.className = 'notice warning';
    mailCustomWarning.textContent = 'Quét trên 7 ngày đọc nhiều thư hơn và tốn token hơn mức thông thường.';
  } else {
    mailCustomWarning.className = 'notice info';
    mailCustomWarning.textContent = 'Trong 7 ngày: quét nhanh, lượng token vừa phải.';
  }
}

if (mailCustomForm) {
  byId('mail-custom-cancel').addEventListener('click', () => mailCustomDialog.close());
  mailCustomUnit.addEventListener('change', () => {
    const maxVal = mailCustomUnit.value === 'hours' ? 720 : 30;
    if (Number(mailCustomValue.value) > maxVal) mailCustomValue.value = String(maxVal);
    mailCustomAck.checked = false;
    updateMailCustomWarning();
  });
  mailCustomValue.addEventListener('input', () => { updateMailCustomWarning(); });
  mailCustomAck.addEventListener('change', () => { updateMailCustomWarning(); });
  mailCustomForm.addEventListener('click', event => {
    const preset = event.target.closest('[data-mail-preset]')?.dataset.mailPreset;
    if (!preset) return;
    const [unit, value] = preset.split(':');
    mailCustomUnit.value = unit;
    mailCustomValue.value = value;
    mailCustomAck.checked = false;
    updateMailCustomWarning();
  });
  mailCustomForm.addEventListener('submit', async event => {
    event.preventDefault();
    const unit = mailCustomUnit.value === 'hours' ? 'hours' : 'days';
    const value = Number(mailCustomValue.value);
    const maxVal = unit === 'hours' ? 720 : 30;
    if (!Number.isInteger(value) || value < 1 || value > maxVal) { updateMailCustomWarning(); return; }
    const totalHours = unit === 'days' ? value * 24 : value;
    if (totalHours > 336 && !mailCustomAck.checked) { updateMailCustomWarning(); return; }
    mailCustomDialog.close();
    try { await startMailScan({ mode: 'custom', unit, value }); }
    catch (error) { announce(displayError(error), 'error'); }
  });
}

async function openContractPushDialog(propertyId) {
  if (!pushDialog || !propertyId) return;
  pushPreview = null;
  pushConfirmBtn.disabled = true;
  pushPreviewBtn.disabled = true;
  pushResult.innerHTML = '';
  pushBody.innerHTML = '<p class="subtle">Đang tải bảng giá của khách sạn…</p>';
  pushForm.dataset.propertyId = String(propertyId);
  if (!pushDialog.open) pushDialog.showModal();
  try {
    const info = await (await request('/api/dimo/v3-push?property=' + propertyId)).json();
    pushBody.innerHTML = contractPushFormMarkup(info);
    pushPreviewBtn.disabled = !info.dimo_hotel_id || !(info.sheets ?? []).length;
  } catch (error) {
    pushBody.innerHTML = '<p class="notice error">' + escape(displayError(error)) + '</p>';
  }
}

const contractPushInput = () => {
  const sheetIds = [...pushBody.querySelectorAll('input[name="sheetId"]:checked')].map(el => Number(el.value));
  return { property_id: Number(pushForm.dataset.propertyId), sheet_ids: sheetIds,
    reviewed: Boolean(pushBody.querySelector('input[name="reviewed"]')?.checked) };
};

async function sendContractPush(payload) {
  return (await request('/api/dimo/v3-push', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload) })).json();
}

if (pushForm) {
  byId('dimo-contract-push-cancel').addEventListener('click', () => pushDialog.close());
  // Any change after the preview means a different file: preview again before confirming.
  pushBody.addEventListener('change', () => { pushPreview = null; pushConfirmBtn.disabled = true; });
  pushForm.addEventListener('submit', async event => {
    event.preventDefault();
    const input = contractPushInput();
    if (!input.sheet_ids.length) {
      pushResult.innerHTML = '<p class="notice error" role="alert">Hãy chọn ít nhất một bảng giá.</p>';
      return;
    }
    pushPreview = null;
    pushConfirmBtn.disabled = true;
    pushPreviewBtn.disabled = true;
    pushResult.innerHTML = '<p class="subtle">Đang gửi DIMO xem thử (chưa nhập gì)…</p>';
    try {
      const res = await sendContractPush({ ...input, dry_run: true });
      pushResult.innerHTML = contractPushResultMarkup(res);
      if (res.ok && res.dimo?.result === 'WOULD_IMPORT') {
        pushPreview = { ...input, sha256: res.sha256 };
        pushConfirmBtn.disabled = false;
      }
    } catch (error) {
      pushResult.innerHTML = '<p class="notice error" role="alert">' + escape(displayError(error)) + '</p>';
    } finally {
      pushPreviewBtn.disabled = false;
    }
  });
  pushConfirmBtn.addEventListener('click', async () => {
    if (!pushPreview) return;
    const payload = { ...pushPreview, dry_run: false, confirmed: true };
    pushConfirmBtn.disabled = true;
    pushPreviewBtn.disabled = true;
    pushResult.innerHTML = '<p class="subtle">Đang nhập hợp đồng lên DIMO…</p>';
    try {
      const res = await sendContractPush(payload);
      pushPreview = null;
      pushResult.innerHTML = contractPushResultMarkup(res);
      announce('DIMO: ' + (res.dimo?.message ?? res.dimo?.result ?? 'đã trả lời'), res.dimo?.result === 'IMPORTED' || res.dimo?.result === 'UNCHANGED' ? 'success' : 'warning');
    } catch (error) {
      pushResult.innerHTML = '<p class="notice error" role="alert">' + escape(displayError(error)) + '</p>';
    } finally {
      pushPreviewBtn.disabled = false;
    }
  });
}

async function openV3ExportDialog(preselectId = null) {
  if (!v3Dialog) return;
  v3LastExport = null;
  v3DownloadBtn.disabled = true;
  if (v3DownloadReplacementsBtn) v3DownloadReplacementsBtn.hidden = true;
  v3ResultBox.innerHTML = '';
  v3HotelsBox.innerHTML = '<p class="subtle">Đang tải danh sách khách sạn…</p>';
  if (!v3Dialog.open) v3Dialog.showModal();
  try {
    const res = await (await request('/api/dimo/v3-candidates')).json();
    const hotels = res.hotels ?? [];
    const selected = new Set();
    if (preselectId && hotels.some(h => h.id === preselectId)) {
      selected.add(preselectId);
    } else {
      for (const h of hotels) {
        if (h.linked && (h.rate_sheet_count > 0 || h.promotion_count > 0)) selected.add(h.id);
      }
      if (!selected.size && hotels.length) selected.add(hotels[0].id);
    }
    v3HotelsBox.innerHTML = dimoV3HotelsMarkup(hotels, selected);
    v3CheckBtn.disabled = !hotels.length;
  } catch (error) {
    v3HotelsBox.innerHTML = '<p class="notice error">' + escape(displayError(error)) + '</p>';
    v3CheckBtn.disabled = true;
  }
}

if (v3Form) {
  byId('dimo-v3-cancel').addEventListener('click', () => v3Dialog.close());
  const triggerTextDownload = (text, filename, mime) => {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const invalidateV3 = () => {
    v3LastExport = null;
    v3DownloadBtn.disabled = true;
    if (v3DownloadReplacementsBtn) v3DownloadReplacementsBtn.hidden = true;
  };
  v3HotelsBox.addEventListener('change', invalidateV3);
  v3HotelsBox.addEventListener('input', invalidateV3);
  v3Form.addEventListener('submit', async event => {
    event.preventDefault();
    invalidateV3();
    const checked = [...v3HotelsBox.querySelectorAll('input[name="propertyId"]:checked')].map(el => Number(el.value));
    if (!checked.length) {
      v3ResultBox.innerHTML = '<p class="notice error" role="alert">Hãy chọn ít nhất một khách sạn để kiểm tra và xuất tệp.</p>';
      return;
    }
    const targetOverrides = {};
    for (const id of checked) {
      const input = v3HotelsBox.querySelector('[data-v3-target-id="' + id + '"]');
      const val = input?.value?.trim();
      if (val) targetOverrides[String(id)] = { targetHotelId: val };
    }
    v3CheckBtn.disabled = true;
    v3ResultBox.innerHTML = '<p class="subtle">Đang kiểm tra hợp lệ theo chuẩn CSV v3…</p>';
    try {
      const res = await (await request('/api/dimo/v3-export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          propertyIds: checked,
          ...(Object.keys(targetOverrides).length ? { targetOverrides } : {}),
        }),
      })).json();
      v3ResultBox.innerHTML = dimoV3ResultMarkup(res);
      const hasBlocking = (res.validation?.issues?.length ?? 0) > 0 || (res.validation?.warnings?.length ?? 0) > 0;
      if (res.ok && res.csv && !hasBlocking) {
        v3LastExport = res;
        v3DownloadBtn.disabled = false;
        if (v3DownloadReplacementsBtn) v3DownloadReplacementsBtn.hidden = !res.replacementsMarkdown;
      }
    } catch (error) {
      v3ResultBox.innerHTML = '<p class="notice error" role="alert">' + escape(displayError(error)) + '</p>';
    } finally {
      v3CheckBtn.disabled = false;
    }
  });
  v3DownloadReplacementsBtn?.addEventListener('click', () => {
    if (!v3LastExport?.ok || !v3LastExport.replacementsMarkdown) return;
    const fname = v3LastExport.replacementsFilename || 'dimo-hotel-contract-v3-thay-the.md';
    triggerTextDownload(v3LastExport.replacementsMarkdown, fname, 'text/markdown;charset=utf-8');
    announce('Đã lưu danh sách thay thế ' + fname + '.', 'success');
  });
  v3DownloadBtn.addEventListener('click', () => {
    if (!v3LastExport?.ok || !v3LastExport.csv) return;
    const csvName = v3LastExport.filename || 'dimo-hotel-contract-v3.csv';
    triggerTextDownload(v3LastExport.csv, csvName, 'text/csv;charset=utf-8');
    const repMd = v3LastExport.replacementsMarkdown;
    const repName = v3LastExport.replacementsFilename;
    if (repMd && repName) {
      setTimeout(() => triggerTextDownload(repMd, repName, 'text/markdown;charset=utf-8'), 150);
    }
    void request('/api/dimo/v3-record-export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ csv: v3LastExport.csv }),
    }).catch(() => {});
    announce(
      'Đã lưu tệp ' + csvName + ' (' + (v3LastExport.summary?.totalRows ?? 0) + ' bản ghi)' +
      (repName ? ' cùng danh sách thay thế ' + repName : '') + '.',
      'success',
    );
  });
}

content.addEventListener('click', async event => {
  const tabBtn = event.target.closest('[data-dimo-tab]');
  if (tabBtn) {
    dimoState.pendingTab = tabBtn.dataset.dimoTab;
    dimoState.selectedPending.clear();
    if (state.view === 'dimo-pending') renderPendingView();
    return;
  }
  const decideBtn = event.target.closest('[data-dimo-decide]');
  if (decideBtn) {
    const act = decideBtn.dataset.dimoDecide;
    const pendingId = decideBtn.dataset.pendingId;
    let dimoHotelId = null;
    if (act === 'SELECT_HOTEL') {
      const checked = content.querySelector('input[name="cand-' + CSS.escape(pendingId) + '"]:checked');
      if (!checked) { announce('Hãy chọn một khách sạn từ danh sách hoặc tìm trên DIMO trước.', 'warning'); return; }
      dimoHotelId = checked.value;
    }
    decideBtn.disabled = true;
    try { await decideOnePending(pendingId, act, decideBtn.dataset.rowversion, dimoHotelId); }
    catch (error) { announce(displayError(error), 'error'); }
    finally { if (decideBtn.isConnected) decideBtn.disabled = false; }
    return;
  }
  const fileBtn = event.target.closest('[data-file-open]');
  if (fileBtn) {
    const kind = fileBtn.dataset.fileKind;
    const id = Number(fileBtn.dataset.fileId);
    const name = fileBtn.dataset.fileName || '';
    const expectInline = !name || /\.(pdf|png|jpe?g|webp|gif)$/iu.test(name);
    const popup = expectInline ? window.open('', '_blank') : null;
    fileBtn.disabled = true;
    try {
      const ticket = await (await request('/api/source-file/ticket', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, id }),
      })).json();
      if (ticket.inline) {
        if (popup && !popup.closed) {
          popup.opener = null;
          popup.location.replace(ticket.url);
        } else {
          const link = document.createElement('a');
          link.href = ticket.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.click();
        }
      } else {
        if (popup && !popup.closed) popup.close();
        const link = document.createElement('a');
        link.href = ticket.url;
        link.download = ticket.name || name || 'file';
        link.click();
        announce('Đã tải tệp ' + (ticket.name || name) + ' để mở đối chiếu.', 'info');
      }
    } catch (error) {
      if (popup && !popup.closed) popup.close();
      announce(displayError(error), 'error');
    } finally {
      if (fileBtn.isConnected) fileBtn.disabled = false;
    }
    return;
  }
  const rateBtn = event.target.closest('[data-rate-action="verify"]');
  if (rateBtn) {
    const weekday = rateBtn.dataset.weekday === '1' || Boolean(rateBtn.closest('.rate-sheet')?.querySelector('[data-weekday-answer]')?.checked);
    rateBtn.disabled = true;
    try {
      await request('/api/rate-sheets/verify', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: Number(rateBtn.dataset.sheetId), version: Number(rateBtn.dataset.version), confirmed: true,
          ...(weekday ? { weekdaySunThu: true } : {}) }) });
      await refresh();
      announce('Đã xác nhận bảng giá. Bảng có tệp gốc sẽ được gửi ở lần đồng bộ DIMO tiếp theo, bảng từ tin nhắn gửi qua CSV v3.', 'success');
    } catch (error) { announce(displayError(error), 'error'); }
    finally { if (rateBtn.isConnected) rateBtn.disabled = false; }
    return;
  }
  const contractBtn = event.target.closest('[data-contract-action]');
  if (contractBtn) {
    const mode = contractBtn.dataset.contractAction;
    contractBtn.disabled = true;
    try {
      const endpoint = mode === 'confirm' ? '/api/contracts/confirm' : '/api/contracts/reject';
      const saved = await (await request(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          propertyId: Number(contractBtn.dataset.propertyId),
          sourceKind: contractBtn.dataset.sourceKind,
          fileId: Number(contractBtn.dataset.fileId),
          confirmed: true,
        }),
      })).json();
      await refresh();
      announce(mode === 'confirm'
        ? (saved.formatCheck?.ok ? 'Đã xác nhận tệp hợp đồng.' : 'Đã lưu hợp đồng nhưng cần đổi định dạng: ' + saved.formatCheck.message)
        : 'Đã cập nhật trạng thái tệp hợp đồng.', mode === 'confirm' && !saved.formatCheck?.ok ? 'warning' : 'success');
    } catch (error) { announce(displayError(error), 'error'); }
    finally { if (contractBtn.isConnected) contractBtn.disabled = false; }
    return;
  }
  const dimoBtn = event.target.closest('[data-dimo-action]');
  if (dimoBtn) {
    const dimoAction = dimoBtn.dataset.dimoAction;
    if (dimoAction === 'disconnect') {
      pendingAction = { action: 'dimo-disconnect' };
      byId('confirm-text').textContent = 'Xóa khóa API DIMO khỏi máy này? Dữ liệu đã lưu cục bộ không bị ảnh hưởng.';
      byId('confirm-button').className = 'button destructive';
      dialog.returnValue = '';
      dialog.showModal();
      return;
    }
    if (dimoAction === 'push') { await runDimoPush(false); return; }
    if (dimoAction === 'push-dry') { await runDimoPush(true); return; }
    if (dimoAction === 'hotel-hold') {
      dimoBtn.disabled = true;
      try {
        await request('/api/dimo/hotel-hold', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ref: dimoBtn.dataset.ref, hotelId: dimoBtn.dataset.hotelId || null, confirmed: true }) });
        await loadDimoStatus();
        announce('Đã lưu lựa chọn. Khách sạn sẽ đi cùng lần đẩy DIMO tiếp theo.', 'success');
      } catch (error) { announce(displayError(error), 'error'); }
      finally { if (dimoBtn.isConnected) dimoBtn.disabled = false; }
      return;
    }
    if (dimoAction === 'open-contract-push') {
      await openContractPushDialog(Number(dimoBtn.dataset.propertyId));
      return;
    }
    if (dimoAction === 'open-v3-export') {
      const preselectId = dimoBtn.dataset.propertyId ? Number(dimoBtn.dataset.propertyId) : null;
      await openV3ExportDialog(preselectId);
      return;
    }
    if (dimoAction === 'open-pending') { show('dimo-pending', true); return; }
    if (dimoAction === 'reload-pending') { await refresh(); return; }
    if (dimoAction === 'refresh') {
      dimoBtn.disabled = true;
      try {
        const res = await (await request('/api/dimo/refresh', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirmed: true }) })).json();
        updatePendingBadge(res.pendingCount ?? 0);
        await loadDimoStatus();
        announce('Đã cập nhật trạng thái từ DIMO (' + (res.updated ?? 0) + ' ưu đãi cập nhật, ' + (res.pendingCount ?? 0) + ' mục chờ xác nhận).', 'success');
      } catch (error) { announce(displayError(error), 'error'); }
      finally { if (dimoBtn.isConnected) dimoBtn.disabled = false; }
      return;
    }
    if (dimoAction === 'upload-retry') {
      dimoBtn.disabled = true;
      try {
        const res = await (await request('/api/dimo/upload-retry', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ref: dimoBtn.dataset.ref, confirmed: true }) })).json();
        await refresh();
        announce(res.message || 'Đã gửi lại tệp hợp đồng lên DIMO.', 'success');
      } catch (error) { announce(displayError(error), 'error'); }
      finally { if (dimoBtn.isConnected) dimoBtn.disabled = false; }
      return;
    }
    if (dimoAction === 'search-hotels') {
      const pendingId = dimoBtn.dataset.pendingId;
      const input = content.querySelector('[data-hotel-search-input="' + CSS.escape(pendingId) + '"]');
      const q = input?.value?.trim() ?? '';
      dimoBtn.disabled = true;
      try {
        const res = await (await request('/api/dimo/hotels?' + new URLSearchParams({ search: q }))).json();
        dimoState.hotelSearch.set(pendingId, { query: q, results: res.items ?? [] });
        renderPendingView();
      } catch (error) { announce(displayError(error), 'error'); }
      finally { if (dimoBtn.isConnected) dimoBtn.disabled = false; }
      return;
    }
    if (dimoAction === 'batch-overwrite' || dimoAction === 'batch-skip') {
      const items = (dimoState.pending?.items ?? []).filter(item => item.kind === dimoState.pendingTab && dimoState.selectedPending.has(item.pending_id));
      if (!items.length) return;
      const decisions = items.map(item => ({
        pending_id: item.pending_id,
        action: dimoAction === 'batch-skip' ? 'SKIP' : (item.actions.includes('REPLACE') ? 'REPLACE' : 'OVERWRITE'),
        ...(item.seen_rowversion != null ? { seen_rowversion: item.seen_rowversion } : {}),
      }));
      pendingAction = { action: 'dimo-batch-decide', decisions };
      byId('confirm-text').textContent = (dimoAction === 'batch-skip' ? 'Bỏ qua ' : 'Ghi đè / thay thế ') + decisions.length + ' mục đã chọn trên DIMO?';
      byId('confirm-button').className = 'button';
      dialog.returnValue = '';
      dialog.showModal();
      return;
    }
  }
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const { action, id, version, next } = control.dataset;
  if(action==='manual-scan') {
    const kind=control.dataset.scanKind;
    if(listScan(kind)) { try { await startScan(kind); } catch(error){ announce(displayError(error),'error'); } }
    else {
      pendingAction={action,kind};
      const opened=' Mở nhóm hoặc liên hệ có thể đổi trạng thái đã đọc; người trong hội thoại 1–1 có thể thấy “Đã xem”.';
      byId('confirm-text').textContent=(kind==='retry' ? 'Quét lại các hội thoại trong danh sách lỗi?' :
        kind==='history' ? 'Đọc lịch sử Zalo còn truy cập được trong các nhóm và liên hệ đã duyệt?' :
          kind==='next' ? 'Chỉ lưu tin từ giây liền sau thời điểm quét gần nhất của từng nhóm và liên hệ?' :
          'Đọc tin từ mốc lần trước của các nhóm và liên hệ đang theo dõi?')+opened;
      byId('confirm-button').className='button';
      dialog.returnValue='';
      dialog.showModal();
    }
    return;
  }
  if(action==='dimo-price-labels') {
    const box=byId('dimo-price-labels');
    control.disabled=true;
    if(box) box.innerHTML=priceLabelsMarkup(null,{loading:true});
    try {
      dimoState.priceLabels=await (await request('/api/dimo/price-labels')).json();
      if(box) box.innerHTML=priceLabelsMarkup(dimoState.priceLabels);
    } catch(error) {
      if(box) box.innerHTML=priceLabelsMarkup(null,{error:displayError(error)});
    } finally {
      // Stays off for this session once DIMO is known not to support labels.
      if(control.isConnected) control.disabled=dimoState.priceLabels?.supported===false;
    }
    return;
  }
  if(action==='vision-continue') {
    if(control.disabled) return;
    const waiting=state.data?.vision?.waiting ?? 0;
    pendingAction={action};
    byId('confirm-text').textContent='Chuyển ' + waiting + ' tin chờ đọc ảnh gốc sang Codex cho lượt này? ' +
      'Codex sẽ xem ảnh của các tin đó qua MCP. Model phân tích mặc định không đổi.';
    byId('confirm-button').className='button';
    dialog.returnValue='';
    dialog.showModal();
    return;
  }
  if(action==='analysis-continue') {
    if(control.disabled) return;
    const analysis=state.data?.analysis;
    pendingAction={action};
    byId('confirm-text').textContent='Phân tích tiếp ' + (analysis?.pending ?? 0) + ' tin đang chờ bằng ' +
      (analysis?.engine==='gemini' ? 'Gemini' : 'Codex') + '? Lượt này không quét lại Zalo; các lô dang dở được chạy tiếp, mỗi tin chỉ xử lý một lần.';
    byId('confirm-button').className='button';
    dialog.returnValue='';
    dialog.showModal();
    return;
  }
  if(action==='quota-refresh') { await refreshQuota(true); return; }
  if(action==='open-preflight') { void runPreflight(); return; }
  if(action==='mail-scan') {
    const mode=control.dataset.mailMode || 'today';
    try { await startMailScan({mode}); }
    catch(error) { announce(displayError(error),'error'); }
    return;
  }
  if(action==='mail-scan-custom') {
    mailCustomUnit.value='days';
    mailCustomValue.value='7';
    mailCustomAck.checked=false;
    updateMailCustomWarning();
    mailCustomDialog.showModal();
    return;
  }
  if(action==='open-work-gmail') {
    control.disabled=true;
    try {
      await request('/api/work-browser',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({page:'gmail'})});
      announce('Đã mở Chrome Gmail DIMO. Đăng nhập xong thì đóng cửa sổ đó rồi bấm quét Gmail.','info');
    } catch(error) { announce(displayError(error),'error'); }
    finally { if(control.isConnected) control.disabled=false; }
    return;
  }
  if(action==='scan-catalog') {
    try { showCatalog((await read('scan')).catalog); } catch(error){ announce(displayError(error),'error'); }
    return;
  }
  if(action==='scan-codex-models') {
    const label = control.textContent;
    control.disabled = true;
    control.textContent = 'Đang quét model…';
    try {
      const codex = await (await request('/api/codex-models/scan', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
      })).json();
      if (state.data) state.data.codex = codex;
      const box = byId('codex-models-panel');
      if (box) box.innerHTML = codexModelsMarkup(codex, { open: true });
      const gCount = codex.models.filter(item => item.provider === 'gemini').length;
      const cCount = codex.models.filter(item => (item.provider ?? 'codex') === 'codex').length;
      const parts = [gCount ? gCount + ' model Gemini' : '', cCount ? cCount + ' model Codex' : ''].filter(Boolean);
      announce(codex.models.length
        ? 'Đã quét được ' + codex.models.length + ' model' + (parts.length ? ' (' + parts.join(' · ') + ')' : '') + '.'
        : 'Không tìm thấy model khả dụng nào trên máy này.', codex.models.length ? 'success' : 'warning');
    } catch (error) { announce(displayError(error), 'error'); }
    finally {
      if (control.isConnected) {
        control.disabled = false;
        control.textContent = label;
      }
    }
    return;
  }
  if (action === 'copy-notice') {
    const box = byId('daily-notice-message');
    if (!box) return;
    const { text, html } = noticeClipboard(box);
    try {
      // Rich text keeps bold, italic and colour where the chat app accepts it; plain text is the fallback.
      if (window.ClipboardItem && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }),
        })]);
      } else await navigator.clipboard.writeText(text);
    } catch {
      announce('Chưa sao chép tự động được. Hãy chọn nội dung trong khung rồi nhấn Ctrl+C.', 'warning');
      return;
    }
    announce('Đã sao chép thông báo ưu đãi hôm nay (giữ chữ đậm, nghiêng và màu khi nơi dán hỗ trợ).', 'success');
    return;
  }
  if (action === 'source') {
    const { term, from, through } = state.filters;
    state.filters = { term, from, through, source: control.dataset.source };
    return refresh();
  }
  if (action === 'open-mail') {
    control.disabled = true;
    try {
      await request('/api/work-browser', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ page:'mail', id:Number(id) }) });
      announce('Đã mở email nguồn trong Chrome Gmail DIMO.', 'info');
    } catch (error) { announce(displayError(error), 'error'); }
    finally { if (control.isConnected) control.disabled = false; }
    return;
  }
  if (action === 'clear-filters') {
    state.filters = {};
    return refresh();
  }
  if (action === 'next' || action === 'first') {
    state.filters.after = next ?? '';
    state.selected.clear();
    return refresh();
  }
  if (Object.hasOwn(confirmations, action)) return confirmAction(action, id, version);
  control.disabled = true;
  try {
    if (action==='mail-file') {
      const response=await request('/api/mail-file?id='+encodeURIComponent(id));
      const blob=URL.createObjectURL(await response.blob());
      const link=document.createElement('a');
      link.href=blob;
      link.download=control.dataset.name;
      link.click();
      setTimeout(()=>URL.revokeObjectURL(blob),1000);
    }
    if (action === 'history') {
      const result = await read('history', { id });
      if (!control.isConnected) return;
      byId('source-detail')?.remove();
      const details = document.createElement('div');
      details.id = 'source-detail';
      details.innerHTML = panel('Chi tiết ưu đãi', sourceDetail(result), 'cyan');
      content.append(details);
      details.tabIndex = -1;
      details.focus({ preventScroll:true });
      details.scrollIntoView({ block: 'start' });
    }
    if (action === 'csv' || action === 'md' || action === 'json') {
      const response = await request(query('report',{ ...state.filters, format: action }));
      const blob = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = blob;
      link.download = 'dimo-report.' + action;
      link.click();
      setTimeout(() => URL.revokeObjectURL(blob), 1000);
    }
  } catch (error) { announce(displayError(error),'error'); }
  finally { control.disabled = false; }
});

const preflightOrder = [
  { id: 'system', title: 'Môi trường máy', loading: 'Đang kiểm tra Node.js, thư viện, Chrome, Codex, Gemini và thư mục dữ liệu…' },
  { id: 'chrome', title: 'Kết nối Chrome', loading: 'Đang gọi trình duyệt Chrome thức dậy…' },
  { id: 'zalo', title: 'Đăng nhập Zalo', loading: 'Đang kiểm tra phiên đăng nhập Zalo…' },
  { id: 'codex', title: 'Kiểm tra Codex', loading: 'Đang gõ cửa Codex kiểm tra model…' },
  { id: 'gemini', title: 'Kiểm tra Gemini', loading: 'Đang đánh thức Gemini kiểm tra model…' },
  { id: 'gmail', title: 'Đăng nhập Gmail', loading: 'Đang xác minh hộp thư công việc trong Chrome DIMO…' },
];
const preflightScreen = byId('preflight-screen');
const preflightMascot = byId('preflight-mascot');
const preflightTitle = byId('preflight-title');
const preflightCaption = byId('preflight-caption');
const preflightStepsEl = byId('preflight-steps');
const preflightRuleEl = byId('preflight-rule');
const preflightSkipBtn = byId('preflight-skip');
const preflightRetryBtn = byId('preflight-retry');
const preflightZaloLoginBtn = byId('preflight-zalo-login');
const preflightGmailLoginBtn = byId('preflight-gmail-login');
const preflightReadonlyBtn = byId('preflight-readonly');
const preflightState = {
  runId: 0,
  runningStep: null,
  controller: null,
  autoTimer: null,
  steps: {},
  installNotice: null,
};

function canBypassPreflight() {
  return preflightState.steps.zalo?.status === 'ok' &&
    (preflightState.steps.codex?.status === 'ok' || preflightState.steps.gemini?.status === 'ok');
}

function renderPreflight() {
  const stepBadge = item => ({
    pending: badge('info', 'Chờ'),
    running: badge('info', 'Đang kiểm tra'),
    ok: badge('active', 'Sẵn sàng'),
    error: badge('cancelled', 'Lỗi'),
    skipped: badge('unknown', 'Đã bỏ qua'),
    locked: badge('unknown', 'Tạm khóa'),
    demo: badge('info', 'Chế độ mẫu'),
  }[item.status] ?? '');
  const stepGlyph = status => status === 'ok' ? '✓' : status === 'error' ? '!' : status === 'skipped' ? '»' : status === 'locked' ? '–' : status === 'running' ? '' : '·';
  const installButton = (tool, command) => command
    ? '<button type="button" class="button outline step-install" data-install="' + escape(tool) + '" data-command="' +
      escape(command) + '">' + escape(installLabels[tool] ?? 'Cài đặt') + '</button>' : '';
  const itemList = items => items?.length ? '<ul class="step-items">' + items.map(item =>
    '<li data-state="' + (item.ok ? 'ok' : item.required ? 'missing' : 'optional') + '"><span class="step-item-mark" aria-hidden="true">' +
    (item.ok ? '✓' : item.required ? '!' : '–') + '</span><div><strong>' + escape(item.label) + '</strong> <span class="step-item-detail">' +
    escape(item.detail) + '</span>' + (item.install ? installButton(item.install, item.command) : '') + '</div></li>').join('') + '</ul>' : '';
  preflightStepsEl.innerHTML = preflightOrder.map(def => {
    const cur = preflightState.steps[def.id] ?? { status: 'pending', detail: 'Đang chờ bước trước hoàn tất…' };
    const modelPill = cur.activeModel ? '<div class="step-model">' +
      badge(cur.isSelectedEngine ? 'active' : 'info',
        (cur.isSelectedEngine ? 'Model đang dùng: ' : 'Model khả dụng: ') + cur.activeModel) + '</div>' : '';
    return '<li class="preflight-step" data-step="' + def.id + '" data-status="' + cur.status + '">' +
      '<span class="step-icon" aria-hidden="true">' + stepGlyph(cur.status) + '</span>' +
      '<div class="step-body"><strong>' + escape(def.title) + '</strong>' +
      '<p class="step-detail">' + escape(cur.detail) + '</p>' + modelPill + itemList(cur.items) +
      (cur.install ? '<div class="step-actions">' + installButton(cur.install, cur.command) + '</div>' : '') + '</div>' +
      stepBadge(cur) + '</li>';
  }).join('');

  const eligible = canBypassPreflight();
  const running = !!preflightState.runningStep;
  const allOk = preflightOrder.every(def => ['ok', 'locked'].includes(preflightState.steps[def.id]?.status));
  const anyError = preflightOrder.some(def => preflightState.steps[def.id]?.status === 'error');
  const demo = preflightState.steps.chrome?.status === 'demo';
  const demoComplete = demo && preflightOrder.every(def => !['pending', 'running'].includes(preflightState.steps[def.id]?.status));
  const canLogin = preflightState.steps.zalo?.canLogin && !running;

  preflightSkipBtn.disabled = !eligible;
  preflightSkipBtn.textContent = running && eligible ? 'Bỏ qua bước đang kiểm tra'
    : !running && eligible && !allOk ? 'Vào sổ giá ngay' : 'Bỏ qua';
  preflightSkipBtn.hidden = allOk && !running;
  preflightRetryBtn.hidden = running || !anyError;
  preflightZaloLoginBtn.hidden = !canLogin;
  preflightGmailLoginBtn.hidden = running || !preflightState.steps.gmail?.canLogin;
  preflightReadonlyBtn.hidden = running || eligible || (demo ? !demoComplete : !anyError);
  preflightReadonlyBtn.textContent = demo ? 'Mở sổ giá mẫu' : 'Chỉ xem dữ liệu đã lưu';

  if (allOk && !running) {
    preflightMascot.dataset.mood = 'ready';
    preflightTitle.textContent = 'Hệ thống đã sẵn sàng!';
    preflightCaption.textContent = 'Tất cả kết nối đều đạt. Đang tự động mở Dimo Travel…';
    preflightRuleEl.textContent = '';
  } else if (running) {
    preflightMascot.dataset.mood = 'checking';
    preflightTitle.textContent = 'Đang kiểm tra hệ thống';
    const currentDef = preflightOrder.find(def => def.id === preflightState.runningStep);
    preflightCaption.textContent = currentDef?.loading ?? 'Đang kiểm tra…';
    preflightRuleEl.textContent = eligible
      ? 'Zalo và ít nhất một mô hình AI đã kết nối. Bạn có thể bấm Bỏ qua để dừng bước đang kiểm tra và vào ngay.'
      : 'Cần Zalo đã đăng nhập và ít nhất Codex hoặc Gemini kết nối thành công mới có thể bỏ qua.';
  } else if (demo) {
    preflightMascot.dataset.mood = 'demo';
    preflightTitle.textContent = 'Đang dùng kho mẫu';
    preflightCaption.textContent = 'Bạn có thể xem dữ liệu mẫu. Để quét thật, hãy thiết lập kho live và đăng nhập tài khoản của bạn.';
    preflightRuleEl.textContent = '';
  } else if (eligible) {
    preflightMascot.dataset.mood = 'ready';
    preflightTitle.textContent = 'Đủ điều kiện để bắt đầu';
    preflightCaption.textContent = 'Zalo và ít nhất một mô hình AI đã sẵn sàng. Bạn có thể vào sổ giá ngay hoặc thử lại bước lỗi.';
    preflightRuleEl.textContent = '';
  } else {
    preflightMascot.dataset.mood = 'blocked';
    preflightTitle.textContent = 'Cần khắc phục trước khi quét';
    preflightCaption.textContent = 'Một số kết nối bắt buộc chưa sẵn sàng. Xem chi tiết lỗi ở từng bước bên trên.';
    preflightRuleEl.textContent = 'Nút Bỏ qua chỉ mở khi Zalo đã đăng nhập và có ít nhất Codex hoặc Gemini hoạt động. Bạn vẫn có thể mở chế độ chỉ xem dữ liệu đã lưu.';
  }
  if (preflightState.installNotice && !running) {
    preflightCaption.textContent = preflightState.installNotice;
    preflightRetryBtn.hidden = false;
  }
}

function finishPreflight(noticeText = '', tone = '') {
  clearTimeout(preflightState.autoTimer);
  preflightState.autoTimer = null;
  preflightState.controller?.abort();
  preflightState.controller = null;
  preflightState.runningStep = null;
  preflightScreen.hidden = true;
  show(state.view);
  if (noticeText) announce(noticeText, tone);
}

async function runPreflight() {
  clearTimeout(preflightState.autoTimer);
  preflightState.controller?.abort();
  const runId = ++preflightState.runId;
  preflightState.runningStep = null;
  preflightState.installNotice = null;
  preflightState.steps = Object.fromEntries(preflightOrder.map(def => [def.id, {
    status: 'pending', detail: 'Đang chờ tới lượt kiểm tra…',
  }]));
  preflightScreen.hidden = false;
  renderPreflight();
  void loadDimoStatus();

  for (const def of preflightOrder) {
    if (runId !== preflightState.runId) return;
    if (def.id === 'zalo' && preflightState.steps.chrome?.status === 'error') {
      preflightState.steps.zalo = {
        status: 'error',
        detail: 'Chưa thể kiểm tra đăng nhập Zalo vì bước kết nối Chrome chưa thành công.',
      };
      renderPreflight();
      continue;
    }
    preflightState.runningStep = def.id;
    preflightState.steps[def.id] = { status: 'running', detail: def.loading };
    renderPreflight();

    const controller = new AbortController();
    preflightState.controller = controller;
    try {
      const response = await request('/api/preflight/' + def.id, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
        signal: controller.signal,
      });
      const result = await response.json();
      if (runId !== preflightState.runId) return;
      if (result.ok) {
        preflightState.steps[def.id] = {
          status: 'ok',
          detail: result.detail ?? 'Đã kết nối thành công.',
          activeModel: result.activeModel ?? null,
          isSelectedEngine: !!result.isSelectedEngine,
          items: result.items ?? null,
        };
      } else if (result.demo) {
        preflightState.steps[def.id] = { status: 'demo', detail: result.message };
      } else if (result.locked) {
        preflightState.steps[def.id] = { status: 'locked', detail: result.message ?? humanNotice(result.code) };
      } else {
        preflightState.steps[def.id] = {
          status: 'error',
          detail: result.message ?? humanNotice(result.code),
          canLogin: !!result.canLogin,
          items: result.items ?? null,
          install: result.install ?? null,
          command: result.command ?? null,
        };
      }
    } catch (error) {
      if (error.name === 'AbortError' || runId !== preflightState.runId) return;
      preflightState.steps[def.id] = {
        status: 'error',
        detail: displayError(error),
      };
    } finally {
      if (preflightState.controller === controller) preflightState.controller = null;
    }
    preflightState.runningStep = null;
    renderPreflight();
    await new Promise(resolve => setTimeout(resolve, 260));
  }

  if (runId !== preflightState.runId) return;
  preflightState.runningStep = null;
  renderPreflight();
  if (preflightOrder.every(def => ['ok', 'locked'].includes(preflightState.steps[def.id]?.status))) {
    preflightState.autoTimer = setTimeout(() => {
      if (runId === preflightState.runId && !preflightScreen.hidden) finishPreflight();
    }, 1100);
  }
}

preflightSkipBtn.addEventListener('click', () => {
  if (!canBypassPreflight()) return;
  const active = preflightState.runningStep;
  preflightState.runId++;
  preflightState.controller?.abort();
  preflightState.controller = null;
  if (active) {
    preflightState.steps[active] = { status: 'skipped', detail: 'Đã bỏ qua bước này theo yêu cầu.' };
    preflightState.runningStep = null;
    renderPreflight();
  }
  const skippedLabel = active ? preflightOrder.find(def => def.id === active)?.title : null;
  finishPreflight(skippedLabel ? 'Đã bỏ qua bước ' + skippedLabel + ' và mở giao diện chính.' : '', 'info');
});

preflightRetryBtn.addEventListener('click', () => { void runPreflight(); });
// Install buttons open a visible terminal with the official command; the user sees and confirms the command first.
preflightStepsEl.addEventListener('click', event => {
  const control = event.target.closest('[data-install]');
  if (!control) return;
  pendingAction = { action: 'install-tool', tool: control.dataset.install, control };
  byId('confirm-text').textContent = 'Mở cửa sổ ' + terminalName + ' để cài ' + (installNames[control.dataset.install] ?? 'công cụ') +
    ' bằng lệnh: ' + control.dataset.command + ' — Cửa sổ hiện lệnh và kết quả; cài xong quay lại đây bấm Thử lại.';
  byId('confirm-button').className = 'button';
  dialog.returnValue = '';
  dialog.showModal();
});
preflightGmailLoginBtn.addEventListener('click',async()=>{
  preflightGmailLoginBtn.disabled=true;
  try {
    await request('/api/work-browser',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page:'gmail'})});
    preflightCaption.textContent='Sau khi đăng nhập Gmail DIMO, quay lại đây và bấm Thử lại.';
  } catch(error) {
    preflightCaption.textContent=displayError(error);
  } finally {preflightGmailLoginBtn.disabled=false;}
});
preflightReadonlyBtn.addEventListener('click', () => {
  if (preflightState.steps.chrome?.status === 'demo') {
    finishPreflight('Đang mở sổ giá mẫu.', 'info');
    return;
  }
  finishPreflight('Đang mở chế độ xem dữ liệu đã lưu cục bộ. Một số kết nối hệ thống cần được kiểm tra lại trước khi quét mới.', 'warning');
});
preflightZaloLoginBtn.addEventListener('click', async () => {
  preflightZaloLoginBtn.disabled = true;
  preflightZaloLoginBtn.textContent = 'Đang mở cửa sổ Zalo…';
  try {
    const result = await (await request('/api/preflight/zalo-login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true }),
    })).json();
    if (result.pending) {
      preflightCaption.textContent = 'Sau khi đăng nhập ở tab Zalo trong Chrome DIMO, quay lại đây và bấm Thử lại.';
      return;
    }
    // Logged in, but the background scan could not be switched back on: say so instead of re-checking at once.
    if (result.code === 'COLLECTOR_SERVICE_UNAVAILABLE') {
      preflightCaption.textContent = humanNotice(result.code);
      return;
    }
    void runPreflight();
  } catch (error) {
    preflightCaption.textContent = displayError(error);
  } finally {
    preflightZaloLoginBtn.disabled = false;
    preflightZaloLoginBtn.textContent = 'Mở đăng nhập Zalo';
  }
});
byId('open-preflight').addEventListener('click', () => { void runPreflight(); });
const preflightDimoEl = byId('preflight-dimo');
preflightDimoEl?.addEventListener('focusin', () => { clearTimeout(preflightState.autoTimer); });
preflightDimoEl?.addEventListener('input', () => { clearTimeout(preflightState.autoTimer); });
preflightDimoEl?.addEventListener('submit', async event => {
  if (event.target.dataset.form !== 'dimo-connect') return;
  event.preventDefault();
  clearTimeout(preflightState.autoTimer);
  await submitDimoConnect(event.target, { inPreflight: true });
});
preflightDimoEl?.addEventListener('click', event => {
  if (!event.target.closest('[data-dimo-action="disconnect"]')) return;
  clearTimeout(preflightState.autoTimer);
  pendingAction = { action: 'dimo-disconnect' };
  byId('confirm-text').textContent = 'Xóa khóa API DIMO khỏi máy này? Dữ liệu đã lưu cục bộ không bị ảnh hưởng.';
  byId('confirm-button').className = 'button destructive';
  dialog.returnValue = '';
  dialog.showModal();
});

// Product tour: engine in tour.mjs, steps in tours.mjs. Finished or skipped tours are stored in SQLite through
// /api/tour, so the state survives restarts even though the dashboard gets a new port (and storage origin) each launch.
const helpToggle = byId('help-toggle');
const helpMenu = byId('help-menu');
const tourState = { autoChecked: false, returnView: null };
const tour = createTour({
  currentView: () => state.view,
  navigate: view => { if (state.view !== view) show(view, true); },
  ready: () => preflightScreen.hidden && content.getAttribute('aria-busy') === 'false',
  onFinish: ({ tour: finished, status }) => {
    const returnView = tourState.returnView;
    tourState.returnView = null;
    if (status === 'replaced') return;
    if (returnView && state.view !== returnView) show(returnView, true);
    if (status !== 'completed' && status !== 'dismissed') return;
    if (state.overview) state.overview.tours = { ...state.overview.tours, [finished.id]: { version: finished.version, status } };
    request('/api/tour', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tour: finished.id, version: finished.version, status }) })
      .then(() => announce(status === 'completed'
        ? 'Đã xong phần hướng dẫn. Bấm Hướng dẫn ở đầu trang để xem lại bất cứ lúc nào.'
        : 'Đã ẩn hướng dẫn. Bấm Hướng dẫn ở đầu trang khi cần xem lại.', 'info'))
      .catch(() => announce('Chưa lưu được trạng thái hướng dẫn trên máy. Hướng dẫn có thể hiện lại lần sau.', 'warning'));
  },
});

function startTour(definition, steps) {
  closeHelp(); // focus returns to the Hướng dẫn button, and back there again when the tour ends
  tourState.returnView = state.view;
  tour.start(definition, { steps });
}

// Opens the first unseen tour once per page load, after the preflight screen has closed and the first screen is drawn.
function maybeStartTour() {
  if (tourState.autoChecked || tour.active || !preflightScreen.hidden || !state.overview?.tours) return;
  if (document.querySelector('dialog[open]')) return;
  tourState.autoChecked = true;
  const next = pendingTour(state.overview.tours);
  if (!next) return;
  setTimeout(() => {
    if (tour.active || !preflightScreen.hidden || document.querySelector('dialog[open]')) {
      tourState.autoChecked = false;
      return;
    }
    startTour(next.tour, next.steps);
  }, 400);
}

byId('help-tours').innerHTML = Object.values(tours).map(item => '<li><button type="button" data-tour-start="' + escape(item.id) +
  '"><strong>' + escape(item.menu.label) + '</strong><span>' + escape(item.menu.hint + ' · ' + item.steps.length + ' bước') +
  '</span></button></li>').join('');

function closeHelp(restoreFocus = true) {
  if (helpMenu.hidden) return;
  helpMenu.hidden = true;
  helpToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus) helpToggle.focus();
}

helpToggle.addEventListener('click', () => {
  if (!helpMenu.hidden) return closeHelp(false);
  helpMenu.hidden = false;
  helpToggle.setAttribute('aria-expanded', 'true');
  // Keep the menu inside the window whichever side of the header the button wrapped to.
  const wrapper = helpToggle.parentElement.getBoundingClientRect();
  const width = helpMenu.offsetWidth;
  const left = Math.min(Math.max(12, wrapper.right - width), document.documentElement.clientWidth - 12 - width);
  helpMenu.style.left = (left - wrapper.left) + 'px';
  helpMenu.style.right = 'auto';
  helpMenu.querySelector('button')?.focus();
});
helpMenu.addEventListener('click', event => {
  const id = event.target.closest('[data-tour-start]')?.dataset.tourStart;
  if (id && Object.hasOwn(tours, id)) startTour(tours[id]);
});
document.addEventListener('click', event => {
  if (!helpMenu.hidden && !event.target.closest('.help')) closeHelp(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !helpMenu.hidden) { event.preventDefault(); closeHelp(); }
});

// Weather background: the sky behind the page follows the weather in Trường Vinh (Open-Meteo, read by the dashboard
// every 15 minutes) and the time of day, day from 06:00 and night from 18:00 Vietnam time. Panels and tables keep their
// cream cards, so the data reads the same in any weather. The chip in the header shows the details and two switches.
const sky = byId('weather-sky');
const weatherChip = byId('weather-chip');
const weatherPop = byId('weather-pop');
const weatherIcons = {
  day: { clear: '☀️', cloudy: '⛅', rain: '🌧️', storm: '⛈️', fog: '🌫️', none: '🌤️' },
  night: { clear: '🌙', cloudy: '☁️', rain: '🌧️', storm: '⛈️', fog: '🌫️', none: '🌙' },
};
const skyArt = {
  clear: { day: '<i class="sky-rays"></i><i class="sky-sun"></i><i class="sky-glow"></i><i class="sky-cloud c2"></i>',
    night: '<i class="sky-stars"></i><i class="sky-stars near"></i><i class="sky-moon"></i>' },
  cloudy: { day: '<i class="sky-cloud c5"></i><i class="sky-cloud c1"></i><i class="sky-cloud c2"></i><i class="sky-cloud c3"></i><i class="sky-cloud c4"></i>',
    night: '<i class="sky-stars"></i><i class="sky-moon"></i><i class="sky-cloud c1"></i><i class="sky-cloud c3"></i><i class="sky-cloud c4"></i>' },
  rain: '<i class="sky-cloud c5"></i><i class="sky-cloud c1"></i><i class="sky-cloud c3"></i><i class="sky-rain far"></i><i class="sky-rain"></i>' +
    '<i class="sky-puddle"><b></b><b></b><b></b><b></b></i>',
  storm: '<i class="sky-cloud c5"></i><i class="sky-cloud c1"></i><i class="sky-cloud c3"></i><i class="sky-rain far"></i><i class="sky-rain"></i>' +
    '<i class="sky-flash"></i><i class="sky-bolt"></i><i class="sky-puddle"><b></b><b></b><b></b><b></b></i>',
  fog: '<i class="sky-fog f1"></i><i class="sky-fog f2"></i><i class="sky-fog f3"></i>',
  none: { day: '', night: '<i class="sky-stars"></i>' },
};
const vnHourFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hourCycle: 'h23' });
const hourFormat = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' });
const daypartNow = () => { const hour = Number(vnHourFormat.format(new Date())); return hour >= 6 && hour < 18 ? 'day' : 'night'; };
let weatherState = null;
let weatherTimer;
let skySwap;

function weatherLook() {
  const data = weatherState;
  if (!data?.configured || data.prefs?.enabled === false) return null;
  const part = daypartNow();
  const kind = data.kind ?? 'none';
  // Without a reading the day keeps the usual look; the night still turns dark.
  return kind === 'none' && part === 'day' ? null : { kind, part };
}

function applySky() {
  const root = document.documentElement;
  const look = weatherLook();
  if (weatherState?.prefs?.motion === false) root.dataset.weatherMotion = 'off';
  else delete root.dataset.weatherMotion;
  const key = look ? look.kind + '/' + look.part : '';
  if ((sky.dataset.look ?? '') === key) return;
  const paint = () => {
    sky.dataset.look = key;
    if (look) {
      root.dataset.weather = look.kind;
      root.dataset.daypart = look.part;
      const art = skyArt[look.kind];
      sky.innerHTML = typeof art === 'string' ? art : art[look.part];
    } else {
      delete root.dataset.weather;
      delete root.dataset.daypart;
      sky.innerHTML = '';
    }
    sky.classList.remove('swapping');
  };
  clearTimeout(skySwap);
  // Fade the old sky out before the new one comes in; the first paint needs no fade.
  if (sky.dataset.look === undefined) return paint();
  sky.classList.add('swapping');
  skySwap = setTimeout(paint, 600);
}

function weatherDetails() {
  const data = weatherState;
  const part = daypartNow();
  const icon = (kind, when = part) => weatherIcons[when][kind ?? 'none'];
  const now = data.available
    ? '<div class="wx-now"><span class="wx-big" aria-hidden="true">' + icon(data.kind) + '</span><div><b>' + escape(data.temperature) + '°C</b> ' +
      escape(data.label) + '<br><small>Cảm giác ' + escape(data.feelsLike) + '°C · Độ ẩm ' + escape(data.humidity) + '% · Gió ' + escape(data.wind) +
      ' km/h</small></div></div>'
    : '<p class="subtle">Chưa lấy được thời tiết. Nền vẫn đổi theo ngày và đêm.</p>';
  const hours = (data.hours ?? []).map(hour => '<li><span>' + escape(hourFormat.format(new Date(hour.time))) + '</span><span aria-hidden="true">' +
    icon(hour.kind, hour.daypart) + '</span><span>' + escape(hour.temperature) + '°</span><small title="Khả năng mưa">' +
    (hour.rainChance == null ? '' : '☂ ' + escape(hour.rainChance) + '%') + '</small></li>').join('');
  const prefs = data.prefs ?? { enabled: true, motion: true };
  return '<div class="pop-head"><strong>Thời tiết · ' + escape(data.place) + '</strong><button type="button" class="pop-close" data-wx="close" aria-label="Đóng">×</button></div>' +
    now + (hours ? '<ol class="wx-hours" aria-label="Vài giờ tới">' + hours + '</ol>' : '') +
    '<p class="subtle">Giao diện đang là <strong>' + (part === 'day' ? 'ban ngày' : 'ban đêm') + '</strong> (ngày từ 6:00, đêm từ 18:00).</p>' +
    '<label class="wx-toggle"><input type="checkbox" data-wx-pref="enabled"' + (prefs.enabled ? ' checked' : '') + '> Nền đổi theo thời tiết</label>' +
    '<label class="wx-toggle"><input type="checkbox" data-wx-pref="motion"' + (prefs.motion ? ' checked' : '') + (prefs.enabled ? '' : ' disabled') +
    '> Hiệu ứng động (mưa, mây, sao)</label>' +
    '<small class="wx-foot">Nguồn Open-Meteo · cập nhật ' + escape(at(data.fetchedAt)) + (data.stale ? ' · lần đọc mới nhất chưa thành công' : '') + '</small>';
}

function renderWeather(data) {
  if (data) weatherState = data;
  if (!weatherState) return;
  applySky();
  weatherChip.hidden = !weatherState.configured;
  if (weatherChip.hidden) return;
  const data2 = weatherState;
  const part = daypartNow();
  byId('weather-icon').textContent = weatherIcons[part][data2.kind ?? 'none'];
  byId('weather-text').textContent = data2.available ? data2.temperature + '°C · ' + data2.label : (part === 'day' ? 'Ban ngày' : 'Ban đêm') + ' · chưa có thời tiết';
  weatherChip.setAttribute('aria-label', 'Thời tiết ' + weatherState.place + ': ' + byId('weather-text').textContent + '. Bấm để xem chi tiết.');
  if (!weatherPop.hidden) weatherPop.innerHTML = weatherDetails();
}

function setWeatherOpen(open) {
  weatherPop.hidden = !open;
  weatherChip.setAttribute('aria-expanded', String(open));
  if (open) weatherPop.innerHTML = weatherDetails();
}

async function pollWeather() {
  clearTimeout(weatherTimer);
  try { renderWeather(await (await request('/api/weather')).json()); } catch {}
  weatherTimer = setTimeout(pollWeather, 5 * 60000);
}

weatherChip?.addEventListener('click', () => setWeatherOpen(weatherPop.hidden));
weatherPop?.addEventListener('click', event => {
  if (event.target.closest('[data-wx="close"]')) { setWeatherOpen(false); weatherChip.focus(); }
});
weatherPop?.addEventListener('change', async event => {
  const input = event.target.closest('[data-wx-pref]');
  if (!input || !weatherState) return;
  const prefs = { ...(weatherState.prefs ?? { enabled: true, motion: true }), [input.dataset.wxPref]: input.checked };
  try {
    renderWeather(await (await request('/api/weather/prefs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(prefs) })).json());
  } catch (error) { announce(displayError(error), 'error'); }
});
document.addEventListener('click', event => {
  if (weatherPop && !weatherPop.hidden && !event.target.closest('.weather')) setWeatherOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && weatherPop && !weatherPop.hidden) { setWeatherOpen(false); weatherChip.focus(); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void pollWeather(); });
// Day turns into night at 18:00 and back at 06:00 without a reload.
setInterval(() => renderWeather(), 30000);

if (launchPreflight) void runPreflight();
else show(state.view);
void pollQuota();
void pollWeather();

// Room photos of a hotel (the "Ảnh hạng phòng" fold of a hotel card): loaded when opened, followed while a task runs.
const photoPanels = new Map();
async function loadRoomPhotos(details) {
  const propertyId = Number(details.dataset.roomPhotos);
  const target = details.querySelector('.room-photos-body');
  try {
    const data = await (await request('/api/room-photos?propertyId=' + propertyId)).json();
    if (!details.isConnected) return;
    target.innerHTML = roomPhotosMarkup(data);
    for (const img of target.querySelectorAll('img[data-thumb-id]')) {
      void request('/api/room-photos/thumb?id=' + img.dataset.thumbId).then(response => response.json())
        .then(({ src }) => { if (img.isConnected && /^data:image\/jpeg;base64,/u.test(src)) img.src = src; }).catch(() => {});
    }
    clearTimeout(photoPanels.get(propertyId));
    if (data.task?.running || data.busyElsewhere) photoPanels.set(propertyId, setTimeout(() => { if (details.open) void loadRoomPhotos(details); }, 2000));
  } catch (error) {
    if (details.isConnected) target.innerHTML = '<p class="notice error" role="alert">' + escapeText(displayError(error)) + '</p>';
  }
}
const escapeText = value => String(value ?? '').replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
content.addEventListener('toggle', event => {
  const details = event.target;
  if (details instanceof HTMLDetailsElement && details.dataset.roomPhotos && details.open) void loadRoomPhotos(details);
}, true);
async function loadDriveConnection() {
  const target = byId('drive-connection');
  if (!target) return;
  try {
    const drive = await (await request('/api/drive/status')).json();
    if (target.isConnected && drive) {
      target.innerHTML = panel('Google Drive', '<div class="panel-body">' + driveConnectionMarkup(drive) + '</div>', 'major');
    }
  } catch (error) {
    if (target.isConnected) target.textContent = displayError(error);
  }
}

content.addEventListener('submit', async event => {
  const form = event.target.closest?.('[data-drive-connect]');
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector('button');
  if (button.disabled) return;
  const status = form.querySelector('[data-drive-connect-status]');
  const input = Object.fromEntries(new FormData(form));
  form.reset();
  button.disabled = true;
  status.textContent = 'Đang chờ bạn chọn tài khoản và cấp quyền trong trình duyệt…';
  try {
    await request('/api/drive/connect', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input) });
    await loadDriveConnection();
    announce('Đã kết nối Google Drive (chỉ đọc).', 'success');
  } catch (error) {
    status.textContent = roomPhotoErrors[error?.message] || displayError(error);
  } finally {
    button.disabled = false;
  }
});
content.addEventListener('input', ({ target }) => {
  if (!target.hasAttribute?.('data-album-input')) return;
  const line = target.closest('form')?.querySelector('[data-album-error]');
  if (!line) return;
  const problem = albumFieldError(target.value);
  line.textContent = problem ?? '';
  line.hidden = !problem;
});
content.addEventListener('click', async event => {
  const button = event.target.closest?.('[data-photo-task]');
  if (!button) return;
  const details = button.closest('[data-room-photos]');
  const task = button.dataset.photoTask;
  button.disabled = true;
  try {
    await request('/api/room-photos/run', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ propertyId: Number(details.dataset.roomPhotos), task, confirmed: true }) });
  } catch (error) {
    announce(error?.dimoMessage || roomPhotoErrors[error?.message] || displayError(error), 'error');
  }
  if (details.isConnected) void loadRoomPhotos(details);
});
content.addEventListener('change', async ({ target }) => {
  const id = target.dataset?.photoRoom ?? target.dataset?.photoNote;
  if (!id) return;
  const details = target.closest('[data-room-photos]');
  const row = target.closest('tr');
  const room = target.dataset.photoRoom !== undefined ? target.value : row?.querySelector('[data-photo-room]')?.value ?? '';
  const note = row?.querySelector('[data-photo-note]')?.value;
  try {
    await request('/api/room-photos/plan', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: Number(id), room_name: room || null, ...(note !== undefined ? { note } : {}) }) });
  } catch (error) {
    announce(roomPhotoErrors[error?.message] || displayError(error), 'error');
  }
  if (details?.isConnected) void loadRoomPhotos(details);
});

// "Bài ưu đãi": photos load one by one after the page renders; files download on click.
function loadOfferImages() {
  for (const img of content.querySelectorAll('img[data-offer-part]')) {
    const [post, seq] = img.dataset.offerPart.split(':');
    void request('/api/offer-posts/part?post=' + encodeURIComponent(post) + '&seq=' + encodeURIComponent(seq)).then(response => response.json())
      .then(({ src }) => { if (img.isConnected && /^data:image\/(jpeg|png|webp|gif);base64,/u.test(src)) img.src = src; }).catch(() => {});
  }
}
const sendOffer = (path, payload) => request(path, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ ...payload, confirmed: true }) }).then(response => response.json());
const offerActionDone = { stop: 'Đã dừng đăng bài này.', publish: 'Đã đưa bài vào hàng đăng ngay.', retract: 'Đã thu hồi bài.' };
content.addEventListener('click', async event => {
  if (state.view !== 'offer-posts') return;
  const tab = event.target.closest('[data-offer-state]');
  if (tab) {
    state.filters = tab.dataset.offerState ? { state: tab.dataset.offerState } : {};
    void refresh();
    return;
  }
  const file = event.target.closest('[data-offer-file]');
  if (file) {
    const [post, seq] = file.dataset.offerFile.split(':');
    try {
      const response = await request('/api/offer-posts/part?post=' + encodeURIComponent(post) + '&seq=' + encodeURIComponent(seq));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = file.textContent.trim() || 'tep';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    } catch (error) { announce(displayError(error), 'error'); }
    return;
  }
  const control = event.target.closest('[data-offer-action],[data-offer-sync],[data-offer-pause]');
  if (!control) return;
  // Retracting a post others may already see takes a second click on the same button.
  if (control.dataset.offerAction === 'retract' && control.dataset.armed !== '1') {
    const label = control.textContent;
    control.dataset.armed = '1';
    control.textContent = 'Bấm lần nữa để xác nhận';
    setTimeout(() => { if (control.isConnected) { control.dataset.armed = ''; control.textContent = label; } }, 5000);
    return;
  }
  control.disabled = true;
  try {
    if (control.dataset.offerAction) {
      await sendOffer('/api/offer-posts/action', { id: Number(control.dataset.offerId), action: control.dataset.offerAction });
      announce(offerActionDone[control.dataset.offerAction], 'success');
    } else if (control.dataset.offerSync) {
      const record = await sendOffer('/api/offer-posts/sync', {});
      announce(record?.error ? displayError({ message: record.error }) : 'Đã đồng bộ: đăng ' + (record?.published ?? 0) + ', thu hồi ' +
        (record?.retracted ?? 0) + (record?.failed?.length ? ', lỗi ' + record.failed.length : '') + '.', record?.error ? 'error' : 'success');
    } else {
      const paused = control.dataset.offerPause === '1';
      await sendOffer('/api/offer-posts/pause', { paused });
      announce(paused ? 'Đã tạm dừng tự đăng bài ưu đãi.' : 'Đã bật lại tự đăng bài ưu đãi.', 'success');
    }
    await refresh();
  } catch (error) {
    announce(displayError(error), 'error');
    if (control.isConnected) control.disabled = false;
  }
});
content.addEventListener('submit', async event => {
  const form = event.target.closest?.('form[data-offer-settings]');
  if (!form) return;
  event.preventDefault();
  const fields = new FormData(form);
  const label = String(fields.get('label') ?? '').trim();
  try {
    await sendOffer('/api/offer-posts/settings', { groupId: form.dataset.offerSettings, enabled: fields.get('enabled') === 'on',
      show_sender: fields.get('show_sender') === 'on', label: label || null });
    announce('Đã lưu cài đặt tự đăng của nhóm.', 'success');
    await refresh();
  } catch (error) { announce(displayError(error), 'error'); }
});
