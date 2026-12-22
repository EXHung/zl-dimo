// "Đẩy hợp đồng lên DIMO" dialog: one hotel's contract CSV v3 through POST /sync/contracts-v3.
// Pure markup helpers; app.mjs fetches the data and handles the buttons.

const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const day = value => value ? String(value).slice(0, 10).split('-').reverse().join('/') : '—';
const dateFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' });
const at = value => value && Number.isFinite(Date.parse(value)) ? dateFmt.format(new Date(value)) : '—';
const badge = (tone, text) => '<span class="badge ' + tone + '">' + escape(text) + '</span>';
const fact = (label, value) => '<div><dt>' + escape(label) + '</dt><dd>' + value + '</dd></div>';
// "verified" / "unverified" in the operator's words.
const sentAs = verification => verification === 'verified'
  ? 'Đã xem trong tool, DIMO duyệt ngay'
  : 'Chưa xem trong tool, DIMO nhập rồi chờ người duyệt trên web';
// The file's sha256 as an operator reads it: the first 8 characters, what they are for, and the full value folded away for DIMO.
export function fileCodeMarkup(sha) {
  if (!/^[0-9a-f]{64}$/u.test(sha ?? '')) return '';
  return '<p class="subtle">Mã tệp: <strong>' + sha.slice(0, 8) + '</strong>. Mỗi nội dung tệp có một mã riêng, nên mã này cho biết ' +
    'tệp nhập lên đúng là tệp đã xem thử. Khi DIMO hỏi tệp nào, đọc mã này.</p>' +
    '<details class="fold"><summary>Mã đầy đủ (gửi DIMO khi cần)</summary><p><code>' + sha + '</code></p></details>';
}

export const contractV3ResultLabels = {
  WOULD_IMPORT: ['Xem thử: nhập được', 'info'],
  IMPORTED: ['Đã nhập', 'success'],
  UNCHANGED: ['DIMO đã có đúng tệp này', 'success'],
  INVALID: ['Tệp không hợp lệ, DIMO không ghi gì', 'error'],
  CONFLICT: ['Trùng mã bản ghi, DIMO không ghi gì', 'error'],
};

// The hotel's rate sheets to put in the file, and the "I looked at it" box that alone allows "verified".
export function contractPushFormMarkup(info) {
  const sheets = info.sheets ?? [];
  const link = info.dimo_hotel_id
    ? '<p>Khách sạn DIMO sẽ gắn: <strong>mã ' + escape(info.dimo_hotel_id) + '</strong></p>'
    : '<p class="notice warning">Khách sạn này chưa gắn với khách sạn nào trên DIMO. Hãy đẩy hoặc chọn khách sạn DIMO trước.</p>';
  const rows = sheets.map(sheet => '<label class="dimo-v3-check"><input type="checkbox" name="sheetId" value="' + sheet.id + '" checked> ' +
    '<span><strong>#' + sheet.id + ' ' + escape(sheet.title || sheet.file_name) + '</strong> · ' + escape(day(sheet.stay_start)) + '–' +
    escape(day(sheet.stay_end)) + ' · ' + sheet.lines + ' dòng ' +
    (sheet.verification === 'verified' ? badge('success', 'Đã xác nhận trong tool') : badge('warning', 'Chưa xác nhận trong tool')) +
    '</span></label>').join('');
  const history = (info.history ?? []).map(item => '<li>' + escape(at(item.at)) + ' · ' + escape(item.filename) + ' · ' +
    badge(...(contractV3ResultLabels[item.result] ?? [item.result ?? '—', 'info'])) + ' · ' + escape(sentAs(item.verification)) +
    (item.message ? ' · DIMO báo: ' + escape(item.message) : '') + (/^[0-9a-f]{64}$/u.test(item.sha256 ?? '') ? ' · mã tệp ' + item.sha256.slice(0, 8) : '') +
    '</li>').join('');
  return '<p><strong>' + escape(info.property?.name) + '</strong>' + (info.property?.province_city ? ' · ' + escape(info.property.province_city) : '') + '</p>' +
    link +
    (sheets.length
      ? '<fieldset class="contract-push-sheets"><legend>Bảng giá đưa vào tệp (mỗi tệp nên là một hợp đồng)</legend>' + rows + '</fieldset>'
      : '<p class="notice warning">Khách sạn này chưa có bảng giá nào trong kho.</p>') +
    '<label class="dimo-v3-check"><input type="checkbox" name="reviewed"> <span>Tôi đã xem hợp đồng này trong tool. Chỉ khi đánh dấu và mọi bảng giá ' +
    'đã xác nhận, DIMO mới duyệt ngay; nếu không, DIMO nhập và để chờ người duyệt trên web.</span></label>' +
    (history ? '<details class="fold"><summary>Lần đẩy trước (' + (info.history.length) + ')</summary><ul>' + history + '</ul></details>' : '');
}

const reasons = value => Object.entries(value ?? {}).map(([reason, count]) => escape(reason) + ': ' + count).join('; ');

// Preview (dry_run) or import result, in DIMO's own words.
export function contractPushResultMarkup(res) {
  if (!res) return '';
  if (!res.ok) {
    const issues = (res.issues ?? []).slice(0, 10).map(issue => '<li>' + escape(issue.message_vi ?? issue.message) + '</li>').join('');
    return '<p class="notice error" role="alert">Tool chưa xuất được tệp CSV v3 nên chưa gửi gì lên DIMO.</p>' + (issues ? '<ul>' + issues + '</ul>' : '');
  }
  const dimo = res.dimo ?? {};
  const [label, tone] = contractV3ResultLabels[dimo.result] ?? [dimo.result ?? 'Không rõ', 'warning'];
  const hotels = (dimo.hotels ?? []).map(hotel => escape(hotel.name) + ' (mã ' + escape(hotel.hotel_id) + ')').join(', ');
  const facts = [
    fact('Kết quả', badge(tone, label)),
    dimo.message ? fact('DIMO báo', escape(dimo.message)) : '',
    fact('Tệp', escape(res.filename) + ' · ' + Math.round((res.bytes ?? 0) / 1024) + ' KB'),
    fact('Gửi dạng', res.verification === 'verified' ? badge('success', sentAs('verified')) : badge('info', sentAs(res.verification)) +
      (res.verification_reason ? ' ' + escape(res.verification_reason) : '')),
    hotels ? fact('Khách sạn DIMO sẽ gắn', hotels) : '',
    dimo.new_rows !== undefined ? fact('Dòng mới', String(dimo.new_rows)) : '',
    dimo.already_on_dimo !== undefined ? fact('Đã có trên DIMO', String(dimo.already_on_dimo)) : '',
    dimo.blocked_rows !== undefined ? fact('Dòng bị chặn', String(dimo.blocked_rows) + (dimo.blocked_rows ? ' (' + reasons(dimo.blocked_reasons) + ')' : '')) : '',
    dimo.review_items !== undefined ? fact('Điểm cần xem', String(dimo.review_items)) : '',
    dimo.approved_rows !== undefined ? fact('Đã duyệt', String(dimo.approved_rows)) : '',
  ].join('');
  const waiting = (dimo.left_waiting ?? []).map(item => '<li>' + escape(item.kind) + ' ' + escape(item.id) + ': ' +
    escape((item.reasons ?? []).join('; ')) + '</li>').join('');
  const prices = Object.entries(dimo.price_status ?? {}).map(([id, text]) => '<li>Mã ' + escape(id) + ': ' + escape(text) + '</li>').join('');
  const issues = (dimo.issues ?? []).slice(0, 20).map(issue => '<li>' + escape(typeof issue === 'string' ? issue : issue.message ?? JSON.stringify(issue)) + '</li>').join('');
  return '<dl class="facts">' + facts + '</dl>' +
    (waiting ? '<p><strong>Còn chờ duyệt trên web (' + dimo.left_waiting.length + ')</strong></p><ul>' + waiting + '</ul>' : '') +
    (prices ? '<p><strong>Trạng thái giá trên trang khách sạn</strong></p><ul>' + prices + '</ul>' : '') +
    (issues ? '<p><strong>Vấn đề DIMO nêu</strong></p><ul>' + issues + '</ul>' : '') +
    fileCodeMarkup(res.sha256);
}
