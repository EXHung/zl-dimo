import { setting } from './database.mjs';
import { OFFER_MIN_CONFIDENCE } from './offer-posts.mjs';
import { hasTable } from './properties.mjs';
import { dateWindow, localDate, parse, timeZone } from './runtime.mjs';
import { hasColumn, hasMailTables, mailProgramKey, mailScanSnapshot, mailValidity } from './supplier-mail.mjs';

// Daily "new offers" notice for the team chat. It covers offers DIMO first stored on the given Vietnam day,
// from Zalo (verbatim offer post stored) and supplier email (promotion record stored), and says whether each source was scanned.

const maxEntries = 40;
const day = value => value ? value.split('-').reverse().join('/') : null;
const clock = iso => new Intl.DateTimeFormat('vi-VN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  .format(new Date(iso));
const money = (price, currency) => new Intl.NumberFormat('vi-VN', { style: 'currency', currency }).format(price);
const latest = values => values.filter(Boolean).map(value => new Date(value)).filter(value => Number.isFinite(+value))
  .sort((a, b) => b - a)[0]?.toISOString() ?? null;

// The analysis may store a unit as a code; the notice is pasted into Zalo, so it reads in Vietnamese.
const unitLabels = { room_night: 'phòng/đêm', guest_night: 'khách/đêm', room_stay: 'phòng/kỳ', guest_stay: 'khách/kỳ' };

function priceText(prices, unit) {
  const valid = prices.filter(item => Number.isFinite(item.price) && item.currency);
  if (!valid.length) return null;
  const currency = valid[0].currency;
  if (!valid.every(item => item.currency === currency)) return valid.length + ' mức giá';
  const low = Math.min(...valid.map(item => item.price));
  const high = Math.max(...valid.map(item => item.price));
  return (low === high ? money(low, currency) : money(low, currency) + ' – ' + money(high, currency)) +
    (unit ? ' / ' + (unitLabels[unit] ?? unit) : '');
}

function rangeText(from, through) {
  if (from && through) return from === through ? day(from) : day(from) + ' – ' + day(through);
  return from ? 'từ ' + day(from) : through ? 'đến ' + day(through) : null;
}

function zaloScan(db, start, until) {
  const job = setting(db, 'manual_scan_job');
  const manual = job && job.kind !== 'catalog' && job.status === 'done' ? job.updatedAt : null;
  const analysed = db.prepare("SELECT MAX(finished_at) AS at FROM processing_runs WHERE status='complete'").get().at;
  const lastAt = latest([manual, analysed]);
  return { configured: true, lastAt, today: Boolean(lastAt) && lastAt >= start && lastAt < until };
}

function gmailScan(db, start, until) {
  const scan = mailScanSnapshot(db);
  if (!scan.account) return { configured: false, lastAt: null, today: false };
  const lastAt = latest([scan.job?.status === 'done' ? scan.job.finishedAt : null, scan.lastMarkAt]);
  return { configured: true, lastAt, today: Boolean(lastAt) && lastAt >= start && lastAt < until };
}

// Zalo offers are the verbatim posts first stored that day: hotel names from the analysis, the opening line as the partner
// wrote it, and the deadline. A post held as an agent rate or for low confidence, stopped or withdrawn is not news.
function zaloOffers(db, date, start, until) {
  if (!hasTable(db, 'offer_posts')) return [];
  const rows = db.prepare(`SELECT p.*,g.name AS group_name,g.supplier AS group_supplier FROM offer_posts p JOIN groups g ON g.id=p.group_id
    WHERE g.state='active' AND p.ai_label='offer_post' AND p.ai_confidence>=? AND p.state NOT IN ('stopped','retracting','retracted')
      AND (p.block_reason IS NULL OR p.block_reason='NOT_ENABLED') AND p.created_at>=? AND p.created_at<?
    ORDER BY p.created_at,p.id`).all(OFFER_MIN_CONFIDENCE, start, until);
  return rows.filter(row => !row.booking_to || row.booking_to >= date).map(row => {
    const hotels = [...new Set(parse(row.hotel_hints ?? '[]').map(hint => hint.name))];
    const opening = String(row.text_verbatim ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? null;
    return {
      source: 'zalo', at: row.created_at, property: hotels.join(', ') || 'Chưa rõ khách sạn',
      title: opening && opening.length > 120 ? opening.slice(0, 119).trimEnd() + '…' : opening, amount: null,
      booking: row.booking_to ? 'Đặt đến ' + day(row.booking_to) : null, stay: row.stay_to ? 'Ở đến ' + day(row.stay_to) : null,
      origin: row.group_supplier || row.group_name || 'Zalo',
    };
  });
}

function emailOffers(db, date, start, until) {
  if (!hasMailTables(db)) return [];
  // Before the created_at migration is applied the email received time is the best available stand-in.
  const storedAt = hasColumn(db, 'supplier_mail_records', 'created_at') ? 'COALESCE(r.created_at,m.received_at)' : 'm.received_at';
  const rows = db.prepare(`SELECT r.payload,m.id AS mailId,m.sender,${storedAt} AS at FROM supplier_mail_records r
    JOIN supplier_mail m ON m.id=r.mail_id WHERE r.kind='promotion' AND ${storedAt}>=? AND ${storedAt}<?
    ORDER BY at,r.id`).all(start, until);
  const programs = new Map();
  for (const row of rows) {
    const item = { ...parse(row.payload), mailId: row.mailId };
    if (['reference', 'expired'].includes(mailValidity(item, date))) continue;
    const key = mailProgramKey(item);
    if (!programs.has(key)) programs.set(key, { at: row.at, sender: row.sender, items: [] });
    programs.get(key).items.push(item);
  }
  return [...programs.values()].map(({ at, sender, items }) => {
    const first = items[0];
    const discounts = [...new Set(items.map(item => item.discount).filter(value => value != null))];
    const units = [...new Set(items.map(item => item.unit).filter(Boolean))];
    return {
      source: 'email', at, property: first.property, title: String(first.title ?? '').split(' · ')[0] || null,
      amount: discounts.length === 1 && items.every(item => item.discount != null) ? 'Giảm ' + discounts[0] + '%'
        : priceText(items.map(item => ({ price: item.price, currency: item.currency })), units.length === 1 ? units[0] : null)
          ?? (discounts.length ? 'Giảm ' + discounts.join('%, ') + '%' : 'Chưa nêu giá'),
      booking: first.bookingThrough ? 'Đặt đến ' + day(first.bookingThrough)
        : first.bookingFrom ? 'Mở đặt từ ' + day(first.bookingFrom) : null,
      stay: rangeText(first.stayFrom, first.stayThrough) ? 'Ở ' + rangeText(first.stayFrom, first.stayThrough) : null,
      origin: sender,
    };
  });
}

export function buildDailyNotice(db, { date = localDate() } = {}) {
  const [start, until] = dateWindow(date);
  const scans = { zalo: zaloScan(db, start, until), gmail: gmailScan(db, start, until) };
  const offers = [...zaloOffers(db, date, start, until), ...emailOffers(db, date, start, until)]
    .sort((a, b) => a.at.localeCompare(b.at));
  const scannedToday = scans.zalo.today || scans.gmail.today;
  const pending = Object.entries({ Zalo: scans.zalo, Gmail: scans.gmail })
    .filter(([, scan]) => scan.configured && !scan.today).map(([name]) => name);
  if (!scannedToday && !offers.length) {
    return { date, state: 'not_scanned', scans, pending, offers: [], text: null,
      reminder: 'Hôm nay chưa quét ' + pending.join(' và ') + '. Hãy quét trước rồi quay lại sao chép thông báo.' };
  }
  const scannedLine = [['Zalo', scans.zalo], ['Gmail', scans.gmail]].filter(([, scan]) => scan.today)
    .map(([name, scan]) => name + ' ' + clock(scan.lastAt)).join(' · ');
  // Read-only context for the dashboard. Only the heading and the offers go into the copied message.
  const info = {
    scanned: scannedLine ? 'Đã quét hôm nay: ' + scannedLine : null,
    pending: pending.length ? 'Chưa quét ' + pending.join(' và ') + ' hôm nay.' : null,
    total: null,
  };
  // Zalo keeps only plain text when pasting from outside, so emphasis comes from icons and capitals.
  if (!offers.length) {
    const heading = '🔔 DIMO TRAVEL · NGÀY ' + day(date);
    const empty = '📭 Hôm nay không có ưu đãi mới.';
    return { date, state: 'no_new', scans, pending, offers: [], reminder: null, heading, empty, more: 0, info,
      text: [heading, empty].join('\n') };
  }
  const counts = { zalo: offers.filter(item => item.source === 'zalo').length, email: offers.filter(item => item.source === 'email').length };
  const shown = offers.slice(0, maxEntries).map((item, index) => ({
    ...item, number: index + 1,
    dates: [item.booking, item.stay].filter(Boolean).join(' · ') || null,
    sourceLine: 'Nguồn: ' + (item.source === 'zalo' ? 'Zalo' : 'Email') + ' · ' + item.origin,
  }));
  const more = offers.length - shown.length;
  const heading = '🔔 DIMO TRAVEL · ƯU ĐÃI MỚI ' + day(date);
  info.total = 'Tổng cộng ' + offers.length + ' ưu đãi mới (Zalo ' + counts.zalo + ' · Email ' + counts.email + ').';
  const text = [heading, ...shown.flatMap(item => [
    '', '🏨 ' + item.number + '. ' + item.property + (item.title ? ' — ' + item.title : ''),
    ...(item.amount ? ['💰 ' + item.amount] : []),
    ...(item.dates ? ['📅 ' + item.dates] : []),
  ]), ...(more ? ['', '… và ' + more + ' ưu đãi khác.'] : [])].join('\n');
  return { date, state: 'new', scans, pending, offers: shown, counts, reminder: null, heading, more, info, text };
}
