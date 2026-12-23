// Pure UI markup helpers for DIMO sync, API key connection, pending confirmation queue and hotel contracts.
import { albumIssueLabels, parsePhotoAlbumUrl } from './album-url.mjs';
import { looksLikeCode, statusText } from './friendly-text.mjs';
import { hasNoRoomLines, rateLineKind } from './rate-line-kind.mjs';

export const DIMO_ACTION_LABELS = {
  OVERWRITE: 'Ghi đè',
  LINK: 'Chỉ liên kết',
  SKIP: 'Bỏ qua',
  SELECT_HOTEL: 'Chọn khách sạn này',
  CREATE: 'Tạo khách sạn mới',
  REPLACE: 'Thay hợp đồng',
  KEEP_BOTH: 'Giữ cả hai',
  LINK_ALSO: 'Gắn thêm',
  CONFIRM: 'Xác nhận đúng khách sạn',
};

const roleLabels = {
  ADMIN: 'Quản trị',
  MANAGER: 'Quản lý',
  STAFF: 'Nhân viên',
};

const scanStatusNotes = {
  NOT_SCANNED: 'Hợp đồng chờ kiểm tra virus',
  FAILED: 'Hợp đồng kiểm tra tệp chưa đạt',
};

const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

const day = value => value ? String(value).slice(0, 10).split('-').reverse().join('/') : '—';

const dateFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' });
const timeFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' });
const at = value => value && Number.isFinite(Date.parse(value)) ? dateFmt.format(new Date(value)) : '—';
const atTime = value => value && Number.isFinite(Date.parse(value)) ? timeFmt.format(new Date(value)) : '—';

const money = (price, currency = 'VND') => {
  if (!Number.isFinite(price)) return '—';
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency: currency || 'VND' }).format(price);
};

const range = (from, to) => {
  if (from && to) return day(from) + ' – ' + day(to);
  if (from) return 'Từ ' + day(from);
  if (to) return 'Đến ' + day(to);
  return '—';
};

const badge = (tone, text) => '<span class="badge ' + tone + '">' + escape(text) + '</span>';

export function dimoConnectMarkup(status, { error = null, compact = false } = {}) {
  const connected = Boolean(status?.connected);
  const urlValue = status?.baseUrl || 'https://chat.dimotravel.vn';
  const scopes = (status?.scopes ?? []).map(code => status?.scopeLabels?.[code] ?? 'quyền khác');
  const ownerRole = roleLabels[status?.owner?.role] ?? '';
  const ownerLine = status?.owner?.name
    ? ' của ' + status.owner.name + (ownerRole ? ' (' + ownerRole + ')' : '')
    : '';
  const info = connected
    ? '<div class="dimo-connected-info">' +
        '<p class="notice success"><strong>✔ Đã kết nối</strong> — khóa "' + escape(status.name || status.keyId || 'DIMO') + '"' + escape(ownerLine) +
        (scopes.length ? '<br>Quyền: ' + escape(scopes.join(' · ')) : '') +
        (status.expiresAt ? '<br>Hết hạn: ' + escape(at(status.expiresAt)) +
          (status.daysLeft != null ? ' (còn ' + escape(status.daysLeft) + ' ngày)' : '') : '') +
        '</p>' +
        (!compact && status.expiringSoon ? '<p class="notice warning">Khóa sắp hết hạn, nhờ quản lý tạo khóa mới.</p>' : '') +
      '</div>'
    : '<p class="subtle">Chưa kết nối khóa API DIMO trên máy này. Mỗi máy dùng một khóa riêng do quản lý cấp trên DIMO.</p>';
  const errBox = error ? '<p class="notice error" role="alert">' + escape(error) + '</p>' : '';
  const form = '<form class="dimo-connect-form" data-form="dimo-connect">' +
    '<label>Địa chỉ DIMO<input name="baseUrl" type="url" required maxlength="500" value="' + escape(urlValue) + '"></label>' +
    '<label>Khóa API<input name="apiKey" type="password" autocomplete="off" maxlength="400" placeholder="' +
      (connected ? 'Dán khóa mới nếu muốn đổi khóa' : 'Dán khóa API (zlk_…) ở đây') + '"></label>' +
    '<div class="actions">' +
      '<button type="submit" class="button">' + (connected ? 'Kiểm tra lại' : 'Kiểm tra') + '</button>' +
      (connected ? '<button type="button" class="button outline" data-dimo-action="disconnect">Xóa khóa</button>' : '') +
    '</div></form>';
  return (compact ? '' : '<h2>Kết nối DIMO</h2>') + info + errBox + form;
}

const pendingKindLabel = kind => ({ hotel: 'Khách sạn', hotel_maps: 'Link Google Maps', hotel_album: 'Album ảnh', promotion: 'Ưu đãi',
  contract: 'Hợp đồng', rate_sheet: 'Bảng giá' })[kind] ?? 'Mục khác';

function summarizeCounts(counts = {}) {
  const specs = [
    ['promotions_created', 'ưu đãi mới'],
    ['promotions_updated', 'ưu đãi cập nhật'],
    ['promotions_replaced_expired', 'ưu đãi thay bản đã hết hạn'],
    ['promotions_unchanged', 'ưu đãi đã có'],
    ['hotels_created', 'khách sạn mới'],
    ['hotels_linked', 'khách sạn đã liên kết'],
    ['hotels_overwritten', 'khách sạn đã ghi đè'],
    ['contracts_linked', 'hợp đồng đã gắn'],
    ['contracts_replaced_expired', 'hợp đồng thay bản hết hạn'],
    ['contracts_unchanged', 'hợp đồng đã có trên DIMO'],
    ['rate_sheets_created', 'bảng giá mới (chờ DIMO duyệt)'],
    ['rate_sheets_updated', 'bảng giá phiên bản mới (chờ DIMO duyệt lại)'],
    ['rate_sheets_unchanged', 'bảng giá đã có'],
    ['rate_sheets_would_create', 'bảng giá sẽ tạo'],
    ['rate_sheets_would_update', 'bảng giá sẽ cập nhật'],
    ['rate_sheets_skipped_older', 'bảng giá cũ hơn bản trên DIMO'],
  ];
  return specs.filter(([key]) => Number(counts[key]) > 0).map(([key, label]) => counts[key] + ' ' + label);
}

export function dimoPushResultMarkup(run, promoTypeLabels = {}) {
  if (!run) return '';
  const counts = run.counts ?? {};
  const okParts = summarizeCounts(counts);
  const mapsItems = (Array.isArray(run.items) ? run.items : []).filter(item => item.kind === 'hotel' && item.maps_result);
  const albumItems = (Array.isArray(run.items) ? run.items : []).filter(item => item.kind === 'hotel' && item.album_result);
  const pendingCount = (Number(counts.hotels_pending) || 0) + (Number(counts.promotions_pending) || 0) +
    (Number(counts.contracts_pending) || 0) + (Number(counts.rate_sheets_pending) || 0) +
    mapsItems.filter(item => item.maps_result === 'PENDING').length + albumItems.filter(item => item.album_result === 'PENDING').length;
  const expiredIncoming = Number(counts.promotions_skipped_expired_incoming) || 0;
  const items = Array.isArray(run.items) ? run.items : [];
  const invalidItems = items.filter(item => item.result === 'INVALID');
  const retryUploads = items.filter(item => (item.kind === 'contract' || item.kind === 'rate_sheet') && item.result === 'UPLOAD_NEEDED' && item.upload_id);
  const warnings = Array.isArray(run.localWarnings) ? run.localWarnings : [];
  const changedTypes = items.filter(item => item.type_note);
  const quarantine = items.filter(item => item.kind === 'contract' && item.scan_status && item.scan_status !== 'CLEAN');

  const lines = [];
  if (okParts.length) lines.push('<p class="dimo-line ok">✔ ' + escape(okParts.join(' · ')) + '</p>');
  if (pendingCount > 0 && run.dry_run) {
    // A preview writes nothing on DIMO, so these questions are not in "Chờ xác nhận" yet: list them here instead.
    const asked = items.filter(item => item.result === 'PENDING' || item.maps_result === 'PENDING' || item.album_result === 'PENDING');
    lines.push('<p class="dimo-line pending">⏸ Khi đẩy thật, DIMO sẽ hỏi xác nhận ' + escape(pendingCount) + ' mục. ' +
      'Xem trước không ghi gì lên DIMO nên các mục này chưa có trong trang Chờ xác nhận.</p>' +
      (asked.length ? '<details class="fold"><summary>Các mục DIMO sẽ hỏi (' + asked.length + ')</summary><ul>' +
        asked.map(item => '<li>' + escape(pendingKindLabel(item.kind)) + ': ' + escape(item.message ?? item.ref) + '</li>').join('') +
        '</ul></details>' : ''));
  } else if (pendingCount > 0) {
    lines.push('<p class="dimo-line pending">⏸ ' + escape(pendingCount) + ' mục chờ bạn xác nhận ghi đè ' +
      '<button type="button" class="button secondary" data-dimo-action="open-pending">Xem ngay</button></p>');
  }
  const mapsSet = mapsItems.filter(item => ['SET', 'UPDATED'].includes(item.maps_result)).length;
  if (mapsSet) lines.push('<p class="dimo-line ok">✔ ' + escape(mapsSet) + ' link Google Maps đã ghi</p>');
  const mapsRejected = mapsItems.filter(item => item.maps_result === 'NOT_PLACE' || item.maps_result === 'SOURCE_INVALID');
  if (mapsRejected.length) {
    lines.push('<p class="dimo-line err">✖ DIMO không nhận ' + escape(mapsRejected.length) +
      ' link Google Maps (không trỏ thẳng tới địa điểm hoặc thiếu nguồn hợp lệ); khách sạn vẫn được ghi</p>');
  }
  const albumSet = albumItems.filter(item => item.album_result === 'SET').length;
  if (albumSet) lines.push('<p class="dimo-line ok">✔ ' + escape(albumSet) + ' link album ảnh Google Drive đã ghi</p>');
  const albumRejected = albumItems.filter(item => item.album_result === 'NOT_DRIVE_FOLDER');
  if (albumRejected.length) {
    lines.push('<p class="dimo-line err">✖ DIMO không nhận ' + escape(albumRejected.length) +
      ' link album (không phải thư mục Google Drive); khách sạn vẫn được ghi. Sửa link trong hồ sơ khách sạn.</p>');
  }
  if (expiredIncoming > 0) {
    lines.push('<p class="dimo-line muted">– ' + escape(expiredIncoming) + ' ưu đãi đã hết hạn, DIMO không ghi</p>');
  }
  if (invalidItems.length) {
    lines.push('<p class="dimo-line err">✖ ' + escape(invalidItems.length) + ' mục lỗi: "' +
      escape(invalidItems[0].message || 'Dữ liệu chưa hợp lệ') + '"</p>');
  }
  for (const item of retryUploads) {
    lines.push('<p class="dimo-line err">✖ ' + (item.kind === 'rate_sheet' ? 'Tệp bảng giá ' : 'Tệp hợp đồng ') + escape(item.filename || item.title || '') + ': ' + escape(item.message || 'Chưa tải lên được.') +
      ' <button type="button" class="button outline" data-dimo-action="upload-retry" data-ref="' + escape(item.ref) + '">Gửi lại tệp</button></p>');
  }
  for (const item of quarantine) {
    lines.push('<p class="dimo-line pending">ℹ ' + escape(scanStatusNotes[item.scan_status] ?? item.message ?? 'Hợp đồng đang kiểm tra') + '</p>');
  }
  if (!lines.length) lines.push('<p class="subtle">Không có thay đổi mới nào được ghi nhận.</p>');

  const warningMarkup = warnings.length
    ? '<div class="notice warning"><strong>Cảnh báo trước khi gửi (' + warnings.length + ')</strong><ul>' +
      warnings.map(item => '<li>' + escape(item.message) + '</li>').join('') + '</ul></div>'
    : '';
  const typeNotes = changedTypes.length
    ? '<details class="fold"><summary>Loại ưu đãi DIMO đã điều chỉnh (' + changedTypes.length + ')</summary><ul>' +
      changedTypes.map(item => '<li>' + escape((promoTypeLabels[item.promo_type] ?? 'Loại khác') + ' · ' + item.type_note) + '</li>').join('') + '</ul></details>'
    : '';
  const detailItems = items.length
    ? '<details class="fold"><summary>Chi tiết từng mục (' + items.length + ')</summary><ul>' +
      items.map(item => '<li>' + badge(item.result === 'INVALID' ? 'error' : item.result === 'PENDING' ? 'warning' : 'info', statusText(item.result)) +
        ' ' + escape(item.message) + (item.type_note ? ' · ' + escape(item.type_note) : '') + '</li>').join('') + '</ul></details>'
    : '';

  return '<div class="dimo-run-summary">' +
    '<p><strong>' + (run.dry_run ? 'Xem trước kết quả đẩy lên DIMO lúc ' : 'Đã đẩy lên DIMO lúc ') +
    escape(atTime(run.finished_at || run.started_at)) + '</strong>' +
    (run.dry_run ? ' ' + badge('info', 'Chưa ghi dữ liệu') : '') + '</p>' +
    lines.join('') + warningMarkup + typeNotes + detailItems + '</div>';
}

// Hotels kept out of the push and the CSV because DIMO already lists a hotel with almost the same name.
export function dimoHotelHoldsMarkup(holds) {
  if (!holds?.length) return '';
  const button = (ref, id, text) => '<button type="button" class="button outline" data-dimo-action="hotel-hold" data-ref="' + escape(ref) +
    '" data-hotel-id="' + escape(id) + '">' + escape(text) + '</button>';
  return '<div class="notice warning"><strong>Gần giống khách sạn đã có trên DIMO (' + holds.length + ')</strong>' +
    '<p>Chưa gửi thêm gì cho các khách sạn này cho tới khi bạn chọn.</p>' + holds.map(hold =>
    '<p><strong>' + escape(hold.name) + '</strong>' + (hold.dimo_listed ? ' · đã có mã ' + escape(hold.dimo_id) + ' trên DIMO' : '') + '</p>' +
    '<ul>' + hold.similar.map(hotel => '<li>' + escape(hotel.name) + ' (mã ' + escape(hotel.id) + ')' +
      (hotel.province ? ' · ' + escape(hotel.province) : '') + (hotel.same_address ? ' · cùng địa chỉ' : '') + '</li>').join('') + '</ul>' +
    (hold.dimo_listed ? '<p>Nếu trùng, hãy báo DIMO mã đúng để gộp, rồi bấm Xem trước để kiểm tra lại.</p>' : '') +
    '<div class="actions">' + (hold.dimo_listed ? '' : hold.similar.map(hotel => button(hold.ref, hotel.id, 'Là mã ' + hotel.id)).join('')) +
    button(hold.ref, '', 'Là khách sạn khác') + '</div>').join('') + '</div>';
}

export function dimoSyncPanelBody(status, lastPush, { pushing = false, progress = null, error = null, promoTypeLabels = {} } = {}) {
  const connected = Boolean(status?.connected);
  const progressText = progress?.stage === 'upload'
    ? 'Đang gửi tệp hợp đồng ' + (progress.done + 1) + '/' + progress.total + (progress.filename ? ': ' + progress.filename : '') + '…'
    : 'Đang đẩy dữ liệu lên DIMO…';
  const statusLine = connected
    ? '<p class="dimo-conn-line">' + badge('success', 'Đã kết nối DIMO') + ' <strong>' + escape(status.name || status.keyId) + '</strong>' +
      (status.owner?.name ? ' · ' + escape(status.owner.name) : '') +
      (status.pendingCount ? ' · ' + badge('warning', status.pendingCount + ' mục chờ xác nhận') : '') + '</p>' +
      (status.expiringSoon ? '<p class="notice warning">Khóa sắp hết hạn, nhờ quản lý tạo khóa mới.</p>' : '')
    : '<p class="subtle">Chưa kết nối khóa API DIMO. Dán khóa trong Kiểm tra hệ thống hoặc mở phần cấu hình bên dưới.</p>';
  const buttons = '<div class="actions">' +
    '<button type="button" class="button" id="dimo-push" data-dimo-action="push"' + (!connected || pushing ? ' disabled' : '') + '>Đẩy lên DIMO</button>' +
    '<button type="button" class="button outline" id="dimo-push-dry" data-dimo-action="push-dry"' + (!connected || pushing ? ' disabled' : '') + '>Xem trước</button>' +
    '<button type="button" class="button outline" id="dimo-refresh" data-dimo-action="refresh"' + (!connected || pushing ? ' disabled' : '') + '>Cập nhật trạng thái</button>' +
    '<button type="button" class="button outline" id="dimo-v3-export-open" data-dimo-action="open-v3-export">Xuất CSV v3 cho DIMO</button>' +
    (status?.pendingCount ? '<button type="button" class="button secondary" data-dimo-action="open-pending">Chờ xác nhận (' + escape(status.pendingCount) + ')</button>' : '') +
    '</div>';
  const progressBox = pushing ? '<p class="notice" role="status">' + escape(progressText) + '</p>' : '';
  const errorBox = error ? '<p class="notice error" role="alert">' + escape(error) + '</p>' : '';
  const summary = dimoPushResultMarkup(lastPush ?? status?.lastRun, promoTypeLabels);
  const configFold = '<details class="fold"' + (!connected ? ' open' : '') + '><summary>Cấu hình khóa kết nối DIMO</summary>' +
    '<div class="dimo-inline-connect">' + dimoConnectMarkup(status, { compact: true }) + '</div></details>';
  return statusLine + buttons + progressBox + errorBox + dimoHotelHoldsMarkup(status?.hotelHolds) + summary + configFold;
}

export function dimoOfferCell(item, promoTypeLabels = {}) {
  const info = item.dimo;
  if (!info) return badge('info', 'Chưa đẩy');
  const tone = info.tone || 'info';
  const finalType = info.promo_type ? (promoTypeLabels[info.promo_type] ?? 'Loại khác') : null;
  const note = info.state === 'rejected' || info.state === 'not_written'
    ? (info.detail ? '<small class="dimo-cell-note">' + escape(info.detail) + '</small>' : '')
    : info.type_note
      ? '<small class="dimo-cell-note">' + escape((finalType ? finalType + ' · ' : '') + info.type_note) + '</small>'
      : (finalType ? '<small class="dimo-cell-note">' + escape(finalType) + '</small>' : '');
  return '<div class="dimo-cell">' + badge(tone, info.label) + note + '</div>';
}

function lowestPrice(item) {
  if (!item) return '—';
  if (item.discount_percent != null) return 'Giảm ' + item.discount_percent + '%';
  const prices = (item.lines ?? []).map(line => line.price).filter(value => Number.isFinite(value));
  if (prices.length) return money(Math.min(...prices), item.lines?.[0]?.currency || 'VND');
  if (Number.isFinite(item.lowest_price)) return money(item.lowest_price, item.currency || 'VND');
  return '—';
}

function promotionCompareTable(item, promoTypeLabels) {
  const d = item.dimo ?? {};
  const inc = item.incoming ?? {};
  const rows = [
    ['Tên chương trình', d.title ?? '—', inc.title ?? '—'],
    ['Loại ưu đãi', d.promo_type ? promoTypeLabels[d.promo_type] ?? 'Loại khác' : '—', inc.promo_type ? promoTypeLabels[inc.promo_type] ?? 'Loại khác' : '—'],
    ['Ngày đặt', range(d.booking_from, d.booking_to), range(inc.booking_from, inc.booking_to)],
    ['Ngày ở', range(d.stay_from, d.stay_to), range(inc.stay_from, inc.stay_to)],
    ['Giá thấp nhất', lowestPrice(d), lowestPrice(inc)],
    ['Trạng thái trên DIMO', d.review_label ?? d.state_label ?? (d.review_status ? statusText(d.review_status) : '—'), inc.verification === 'verified' ? 'Đã xác minh' : 'Chưa xác minh'],
  ];
  return '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Tiêu chí</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
    rows.map(([label, left, right]) => '<tr' + (left !== right ? ' class="different"' : '') + '><th>' + escape(label) +
      '</th><td>' + escape(left) + '</td><td>' + escape(right) + '</td></tr>').join('') +
    '</tbody></table></div>';
}

function hotelDiffTable(diff) {
  if (!Array.isArray(diff) || !diff.length) return '';
  return '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Trường</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
    diff.map(row => '<tr class="different"><th>' + escape(row.label ?? 'Thông tin khác') + '</th><td>' +
      escape(row.dimo ?? '(trống)') + '</td><td>' + escape(row.incoming ?? '(trống)') + '</td></tr>').join('') +
    '</tbody></table></div>';
}

// The file name of a pending contract or rate sheet as a link that opens the stored copy (PDF and images in a new tab,
// other files download). Plain text when the tool has no stored copy of that file.
function pendingFileLink(item, text) {
  const file = item.local_file;
  if (!file?.kind || !file?.id) return escape(text);
  return '<button type="button" class="file-link" data-file-open data-file-kind="' + escape(file.kind) + '" data-file-id="' +
    escape(file.id) + '" data-file-name="' + escape(file.name ?? text ?? '') + '" title="Mở tệp để đối chiếu">' + escape(text) + '</button>';
}

function pendingFileMissing(item, fileKind) {
  return fileKind && !item.local_file
    ? '<p class="subtle">Không tìm thấy bản lưu của tệp này trong máy, nên chưa mở được để đối chiếu.</p>'
    : '';
}

function pendingCardMarkup(item, { selectedIds, hotelSearch, promoTypeLabels }) {
  const actions = Array.isArray(item.actions) ? item.actions : [];
  const batchAction = item.kind === 'hotel_album' ? null : actions.includes('OVERWRITE') ? 'OVERWRITE' : actions.includes('REPLACE') ? 'REPLACE' : null;
  const unnamed = 'Mục chưa có tên';
  const title = item.kind === 'hotel' ? (item.incoming?.name ?? 'Khách sạn chưa có tên')
    : item.kind === 'hotel_maps' ? 'Link Google Maps · ' + (item.dimo?.name ?? item.incoming?.name ?? unnamed)
    : item.kind === 'hotel_album' ? 'Album ảnh Google Drive · ' + (item.dimo?.name ?? item.incoming?.name ?? unnamed)
    : item.kind === 'contract' ? (item.incoming?.filename ?? 'Tệp hợp đồng')
    : item.kind === 'rate_sheet' ? (item.incoming?.title || (rateTypeName[item.incoming?.rate_type] ?? 'Bảng giá') + (item.incoming?.file?.filename ? ' · ' + item.incoming.file.filename : ''))
      : (item.incoming?.title || item.incoming?.supplier || unnamed);
  const dimoTarget = item.kind === 'hotel' && item.dimo?.hotel_id
    ? (item.dimo.name ? ' · trùng với khách sạn "' + item.dimo.name + '" trên DIMO' : ' · đã có trên DIMO')
    : item.kind === 'contract' && item.hotel?.name
      ? ' · khách sạn: ' + item.hotel.name
      : '';
  const checkbox = batchAction
    ? '<label class="pending-check"><input type="checkbox" data-pending-select="' + escape(item.pending_id) + '"' +
      (selectedIds.has(item.pending_id) ? ' checked' : '') + ' aria-label="Chọn ' + escape(title) + '"> </label>'
    : '';
  // Contracts and rate sheets name a file: its name opens the stored copy so the operator can compare before deciding.
  const fileKind = item.kind === 'contract' || (item.kind === 'rate_sheet' && item.incoming?.file);
  const waitingLine = item.waiting_items > 0
    ? '<p class="subtle">Kèm theo <strong>' + escape(item.waiting_items) + '</strong> ưu đãi / hợp đồng / bảng giá đang chờ khách sạn này.</p>'
    : '';

  let body = '';
  if (item.kind === 'hotel') {
    body += hotelDiffTable(item.diff);
    if (actions.includes('SELECT_HOTEL')) {
      const searchState = hotelSearch.get(item.pending_id) ?? { query: '', results: [] };
      const allCandidates = [...(item.candidates ?? [])];
      for (const found of searchState.results ?? []) {
        if (!allCandidates.some(c => String(c.hotel_id) === String(found.hotel_id))) allCandidates.push(found);
      }
      const list = allCandidates.length
        ? '<div class="candidate-list" role="radiogroup" aria-label="Ứng viên khách sạn trên DIMO">' +
          allCandidates.map((cand, index) => '<label class="candidate-option"><input type="radio" name="cand-' + escape(item.pending_id) +
            '" value="' + escape(cand.hotel_id) + '"' + (index === 0 ? ' checked' : '') + '><span><strong>' + escape(cand.name) + '</strong>' +
            (cand.province_city ? ' · ' + escape(cand.province_city) : '') +
            (cand.star_rating ? ' · ' + escape(cand.star_rating) + '★' : '') + '</span></label>').join('') + '</div>'
        : '<p class="subtle">Chưa có ứng viên khớp sẵn. Nhập tên để tìm khách sạn trên DIMO.</p>';
      const searchForm = '<div class="dimo-hotel-search"><input type="search" data-hotel-search-input="' + escape(item.pending_id) +
        '" placeholder="Tìm khách sạn trên DIMO…" value="' + escape(searchState.query ?? '') + '">' +
        '<button type="button" class="button outline" data-dimo-action="search-hotels" data-pending-id="' + escape(item.pending_id) + '">Tìm trên DIMO</button></div>';
      body += list + searchForm;
    }
  } else if (item.kind === 'hotel_maps') {
    const link = value => value ? '<a href="' + escape(value) + '" target="_blank" rel="noopener noreferrer">Mở link</a>' : '(trống)';
    const source = value => value?.method === 'operator' ? 'Người vận hành xác nhận'
      : value?.method === 'web_verified' ? 'AI đối chiếu trang chính thức' : '—';
    const inc = item.incoming ?? {};
    body += '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Tiêu chí</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
      '<tr class="different"><th>Google Maps</th><td>' + link(item.dimo?.google_maps_url) + '</td><td>' + link(inc.google_maps_url) + '</td></tr>' +
      '<tr><th>Nguồn</th><td>' + escape(source(item.dimo?.google_maps_source)) + '</td><td>' + escape(source(inc.google_maps_source)) + '</td></tr>' +
      '</tbody></table></div>';
  } else if (item.kind === 'hotel_album') {
    const link = value => value ? '<a href="' + escape(value) + '" target="_blank" rel="noopener noreferrer">Mở thư mục</a>' : '(trống)';
    body += '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Tiêu chí</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
      '<tr class="different"><th>Album Google Drive</th><td>' + link(item.dimo?.gdrive_album_url) + '</td><td>' +
      link(item.incoming?.gdrive_album_url) + '</td></tr></tbody></table></div>';
  } else if (item.kind === 'rate_sheet') {
    const inc = item.incoming ?? {};
    body += '<dl class="facts"><div><dt>Loại giá</dt><dd>' + escape(inc.rate_type ? rateTypeName[inc.rate_type] ?? 'Loại khác' : '—') + '</dd></div>' +
      '<div><dt>Kỳ ở</dt><dd>' + escape(range(inc.stay_from, inc.stay_to)) + '</dd></div>' +
      '<div><dt>Số dòng giá</dt><dd>' + escape((inc.lines ?? []).length) + '</dd></div>' +
      (inc.file ? '<div><dt>Tệp bảng giá</dt><dd>' + pendingFileLink(item, inc.file.filename || 'Tệp bảng giá') + '</dd></div>' : '') +
      '</dl>' + pendingFileMissing(item, fileKind);
  } else if (item.kind === 'promotion') {
    body += promotionCompareTable(item, promoTypeLabels);
  } else if (item.kind === 'contract') {
    const incoming = item.incoming ?? {};
    const existing = Array.isArray(item.existing_contracts) ? item.existing_contracts : [];
    body += '<dl class="facts">' +
      '<div><dt>Tệp hợp đồng</dt><dd>' + pendingFileLink(item, incoming.filename ?? 'Chưa có tên tệp') + '</dd></div>' +
      (incoming.contract_number ? '<div><dt>Số hợp đồng</dt><dd>' + escape(incoming.contract_number) + '</dd></div>' : '') +
      (incoming.valid_from || incoming.valid_to ? '<div><dt>Hiệu lực</dt><dd>' + escape(range(incoming.valid_from, incoming.valid_to)) + '</dd></div>' : '') +
      '</dl>';
    if (existing.length) {
      body += '<div class="dimo-existing-contracts"><p><strong>Hợp đồng đang có trên DIMO:</strong></p><ul>' +
        existing.map(c => '<li>' + escape((c.filename || c.contract_number || 'Hợp đồng') +
          (c.valid_from || c.valid_to ? ' · ' + range(c.valid_from, c.valid_to) : '') +
          (c.status ? ' · ' + c.status : '')) + '</li>').join('') + '</ul></div>';
    }
    body += pendingFileMissing(item, fileKind);
  }

  const actionButtons = actions.length
    ? '<div class="actions">' + actions.map((act, index) => {
      const tone = act === 'SKIP' ? 'outline' : index === 0 ? '' : 'secondary';
      return '<button type="button" class="button ' + tone + '" data-dimo-decide="' + escape(act) +
        '" data-pending-id="' + escape(item.pending_id) + '"' +
        (item.seen_rowversion != null ? ' data-rowversion="' + escape(item.seen_rowversion) + '"' : '') + '>' +
        escape(DIMO_ACTION_LABELS[act] ?? 'Xử lý') + '</button>';
    }).join('') + '</div>'
    : '<p class="subtle">Tự xử lý sau khi bạn quyết định khách sạn tương ứng.</p>';

  return '<article class="entry pending-card" data-pending-id="' + escape(item.pending_id) + '" data-pending-kind="' + escape(item.kind) + '">' +
    '<div class="entry-top"><h3>' + checkbox + (fileKind ? pendingFileLink(item, title) : escape(title)) +
    (dimoTarget ? ' <span class="subtle">' + escape(dimoTarget) + '</span>' : '') + '</h3>' +
    (item._stale ? badge('warning', 'Vừa cập nhật bản mới từ DIMO') : '') + '</div>' +
    '<p class="pending-question">' + escape(item.message) + '</p>' +
    waitingLine + body + actionButtons + '</article>';
}

export function dimoPendingPageMarkup(data, { tab = 'hotel', selectedIds = new Set(), hotelSearch = new Map(), promoTypeLabels = {} } = {}) {
  const all = Array.isArray(data?.items) ? data.items : [];
  const byKind = {
    hotel: all.filter(item => item.kind === 'hotel' || item.kind === 'hotel_maps' || item.kind === 'hotel_album'),
    promotion: all.filter(item => item.kind === 'promotion'),
    contract: all.filter(item => item.kind === 'contract'),
    rate_sheet: all.filter(item => item.kind === 'rate_sheet'),
  };
  const currentItems = byKind[tab] ?? [];
  const tabs = '<div class="segmented" role="tablist" aria-label="Loại mục chờ xác nhận">' +
    [['hotel', 'Khách sạn'], ['promotion', 'Ưu đãi'], ['contract', 'Hợp đồng'], ['rate_sheet', 'Bảng giá']].map(([kind, label]) =>
      '<button type="button" role="tab" class="button ' + (tab === kind ? '' : 'outline') +
      '" data-dimo-tab="' + kind + '" aria-selected="' + (tab === kind) + '">' +
      escape(label) + ' (' + byKind[kind].length + ')</button>').join('') +
    '<button type="button" class="button outline" data-dimo-action="reload-pending">Tải lại từ DIMO</button></div>';

  const offlineBox = data?.offline
    ? '<p class="notice warning">Không kết nối được DIMO, đang hiển thị bản sao lưu tạm gần nhất.' +
      (data.message && !looksLikeCode(data.message) ? ' (' + escape(data.message) + ')' : '') + '</p>'
    : '';

  const batchable = currentItems.filter(item => Array.isArray(item.actions) && item.kind !== 'hotel_album' &&
    (item.actions.includes('OVERWRITE') || item.actions.includes('REPLACE')));
  const selectedInTab = batchable.filter(item => selectedIds.has(item.pending_id));
  const batchBar = batchable.length
    ? '<div class="dimo-batch-bar"><label><input type="checkbox" data-pending-select-all' +
      (selectedInTab.length === batchable.length && batchable.length > 0 ? ' checked' : '') + '> Chọn tất cả (' + batchable.length + ')</label>' +
      '<div class="actions"><button type="button" class="button secondary" data-dimo-action="batch-overwrite"' +
      (!selectedInTab.length ? ' disabled' : '') + '>' +
      (tab === 'contract' ? 'Thay hợp đồng đã chọn' : 'Ghi đè các mục đã chọn') +
      (selectedInTab.length ? ' (' + selectedInTab.length + ')' : '') + '</button>' +
      '<button type="button" class="button outline" data-dimo-action="batch-skip"' +
      (!selectedInTab.length ? ' disabled' : '') + '>Bỏ qua các mục đã chọn</button></div></div>'
    : '';

  const list = currentItems.length
    ? currentItems.map(item => pendingCardMarkup(item, { selectedIds, hotelSearch, promoTypeLabels })).join('')
    : '<p class="empty">Không có mục nào đang chờ xác nhận trong tab này.</p>';

  return offlineBox + tabs + '<section class="panel major"><div class="panel-head"><h2>Danh sách chờ xác nhận (' +
    currentItems.length + ')</h2></div>' + batchBar + list + '</section>';
}

// Why a rate sheet or one of its rows waits for a person, in the operator's words.
const rateTypeName = { TA: 'Giá TA', CONTRACT: 'Giá hợp đồng', NET: 'Giá net', PUBLIC: 'Giá công bố', OTHER: 'Bảng giá khác' };
export const rateIssueLabels = {
  unit_missing: 'Thiếu đơn vị tính',
  unit_not_stated: 'Nguồn không ghi rõ đơn vị tính',
  currency_missing: 'Thiếu tiền tệ',
  currency_not_stated: 'Nguồn không ghi rõ tiền tệ',
  price_missing: 'Thiếu giá',
  price_not_in_excerpt: 'Giá không khớp với trích dẫn',
  price_format_ambiguous: 'Kiểm tra dấu phân cách và hệ số trong ô tiền gốc',
  excerpt_page_mismatch: 'Trích dẫn nằm ở trang khác với trang đã ghi',
  stay_period_missing: 'Thiếu ngày bắt đầu kỳ ở',
  date_not_in_source: 'Ngày áp dụng không có trong nguồn',
  rate_variant_unlabeled: 'Hai giá cùng hạng phòng chưa phân biệt',
  conflicting_source: 'Mâu thuẫn với nguồn khác',
  image_quote_not_in_ocr: 'Trích dẫn từ ảnh chưa đối chiếu được bằng chữ',
  image_text_not_confirmed: 'Chữ trong ảnh chưa đọc chắc chắn',
  property_not_in_source: 'Tên khách sạn không có trong nguồn',
  changed_after_verification: 'Đã đổi sau khi xác nhận',
  package_not_room_rate: 'Gói combo — không phải giá phòng, không gửi DIMO',
  surcharge_not_room_rate: 'Phụ thu / dịch vụ kèm — gửi DIMO trong điều kiện của các hạng phòng',
};
const issueText = issue => issue.startsWith('ai: ') ? 'AI ghi chú: ' + issue.slice(4) : rateIssueLabels[issue] ?? 'Cần kiểm tra lại dòng này';
const rateMoney = value => value === null || value === undefined ? '—' : Number(value).toLocaleString('vi-VN');
const sheetStatus = sheet => sheet.verification === 'verified' ? badge('success', 'Đã xác nhận')
  : sheet.verification === 'unverified' ? badge('info', 'Đã đối chiếu tệp') : badge('warning', 'Cần duyệt');
function foldVi(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd');
}
const excludedGroupNoteRe = /(?:dat\s+doan|khach\s+doan|doan\s+tu|group|mice|booking\s*\/?\s*group)[^.;\n]{0,120}(?:bao\s+gia\s+rieng|lien\s+he|theo\s+yeu\s+cau|on\s+request|quoted\s+with\s+different|khong\s+ap\s+dung)/gu;
function lineSegmentTag(line) {
  const f = foldVi([line.room, line.occupancy, line.season, line.conditions?.other].filter(Boolean).join(' ; '))
    .replace(excludedGroupNoteRe, ' ');
  if (/\b(?:roh|run\s+of\s+house)\b/u.test(f)) return ['warning', 'ROH · Đoàn tập thể'];
  const hasFit = /\b(?:fit|khach\s+le)\b/u.test(f);
  const hasGit = /\b(?:git|khach\s+doan|doan\s+khach|gia\s+doan|doan\s+tap\s+the|khu\s+tap\s+the|group\s+rate)\b/u.test(f);
  if (hasGit && !hasFit) return ['warning', 'Đoàn tập thể (GIT)'];
  return null;
}
function sheetScopeBadge(sheet) {
  if (sheet.rate_type === 'PUBLIC') return badge('warning', 'Giá niêm yết · không dùng làm giá bán');
  const f = foldVi([sheet.title, sheet.file_name, sheet.conditions?.other].filter(Boolean).join(' ; '))
    .replace(excludedGroupNoteRe, ' ');
  if (/\b(?:inbound|foreign\s*market|international\s*market)\b|thi\s+truong\s+(?:khach\s+)?nuoc\s+ngoai/u.test(f)) {
    return badge('warning', 'Thị trường nước ngoài (Inbound)');
  }
  const lines = sheet.lines ?? [];
  const rohCount = lines.filter(l => lineSegmentTag(l)?.[1]?.startsWith('ROH')).length;
  const gitCount = lines.filter(l => Boolean(lineSegmentTag(l))).length;
  const hasFit = /\b(?:fit|khach\s+le)\b/u.test(f);
  const hasGit = /\b(?:git|roh|run\s+of\s+house|khach\s+doan|doan\s+khach|gia\s+doan|doan\s+tap\s+the|khu\s+tap\s+the)\b/u.test(f);
  if (hasNoRoomLines(sheet)) {
    const groupSuffix = (gitCount > 0 || (hasGit && !hasFit)) ? ' · Đoàn tập thể (GIT)' : '';
    return badge('warning', 'Gói combo / dịch vụ kèm' + groupSuffix + ' · không phải hạng phòng');
  }
  if (lines.length > 0 && gitCount === lines.length) {
    return badge('warning', rohCount > 0 ? 'File giá ROH · Đoàn tập thể (GIT)' : 'File giá đoàn tập thể (GIT)');
  }
  if (gitCount > 0 && gitCount < lines.length) {
    return badge('info', 'Giá lữ hành + ' + gitCount + ' dòng ROH/đoàn');
  }
  if (hasGit && !hasFit) return badge('warning', 'File giá đoàn tập thể / ROH (GIT)');
  if (hasFit && hasGit) return badge('info', 'Giá lữ hành · FIT & GIT');
  if (hasFit) return badge('info', 'Giá lữ hành · Khách lẻ (FIT)');
  if (sheet.rate_type === 'TA' || sheet.rate_type === 'CONTRACT' || sheet.rate_type === 'NET') {
    return badge('info', 'Giá lữ hành');
  }
  return '';
}
function openFileButton(kind, id, filename, label = 'Mở tệp gốc') {
  if (!kind || !id) return '';
  return '<button type="button" class="button outline" data-file-open data-file-kind="' + escape(kind) +
    '" data-file-id="' + escape(id) + '" data-file-name="' + escape(filename ?? '') + '">' + escape(label) + '</button>';
}

// Strip a redundant "(01/01-24/04/2027)" date range from a season label when it merely repeats the line's stay dates.
function cleanSeasonLabel(season, stayStart, stayEnd) {
  const raw = String(season ?? '').trim();
  if (!raw || !stayStart || !stayEnd) return raw;
  const cleaned = raw
    .replace(/\s*\(\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s*[-–—]\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s*\)/gu, '')
    .replace(/\s{2,}/gu, ' ')
    .replace(/\s*[-–—]\s*$/u, '')
    .trim();
  return cleaned || raw;
}

// Merge rows that share the exact same room, price, conditions and season name across split stay ranges
// (e.g. Low Season 01/01-24/04 and 01/09-31/12) into one visual row while keeping all underlying stay ranges intact.
function groupRateLinesForDisplay(lines) {
  const groups = [];
  const byKey = new Map();
  for (const line of lines) {
    const season = cleanSeasonLabel(line.season, line.stay_start, line.stay_end);
    const key = JSON.stringify([
      line.room ?? '', line.guests ?? null, line.occupancy ?? null, line.meal_plan ?? null,
      line.price ?? null, line.currency ?? null, line.unit ?? null,
      line.booking_start ?? null, line.booking_end ?? null,
      line.day_type ?? null, line.days ?? null, season,
      line.conditions?.other ?? null, line.status ?? null,
      ...(Array.isArray(line.issues) ? [...line.issues].sort() : []),
    ]);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { line, season, periods: [], excerpts: [] };
      byKey.set(key, entry);
      groups.push(entry);
    }
    const periodKey = (line.stay_start ?? '') + '..' + (line.stay_end ?? '');
    if (!entry.periods.some(p => p.key === periodKey)) {
      entry.periods.push({ key: periodKey, start: line.stay_start, end: line.stay_end });
    }
    if (line.excerpt && !entry.excerpts.includes(line.excerpt)) entry.excerpts.push(line.excerpt);
  }
  for (const entry of groups) {
    entry.periods.sort((a, b) => String(a.start ?? '').localeCompare(String(b.start ?? '')));
  }
  return groups;
}

// Rate sheets of one hotel: every row with its quote from the file, and why a sheet is held back from DIMO.
export function hotelRatesMarkup(property) {
  const sheets = property.rateSheets ?? [];
  if (!sheets.length) return '';
  const body = sheets.map(sheet => {
    const pkgSheet = hasNoRoomLines(sheet);
    const issues = sheet.issues?.length
      ? '<ul class="notice warning rate-issues">' + sheet.issues.map(issue => '<li>' + escape(issueText(issue)) + '</li>').join('') + '</ul>' : '';
    const rows = groupRateLinesForDisplay(sheet.lines ?? []).map(({ line, season, periods, excerpts }) => {
      const segTag = lineSegmentTag(line);
      const lineKind = rateLineKind(line).kind;
      const pkgTag = pkgSheet ? '' : lineKind === 'combo' ? badge('warning', 'Gói combo · không phải hạng phòng')
        : lineKind === 'surcharge' ? badge('info', 'Phụ thu / dịch vụ kèm') : '';
      const lineNote = line.conditions?.other ? '<br><small class="subtle">' + escape(line.conditions.other) + '</small>' : '';
      const periodLines = periods.map(p => escape(range(p.start, p.end))).join('<br>');
      const daysPart = line.days ? ' · ' + escape(line.days) : '';
      const seasonNote = season ? '<br><small class="subtle">' + escape(season) + '</small>' : '';
      return '<tr' + (line.status === 'ok' ? '' : ' class="needs-review"') + '>' +
        '<td>' + escape(line.room) + (line.occupancy ? ' · ' + escape(line.occupancy) : '') +
          (line.meal_plan ? ' · ' + escape(line.meal_plan) : '') +
          (pkgTag ? ' ' + pkgTag : '') +
          (segTag ? ' ' + badge(segTag[0], segTag[1]) : '') + lineNote + '</td>' +
        '<td>' + escape(line.guests ?? '—') + '</td>' +
        '<td class="num">' + escape(rateMoney(line.price)) + ' ' + escape(line.currency ?? '') + '</td>' +
        '<td>' + escape(line.unit ?? '—') + '</td>' +
        '<td>' + periodLines + daysPart + seasonNote + '</td>' +
        '<td>' + escape(line.booking_start || line.booking_end ? range(line.booking_start, line.booking_end) : '—') + '</td>' +
        '<td><span class="quote">' + escape(excerpts[0] ?? line.excerpt ?? '') + '</span>' +
          (line.issues?.length ? '<br>' + line.issues.map(issue => badge('warning', issueText(issue))).join(' ') : '') + '</td></tr>';
    }).join('');
    const source = sheet.sources?.[0];
    const origin = source ? (source.source_kind === 'mail_file' ? 'Email: ' + (source.subject ?? '') : 'Zalo: ' + (source.group_name ?? '')) : '';
    const scope = sheetScopeBadge(sheet);
    // Prices typed in a Zalo message have no file to open: the message itself is shown to compare with.
    const fromMessage = source?.source_kind === 'message';
    const openBtn = fromMessage ? '' : openFileButton('rate_sheet', sheet.id, sheet.file_name);
    const message = sheet.message
      ? '<details class="fold" open><summary>Tin nhắn gốc</summary>' +
        (sheet.message.recalled ? '<p class="notice warning">Đối tác đã thu hồi tin này.</p>'
          : sheet.message.changed ? '<p class="notice warning">Tin đã được sửa sau khi lưu bảng giá.</p>' : '') +
        '<p class="quote">' + escape(sheet.message.text) + '</p></details>' : '';
    const verify = !pkgSheet && sheet.verification !== 'verified'
      ? '<button type="button" class="button secondary" data-rate-action="verify" data-sheet-id="' + sheet.id + '" data-version="' + sheet.version +
        '">' + (fromMessage ? 'Xác nhận đúng với tin nhắn' : 'Xác nhận đúng với tệp') + '</button>' : '';
    // DIMO applies a weekday price without days to every night, so ask what "trong tuần" means before it goes there.
    const askWeekday = !pkgSheet && sheet.weekday_unclear && !sheet.weekday_days;
    const weekday = askWeekday && sheet.verification === 'verified'
      ? '<button type="button" class="button outline" data-rate-action="verify" data-weekday="1" data-sheet-id="' + sheet.id + '" data-version="' +
        sheet.version + '">“Trong tuần” là chủ nhật đến thứ 5</button>'
      : askWeekday ? '<label><input type="checkbox" data-weekday-answer> “Trong tuần” là chủ nhật đến thứ 5. Nếu chưa chắc thì để trống: ' +
        'DIMO sẽ áp dụng giá trong tuần cho mọi đêm, kể cả cuối tuần.</label>' : '';
    const footNote = pkgSheet
      ? '<p class="subtle">Tệp này là gói combo / dịch vụ kèm theo khách (không phải bảng giá hạng phòng) nên chỉ lưu tham khảo cục bộ, không gửi vào bảng giá phòng DIMO.</p>'
      : sheet.verification === 'needs_review'
        ? '<p class="subtle">Bảng này chưa được gửi lên DIMO. Hãy ' + (fromMessage ? 'đọc tin nhắn gốc' : 'mở tệp gốc') + ' để so từng dòng trước khi xác nhận.</p>'
        : fromMessage ? '<p class="subtle">Giá lấy từ tin nhắn nên không có tệp gốc: gửi DIMO bằng cách xuất CSV v3.</p>' : '';
    return '<div class="rate-sheet" data-rate-sheet="' + sheet.id + '">' +
      '<div class="contract-head"><strong>' + escape(sheet.rate_type_label ?? sheet.rate_type) + (sheet.title ? ' · ' + escape(sheet.title) : '') +
        '</strong> ' + sheetStatus(sheet) + (scope ? ' ' + scope : '') + (openBtn ? ' ' + openBtn : '') + '</div>' +
      '<p class="subtle">' + escape(sheet.file_name) + (origin ? ' · ' + escape(origin) : '') + ' · phiên bản ' + sheet.version + '</p>' + issues + message +
      '<div class="table-scroll" tabindex="0" aria-label="Bảng giá có thể cuộn"><table class="rate-lines"><thead><tr><th>' +
        (pkgSheet ? 'Gói combo / dịch vụ kèm' : 'Hạng phòng') + '</th><th>Khách</th><th>Giá</th><th>Đơn vị</th>' +
        '<th>Kỳ ở</th><th>Kỳ đặt</th><th>' + (fromMessage ? 'Trích dẫn từ tin' : 'Trích dẫn từ tệp') + '</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      footNote +
      (sheet.weekday_days ? '<p class="subtle">“Trong tuần” đã được xác nhận là chủ nhật đến thứ 5.</p>' : '') +
      (verify || weekday ? '<div class="actions">' + weekday + verify + '</div>' : '') + '</div>';
  }).join('');
  return '<details class="fold" open><summary>Bảng giá TA / hợp đồng (' + sheets.length + ')</summary>' + body + '</details>';
}

// The hotel's Google Maps place: the checked link and its proof, or why it is still empty.
export function hotelMapsMarkup(property) {
  const evidence = property.maps_evidence ?? {};
  const status = property.maps_status === 'confirmed' ? badge('success', 'Đã xác nhận')
    : property.maps_status === 'matched' ? badge('info', 'Đã đối chiếu trang chính thức')
    : property.maps_status === 'needs_review' ? badge('warning', 'Cần duyệt') : badge('info', 'Chưa tìm');
  const link = property.google_maps_url
    ? '<a href="' + escape(property.google_maps_url) + '" target="_blank" rel="noopener noreferrer">Mở trên Google Maps</a>' : 'Chưa có link';
  const proof = evidence.official_url
    ? '<p class="subtle">Nguồn kiểm chứng: <a href="' + escape(evidence.official_url) + '" target="_blank" rel="noopener noreferrer">' +
      escape(evidence.official_name ?? evidence.official_url) + '</a> · ' + escape(evidence.official_address ?? '') + '</p>' : '';
  const issues = evidence.issues?.length ? '<p class="notice warning">' + evidence.issues.map(item => escape(mapsIssueLabels[item] ?? 'Cần kiểm tra lại')).join(' · ') +
    (evidence.proposed_url ? ' · Link AI đề xuất: ' + escape(evidence.proposed_url) : '') + '</p>' : '';
  const candidates = evidence.candidates?.length ? '<p class="subtle">Cơ sở trùng tên: ' +
    evidence.candidates.map(item => escape(item.name + (item.address ? ' (' + item.address + ')' : ''))).join('; ') + '</p>' : '';
  const form = '<form class="hotel-form" data-form="property-maps"><input type="hidden" name="id" value="' + property.id + '">' +
    '<label class="wide">Link địa điểm Google Maps<input name="google_maps_url" type="url" maxlength="1000" value="' +
    escape(property.google_maps_url ?? '') + '" placeholder="https://www.google.com/maps/place/... hoặc link chia sẻ maps.app.goo.gl"></label>' +
    '<div class="actions"><button type="submit" class="button outline">Xác nhận link</button></div></form>';
  return '<div class="hotel-maps"><div class="contract-head"><strong>Google Maps</strong> ' + status + ' · ' + link + '</div>' +
    proof + issues + candidates + '<details class="fold"><summary>Sửa link địa điểm</summary>' + form + '</details></div>';
}
// The Drive album of a hotel: link, what DIMO answered on the last push, and the room photo panel (loaded on open).
const albumResultLabels = {
  SET: ['success', 'DIMO đã ghi link'], UNCHANGED: ['success', 'Trùng link trên DIMO'],
  PENDING: ['warning', 'DIMO đang có thư mục khác — chờ bạn xác nhận'], NOT_DRIVE_FOLDER: ['error', 'DIMO không nhận: không phải thư mục Drive'],
  OVERWRITTEN: ['success', 'Đã ghi đè link trên DIMO'], SKIPPED: ['info', 'Giữ link đang có trên DIMO'],
};
export function hotelAlbumMarkup(property) {
  const result = albumResultLabels[property.dimo?.album_result];
  const parsed = property.gdrive_album_url ? parsePhotoAlbumUrl(property.gdrive_album_url) : null;
  const linkLabel = parsed?.provider === 'sharepoint' ? 'Mở thư mục SharePoint' : 'Mở thư mục Drive';
  const link = property.gdrive_album_url
    ? '<a href="' + escape(property.gdrive_album_url) + '" target="_blank" rel="noopener noreferrer">' + linkLabel + '</a>' : 'Chưa có link';
  const form = '<form class="hotel-form" data-form="property-album" novalidate><input type="hidden" name="id" value="' + property.id + '">' +
    '<label class="wide">Link album ảnh (Google Drive hoặc SharePoint)<input name="gdrive_album_url" type="url" maxlength="4000" value="' +
    escape(property.gdrive_album_url ?? '') + '" placeholder="https://drive.google.com/drive/folders/... hoặc https://...sharepoint.com/:f:/..." data-album-input></label>' +
    '<p class="field-error" data-album-error role="alert" hidden></p>' +
    '<div class="actions"><button type="submit" class="button outline">Lưu link album</button></div></form>';
  return '<div class="hotel-album"><div class="contract-head"><strong>Album ảnh</strong> ' + (result ? badge(result[0], result[1]) : '') +
    ' · ' + link + '</div>' +
    '<details class="fold"><summary>Sửa link album</summary>' + form + '</details>' +
    (property.gdrive_album_url ? '<details class="fold room-photos" data-room-photos="' + property.id + '"><summary>Ảnh hạng phòng</summary>' +
      '<div class="room-photos-body"><p class="subtle">Đang tải…</p></div></details>' : '') + '</div>';
}
// Message for the album field, or null when the link is fine (or empty: no album).
export function albumFieldError(value) {
  if (!String(value ?? '').trim()) return null;
  const issue = parsePhotoAlbumUrl(value).issue;
  return issue ? albumIssueLabels[issue] : null;
}

const photoStatusLabels = {
  PENDING: ['warning', 'Chờ DIMO duyệt'], APPROVED: ['success', 'Đã duyệt'], SHOWN: ['success', 'Đang hiện'], REJECTED: ['error', 'Bị từ chối'],
};
const localStatusLabels = {
  listed: 'Chưa tải', too_large: 'Lớn hơn 40 MB, không tải', too_small: 'Cạnh ngắn dưới 400 px', download_failed: 'Tải về lỗi',
  broken: 'Ảnh hỏng hoặc sai định dạng', cannot_convert: 'Không chuyển được sang JPEG (HEIC cần sips hoặc ffmpeg)',
};
const photoErrors = {
  SCOPE_DENIED: 'Khóa thiếu quyền photos:write', ROOM_NOT_FOUND: 'Hạng phòng không có trên DIMO; cần xếp lại',
  PHOTO_IN_OTHER_ROOM: 'Ảnh đã nằm ở hạng phòng khác trên DIMO; xem lại rồi tự quyết', PENDING_FULL: 'Hàng chờ của hạng phòng đã đầy',
  PHOTO_REJECTED_BEFORE: 'DIMO đã từ chối ảnh này trước đây; không gửi lại', INVALID_IMAGE: 'DIMO báo ảnh hỏng hoặc sai định dạng',
  FILE_TOO_LARGE: 'Tệp quá lớn', STORAGE_FULL: 'Kho ảnh DIMO đầy', STORAGE_ERROR: 'DIMO lỗi lưu ảnh',
  HOTEL_NOT_FOUND: 'DIMO không tìm thấy khách sạn', PHOTO_CACHE_MISSING: 'Tệp đã tải không còn; đọc lại thư mục nguồn',
  SHAREPOINT_ACCESS_DENIED: 'Không có quyền truy cập link SharePoint công khai',
  SHAREPOINT_NOT_FOUND: 'Không tìm thấy thư mục hoặc tệp trên SharePoint',
  SHAREPOINT_NOT_FOLDER: 'Link SharePoint không trỏ tới thư mục chia sẻ',
};
const taskNames = { scan: 'Đọc thư mục Drive', classify: 'AI xếp ảnh', send: 'Gửi ảnh', refresh: 'Cập nhật trạng thái' };
export const roomPhotoErrors = {
  ALBUM_URL_MISSING: 'Hồ sơ chưa có link album.', DRIVE_NOT_CONNECTED: 'Chưa kết nối Google Drive. Vào Thao tác → Google Drive để kết nối.',
  DRIVE_SIGNIN_EXPIRED: 'Phiên Google Drive đã hết hạn. Vào Thao tác → Google Drive để kết nối lại.', DRIVE_AUTH_FAILED: 'Google Drive từ chối đăng nhập.',
  DRIVE_CLIENT_CONFIG_REQUIRED: 'Nhập Client ID và Client secret của ứng dụng Desktop trong Google Cloud.',
  DRIVE_SIGNIN_BUSY: 'Đang chờ một lượt đăng nhập Google. Hãy hoàn tất trong trình duyệt.',
  DRIVE_SIGNIN_DENIED: 'Bạn đã từ chối cấp quyền đọc Drive.',
  DRIVE_SIGNIN_TIMEOUT: 'Hết thời gian đăng nhập Google. Hãy thử lại.',
  DRIVE_SIGNIN_FAILED: 'Chưa kết nối được Google Drive. Kiểm tra cấu hình OAuth rồi thử lại.',
  DRIVE_BROWSER_FAILED: 'Không mở được trình duyệt mặc định.',
  DRIVE_ACCESS_CHECK_FAILED: 'Google chưa cho ứng dụng đọc Drive. Kiểm tra Drive API và quyền của tài khoản.',
  DRIVE_SCOPE_MISSING: 'Tài khoản chưa cấp quyền đọc Google Drive.',
  DRIVE_NOT_FOUND: 'Không thấy thư mục Drive, hoặc tài khoản không có quyền xem.',
  DRIVE_NOT_FOLDER: 'Liên kết album không trỏ tới một thư mục Drive.', DRIVE_ACCESS_DENIED: 'Tài khoản Google không có quyền xem thư mục này.',
  DRIVE_RATE_LIMITED: 'Google Drive báo vượt giới hạn; thử lại sau ít phút.', HOTEL_NOT_PUSHED: 'Khách sạn chưa có mã trên DIMO. Đẩy hồ sơ khách sạn lên DIMO trước.',
  PHOTOS_SCOPE_MISSING: 'Khóa DIMO thiếu quyền photos:write. Tạo khóa mới có quyền "Đẩy ảnh hạng phòng (chờ duyệt)" rồi kết nối lại.',
  DIMO_ROOMS_EMPTY: 'DIMO chưa có hạng phòng nào cho khách sạn này.', CODEX_NOT_FOUND: 'Chưa tìm thấy Codex trên máy.',
  ROOM_PHOTO_AI_FAILED: 'Codex chưa xếp được ảnh (lỗi hoặc hết hạn mức). Thử lại sau.', ROOM_PHOTOS_BUSY: 'Đang có một việc ảnh khác chạy.',
  DIMO_NOT_CONNECTED: 'Chưa kết nối DIMO.',
};

function photoCells(photo) {
  return '<td class="photo-thumb"><img data-thumb-id="' + escape(photo.id) + '" alt="" width="120" height="80"></td>' +
    '<td><strong>' + escape(photo.name) + '</strong>' + (photo.folder_path ? '<br><span class="subtle">' + escape(photo.folder_path) + '</span>' : '') +
    (photo.width ? '<br><span class="subtle">' + escape(photo.width + '×' + photo.height) + (photo.converted ? ' · gửi bản JPEG' : '') + '</span>' : '') + '</td>';
}
const percent = value => value == null ? '—' : Math.round(Number(value) * 100) + '%';
function roomSelect(photo, rooms, selected, { empty }) {
  return '<select data-photo-room="' + escape(photo.id) + '" aria-label="Hạng phòng cho ' + escape(photo.name) + '">' +
    '<option value="">' + escape(empty) + '</option>' +
    rooms.map(room => '<option value="' + escape(room.room_name) + '"' + (room.room_name === selected ? ' selected' : '') + '>' +
      escape(room.room_name) + '</option>').join('') + '</select>';
}

export function driveConnectionMarkup(drive) {
  if (!drive) return '';
  const needsConfig = !drive.configured && !drive.saved;
  return '<form data-drive-connect autocomplete="off">' +
    '<p>Kết nối một lần để đọc album của mọi khách sạn mà tài khoản Google này có quyền xem.</p>' +
    (drive.saved ? '<p class="subtle">Đã lưu phiên Google Drive (chỉ đọc).</p>' : '') +
    (needsConfig ? '<p>Nhập cấu hình OAuth của ứng dụng Desktop trong Google Cloud một lần.</p>' : '<details><summary>Đổi cấu hình OAuth</summary>') +
    '<label>Client ID <input name="clientId" maxlength="500"' + (needsConfig ? ' required' : '') + '></label> ' +
    '<label>Client secret <input name="clientSecret" type="password" autocomplete="new-password" maxlength="500"' +
    (needsConfig ? ' required' : '') + '></label> ' + (needsConfig ? '' : '</details>') +
    '<button type="submit" class="button outline">' +
      (drive.saved ? 'Kết nối lại Google Drive' : 'Kết nối Google Drive') + '</button>' +
    '<p role="status" data-drive-connect-status></p></form>';
}

// Preview of an album: proposals (with room, confidence and reason the operator may change), KHONG_XEP, sent photos.
export function roomPhotosMarkup(state) {
  if (!state?.available) return '<p class="subtle">Kho này chưa có bảng ảnh hạng phòng.</p>';
  const rooms = state.rooms?.rooms ?? [];
  const photos = state.photos ?? [];
  const task = state.task;
  const running = Boolean(task?.running) || Boolean(state.busyElsewhere);
  const sent = photos.filter(photo => photo.photo_id || photo.result || photo.status);
  const chosen = photos.filter(photo => !sent.includes(photo) && photo.local_status === 'ready' && ['proposed', 'chosen'].includes(photo.plan_state));
  const others = photos.filter(photo => !sent.includes(photo) && !chosen.includes(photo) && photo.local_status === 'ready');
  const notReady = photos.filter(photo => photo.local_status !== 'ready' && !sent.includes(photo));
  const notices = [];
  if (!state.hotel_id) notices.push('<p class="notice warning">' + escape(roomPhotoErrors.HOTEL_NOT_PUSHED) + '</p>');
  if (state.can_send === false) notices.push('<p class="notice warning">' + escape(roomPhotoErrors.PHOTOS_SCOPE_MISSING) + ' Nút Gửi ảnh đang tắt.</p>');
  if (task?.running) {
    const progress = task.progress;
    notices.push('<p class="notice" role="status">' + escape(taskNames[task.task]) + '…' +
      (progress?.total ? ' ' + escape(progress.done) + '/' + escape(progress.total) : '') + '</p>');
  } else if (task?.error) {
    notices.push('<p class="notice error" role="alert">' + escape(taskNames[task.task]) + ': ' +
      escape(task.message || roomPhotoErrors[task.error] || 'Chưa làm xong. Hãy thử lại; nếu vẫn lỗi, báo người quản lý.') + '</p>');
  } else if (task?.result?.message) {
    notices.push('<p class="notice warning" role="alert">' + escape(task.result.message) + '</p>');
  } else if (task?.result) {
    const r = task.result;
    const summary = task.task === 'scan' ? 'Đã đọc ' + r.counts.listed + ' ảnh: tải mới ' + r.counts.downloaded + ', có sẵn ' + r.counts.cached +
        (r.counts.too_large ? ', quá 40 MB ' + r.counts.too_large : '') + (r.counts.failed ? ', lỗi tải ' + r.counts.failed : '')
      : task.task === 'classify' ? 'AI đã xếp ' + r.labelled + '/' + r.asked + ' ảnh; đề xuất gửi ' + r.plan.proposed + ' ảnh.'
      : task.task === 'send' ? 'Đã gửi ' + r.sent.length + ' ảnh' + (r.failed.length ? ', lỗi ' + r.failed.length : '') + (r.skipped.length ? ', bỏ qua ' + r.skipped.length : '') + '.'
      : 'Đã cập nhật trạng thái ' + r.sent + ' ảnh đã gửi.';
    notices.push('<p class="notice success" role="status">' + escape(summary) + '</p>');
  }
  const disabled = cond => cond || running ? ' disabled' : '';
  const sendable = chosen.length;
  const scanLabel = state.gdrive_album_url && parsePhotoAlbumUrl(state.gdrive_album_url).provider === 'sharepoint'
    ? 'Đọc thư mục SharePoint' : 'Đọc thư mục Drive';
  const buttons = '<div class="actions">' +
    '<button type="button" class="button outline" data-photo-task="scan"' + disabled(!state.gdrive_album_url) + '>' + scanLabel + '</button>' +
    '<button type="button" class="button outline" data-photo-task="classify"' + disabled(!state.hotel_id || !photos.length) + '>AI xếp ảnh</button>' +
    '<button type="button" class="button" data-photo-task="send"' + disabled(!state.hotel_id || state.can_send === false || !sendable) + '>Gửi ' + sendable + ' ảnh</button>' +
    '<button type="button" class="button outline" data-photo-task="refresh"' + disabled(!state.hotel_id || !sent.length) + '>Cập nhật trạng thái</button></div>';
  const roomTable = rooms.length ? '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Hạng phòng trên DIMO</th><th>Nguồn tên</th>' +
    '<th>Đang hiện</th><th>Chờ duyệt</th><th>Còn gửi được</th></tr></thead><tbody>' + rooms.map(room => '<tr><th>' + escape(room.room_name) + '</th><td>' +
    escape({ SALES_PAGE: 'Trang bán', CONTRACT_ROOM: 'Hợp đồng', ROOM_TYPE: 'Hạng phòng cũ' }[room.source] ?? 'Nguồn khác') + '</td><td>' +
    escape(room.visible_count) + '</td><td>' + escape(room.pending_count) + '</td><td>' +
    escape(Math.max(0, Math.min(Number(room.free_slots ?? 0), Number(room.pending_slots ?? room.free_slots ?? 0)))) + '</td></tr>').join('') +
    '</tbody></table></div><p class="subtle">Lấy lúc ' + escape(at(state.rooms.fetched_at)) + '.</p>'
    : '<p class="subtle">Chưa lấy danh sách hạng phòng từ DIMO (bấm "AI xếp ảnh").</p>';
  const proposedTable = chosen.length ? '<h4>Sẽ gửi (' + chosen.length + ')</h4><div class="table-scroll"><table class="photo-table"><thead><tr>' +
    '<th>Ảnh</th><th>Tệp</th><th>Hạng phòng</th><th>Độ tin cậy</th><th>Lý do (người duyệt DIMO đọc)</th></tr></thead><tbody>' +
    chosen.map(photo => '<tr>' + photoCells(photo) + '<td>' + roomSelect(photo, rooms, photo.plan_room, { empty: 'Không gửi' }) +
      (photo.plan_by === 'operator' ? '<br><span class="subtle">Bạn đã chọn</span>' : '') + '</td><td>' + escape(percent(photo.ai_confidence)) + '</td>' +
      '<td><input data-photo-note="' + escape(photo.id) + '" maxlength="300" value="' + escape(photo.plan_note ?? '') + '" aria-label="Lý do cho ' +
      escape(photo.name) + '"></td></tr>').join('') + '</tbody></table></div>' : '<p class="subtle">Chưa có ảnh nào được đề xuất gửi.</p>';
  const otherTable = others.length ? '<details class="fold"><summary>Không xếp / không gửi (' + others.length + ')</summary><div class="table-scroll">' +
    '<table class="photo-table"><thead><tr><th>Ảnh</th><th>Tệp</th><th>AI chọn</th><th>Độ tin cậy</th><th>Lý do</th><th>Thêm vào</th></tr></thead><tbody>' +
    others.map(photo => '<tr>' + photoCells(photo) + '<td>' + escape(photo.ai_label ?? 'Chưa xếp') + '</td><td>' + escape(percent(photo.ai_confidence)) +
      '</td><td>' + escape(photo.plan_reason || photo.ai_reason || photo.message || '—') + '</td><td>' +
      roomSelect(photo, rooms, null, { empty: 'Chọn hạng phòng…' }) + '</td></tr>').join('') + '</tbody></table></div></details>' : '';
  const sentTable = sent.length ? '<h4>Đã gửi (' + sent.length + ')</h4><div class="table-scroll"><table class="photo-table"><thead><tr>' +
    '<th>Ảnh</th><th>Tệp</th><th>Hạng phòng</th><th>Kết quả</th><th>Ghi chú</th></tr></thead><tbody>' +
    sent.map(photo => {
      const label = photoStatusLabels[photo.status];
      return '<tr>' + photoCells(photo) + '<td>' + escape(photo.sent_room ?? photo.plan_room) + '</td><td>' +
        (label ? badge(label[0], label[1]) : '') + (photo.result && photo.result !== 'RECEIVED' ? ' ' + escape(statusText(photo.result)) : '') + '</td><td>' +
        escape(photo.reject_reason || photoErrors[photo.error_code] || photo.message || '') + '</td></tr>';
    }).join('') + '</tbody></table></div>' : '';
  const failed = photos.filter(photo => !sent.includes(photo) && photo.error_code);
  const failedList = failed.length ? '<div class="notice warning"><p>Ảnh chưa gửi được:</p><ul>' + failed.map(photo => '<li>' + escape(photo.name) + ': ' +
    escape(photoErrors[photo.error_code] ?? 'Chưa gửi được.') + (photo.message ? ' — ' + escape(photo.message) : '') + '</li>').join('') + '</ul></div>' : '';
  const notReadyList = notReady.length ? '<details class="fold"><summary>Ảnh không dùng được (' + notReady.length + ')</summary><ul>' +
    notReady.map(photo => '<li>' + escape((photo.folder_path ? photo.folder_path + ' / ' : '') + photo.name) + ': ' +
      escape(localStatusLabels[photo.local_status] ?? 'Không dùng được') + '</li>').join('') + '</ul></details>' : '';
  return notices.join('') + buttons + roomTable + failedList + proposedTable + otherTable + sentTable + notReadyList +
    '<p class="subtle">Mọi ảnh vào hàng chờ của DIMO và chỉ hiện trên trang khách sạn sau khi quản lý DIMO bấm Duyệt.</p>';
}

const mapsIssueLabels = {
  maps_ambiguous: 'Nhiều cơ sở trùng tên', maps_not_found: 'Chưa tìm thấy địa điểm', maps_evidence_missing: 'Thiếu nguồn kiểm chứng',
  maps_short_link: 'Link rút gọn, không trỏ thẳng địa điểm', maps_url_not_place: 'Link không phải một địa điểm',
  maps_url_not_google: 'Không phải link Google Maps', maps_url_invalid: 'Link không hợp lệ', official_site_missing: 'Thiếu trang chính thức',
  official_name_mismatch: 'Tên trên trang chính thức không khớp', maps_name_mismatch: 'Tên trên Maps không khớp',
  maps_address_mismatch: 'Địa chỉ Maps khác trang chính thức', province_mismatch: 'Khác tỉnh/thành của hồ sơ',
  profile_address_mismatch: 'Khác địa chỉ trong hồ sơ', maps_other_branches: 'Có chi nhánh khác cùng tên',
};

export function hotelContractsMarkup(property, candidates = []) {
  const confirmed = property.contracts?.confirmed ?? [];
  const suggested = property.contracts?.suggested ?? [];
  const hasAny = confirmed.length > 0 || suggested.length > 0;

  const suggestedHtml = suggested.length
    ? '<div class="contract-group"><h4>Có thể là hợp đồng (' + suggested.length + ')</h4>' +
      suggested.map(item => '<div class="contract-row">' +
        '<div class="contract-head"><strong>' + escape(item.filename) + '</strong> ' + badge('info', item.reason) + '</div>' +
        '<p class="subtle">' + escape(item.originLabel) + (item.originAt ? ' · ' + escape(at(item.originAt)) : '') + '</p>' +
        (!item.formatCheck?.ok ? '<p class="notice warning">' + escape(item.formatCheck.message) + '</p>' : '') +
        '<div class="actions">' +
          openFileButton(item.sourceKind, item.fileId, item.filename) +
          '<button type="button" class="button secondary" data-contract-action="confirm" data-property-id="' + property.id +
            '" data-source-kind="' + escape(item.sourceKind) + '" data-file-id="' + item.fileId + '">Đây là hợp đồng của khách sạn này</button>' +
          '<button type="button" class="button outline" data-contract-action="reject" data-property-id="' + property.id +
            '" data-source-kind="' + escape(item.sourceKind) + '" data-file-id="' + item.fileId + '">Không phải</button>' +
        '</div></div>').join('') + '</div>'
    : '';

  const confirmedHtml = confirmed.length
    ? '<div class="contract-group"><h4>Hợp đồng đã xác nhận (' + confirmed.length + ')</h4>' +
      confirmed.map(item => {
        const dimoNote = item.dimo
          ? (item.dimo.scan_status && item.dimo.scan_status !== 'CLEAN'
            ? badge('warning', scanStatusNotes[item.dimo.scan_status] ?? 'DIMO đang kiểm tra tệp')
            : badge(item.dimo.result === 'INVALID' ? 'error' : item.dimo.result === 'PENDING' ? 'warning' : 'success',
              item.dimo.message || statusText(item.dimo.result)))
          : badge('info', 'Chưa đẩy lên DIMO');
        const retryBtn = item.dimo?.result === 'UPLOAD_NEEDED' && item.dimo?.upload_id
          ? '<button type="button" class="button secondary" data-dimo-action="upload-retry" data-ref="' + escape(item.ref) + '">Gửi lại tệp</button>'
          : '';
        return '<div class="contract-row confirmed">' +
          '<div class="contract-head"><strong>' + escape(item.filename) + '</strong> ' + dimoNote + '</div>' +
          '<p class="subtle">' + escape([
            item.contract_number ? 'Số HĐ: ' + item.contract_number : '',
            item.valid_from || item.valid_to ? 'Hiệu lực: ' + range(item.valid_from, item.valid_to) : '',
            item.supplier ? 'NCC: ' + item.supplier : '',
          ].filter(Boolean).join(' · ') || 'Đã xác nhận gửi kèm khi đẩy lên DIMO') + '</p>' +
          (!item.formatCheck?.ok ? '<p class="notice warning">' + escape(item.formatCheck.message) + '</p>' : '') +
          '<div class="actions">' +
            openFileButton(item.source_kind, item.attachment_id ?? item.mail_file_id, item.filename) + retryBtn +
            '<button type="button" class="button outline" data-contract-action="reject" data-property-id="' + property.id +
            '" data-source-kind="' + escape(item.source_kind) + '" data-file-id="' + (item.attachment_id ?? item.mail_file_id) + '">Gỡ hợp đồng</button>' +
          '</div></div>';
      }).join('') + '</div>'
    : '<p class="subtle">Chưa xác nhận hợp đồng nào cho khách sạn này.</p>';

  const candidateOpts = candidates.map(item =>
    '<option value="' + escape(item.sourceKind + ':' + item.fileId) + '">' +
    escape(item.filename + ' · ' + item.originLabel + (!item.formatCheck?.ok ? ' (định dạng bị chặn)' : '')) + '</option>').join('');
  const attachForm = candidates.length
    ? '<details class="fold"><summary>Gắn tay một tệp đã lưu</summary>' +
      '<form class="hotel-form" data-form="contract-attach">' +
        '<input type="hidden" name="propertyId" value="' + property.id + '">' +
        '<label class="wide">Chọn tệp đã lưu<select name="fileRef" required>' + candidateOpts + '</select></label>' +
        '<label>Số hợp đồng<input name="contractNumber" maxlength="100"></label>' +
        '<label>Hiệu lực từ<input name="validFrom" type="date"></label>' +
        '<label>Hiệu lực đến<input name="validTo" type="date"></label>' +
        '<div class="actions"><button type="submit" class="button">Xác nhận là hợp đồng</button></div>' +
      '</form></details>'
    : '';

  return '<details class="fold"' + (hasAny ? ' open' : '') + '><summary>Hợp đồng (' + confirmed.length + ' đã xác nhận' +
    (suggested.length ? ' · ' + suggested.length + ' gợi ý' : '') + ')</summary>' +
    '<div class="hotel-contracts">' + suggestedHtml + confirmedHtml + attachForm + '</div></details>';
}

const v3TypeLabels = {
  HOTEL_LINK: 'Liên kết khách sạn',
  SOURCE_DOCUMENT: 'Tài liệu nguồn',
  ROOM_CATEGORY: 'Hạng phòng',
  RATE_PLAN: 'Gói giá',
  PERIOD: 'Kỳ áp dụng',
  ROOM_RATE: 'Giá phòng',
  CHARGE: 'Phụ thu',
  POLICY: 'Chính sách',
  GEO: 'Địa lý',
  REVIEW_ITEM: 'Mục cần xem lại',
  HOTEL_CORRECTION: 'Chỉnh sửa khách sạn',
};

export function dimoV3HotelsMarkup(hotels = [], selectedIds = new Set()) {
  if (!hotels.length) {
    return '<p class="empty">Chưa có hồ sơ khách sạn cục bộ nào để xuất CSV v3.</p>';
  }
  return hotels.map(item => {
    const checked = selectedIds.has(item.id) ? ' checked' : '';
    const linkBadge = item.linked
      ? badge('success', 'Đã liên kết DIMO')
      : badge('warning', 'Chưa liên kết DIMO');
    const counts = [
      item.rate_sheet_count ? item.rate_sheet_count + ' bảng giá (' + item.rate_line_count + ' dòng)' : '',
      item.promotion_count ? item.promotion_count + ' ưu đãi' : '',
    ].filter(Boolean).join(' · ') || 'Chưa có bảng giá';
    const overrideInput = !item.linked
      ? '<label class="dimo-v3-override">Mã khách sạn DIMO (nếu đã có trên DIMO)' +
        '<input type="text" data-v3-target-id="' + item.id + '" maxlength="120" placeholder="Để trống nếu cần đẩy khách sạn qua API trước"></label>'
      : '';
    return '<div class="dimo-v3-hotel-row">' +
      '<label class="dimo-v3-check"><input type="checkbox" name="propertyId" value="' + item.id + '"' + checked + '>' +
      '<span><strong>' + escape(item.name) + '</strong>' + (item.province_city ? ' · ' + escape(item.province_city) : '') +
      ' ' + linkBadge + '<br><small class="subtle">' + escape(counts) + '</small></span></label>' +
      overrideInput + '</div>';
  }).join('');
}

export function dimoV3ResultMarkup(result) {
  if (!result) return '';
  const issues = result.validation?.issues ?? [];
  const warnings = result.validation?.warnings ?? [];
  if (!result.ok || issues.length > 0 || warnings.length > 0) {
    const blocks = [];
    if (issues.length > 0) {
      const items = issues.map(issue => {
        const prefix = issue.row_number > 0 ? 'Dòng ' + issue.row_number + ': ' : '';
        return '<li>' + escape(prefix + (issue.message_vi || issue.message)) + '</li>';
      }).join('');
      blocks.push('<div class="notice error" role="alert"><strong>Không thể xuất tệp — có ' + issues.length + ' lỗi cần xử lý:</strong><ul>' + items + '</ul></div>');
    }
    if (warnings.length > 0) {
      const warnItems = warnings.map(warn => {
        const prefix = warn.row_number > 0 ? 'Dòng ' + warn.row_number + ': ' : '';
        return '<li>' + escape(prefix + (warn.message_vi || warn.message)) + '</li>';
      }).join('');
      blocks.push('<div class="notice error" role="alert"><strong>Chặn xuất — có ' + warnings.length + ' cảnh báo liên kết mục chặn duyệt:</strong><ul>' + warnItems + '</ul></div>');
    }
    return blocks.join('');
  }
  const s = result.summary ?? {};
  const parts = Object.entries(s.byType ?? {})
    .filter(([, count]) => count > 0)
    .map(([type, count]) => count + ' ' + (v3TypeLabels[type] ?? 'bản ghi khác').toLowerCase());
  const reviewNote = (s.reviewBlockers || s.reviewWarnings)
    ? '<p class="notice warning">Tệp có ' + (s.reviewBlockers || 0) + ' mục chặn duyệt và ' + (s.reviewWarnings || 0) + ' cảnh báo cần người duyệt xem lại trên DIMO.</p>'
    : '';
  const rateNote = '<p class="subtle">Giá phòng sẵn sàng duyệt: <strong>' + (s.candidateRates ?? 0) + '</strong> · Giá phòng bị chặn: <strong>' + (s.blockedRates ?? 0) + '</strong></p>';
  const replacements = Array.isArray(result.replacements) ? result.replacements : [];
  // Old rows to reject on DIMO, found the way the operator finds them there: room as written in the file, period, price.
  // Record ids stay in the downloaded file only. Identical old rows are listed once with their count.
  const lineText = line => [line?.room, line?.period, line?.price].filter(Boolean).join(' · ') || 'Chưa đủ thông tin';
  const groupedReplacements = [];
  for (const item of replacements) {
    const key = JSON.stringify([item.hotel_name, lineText(item.old_line), lineText(item.new_line)]);
    const found = groupedReplacements.find(group => group.key === key);
    if (found) found.count++;
    else groupedReplacements.push({ key, item, count: 1 });
  }
  const rejectSteps = 'Mở khách sạn trên DIMO → tab Hợp đồng → mục Giá phòng (hoặc mục phụ thu) → tìm dòng cũ ở bảng dưới → ' +
    'bấm nút cuối dòng (dòng đã duyệt có nút "Thu hồi duyệt", dòng chưa duyệt có nút "Duyệt / từ chối" hoặc "Từ chối") → ' +
    'chọn Từ chối → ghi lý do, ví dụ "Đã có bảng giá mới thay thế" → Lưu quyết định.';
  const replacementsBox = replacements.length
    ? '<div class="dimo-v3-replacements">' +
        '<p class="notice warning"><strong>Dòng cũ cần từ chối trên DIMO (' + replacements.length + ')</strong><br>' +
        'Tệp mới không tự thay dòng đã duyệt trước đó. Sau khi nhập tệp mới và duyệt dòng mới, hãy từ chối từng dòng cũ bên dưới.<br>' +
        escape(rejectSteps) +
        (result.replacementsFilename ? '<br><small>Tệp đối chiếu kèm theo: ' + escape(result.replacementsFilename) + '</small>' : '') + '</p>' +
        '<div class="table-scroll"><table class="compare-table dimo-v3-replace-table">' +
          '<thead><tr><th>Khách sạn</th><th>Dòng cũ cần từ chối</th><th>Dòng mới thay nó</th></tr></thead>' +
          '<tbody>' +
            groupedReplacements.map(({ item, count }) => '<tr>' +
              '<td>' + escape(item.hotel_name || '—') + '</td>' +
              '<td><strong>' + escape(lineText(item.old_line)) + '</strong>' +
                (count > 1 ? '<br><small>Từ chối ' + count + ' dòng giống nhau (từ chối dòng nào trước cũng được).</small>' : '') + '</td>' +
              '<td>' + escape(lineText(item.new_line)) + '</td>' +
            '</tr>').join('') +
          '</tbody></table></div></div>'
    : '';
  return '<div class="notice success"><strong>✔ Kiểm tra đạt (0 lỗi) — ' + escape(s.totalRows ?? 0) + ' bản ghi sẵn sàng lưu</strong>' +
    (result.filename ? '<br>Tên tệp: <code>' + escape(result.filename) + '</code>' : '') +
    (parts.length ? '<br>' + escape(parts.join(' · ')) : '') +
    '</div>' + rateNote + reviewNote + replacementsBox;
}

// Hotels DIMO labels as needing next-year prices. Every label and sentence is DIMO's own (price_label, price_detail);
// only the colour of the badge is chosen here.
const priceTone = { EXPIRED: 'error', EXPIRING: 'warning', OPEN_STALE: 'warning', NO_DATA: 'warning', UNKNOWN: 'info',
  FUTURE_ONLY: 'info', OPEN: 'success', CURRENT: 'success' };
export function priceLabelsMarkup(data, { error = null, loading = false } = {}) {
  if (loading) return '<p class="subtle" role="status">Đang đọc nhãn hạn giá từ DIMO…</p>';
  if (error) return '<p class="notice error" role="alert">' + escape(error) + '</p>';
  if (!data) {
    return '<p class="subtle">Đọc từ DIMO danh sách khách sạn chưa có giá năm sau hoặc sắp hết, đã hết, hay giá mở quá cũ. ' +
      'Khách sạn đã có giá mới chờ DIMO duyệt được bỏ qua.</p>';
  }
  // An older DIMO has no labels: say so once and show no list. Its full hotel list is not a filtered result.
  if (data.supported === false) {
    return '<p class="notice warning" role="status" data-price-labels-unsupported>' + escape(data.message ?? 'DIMO chưa ghi nhãn hạn giá: máy chủ DIMO chưa có bản mới.') +
      ' Danh sách cần tìm giá sẽ mở khi DIMO cập nhật.</p>';
  }
  const items = data.items ?? [];
  // One badge per DIMO label, counted over the hotels shown; price_status only picks the colour and the order.
  const tally = new Map();
  for (const item of items) {
    const label = item.price_label || 'DIMO chưa ghi nhãn';
    const entry = tally.get(label) ?? { tone: priceTone[item.price_status] ?? 'info', n: 0 };
    entry.n++;
    tally.set(label, entry);
  }
  const counts = [...tally].map(([label, { tone, n }]) => badge(tone, label + ': ' + n + ' khách sạn')).join(' ');
  const meta = '<p class="subtle">' + items.length + ' khách sạn cần tìm giá' +
    (data.awaiting_approval ? ' · bỏ qua ' + data.awaiting_approval + ' khách sạn có giá mới chờ DIMO duyệt' : '') +
    (data.unlabeled ? ' · ' + data.unlabeled + ' khách sạn DIMO chưa gắn nhãn' : '') +
    (data.fetched_at ? ' · đọc lúc ' + escape(at(data.fetched_at)) : '') + '</p>' +
    (data.truncated ? '<p class="notice warning">Danh sách quá dài, chỉ hiển thị phần đầu.</p>' : '') +
    (counts ? '<p>' + counts + '</p>' : '');
  if (!items.length) return meta + '<p class="empty">Không có khách sạn nào cần tìm giá năm mới.</p>';
  const rows = items.map(item => {
    const where = item.local
      ? [item.local.zalo_groups?.length ? 'Zalo: ' + item.local.zalo_groups.join(', ') : '',
        item.local.mail_senders?.length ? 'Email: ' + item.local.mail_senders.join(', ') : ''].filter(Boolean).join(' · ') ||
        'Chưa có bảng giá cục bộ'
      : 'Chưa liên kết với khách sạn cục bộ';
    return '<tr data-price-hotel="' + escape(item.hotel_id) + '"><td><strong>' + escape(item.name) + '</strong>' +
      (item.province_city ? '<br><small class="subtle">' + escape(item.province_city) + '</small>' : '') +
      '</td>' +
      '<td>' + badge(priceTone[item.price_status] ?? 'info', item.price_label || 'DIMO chưa ghi nhãn') + '</td>' +
      '<td>' + escape(item.price_detail ?? '—') + '</td>' +
      '<td>' + escape(where) + '</td></tr>';
  }).join('');
  return meta + '<div class="table-scroll" tabindex="0" aria-label="Danh sách khách sạn cần tìm giá năm mới"><table class="price-labels">' +
    '<thead><tr><th>Khách sạn</th><th>Nhãn DIMO</th><th>Chi tiết</th><th>Tìm bảng giá ở</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}
