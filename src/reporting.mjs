import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { systemStatus } from './collector.mjs';
import { groups, readGaps } from './database.mjs';
import { hasTable } from './properties.mjs';
import { dateWindow, fold, json, localDate, parse, privateDirectory, timeZone } from './runtime.mjs';
import { hasMailTables, mailScanSnapshot, mailValidity } from './supplier-mail.mjs';
import { dateText, moneyText, promotionStatusText, timeText, verificationText } from '../frontend/friendly-text.mjs';

const mailCoverageTolerance = 10 * 60 * 1000;
const mailCountKey = { promotion: 'promotions', starting_price: 'starting_prices', rate_sheet: 'rate_sheets', policy: 'policies' };

// Supplier email part of a report. Email is not attributed to Zalo groups or locations, so those filters omit it.
function mailSection(db, { start, until, from, through, property, maxRows }) {
  const scan = mailScanSnapshot(db);
  const counts = { imported: 0, files: 0, promotions: 0, starting_prices: 0, rate_sheets: 0, policies: 0,
    expired_in_period: 0, booking_deadlines: 0, scan_issues: 0 };
  const records = [];
  const deadlines = [];
  const today = localDate();
  const term = property ? fold(property.trim()) : null;
  const matches = item => !term || fold(item.property ?? '').includes(term);
  if (hasMailTables(db)) {
    const rows = db.prepare(`SELECT r.id,r.kind,r.payload,m.id AS mail_id,m.received_at FROM supplier_mail_records r
      JOIN supplier_mail m ON m.id=r.mail_id WHERE m.received_at>=? AND m.received_at<? ORDER BY m.received_at DESC,r.id`)
      .all(start, until);
    const mails = new Set();
    for (const row of rows) {
      const item = parse(row.payload);
      if (!matches(item)) continue;
      mails.add(row.mail_id);
      const validity = row.kind === 'promotion' ? mailValidity(item, today) : null;
      const kind = validity === 'reference' ? 'starting_price' : row.kind;
      counts[mailCountKey[kind]]++;
      if (validity === 'expired') counts.expired_in_period++;
      if (records.length > maxRows) continue;
      const prices = kind === 'rate_sheet' ? item.rates.flatMap(rate => Object.values(rate.prices)) : [];
      records.push({ id: 'email-' + row.id, mail_id: row.mail_id, received_at: row.received_at, kind, validity,
        property: item.property, title: item.title ?? null, category: item.category ?? null,
        booking_start: item.bookingFrom ?? null, booking_end: item.bookingThrough ?? null,
        stay_start: item.stayFrom ?? null, stay_end: item.stayThrough ?? null,
        price: kind === 'rate_sheet' ? (prices.length ? Math.min(...prices) : null) : item.price ?? null,
        max_price: kind === 'rate_sheet' && prices.length ? Math.max(...prices) : null,
        currency: item.currency ?? null, unit: item.unit ?? null, discount_percent: item.discount ?? null,
        rooms: kind === 'rate_sheet' ? item.rates.length : null, detail: item.detail ?? item.conditions ?? null });
    }
    // Without a property filter every email received in the period counts, including ones without parsed records yet.
    if (!term) {
      for (const row of db.prepare('SELECT id FROM supplier_mail WHERE received_at>=? AND received_at<?').all(start, until)) mails.add(row.id);
    }
    counts.imported = mails.size;
    if (mails.size) {
      const ids = [...mails];
      counts.files = db.prepare(`SELECT COUNT(*) AS n FROM supplier_mail_files WHERE mail_id IN (${ids.map(() => '?').join(',')})`)
        .get(...ids).n;
    }
    for (const row of db.prepare(`SELECT payload FROM supplier_mail_records WHERE kind='promotion'
      AND json_extract(payload,'$.bookingThrough')>=? AND json_extract(payload,'$.bookingThrough')<=?
      ORDER BY json_extract(payload,'$.bookingThrough'),id`).all(from, through)) {
      const item = parse(row.payload);
      if (!matches(item)) continue;
      counts.booking_deadlines++;
      if (deadlines.length < maxRows) deadlines.push({ booking_end: item.bookingThrough, property: item.property, title: item.title });
    }
  }
  const result = scan.job?.result;
  const failedReads = result?.failedReads?.length ?? 0;
  const failedDownloads = result?.failedDownloads?.length ?? 0;
  counts.scan_issues = failedReads + failedDownloads;
  const effectiveEnd = Math.min(Date.parse(until), Date.now());
  const gaps = [];
  if (scan.account) {
    if (!scan.lastMarkAt) gaps.push('MAIL_NEVER_SCANNED');
    else if (Date.parse(scan.lastMarkAt) + mailCoverageTolerance < effectiveEnd) gaps.push('MAIL_NOT_SCANNED_TO_END');
    if (scan.job?.status === 'failed') gaps.push(scan.job.error === 'SCAN_INTERRUPTED' ? 'MAIL_SCAN_INTERRUPTED' : scan.job.error ?? 'MAIL_SCAN_FAILED');
    if (failedReads) gaps.push('MAIL_READ_FAILED');
    if (failedDownloads) gaps.push('MAIL_DOWNLOAD_FAILED');
  }
  return {
    configured: Boolean(scan.account),
    coverage: !scan.account ? 'not_configured' : gaps.length ? 'possible_gaps' : 'no_gaps_recorded',
    scanned_through: scan.lastMarkAt,
    last_scan: scan.job ? { status: scan.job.status, label: scan.job.label, finished_at: scan.job.finishedAt,
      window_start: result?.windowStart ?? null, window_end: result?.windowEnd ?? null,
      messages_read: result?.messagesRead ?? null, relevant_messages: result?.relevantMessages ?? null,
      price_request_threads: result?.priceRequestThreads ?? null, price_requests_answered: result?.priceRequestsAnswered ?? null,
      failed_reads: failedReads, failed_downloads: failedDownloads } : null,
    gaps, counts,
    records: records.slice(0, maxRows), records_truncated: records.length > maxRows,
    booking_deadlines: deadlines,
  };
}

export function buildReport(db, { from = localDate(), through = from, groupId, property, location, maxRows = 100 } = {}) {
  const [start, until] = dateWindow(from, through);
  const supplierGroups = groups(db, true);
  if (groupId && !supplierGroups.some(group => group.id === groupId)) throw new Error('GROUP_NOT_AVAILABLE');
  const params = [groupId ?? null, groupId ?? null];
  const where = "g.state='active' AND (? IS NULL OR g.id=?)";
  const messageCount = field => db.prepare(`SELECT COUNT(*) AS n FROM messages m JOIN groups g ON g.id=m.group_id
    WHERE ${where} AND m.${field}>=? AND m.${field}<?`).get(...params, start, until).n;
  const processed = db.prepare(`SELECT COUNT(*) AS n FROM batch_messages b
    JOIN processing_runs r ON r.id=b.run_id JOIN messages m ON m.id=b.message_id
    JOIN groups g ON g.id=m.group_id WHERE ${where} AND r.status='complete'
    AND r.finished_at>=? AND r.finished_at<?`).get(...params, start, until).n;
  const promotionFilter = `${where} AND (? IS NULL OR instr(lower(COALESCE(p.property,'')),lower(?))>0)
    AND (? IS NULL OR instr(lower(COALESCE(p.location,'')),lower(?))>0)`;
  const promotionArgs = [...params, property ?? null, property ?? null, location ?? null, location ?? null];
  const versionFilter = `${promotionFilter}
    AND v.recorded_at>=? AND v.recorded_at<?`;
  const versionArgs = [...promotionArgs, start, until];
  const versionBase = `FROM promotion_versions v JOIN promotions p ON p.id=v.promotion_id
    JOIN groups g ON p.group_id=g.id WHERE ${versionFilter}`;
  const counts = db.prepare(`SELECT
    COUNT(DISTINCT CASE WHEN v.change_type='created' THEN p.id END) AS new,
    COUNT(DISTINCT CASE WHEN v.change_type NOT IN ('created','verified') THEN p.id END) AS changed,
    COUNT(DISTINCT CASE WHEN v.change_type='price' THEN p.id END) AS price_changes,
    COUNT(DISTINCT CASE WHEN v.change_type IN ('created','status') AND
      json_extract(v.snapshot,'$.status') IN ('cancelled','expired') THEN p.id END) AS cancelled_or_expired_notices,
    COUNT(DISTINCT CASE WHEN v.change_type IN ('created','status') AND
      json_extract(v.snapshot,'$.status')='stop_sell' THEN p.id END) AS stop_sell
    ${versionBase}`).get(...versionArgs);
  const rows = db.prepare(`SELECT p.id,p.group_id,p.supplier,v.version,v.change_type,v.recorded_at,v.snapshot
    ${versionBase} ORDER BY v.recorded_at DESC,p.id,v.version DESC LIMIT ?`).all(...versionArgs, maxRows + 1);
  const reviews = db.prepare(`SELECT COUNT(*) AS n FROM review_items r JOIN messages m ON m.id=r.message_id
    JOIN groups g ON g.id=m.group_id WHERE ${where} AND r.created_at>=? AND r.created_at<?`)
    .get(...params, start, until).n;
  // New offers are verbatim posts; the structured counts below only cover records stored before those were switched off.
  const offerPosts = hasTable(db, 'offer_posts') ? db.prepare(`SELECT COUNT(*) AS n FROM offer_posts p JOIN groups g ON g.id=p.group_id
    WHERE ${where} AND p.ai_label='offer_post' AND p.state<>'retracted' AND p.created_at>=? AND p.created_at<?`).get(...params, start, until).n : 0;
  const expirationFilter = `${promotionFilter}
    AND p.status IN ('active','unknown') AND p.booking_end>=? AND p.booking_end<=?`;
  const expiryArgs = [...promotionArgs, from, through];
  const expiryCount = db.prepare(`SELECT COUNT(*) n FROM promotions p JOIN groups g ON g.id=p.group_id
    WHERE ${expirationFilter}`).get(...expiryArgs).n;
  const expirations = db.prepare(`SELECT p.id,p.property,p.title,p.booking_end FROM promotions p
    JOIN groups g ON g.id=p.group_id WHERE ${expirationFilter} ORDER BY p.booking_end,p.id LIMIT ?`)
    .all(...expiryArgs, maxRows);
  const errors = db.prepare(`SELECT e.occurred_at,e.group_id,e.code FROM collection_errors e
    LEFT JOIN groups g ON g.id=e.group_id
    WHERE (e.group_id IS NULL OR (${where})) AND e.occurred_at>=? AND e.occurred_at<?
    ORDER BY e.id DESC LIMIT 101`).all(...params, start, until);
  const gaps = readGaps(db, { from: start, until, groupId, limit: 101 });
  const scopedGroups = supplierGroups.filter(group => !groupId || group.id === groupId);
  const knownNames = new Map(groups(db).map(group => [group.id, group.name]));
  const groupName = id => id == null ? null : knownNames.get(id) ?? null;
  const health = systemStatus(db);
  const missingGroups = scopedGroups.filter(group => !group.last_collected_at ||
    group.last_collected_at < start || group.created_at > start);
  const mail = groupId || location ? null : mailSection(db, { start, until, from, through, property, maxRows });
  return {
    dates: { from, through, timezone: timeZone },
    filters: { group_id: groupId ?? null, property: property ?? null, location: location ?? null },
    coverage: !scopedGroups.length || gaps.length || health.heartbeat_stale || missingGroups.length
      ? 'possible_gaps' : 'no_gaps_recorded',
    monitoring: { state: health.collector, mode: health.source, last_collection: health.last_collection },
    counts: { groups: scopedGroups.length, collected: messageCount('collected_at'), processed,
      offer_posts: offerPosts, ...counts, booking_deadlines: expiryCount, review_items: reviews },
    groups_with_incomplete_window: missingGroups.map(group => ({ id: group.id, name: group.name })),
    gap_limit_reached: gaps.length > 100,
    gaps: gaps.slice(0, 100).map(gap => ({ ...gap, group_name: groupName(gap.group_id) })),
    error_limit_reached: errors.length > 100,
    errors: errors.slice(0, 100).map(error => ({ ...error, group_name: groupName(error.group_id) })),
    booking_deadlines: expirations,
    booking_deadline_limit_reached: expiryCount > maxRows,
    promotions_truncated: rows.length > maxRows,
    promotions: rows.slice(0, maxRows).map(({ snapshot, ...row }) => ({ ...row, ...parse(snapshot) })),
    mail,
  };
}

const columns = ['id','version','property','location','title','supplier','status','verification',
  'change_type','recorded_at','booking_start','booking_end','room','price','original_price','currency','unit',
  'stay_start','stay_end','day_type','days','discount_percent','minimum_guests','offer_valid_from','offer_valid_through','source','kind','detail'];

const systemNotices = {
  LOGIN_REQUIRED: 'Phiên Zalo đã hết hạn, cần đăng nhập lại.',
  ACCOUNT_RESTRICTED: 'Tài khoản Zalo đang bị giới hạn truy cập.',
  ACCOUNT_MISMATCH: 'Tài khoản Zalo đang mở không khớp với tài khoản đã cấu hình.',
  READ_APPROVAL_REQUIRED: 'Nhóm này chưa được cấp quyền mở để đọc tin.',
  WEB_SELECTORS_REQUIRED: 'Thiếu cấu hình nhận diện giao diện Zalo Web.',
  WEB_LAYOUT_CHANGED: 'Giao diện Zalo Web vừa thay đổi nên chưa đọc được tin.',
  WEB_ORIGIN_UNEXPECTED: 'Trình duyệt đang ở trang khác, không phải Zalo Web.',
  WEB_APP_NOT_READY: 'Zalo Web chưa tải xong.',
  BROWSER_CLOSED: 'Cửa sổ trình duyệt nền đã bị đóng.',
  BROWSER_UNAVAILABLE: 'Không mở được trình duyệt Chrome của hệ thống.',
  GROUP_UNAVAILABLE: 'Zalo Web chưa tìm hoặc chưa mở được nhóm này.',
  GROUP_ID_MISMATCH: 'Khung chat đang mở không khớp đúng nhóm đã chọn.',
  GROUP_HISTORY_NOT_VISIBLE: 'Đã mở đúng nhóm nhưng Zalo Web chưa hiển thị tin nhắn.',
  GROUP_WEB_HISTORY_LIMIT: 'Zalo Web chỉ hiển thị tin nhắn khoảng 14 ngày gần đây; cần mở Zalo PC để xem tin cũ hơn.',
  OFFLINE: 'Máy tính hoặc Zalo Web đang mất kết nối mạng.',
  MESSAGE_ID_UNAVAILABLE: 'Không đọc được mã định danh tin nhắn trên Zalo Web.',
  COLLECTOR_ERROR: 'Hệ thống gặp sự cố tạm thời khi đọc nhóm.',
  SCAN_CATALOG_INCOMPLETE: 'Chưa cuộn hết danh sách nhóm trên Zalo Web.',
  SCAN_INTERRUPTED: 'Lượt quét bị dừng giữa chừng.',
  SCAN_NO_PREVIOUS_MARK: 'Nhóm chưa có mốc lần quét trước.',
  CHECKPOINT_OUTSIDE_VIEWPORT: 'Mốc tin lần trước đã trôi khỏi khung hiển thị hiện tại.',
  EMPTY_VIEWPORT_WITH_CHECKPOINT: 'Khung chat tạm thời không hiển thị tin nhắn dù trước đó đã có mốc.',
  COLLECTOR_STOPPED: 'Hệ thống quét nền đã được dừng.',
  COLLECTOR_INTERRUPTED: 'Hệ thống quét nền bị gián đoạn.',
  COLLECTOR_CRASH: 'Hệ thống quét nền dừng đột ngột.',
  HEARTBEAT_INTERRUPTED: 'Tín hiệu hoạt động của hệ thống quét bị gián đoạn.',
  ACTION_REQUIRED: 'Hệ thống tạm dừng vì cần kiểm tra hoặc đăng nhập lại.',
  GROUP_PAUSED: 'Nhóm đang tạm dừng theo dõi.',
  GROUP_REMOVED: 'Nhóm đã được gỡ khỏi danh sách theo dõi.',
  MAIL_NEVER_SCANNED: 'Hộp thư Gmail chưa có lượt quét nào.',
  MAIL_NOT_SCANNED_TO_END: 'Gmail chưa được quét tới cuối kỳ; email sau mốc quét gần nhất chưa được nhập.',
  MAIL_READ_FAILED: 'Lượt quét Gmail gần nhất có thư chưa đọc được.',
  MAIL_DOWNLOAD_FAILED: 'Lượt quét Gmail gần nhất có tệp đính kèm chưa tải được.',
  MAIL_SCAN_FAILED: 'Lượt quét Gmail gần nhất chưa hoàn tất.',
  MAIL_SCAN_INTERRUPTED: 'Lượt quét Gmail gần nhất bị dừng giữa chừng.',
  MAIL_LOGIN_REQUIRED: 'Phiên Gmail DIMO đã hết hạn hoặc chưa đăng nhập.',
  MAIL_ACCOUNT_MISMATCH: 'Chrome Gmail DIMO đang đăng nhập sai tài khoản.',
  MAIL_ACCOUNT_REQUIRED: 'Chưa cấu hình hộp thư Gmail công việc.',
  WORK_BROWSER_BUSY: 'Chrome Gmail DIMO đang bận nên lượt quét chưa chạy được.',
  WORK_CHROME_UNAVAILABLE: 'Không khởi chạy được Chrome nền cho Gmail DIMO.',
};
const noticeText = code => systemNotices[String(code ?? '').toUpperCase()] ?? 'Có sự cố tạm thời khi thu thập dữ liệu. Nếu lặp lại nhiều lần, hãy báo người quản lý.';

const mailKinds = { promotion: 'Ưu đãi', starting_price: 'Giá tham khảo', rate_sheet: 'Bảng giá TA', policy: 'Chính sách' };
const validityNames = { active: 'Còn hiệu lực', expired: 'Hết hạn', upcoming: 'Chưa mở đặt', undated: 'Chưa nêu hạn', reference: 'Tham khảo' };

const dayTypeLabels = { weekday: 'Đầu tuần', weekend: 'Cuối tuần', holiday: 'Ngày lễ', all: 'Tất cả các ngày' };
const rateDayLabel = conditions => {
  const type = dayTypeLabels[conditions?.day_type] ?? null;
  const days = conditions?.days ? String(conditions.days).trim() : null;
  return type && days ? type + ' (' + days + ')' : (type ?? days ?? null);
};

function tableRows(report) {
  return report.promotions.flatMap(item => (item.rates.length ? item.rates : [{}]).map(rate => ({
    ...item, ...rate,
    discount_percent: item.conditions.discount_percent,
    minimum_guests: item.conditions.minimum_guests,
    offer_valid_from: item.conditions.offer_valid_from,
    offer_valid_through: item.conditions.offer_valid_through,
    day_type: rate.conditions?.day_type ?? null,
    days: rate.conditions?.days ?? null,
    day_label: rateDayLabel(rate.conditions),
    source: 'zalo', kind: 'promotion', detail: null,
  })));
}

const mailRows = report => (report.mail?.records ?? []).map(item => ({
  ...item, version: null, location: null, supplier: null, verification: null, change_type: 'email_import',
  recorded_at: item.received_at, status: item.validity, room: item.rooms ? item.rooms + ' hạng phòng' : null,
  original_price: null, title: item.title ?? item.category, source: 'email',
}));

export function renderReport(report, format) {
  if (format === 'json') return JSON.stringify(report, null, 2) + '\n';
  const rows = tableRows(report);
  if (format === 'csv') {
    rows.push(...mailRows(report));
    const cell = value => {
      let text = String(value ?? '');
      if (typeof value === 'string' && /^\s*[=+@-]/.test(text)) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    };
    return [columns.join(','), ...rows.map(row => columns.map(col => cell(row[col])).join(','))].join('\r\n') + '\r\n';
  }
  // A gap or error names its group; one without a group covers all groups, one whose group is gone says so.
  const placeText = item => item.group_id == null ? 'Mọi nhóm' : item.group_name ?? 'Nhóm đã gỡ khỏi danh sách';
  const md = value => String(value ?? '').replace(/[\\|`*_\[\]<>]/g, '\\$&').replace(/\r?\n/g, ' ');
  const metrics = [
    ['Nhóm theo dõi', 'groups'], ['Tin thu thập', 'collected'], ['Tin đã xử lý', 'processed'],
    ['Bài ưu đãi nguyên văn mới', 'offer_posts'],
    ['Khuyến mãi mới', 'new'], ['Khuyến mãi thay đổi', 'changed'], ['Đổi giá', 'price_changes'],
    ['Thông báo hủy hoặc hết hạn', 'cancelled_or_expired_notices'], ['Hạn đặt phòng', 'booking_deadlines'],
    ['Stop sell', 'stop_sell'], ['Mục cần xác minh', 'review_items'],
  ];
  const { from, through, timezone } = report.dates;
  const mail = report.mail;
  const mailMetrics = [
    ['Email đã nhập', 'imported'], ['Tệp đính kèm', 'files'], ['Ưu đãi từ email', 'promotions'],
    ['Giá tham khảo', 'starting_prices'], ['Bảng giá TA', 'rate_sheets'], ['Chính sách', 'policies'],
    ['Ưu đãi email đã hết hạn', 'expired_in_period'], ['Hạn đặt từ email', 'booking_deadlines'], ['Lỗi đọc/tải Gmail', 'scan_issues'],
  ];
  // People read money as "3.500.000 ₫"; other currencies keep their own unit after the number.
  const amount = (value, currency) => !currency || String(currency).toUpperCase() === 'VND' ? moneyText(value)
    : moneyText(value).replace(' ₫', ' ' + currency);
  // A stay with only one end reads "Từ 06/12/2026" or "Đến 20/12/2026"; the missing date is never filled in.
  const stay = (start, end) => start && end ? dateText(start) + ' – ' + dateText(end)
    : start ? 'Từ ' + dateText(start) : end ? 'Đến ' + dateText(end) : '';
  const mailPrice = item => item.discount_percent != null ? 'Giảm ' + item.discount_percent + '%'
    : item.price == null ? '' : (item.kind === 'starting_price' ? 'Từ ' : '') + amount(item.price, item.currency) +
      (item.max_price && item.max_price !== item.price ? ' – ' + amount(item.max_price, item.currency) : '');
  const mailLines = mail ? [
    '', '## Email nhà cung cấp', '',
    ...mailMetrics.map(([label, key]) => '- ' + label + ' · ' + mail.counts[key]),
    '- Đã quét tới · ' + (timeText(mail.scanned_through) || dateText(mail.scanned_through) || 'chưa có mốc'),
    '', '| Ngày nhận | Loại | Khách sạn | Nội dung | Giá | Đơn vị | Hạn đặt | Lưu trú | Hiệu lực |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...mail.records.map(item => '| ' + [
      dateText(item.received_at), mailKinds[item.kind], item.property, item.title ?? item.category ?? item.detail,
      mailPrice(item), item.unit, dateText(item.booking_end), stay(item.stay_start, item.stay_end),
      item.validity ? validityNames[item.validity] : '',
    ].map(md).join(' | ') + ' |'),
    ...(mail.records_truncated ? ['', 'Danh sách email đã đạt giới hạn hiển thị.'] : []),
  ] : [];
  const lines = [
    '# Báo cáo DIMO Travel', '', 'Từ ' + dateText(from) + ' đến ' + dateText(through) + (timezone === 'Asia/Ho_Chi_Minh' ? ' (giờ Việt Nam)' : ''), '',
    report.coverage === 'possible_gaps' ? '**Zalo: có thể thiếu dữ liệu trong kỳ.**'
      : 'Zalo: chưa ghi nhận gián đoạn trong kỳ.',
    ...(mail ? ['', mail.coverage === 'possible_gaps' ? '**Gmail: có thể thiếu dữ liệu trong kỳ.**'
      : mail.coverage === 'not_configured' ? 'Gmail: chưa cấu hình hộp thư.' : 'Gmail: chưa ghi nhận gián đoạn trong kỳ.'] : []),
    '', ...metrics.map(([label, key]) => '- ' + label + ' · ' + report.counts[key]), '',
    '## Khuyến mãi và thay đổi', '',
    '| Ghi nhận | Khách sạn | Chương trình | Hạng phòng | Giá | Đơn vị | Lưu trú | Trạng thái | Xác minh |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(item => '| ' + [
      timeText(item.recorded_at), item.property, item.title,
      [item.room, item.day_label].filter(Boolean).join(' · '),
      item.price == null ? (item.discount_percent == null ? '' : 'Giảm ' + item.discount_percent + '%')
        : amount(item.price, item.currency),
      item.unit, stay(item.stay_start, item.stay_end), promotionStatusText(item.status), verificationText(item.verification),
    ].map(md).join(' | ') + ' |'),
    ...(report.promotions_truncated ? ['', 'Danh sách phiên bản đã đạt giới hạn hiển thị.'] : []),
    ...mailLines,
    '', '## Hạn đặt phòng trong kỳ', '',
    ...report.booking_deadlines.map(item => '- ' + [dateText(item.booking_end),item.property,item.title].map(md).join(' · ')),
    ...(mail?.booking_deadlines ?? []).map(item => '- ' + [dateText(item.booking_end),item.property,item.title,'email'].map(md).join(' · ')),
    '', '## Khoảng gián đoạn và lỗi', '',
    ...report.groups_with_incomplete_window.map(group => '- Chưa bao phủ cả kỳ · ' + md(group.name)),
    ...report.gaps.map(gap => '- ' + [timeText(gap.started_at) + ' đến ' + (timeText(gap.ended_at) || 'nay'),
      placeText(gap), noticeText(gap.reason)].map(md).join(' · ')),
    ...report.errors.map(error => '- ' + [timeText(error.occurred_at),placeText(error),noticeText(error.code)].map(md).join(' · ')),
    ...(report.gap_limit_reached || report.error_limit_reached ? ['- Danh sách gián đoạn hoặc lỗi đã đạt giới hạn hiển thị.'] : []),
    ...(mail?.gaps ?? []).map(code => '- Gmail · ' + md(noticeText(code))),
  ];
  return lines.join('\n') + '\n';
}

export function writeReport(dirs, report, format) {
  privateDirectory(dirs.reports);
  const file = join(dirs.reports, report.dates.from + '_' + report.dates.through + '_' + randomUUID() + '.' + format);
  const temp = file + '.part';
  try {
    writeFileSync(temp, renderReport(report, format), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  return file;
}
