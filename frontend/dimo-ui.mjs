// Pure UI markup helpers for DIMO sync, API key connection, pending confirmation queue and hotel contracts.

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
  const scopes = (status?.scopes ?? []).map(code => status?.scopeLabels?.[code] ?? code);
  const ownerRole = roleLabels[status?.owner?.role] ?? status?.owner?.role ?? '';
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
  ];
  return specs.filter(([key]) => Number(counts[key]) > 0).map(([key, label]) => counts[key] + ' ' + label);
}

export function dimoPushResultMarkup(run, promoTypeLabels = {}) {
  if (!run) return '';
  const counts = run.counts ?? {};
  const okParts = summarizeCounts(counts);
  const pendingCount = (Number(counts.hotels_pending) || 0) + (Number(counts.promotions_pending) || 0) + (Number(counts.contracts_pending) || 0);
  const expiredIncoming = Number(counts.promotions_skipped_expired_incoming) || 0;
  const items = Array.isArray(run.items) ? run.items : [];
  const invalidItems = items.filter(item => item.result === 'INVALID');
  const retryUploads = items.filter(item => item.kind === 'contract' && item.result === 'UPLOAD_NEEDED' && item.upload_id);
  const warnings = Array.isArray(run.localWarnings) ? run.localWarnings : [];
  const changedTypes = items.filter(item => item.type_note);
  const quarantine = items.filter(item => item.kind === 'contract' && item.scan_status && item.scan_status !== 'CLEAN');

  const lines = [];
  if (okParts.length) lines.push('<p class="dimo-line ok">✔ ' + escape(okParts.join(' · ')) + '</p>');
  if (pendingCount > 0) {
    lines.push('<p class="dimo-line pending">⏸ ' + escape(pendingCount) + ' mục chờ bạn xác nhận ghi đè ' +
      '<button type="button" class="button secondary" data-dimo-action="open-pending">Xem ngay</button></p>');
  }
  if (expiredIncoming > 0) {
    lines.push('<p class="dimo-line muted">– ' + escape(expiredIncoming) + ' ưu đãi đã hết hạn, DIMO không ghi</p>');
  }
  if (invalidItems.length) {
    lines.push('<p class="dimo-line err">✖ ' + escape(invalidItems.length) + ' mục lỗi: "' +
      escape(invalidItems[0].message || 'Dữ liệu chưa hợp lệ') + '"</p>');
  }
  for (const item of retryUploads) {
    lines.push('<p class="dimo-line err">✖ Tệp hợp đồng ' + escape(item.ref) + ': ' + escape(item.message || 'Chưa tải lên được.') +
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
      changedTypes.map(item => '<li>' + escape((promoTypeLabels[item.promo_type] ?? item.promo_type ?? '') + ' · ' + item.type_note) + '</li>').join('') + '</ul></details>'
    : '';
  const detailItems = items.length
    ? '<details class="fold"><summary>Chi tiết từng mục (' + items.length + ')</summary><ul>' +
      items.map(item => '<li>' + badge(item.result === 'INVALID' ? 'error' : item.result === 'PENDING' ? 'warning' : 'info', item.result) +
        ' ' + escape(item.message) + (item.type_note ? ' · ' + escape(item.type_note) : '') + '</li>').join('') + '</ul></details>'
    : '';

  return '<div class="dimo-run-summary">' +
    '<p><strong>' + (run.dry_run ? 'Xem trước kết quả đẩy lên DIMO lúc ' : 'Đã đẩy lên DIMO lúc ') +
    escape(atTime(run.finished_at || run.started_at)) + '</strong>' +
    (run.dry_run ? ' ' + badge('info', 'Chưa ghi dữ liệu') : '') + '</p>' +
    lines.join('') + warningMarkup + typeNotes + detailItems + '</div>';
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
    (status?.pendingCount ? '<button type="button" class="button secondary" data-dimo-action="open-pending">Chờ xác nhận (' + escape(status.pendingCount) + ')</button>' : '') +
    '</div>';
  const progressBox = pushing ? '<p class="notice info" role="status">' + escape(progressText) + '</p>' : '';
  const errorBox = error ? '<p class="notice error" role="alert">' + escape(error) + '</p>' : '';
  const summary = dimoPushResultMarkup(lastPush ?? status?.lastRun, promoTypeLabels);
  const configFold = '<details class="fold"' + (!connected ? ' open' : '') + '><summary>Cấu hình khóa kết nối DIMO</summary>' +
    '<div class="dimo-inline-connect">' + dimoConnectMarkup(status, { compact: true }) + '</div></details>';
  return statusLine + buttons + progressBox + errorBox + summary + configFold;
}

export function dimoOfferCell(item, promoTypeLabels = {}) {
  const info = item.dimo;
  if (!info) return badge('info', 'Chưa đẩy');
  const tone = info.tone || 'info';
  const finalType = info.promo_type ? (promoTypeLabels[info.promo_type] ?? info.promo_type) : null;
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
    ['Loại ưu đãi', promoTypeLabels[d.promo_type] ?? d.promo_type ?? '—', promoTypeLabels[inc.promo_type] ?? inc.promo_type ?? '—'],
    ['Ngày đặt', range(d.booking_from, d.booking_to), range(inc.booking_from, inc.booking_to)],
    ['Ngày ở', range(d.stay_from, d.stay_to), range(inc.stay_from, inc.stay_to)],
    ['Giá thấp nhất', lowestPrice(d), lowestPrice(inc)],
    ['Trạng thái trên DIMO', d.review_label ?? d.review_status ?? d.state_label ?? '—', inc.verification === 'verified' ? 'Đã xác minh' : 'Chưa xác minh'],
  ];
  return '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Tiêu chí</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
    rows.map(([label, left, right]) => '<tr' + (left !== right ? ' class="different"' : '') + '><th>' + escape(label) +
      '</th><td>' + escape(left) + '</td><td>' + escape(right) + '</td></tr>').join('') +
    '</tbody></table></div>';
}

function hotelDiffTable(diff) {
  if (!Array.isArray(diff) || !diff.length) return '';
  return '<div class="table-scroll"><table class="compare-table"><thead><tr><th>Trường</th><th>Trên DIMO</th><th>Trong tool</th></tr></thead><tbody>' +
    diff.map(row => '<tr class="different"><th>' + escape(row.label ?? row.field) + '</th><td>' +
      escape(row.dimo ?? '(trống)') + '</td><td>' + escape(row.incoming ?? '(trống)') + '</td></tr>').join('') +
    '</tbody></table></div>';
}

function pendingCardMarkup(item, { selectedIds, hotelSearch, promoTypeLabels }) {
  const actions = Array.isArray(item.actions) ? item.actions : [];
  const batchAction = actions.includes('OVERWRITE') ? 'OVERWRITE' : actions.includes('REPLACE') ? 'REPLACE' : null;
  const title = item.kind === 'hotel' ? (item.incoming?.name ?? item.ref)
    : item.kind === 'contract' ? (item.incoming?.filename ?? item.ref)
      : (item.incoming?.title || item.incoming?.supplier || item.ref);
  const dimoTarget = item.kind === 'hotel' && item.dimo?.hotel_id
    ? ' · trùng với DIMO #' + item.dimo.hotel_id + (item.dimo.name ? ' "' + item.dimo.name + '"' : '')
    : item.kind === 'contract' && item.hotel?.name
      ? ' · khách sạn: ' + item.hotel.name
      : '';
  const checkbox = batchAction
    ? '<label class="pending-check"><input type="checkbox" data-pending-select="' + escape(item.pending_id) + '"' +
      (selectedIds.has(item.pending_id) ? ' checked' : '') + ' aria-label="Chọn ' + escape(title) + '"> </label>'
    : '';
  const waitingLine = item.waiting_items > 0
    ? '<p class="subtle">Kèm theo <strong>' + escape(item.waiting_items) + '</strong> ưu đãi / hợp đồng đang chờ khách sạn này.</p>'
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
            (cand.star_rating ? ' · ' + escape(cand.star_rating) + '★' : '') + ' (#' + escape(cand.hotel_id) + ')</span></label>').join('') + '</div>'
        : '<p class="subtle">Chưa có ứng viên khớp sẵn. Nhập tên để tìm khách sạn trên DIMO.</p>';
      const searchForm = '<div class="dimo-hotel-search"><input type="search" data-hotel-search-input="' + escape(item.pending_id) +
        '" placeholder="Tìm khách sạn trên DIMO…" value="' + escape(searchState.query ?? '') + '">' +
        '<button type="button" class="button outline" data-dimo-action="search-hotels" data-pending-id="' + escape(item.pending_id) + '">Tìm trên DIMO</button></div>';
      body += list + searchForm;
    }
  } else if (item.kind === 'promotion') {
    body += promotionCompareTable(item, promoTypeLabels);
  } else if (item.kind === 'contract') {
    const incoming = item.incoming ?? {};
    const existing = Array.isArray(item.existing_contracts) ? item.existing_contracts : [];
    body += '<dl class="facts">' +
      '<div><dt>Tệp hợp đồng</dt><dd>' + escape(incoming.filename ?? item.ref) + '</dd></div>' +
      (incoming.contract_number ? '<div><dt>Số hợp đồng</dt><dd>' + escape(incoming.contract_number) + '</dd></div>' : '') +
      (incoming.valid_from || incoming.valid_to ? '<div><dt>Hiệu lực</dt><dd>' + escape(range(incoming.valid_from, incoming.valid_to)) + '</dd></div>' : '') +
      '</dl>';
    if (existing.length) {
      body += '<div class="dimo-existing-contracts"><p><strong>Hợp đồng đang có trên DIMO:</strong></p><ul>' +
        existing.map(c => '<li>' + escape((c.filename || c.contract_number || 'Hợp đồng') +
          (c.valid_from || c.valid_to ? ' · ' + range(c.valid_from, c.valid_to) : '') +
          (c.status ? ' · ' + c.status : '')) + '</li>').join('') + '</ul></div>';
    }
  }

  const actionButtons = actions.length
    ? '<div class="actions">' + actions.map((act, index) => {
      const tone = act === 'SKIP' ? 'outline' : index === 0 ? '' : 'secondary';
      return '<button type="button" class="button ' + tone + '" data-dimo-decide="' + escape(act) +
        '" data-pending-id="' + escape(item.pending_id) + '"' +
        (item.seen_rowversion != null ? ' data-rowversion="' + escape(item.seen_rowversion) + '"' : '') + '>' +
        escape(DIMO_ACTION_LABELS[act] ?? act) + '</button>';
    }).join('') + '</div>'
    : '<p class="subtle">Tự xử lý sau khi bạn quyết định khách sạn tương ứng.</p>';

  return '<article class="entry pending-card" data-pending-id="' + escape(item.pending_id) + '" data-pending-kind="' + escape(item.kind) + '">' +
    '<div class="entry-top"><h3>' + checkbox + escape(title) +
    (dimoTarget ? ' <span class="subtle">' + escape(dimoTarget) + '</span>' : '') + '</h3>' +
    (item._stale ? badge('warning', 'Vừa cập nhật bản mới từ DIMO') : '') + '</div>' +
    '<p class="pending-question">' + escape(item.message) + '</p>' +
    waitingLine + body + actionButtons + '</article>';
}

export function dimoPendingPageMarkup(data, { tab = 'hotel', selectedIds = new Set(), hotelSearch = new Map(), promoTypeLabels = {} } = {}) {
  const all = Array.isArray(data?.items) ? data.items : [];
  const byKind = {
    hotel: all.filter(item => item.kind === 'hotel'),
    promotion: all.filter(item => item.kind === 'promotion'),
    contract: all.filter(item => item.kind === 'contract'),
  };
  const currentItems = byKind[tab] ?? [];
  const tabs = '<div class="segmented" role="tablist" aria-label="Loại mục chờ xác nhận">' +
    [['hotel', 'Khách sạn'], ['promotion', 'Ưu đãi'], ['contract', 'Hợp đồng']].map(([kind, label]) =>
      '<button type="button" role="tab" class="button ' + (tab === kind ? '' : 'outline') +
      '" data-dimo-tab="' + kind + '" aria-selected="' + (tab === kind) + '">' +
      escape(label) + ' (' + byKind[kind].length + ')</button>').join('') +
    '<button type="button" class="button outline" data-dimo-action="reload-pending">Tải lại từ DIMO</button></div>';

  const offlineBox = data?.offline
    ? '<p class="notice warning">Không kết nối được DIMO, đang hiển thị bản sao lưu tạm gần nhất.' +
      (data.message ? ' (' + escape(data.message) + ')' : '') + '</p>'
    : '';

  const batchable = currentItems.filter(item => Array.isArray(item.actions) &&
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
            ? badge('warning', scanStatusNotes[item.dimo.scan_status] ?? item.dimo.scan_status)
            : badge(item.dimo.result === 'INVALID' ? 'error' : item.dimo.result === 'PENDING' ? 'warning' : 'success',
              item.dimo.message || item.dimo.result))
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
          '<div class="actions">' + retryBtn +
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
