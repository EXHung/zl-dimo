// Price-validity labels computed by DIMO for each hotel (GET /hotels, additive fields).
// zl-dimo never derives a label itself: it only reads price_status / price_label / price_detail from DIMO so the tool
// and DIMO always say the same thing about the same hotel.
import { DimoApiError } from './dimo-client.mjs';
import { hasTable } from './properties.mjs';

export const PRICE_STATUSES = Object.freeze(['CURRENT', 'EXPIRING', 'OPEN', 'OPEN_STALE', 'FUTURE_ONLY', 'EXPIRED', 'UNKNOWN', 'NO_DATA']);
// The two lists DIMO asks the operator to work through: hotels without next-year prices, and hotels running out.
export const NEEDS_NEW_PRICE_STATUSES = Object.freeze(['EXPIRING', 'EXPIRED', 'OPEN_STALE']);
const URGENCY = ['EXPIRED', 'EXPIRING', 'OPEN_STALE', 'NO_DATA', 'UNKNOWN', 'FUTURE_ONLY', 'OPEN', 'CURRENT'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_PAGES = 200;
const LIST_TIMEOUT_MS = 90_000;

const text = (value, max = 500) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const date = value => typeof value === 'string' && DATE_RE.test(value) ? value : null;
const flag = value => typeof value === 'boolean' ? value : null;

// Validates a price_status filter before it reaches DIMO; DIMO answers 422 INVALID_PRICE_STATUS for the same input.
export function priceStatusFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  const list = (Array.isArray(value) ? value : String(value).split(',')).map(item => String(item).trim().toUpperCase()).filter(Boolean);
  const bad = list.filter(item => !PRICE_STATUSES.includes(item));
  if (bad.length || !list.length) {
    throw new DimoApiError('INVALID_PRICE_STATUS', {
      status: 422,
      dimoMessage: 'Trạng thái giá không hợp lệ: ' + (bad.join(', ') || '(trống)') + '. Chỉ dùng ' + PRICE_STATUSES.join(', ') + '.',
    });
  }
  return [...new Set(list)].join(',');
}

// The label fields exactly as DIMO sent them. Returns null when the DIMO server predates the labels.
export function hotelPriceLabel(item) {
  if (!item || typeof item !== 'object' || typeof item.price_status !== 'string') return null;
  return {
    price_status: item.price_status,
    known_status: PRICE_STATUSES.includes(item.price_status),
    price_label: text(item.price_label, 120),
    price_detail: text(item.price_detail, 500),
    price_valid_until: date(item.price_valid_until),
    price_open_from: date(item.price_open_from),
    price_last_end: date(item.price_last_end),
    price_next_from: date(item.price_next_from),
    next_year_ready: flag(item.next_year_ready),
    pending_new_price: flag(item.pending_new_price),
  };
}

// Walks every page of GET /hotels for one filter. Stops on the last page DIMO reports, on an empty page, or at MAX_PAGES.
export async function fetchAllHotels(client, { search = '', province = '', price_status = null, next_year_ready = null, per_page = 100 } = {}, {
  signal = undefined,
  maxPages = MAX_PAGES,
} = {}) {
  const status = priceStatusFilter(price_status);
  const items = [];
  let total = null;
  let page = 1;
  for (; page <= maxPages; page++) {
    // DIMO computes the labels per page (about 7 s for 100 hotels on D5): allow longer than the default 20 s.
    const reply = await client.searchHotels({ search, province, page, per_page, price_status: status, next_year_ready }, { signal, timeout: LIST_TIMEOUT_MS });
    const batch = Array.isArray(reply?.items) ? reply.items : [];
    items.push(...batch);
    if (Number.isInteger(reply?.total)) total = reply.total;
    const size = Number.isInteger(reply?.per_page) && reply.per_page > 0 ? reply.per_page : per_page;
    if (!batch.length || batch.length < size || (total !== null && items.length >= total)) break;
  }
  return { items, total: total ?? items.length, pages: Math.min(page, maxPages), truncated: page > maxPages };
}

export function countByPriceStatus(items) {
  const counts = Object.fromEntries(PRICE_STATUSES.map(status => [status, 0]));
  let missing = 0;
  for (const item of items) {
    const status = item?.price_status;
    if (typeof status !== 'string') missing++;
    else counts[status] = (counts[status] ?? 0) + 1;
  }
  if (missing) counts.MISSING = missing;
  return counts;
}

// Local hints for each DIMO hotel: the linked property and where its rate sheets came from (Zalo groups, email senders).
function localHints(db, hotelIds) {
  const hints = new Map();
  if (!db || !hotelIds.length || !hasTable(db, 'dimo_item_results') || !hasTable(db, 'properties')) return hints;
  const rows = db.prepare(`SELECT r.dimo_id, p.id AS property_id, p.name AS property_name
    FROM dimo_item_results r JOIN properties p ON r.ref = 'prop:' || p.property_key
    WHERE r.kind='hotel' AND r.dimo_id IS NOT NULL`).all();
  const wanted = new Set(hotelIds.map(String));
  const hasSheets = hasTable(db, 'rate_sheets') && hasTable(db, 'rate_sheet_sources');
  const sourcesFor = hasSheets ? db.prepare(`SELECT DISTINCT g.name AS group_name, m.sender
    FROM rate_sheets s JOIN rate_sheet_sources src ON src.sheet_id=s.id
    LEFT JOIN groups g ON g.id=src.group_id
    LEFT JOIN supplier_mail_files f ON f.id=src.mail_file_id LEFT JOIN supplier_mail m ON m.id=f.mail_id
    WHERE s.property_id=?`) : null;
  for (const row of rows) {
    const id = String(row.dimo_id);
    if (!wanted.has(id) || hints.has(id)) continue;
    const sources = sourcesFor ? sourcesFor.all(row.property_id) : [];
    hints.set(id, {
      property_id: row.property_id,
      property_name: row.property_name,
      zalo_groups: [...new Set(sources.map(item => item.group_name).filter(Boolean))].slice(0, 10),
      mail_senders: [...new Set(sources.map(item => item.sender).filter(Boolean))].slice(0, 10),
    });
  }
  return hints;
}

export const PRICE_LABELS_UNSUPPORTED_MESSAGE = 'DIMO chưa ghi nhãn hạn giá: máy chủ DIMO chưa có bản mới.';
const unsupported = now => ({
  supported: false, code: 'PRICE_LABELS_UNSUPPORTED', message: PRICE_LABELS_UNSUPPORTED_MESSAGE,
  items: [], counts: {}, awaiting_approval: 0, unlabeled: 0, truncated: false, fetched_at: now().toISOString(),
});

// Version check: an older DIMO sends hotels without price_status and ignores the new filters, so its full hotel list
// must never be read as a filtered result. One GET /hotels?per_page=1 tells the two apart.
export async function priceLabelsSupported(client, { signal = undefined } = {}) {
  const reply = await client.searchHotels({ page: 1, per_page: 1 }, { signal });
  const first = Array.isArray(reply?.items) ? reply.items[0] : null;
  if (!first) return null;
  return Object.hasOwn(first, 'price_status');
}

// Hotels the operator should find next-year prices for: next_year_ready=false plus EXPIRING/EXPIRED/OPEN_STALE.
// Hotels with pending_new_price=true are left out: DIMO already has the new prices and only waits for approval.
export async function listHotelsNeedingNewPrices(client, { db = null, province = '', signal = undefined, now = () => new Date() } = {}) {
  if (await priceLabelsSupported(client, { signal }) === false) return unsupported(now);
  // One walk after the other: two parallel walks over every page doubled DIMO's load and timed out on D5.
  const notReady = await fetchAllHotels(client, { province, next_year_ready: false }, { signal });
  const running = await fetchAllHotels(client, { province, price_status: NEEDS_NEW_PRICE_STATUSES }, { signal });
  // A filtered answer that still carries hotels without labels came from a DIMO that ignored the filter.
  if ([...notReady.items, ...running.items].some(item => !Object.hasOwn(item ?? {}, 'price_status'))) return unsupported(now);
  const byId = new Map();
  let awaitingApproval = 0;
  let unlabeled = 0;
  for (const item of [...notReady.items, ...running.items]) {
    const id = item?.hotel_id ?? item?.id;
    if (id === undefined || id === null || byId.has(String(id))) continue;
    const label = hotelPriceLabel(item);
    if (!label) { unlabeled++; byId.set(String(id), null); continue; }
    if (label.pending_new_price === true) { awaitingApproval++; byId.set(String(id), null); continue; }
    byId.set(String(id), {
      hotel_id: String(id),
      name: text(item.name, 200) ?? '',
      province_city: text(item.province_city, 120),
      ...label,
    });
  }
  const items = [...byId.values()].filter(Boolean);
  const hints = localHints(db, items.map(item => item.hotel_id));
  for (const item of items) item.local = hints.get(item.hotel_id) ?? null;
  items.sort((a, b) => {
    const ua = URGENCY.indexOf(a.price_status), ub = URGENCY.indexOf(b.price_status);
    return (ua < 0 ? 99 : ua) - (ub < 0 ? 99 : ub) || a.name.localeCompare(b.name, 'vi');
  });
  return {
    supported: true,
    items,
    counts: countByPriceStatus(items),
    awaiting_approval: awaitingApproval,
    unlabeled,
    truncated: notReady.truncated || running.truncated,
    fetched_at: now().toISOString(),
  };
}
