// "Bài ưu đãi" page: verbatim partner offer posts (text, photos and files exactly as sent) and their way to DIMO's
// "Ưu đãi" section. Pure markup helpers; app.mjs fetches the data and handles the buttons.

const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const dateFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' });
const at = value => value && Number.isFinite(Date.parse(value)) ? dateFmt.format(new Date(value)) : '—';
const day = value => value ? String(value).slice(0, 10).split('-').reverse().join('/') : '—';
const badge = (tone, text) => '<span class="badge ' + tone + '">' + escape(text) + '</span>';

export const offerStateLabels = {
  ready: ['Chờ đăng', 'info'],
  incomplete: ['Chờ đủ ảnh/tệp', 'warning'],
  blocked: ['Giữ lại', 'warning'],
  stopped: ['Đã dừng đăng', 'warning'],
  published: ['Đã đăng', 'success'],
  retracting: ['Đang thu hồi', 'warning'],
  retracted: ['Đã thu hồi', 'error'],
};

export const offerBlockLabels = {
  EMPTY: 'Bài không có chữ, ảnh hay tệp nào gửi được.',
  TEXT_TOO_LONG: 'Văn bản dài quá 20.000 ký tự.',
  TOO_MANY_MEDIA: 'Bài có quá 30 ảnh/tệp.',
  NOT_OFFER: 'AI không xếp tin này là bài ưu đãi.',
  LOW_CONFIDENCE: 'AI chưa đủ chắc chắn (dưới 0,85).',
  TA_SIGNAL: 'Văn bản có dấu hiệu giá đại lý/nội bộ',
  RATE_SHEET_FILE: 'Bài kèm bảng tính (thường là bảng giá TA).',
  NOT_ENABLED: 'Nhóm này chưa bật tự đăng, hoặc tin gửi trước lúc bật.',
  EXPIRED: 'Ưu đãi đã hết hạn trước khi kịp đăng.',
  DIMO: 'DIMO từ chối bài',
  LOCAL: 'Không đọc được ảnh/tệp trong kho cục bộ',
};

const retractLabels = {
  OPERATOR: 'Người vận hành thu hồi',
  RECALLED: 'Đối tác đã thu hồi tin trên Zalo',
  BLOCKED_AFTER_EDIT: 'Đối tác sửa tin, nội dung mới không còn là ưu đãi công khai',
};

const labelNames = { offer_post: 'bài ưu đãi', ta_rate: 'giá TA', net_rate: 'giá net', contract_rate: 'giá hợp đồng',
  rate_sheet: 'bảng giá', other: 'khác' };

export function offerBlockText(reason) {
  if (!reason) return '';
  const [code, ...rest] = String(reason).split(':');
  const detail = rest.join(':');
  if (code === 'NOT_OFFER') return offerBlockLabels.NOT_OFFER + (detail ? ' (AI xếp: ' + (labelNames[detail] ?? detail) + ')' : '');
  if (code === 'TA_SIGNAL') return offerBlockLabels.TA_SIGNAL + (detail ? ': “' + detail + '”.' : '.');
  if (code === 'DIMO' || code === 'LOCAL') return offerBlockLabels[code] + (detail ? ' (' + detail + ')' : '') + '.';
  return offerBlockLabels[code] ?? reason;
}

const syncStopLabels = {
  PAUSED: 'Đang tạm dừng tự đăng.',
  SCOPE_MISSING: 'Khóa API DIMO chưa có quyền offers:publish, nên chưa đăng bài nào.',
  SCOPE_DENIED: 'DIMO báo khóa API thiếu quyền (SCOPE_DENIED). Kết nối lại bằng khóa có quyền "Đăng bài ưu đãi nguyên văn".',
  SCAN_UNAVAILABLE: 'DIMO chưa quét virus được tệp; lượt sau sẽ gửi tiếp.',
  STORAGE_FULL: 'Kho tệp của DIMO đã đầy; lượt sau sẽ gửi tiếp.',
  STORAGE_ERROR: 'Kho tệp của DIMO đang lỗi; lượt sau sẽ gửi tiếp.',
  DIMO_NOT_CONNECTED: 'Chưa kết nối khóa API DIMO.',
  RATE_LIMITED: 'DIMO yêu cầu chờ; lượt sau sẽ gửi tiếp.',
  DIMO_NETWORK_ERROR: 'Không kết nối được DIMO; lượt sau sẽ gửi tiếp.',
  DIMO_TIMEOUT: 'DIMO trả lời quá chậm; lượt sau sẽ gửi tiếp.',
};

function syncLine(data) {
  const last = data.lastSync;
  if (!data.connected) return '<p class="notice warning">' + escape(syncStopLabels.DIMO_NOT_CONNECTED) + ' Bài vẫn được lưu nguyên văn tại máy này.</p>';
  if (!data.scopeReady) return '<p class="notice warning">' + escape(syncStopLabels.SCOPE_MISSING) +
    ' Kết nối lại bằng khóa có quyền này để bắt đầu đăng.</p>';
  if (!last) return '<p class="subtle">Chưa có lượt đồng bộ bài ưu đãi nào. Bài được gửi sau mỗi lượt phân tích và 5 phút một lần khi bảng điều khiển đang mở.</p>';
  if (last.error) return '<p class="notice error">Lượt gần nhất (' + escape(at(last.at)) + ') chưa xong: ' + escape(syncStopLabels[last.error] ?? last.error) + '</p>';
  const parts = ['đăng ' + last.published, 'thu hồi ' + last.retracted];
  if (last.failed?.length) parts.push('lỗi ' + last.failed.length);
  return '<p class="subtle">Lượt gần nhất ' + escape(at(last.at)) + ': ' + escape(parts.join(', ')) + '.' +
    (last.stopped ? ' ' + escape(syncStopLabels[last.stopped] ?? ('Dừng: ' + last.stopped)) : '') + '</p>';
}

function partsMarkup(post) {
  const media = post.parts.filter(part => part.kind !== 'text');
  if (!media.length) return '';
  const items = media.map(part => {
    const note = part.status === 'missing' ? 'chưa tải về' : part.status === 'not_allowed' ? 'không gửi lên (định dạng/kích thước)'
      : part.status === 'rejected' ? 'DIMO không nhận (virus, macro hoặc định dạng)' : '';
    if (part.kind === 'image' && part.status === 'ok') {
      return '<figure class="offer-media"><img alt="Ảnh ' + escape(part.seq) + ' của bài" data-offer-part="' + escape(post.id) + ':' +
        escape(part.seq) + '" width="160" height="120"></figure>';
    }
    const label = escape(part.name || (part.kind === 'image' ? 'Ảnh ' + part.seq : 'Tệp ' + part.seq));
    return '<span class="offer-file">' + (part.status !== 'missing' && part.attachment_id
      ? '<button type="button" class="button outline" data-offer-file="' + escape(post.id) + ':' + escape(part.seq) + '">' + label + '</button>'
      : label) + (note ? ' <small>(' + escape(note) + ')</small>' : '') + '</span>';
  }).join('');
  return '<div class="offer-media-list">' + items + '</div>';
}

function actionsMarkup(post) {
  const buttons = [];
  if (['ready', 'incomplete', 'blocked'].includes(post.state)) {
    buttons.push('<button type="button" class="button outline" data-offer-action="stop" data-offer-id="' + escape(post.id) + '">Dừng đăng</button>');
  }
  if (['blocked', 'stopped', 'incomplete'].includes(post.state)) {
    buttons.push('<button type="button" class="button secondary" data-offer-action="publish" data-offer-id="' + escape(post.id) + '">Đăng thủ công</button>');
  }
  if (!['retracted', 'retracting'].includes(post.state)) {
    buttons.push('<button type="button" class="button outline" data-offer-action="retract" data-offer-id="' + escape(post.id) + '">' +
      (post.published_version ? 'Thu hồi khỏi DIMO' : 'Bỏ bài này') + '</button>');
  }
  return buttons.length ? '<div class="actions">' + buttons.join('') + '</div>' : '';
}

function postMarkup(post, nowMs) {
  const hidden = post.dimo_state === 'HIDDEN_BY_DIMO';
  const [label, tone] = hidden && post.state !== 'retracted' ? ['DIMO đã ẩn', 'warning'] : offerStateLabels[post.state] ?? ['Chưa rõ', 'info'];
  const source = (post.conversation === 'contact' ? 'Liên hệ · ' : 'Nhóm · ') + (post.publish_setting?.label || post.group_name);
  const notes = [];
  if (post.state === 'ready' && post.publish_after && !hidden) {
    const wait = Math.ceil((Date.parse(post.publish_after) - nowMs) / 60_000);
    notes.push(wait > 0 ? 'Tự đăng sau khoảng ' + wait + ' phút (' + at(post.publish_after) + ').' : 'Đến lượt đăng ở lần đồng bộ tới.');
  }
  if (post.state === 'blocked' && post.block_reason) notes.push(offerBlockText(post.block_reason));
  if (post.state === 'incomplete') notes.push('Còn ' + post.missing_parts + ' ảnh/tệp chưa tải; tự đăng phần đã có sau 6 giờ.');
  if (['retracted', 'retracting'].includes(post.state) && post.retract_reason) notes.push(retractLabels[post.retract_reason] ?? post.retract_reason);
  if (hidden) notes.push('DIMO đã ẩn bài' + (post.hidden_reason ? ': ' + post.hidden_reason : '') +
    '. Công cụ không gửi bài này cho tới khi quản lý DIMO bấm "Hiện lại".');
  if (post.error_code && post.state !== 'blocked') notes.push('Lần gửi gần nhất lỗi: ' + (post.message || post.error_code));
  if (post.published_version && post.version > post.published_version) notes.push('Đối tác đã sửa tin; bản ' + post.version + ' chờ cập nhật lên DIMO.');
  const meta = [
    'Gửi lúc ' + at(post.sent_at),
    post.sender ? 'Người gửi: ' + post.sender + (post.publish_setting?.show_sender === false ? ' (ẩn trên DIMO)' : '') : null,
    post.booking_to ? 'Đặt đến ' + day(post.booking_to) : null,
    post.stay_to ? 'Lưu trú đến ' + day(post.stay_to) : null,
    'AI: ' + (labelNames[post.ai_label] ?? post.ai_label) + ' · ' + Math.round((post.ai_confidence ?? 0) * 100) + '%',
    post.published_version ? 'Đã đăng bản ' + post.published_version + (post.published_at ? ' lúc ' + at(post.published_at) : '') : null,
  ].filter(Boolean);
  return '<article class="entry offer-post" data-offer-post="' + escape(post.id) + '"><div class="entry-top"><h3>' + escape(source) + '</h3>' +
    badge(tone, label) + '</div><p class="subtle">' + meta.map(escape).join(' · ') + '</p>' +
    notes.map(note => '<p class="notice ' + (post.state === 'blocked' || post.error_code ? 'warning' : 'info') + '">' + escape(note) + '</p>').join('') +
    '<p class="quote offer-text">' + escape(post.text_verbatim || '(Bài chỉ có ảnh/tệp)') + '</p>' + partsMarkup(post) + actionsMarkup(post) + '</article>';
}

function conversationsMarkup(conversations) {
  const approved = conversations.filter(item => item.approved && item.state !== 'removed');
  if (!approved.length) return '<p class="empty">Chưa có nhóm hoặc liên hệ nào được duyệt đọc.</p>';
  return approved.map(item => {
    const publish = item.publish ?? {};
    const name = (item.kind === 'contact' ? 'Liên hệ · ' : '') + item.name;
    return '<form class="offer-switch" data-offer-settings="' + escape(item.id) + '"><strong>' + escape(name) + '</strong>' +
      '<label><input type="checkbox" name="enabled"' + (publish.enabled ? ' checked' : '') + '> Tự đăng ưu đãi nguyên văn</label>' +
      '<label><input type="checkbox" name="show_sender"' + (publish.show_sender !== false ? ' checked' : '') + '> Hiện người gửi</label>' +
      '<label>Tên nguồn trên DIMO <input type="text" name="label" maxlength="120" value="' + escape(publish.label ?? '') +
      '" placeholder="' + escape(item.name) + '"></label>' +
      '<button type="submit" class="button outline">Lưu</button>' +
      (publish.enabled && publish.enabled_at ? '<small class="subtle">Bật từ ' + escape(at(publish.enabled_at)) + '</small>' : '') + '</form>';
  }).join('');
}

export function offerPostsPageMarkup(data, { filter = '', nowMs = Date.now() } = {}) {
  if (!data?.available) return '<p class="empty">Kho dữ liệu chưa có bảng bài ưu đãi. Hãy mở lại qua lệnh mới nhất để nâng cấp.</p>';
  const counts = data.counts ?? {};
  const tabs = [['', 'Tất cả'], ...Object.entries(offerStateLabels).map(([key, [text]]) => [key, text])].map(([key, text]) =>
    '<button type="button" class="button ' + (filter === key ? 'secondary' : 'outline') + '" data-offer-state="' + key + '"' +
    (filter === key ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' + escape(text) +
    (key && counts[key] ? ' (' + counts[key] + ')' : '') + '</button>').join('');
  const control = '<div class="panel-body">' + syncLine(data) + '<div class="actions">' +
    '<button type="button" class="button secondary" data-offer-sync="1"' + (data.connected ? '' : ' disabled') + '>Đồng bộ ngay</button>' +
    '<button type="button" class="button outline" data-offer-pause="' + (data.paused ? '0' : '1') + '">' +
    (data.paused ? 'Tiếp tục tự đăng' : 'Tạm dừng tự đăng') + '</button></div>' +
    (data.paused ? '<p class="notice warning">Đang tạm dừng: bài mới vẫn được lưu nguyên văn nhưng chưa gửi lên DIMO.</p>' : '') + '</div>';
  const posts = data.posts?.length ? data.posts.map(post => postMarkup(post, nowMs)).join('')
    : '<p class="empty">Chưa có bài ưu đãi nào' + (filter ? ' ở trạng thái này' : '') + '.</p>';
  return '<div class="stack"><section class="panel major"><div class="panel-head"><h2>Đăng lên DIMO</h2></div>' + control + '</section>' +
    '<section class="panel"><div class="panel-head"><h2>Bài ưu đãi nguyên văn</h2></div><div class="panel-body"><div class="actions offer-tabs">' +
    tabs + '</div>' + posts + '</div></section>' +
    '<section class="panel cyan"><div class="panel-head"><h2>Nhóm được tự đăng</h2></div><div class="panel-body">' +
    '<p class="subtle">Chỉ nhóm/liên hệ đã duyệt đọc mới bật được. Tin gửi trước lúc bật chỉ đăng khi bấm Đăng thủ công. ' +
    'Bài chờ 15 phút trước khi đăng để kịp dừng hoặc chờ đối tác gửi nốt ảnh.</p>' + conversationsMarkup(data.conversations ?? []) +
    '</div></section></div>';
}
