import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { setSetting, setting, transaction } from './database.mjs';
import { createDimoClient, DEFAULT_DIMO_BASE_URL, DimoApiError, MAX_CONTRACT_BYTES, normalizeDimoBaseUrl } from './dimo-client.mjs';
import { parseDimoApiKey } from './dimo-secret.mjs';
import { backfillProperties, hasColumn, hasTable, propertyRef } from './properties.mjs';
import { contractRef, validateContractFile } from './property-contracts.mjs';
import { fetchAllHotels, listHotelsNeedingNewPrices } from './dimo-price-labels.mjs';
import { mapsForSync, placeUrlIssue } from './property-maps.mjs';
import { rateSheetExternalId, rateSheetRef } from './rate-sheets.mjs';
import { hasNoRoomLines, rateLineKind } from '../frontend/rate-line-kind.mjs';
import { dateText, moneyText } from '../frontend/friendly-text.mjs';
import { json, now, parse } from './runtime.mjs';
import { ALBUM_URL_MAX, albumUrlIssue, parseAlbumUrl } from '../frontend/album-url.mjs';

const MAX_HOTELS_PER_BATCH = 300;
const MAX_PROMOTIONS_PER_BATCH = 1000;
const MAX_CONTRACTS_PER_BATCH = 300;
const MAX_RATE_SHEETS_PER_BATCH = 300;
const SAFE_BATCH_BYTES = 3_800_000;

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

const hotelInSchema = z.strictObject({
  ref: z.string().min(1).max(200),
  dimo_hotel_id: z.string().max(50).optional(),
  name: z.string().min(1).max(200),
  province_city: z.string().max(200).optional(),
  address: z.string().max(500).optional(),
  phone: z.string().max(100).optional(),
  email: z.string().max(200).optional(),
  website_url: z.string().max(500).optional(),
  star_rating: z.number().int().min(1).max(5).optional(),
  // A link that opens one Google Maps place, sent only once it was checked against the official site or by a person.
  google_maps_url: z.string().max(1000).refine(value => !placeUrlIssue(value), 'Google Maps place link required').optional(),
  google_maps_source: z.strictObject({
    method: z.enum(['web_verified', 'operator']),
    official_url: z.string().max(1000).optional(),
    checked_at: z.string().max(40).optional(),
  }).optional(),
  // The Google Drive folder of the hotel's photos (contract v3); left out when the profile has none.
  gdrive_album_url: z.string().max(ALBUM_URL_MAX).refine(value => !albumUrlIssue(value), 'Google Drive folder link required').optional(),
  evidence: z.array(z.record(z.string(), z.any())).max(20).optional(),
});

const lineInSchema = z.strictObject({
  room: z.string().max(250).nullable().optional(),
  price: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  original_price: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  currency: z.string().max(3).nullable().optional(),
  unit: z.string().max(100).nullable().optional(),
  stay_from: z.iso.date().nullable().optional(),
  stay_to: z.iso.date().nullable().optional(),
  day_type: z.string().max(20).nullable().optional(),
  conditions: z.record(z.string(), z.any()).optional(),
});

const sourceInSchema = z.strictObject({
  excerpt: z.string().min(1).max(380),
  channel: z.string().max(20).optional(),
  group: z.string().max(200).optional(),
  message_key: z.string().max(200).optional(),
  at: z.string().max(40).optional(),
  file_sha256: z.string().max(64).optional(),
});

const promotionInSchema = z.strictObject({
  ref: z.string().min(1).max(200),
  external_id: z.string().min(1).max(100),
  version: z.number().int().min(1),
  hotel_ref: z.string().min(1).max(200),
  title: z.string().max(200).optional(),
  promo_type: z.string().max(30).optional(),
  supplier: z.string().max(200).optional(),
  booking_from: z.iso.date().optional(),
  booking_to: z.iso.date().optional(),
  stay_from: z.iso.date().optional(),
  stay_to: z.iso.date().optional(),
  discount_percent: z.number().positive().max(100).optional(),
  min_nights: z.number().int().min(1).max(365).optional(),
  status: z.enum(['active', 'sold_out', 'stop_sell', 'cancelled', 'expired', 'unknown']).optional(),
  verification: z.string().max(20).optional(),
  lines: z.array(lineInSchema).max(30).optional(),
  conditions: z.record(z.string(), z.any()).optional(),
  sources: z.array(sourceInSchema).max(12),
});

const contractInSchema = z.strictObject({
  ref: z.string().min(1).max(200),
  hotel_ref: z.string().min(1).max(200),
  filename: z.string().min(1).max(260),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  size_bytes: z.number().int().min(1).max(MAX_CONTRACT_BYTES),
  media_type: z.string().max(100).optional(),
  contract_number: z.string().max(100).optional(),
  valid_from: z.iso.date().optional(),
  valid_to: z.iso.date().optional(),
  supplier: z.string().max(200).optional(),
  source: z.record(z.string(), z.any()).optional(),
});

const rateConditionsSchema = z.strictObject(Object.fromEntries(['inclusions', 'taxes_fees', 'children', 'extra_bed', 'surcharge',
  'cancellation', 'payment', 'other'].map(key => [key, z.string().min(1).max(2000).optional()])));
// A TA, contract or net rate table, kept apart from promotions. Every row carries the verbatim excerpt of the file.
const rateLineSchema = z.strictObject({
  room: z.string().min(1).max(250),
  guests: z.number().int().min(1).max(100).optional(),
  occupancy: z.string().max(50).optional(),
  meal_plan: z.string().max(50).optional(),
  price: z.number().int().positive().max(1_000_000_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  unit: z.string().min(1).max(100),
  booking_from: z.iso.date().optional(),
  booking_to: z.iso.date().optional(),
  stay_from: z.iso.date(),
  stay_to: z.iso.date(),
  season: z.string().max(100).optional(),
  day_type: z.enum(['weekday', 'weekend', 'holiday', 'all']).optional(),
  days: z.string().max(100).optional(),
  conditions: rateConditionsSchema.optional(),
  source: z.strictObject({ excerpt: z.string().min(1).max(500), page: z.number().int().min(1).optional() }),
});
const rateSheetSchema = z.strictObject({
  ref: z.string().min(1).max(200),
  external_id: z.string().min(1).max(100),
  version: z.number().int().min(1),
  hotel_ref: z.string().min(1).max(200),
  rate_type: z.enum(['TA', 'CONTRACT', 'NET', 'PUBLIC', 'OTHER']),
  title: z.string().max(300).optional(),
  supplier: z.string().max(200).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/u).optional(),
  booking_from: z.iso.date().optional(),
  booking_to: z.iso.date().optional(),
  stay_from: z.iso.date().optional(),
  stay_to: z.iso.date().optional(),
  verification: z.enum(['unverified', 'verified']),
  conditions: rateConditionsSchema.optional(),
  evidence: z.array(z.string().min(1).max(1000)).max(20).optional(),
  lines: z.array(rateLineSchema).min(1).max(200),
  file: z.strictObject({
    ref: z.string().min(1).max(200),
    filename: z.string().min(1).max(260),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    size_bytes: z.number().int().min(1).max(MAX_CONTRACT_BYTES),
    media_type: z.string().max(100).optional(),
  }),
  sources: z.array(z.strictObject({
    channel: z.enum(['zalo', 'email']),
    group: z.string().max(200).optional(),
    message_key: z.string().max(200).optional(),
    subject: z.string().max(300).optional(),
    at: z.string().max(40).optional(),
    file_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  })).min(1).max(20),
});

export const pushPayloadSchema = z.strictObject({
  client_run_id: z.string().min(1).max(64),
  namespace: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/u),
  dry_run: z.boolean(),
  hotels: z.array(hotelInSchema).max(MAX_HOTELS_PER_BATCH),
  promotions: z.array(promotionInSchema).max(MAX_PROMOTIONS_PER_BATCH),
  contracts: z.array(contractInSchema).max(MAX_CONTRACTS_PER_BATCH),
  rate_sheets: z.array(rateSheetSchema).max(MAX_RATE_SHEETS_PER_BATCH).optional(),
});

function normalizePhoneDigits(phone) {
  const digits = String(phone ?? '').replace(/\D+/gu, '');
  if (!digits) return '';
  if (digits.startsWith('84') && digits.length >= 10) return '0' + digits.slice(2);
  return digits;
}

// Redact phone-like sequences in source excerpts unless they match the hotel's own phone number.
export function maskForeignPhones(text, hotelPhone = null) {
  if (!text) return '';
  const allowed = normalizePhoneDigits(hotelPhone);
  const pattern = /(?<![\dA-Za-z])(?:\+84|84|0)(?:[\s.-]?\d){8,10}(?!\d)|(?<![\dA-Za-z])(?:1800|1900)[\s.-]?\d{4,6}(?!\d)/gu;
  return String(text).replace(pattern, match => {
    const digits = normalizePhoneDigits(match);
    if (digits.length < 8 || digits.length > 12) return match;
    if (allowed && digits === allowed) return match;
    return '[SĐT đã ẩn]';
  });
}

export function dimoNamespace(db) {
  const saved = setting(db, 'dimo_namespace', null);
  if (typeof saved === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/u.test(saved)) return saved;
  const created = randomUUID();
  setSetting(db, 'dimo_namespace', created);
  return created;
}

export function extractExternalId(ref) {
  const match = /^(zl:\d+|zr:[0-9a-f]{24})(?::v\d+)?$/u.exec(String(ref ?? ''));
  return match ? match[1] : null;
}

export function extractPromotionId(refOrExternalId) {
  const match = /^zl:(\d+)(?::v\d+)?$/u.exec(String(refOrExternalId ?? ''));
  return match ? Number(match[1]) : null;
}

export function dimoClient(db, secretStore, { clientFactory = createDimoClient, baseUrlOverride = null, apiKeyOverride = null } = {}) {
  const meta = setting(db, 'dimo_connection', null);
  const baseUrl = normalizeDimoBaseUrl(baseUrlOverride ?? meta?.base_url ?? DEFAULT_DIMO_BASE_URL);
  return (async () => {
    const apiKey = apiKeyOverride ?? await secretStore.read();
    if (!apiKey) throw new Error('DIMO_NOT_CONNECTED');
    return clientFactory({ baseUrl, apiKey });
  })();
}

export async function getDimoConnection(db, secretStore) {
  const meta = setting(db, 'dimo_connection', null);
  const hasKey = Boolean(await secretStore.has().catch(() => false));
  const pendingCount = hasTable(db, 'dimo_pending_cache')
    ? db.prepare('SELECT COUNT(*) AS n FROM dimo_pending_cache').get().n
    : 0;
  const lastRunRow = hasTable(db, 'dimo_runs')
    ? db.prepare('SELECT * FROM dimo_runs ORDER BY started_at DESC LIMIT 1').get()
    : null;
  const lastRun = lastRunRow ? {
    run_id: lastRunRow.run_id,
    client_run_id: lastRunRow.client_run_id,
    dry_run: Boolean(lastRunRow.dry_run),
    started_at: lastRunRow.started_at,
    finished_at: lastRunRow.finished_at,
    status: lastRunRow.status,
    counts: parse(lastRunRow.counts ?? '{}'),
    items: parse(lastRunRow.items ?? '[]'),
    error: lastRunRow.error ?? null,
  } : null;
  const expiresAt = meta?.expires_at ?? null;
  let daysLeft = meta?.days_left ?? null;
  if (expiresAt && Number.isFinite(Date.parse(expiresAt))) {
    daysLeft = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000));
  }
  const connected = Boolean(meta && hasKey);
  return {
    connected,
    hasKey,
    baseUrl: meta?.base_url ?? DEFAULT_DIMO_BASE_URL,
    keyId: meta?.key_id ?? null,
    name: meta?.name ?? null,
    owner: meta?.owner ?? null,
    scopes: meta?.scopes ?? [],
    scopeLabels: meta?.scope_labels ?? {},
    expiresAt,
    daysLeft,
    expiringSoon: connected && daysLeft !== null && daysLeft <= 7,
    checkedAt: meta?.checked_at ?? null,
    namespace: setting(db, 'dimo_namespace', null),
    pendingCount,
    lastRun,
  };
}

export async function connectDimo(db, secretStore, { baseUrl = DEFAULT_DIMO_BASE_URL, apiKey = null, clientFactory = createDimoClient } = {}) {
  const normalizedUrl = normalizeDimoBaseUrl(baseUrl);
  let effectiveKey = apiKey ? String(apiKey).trim() : null;
  if (effectiveKey) {
    if (!parseDimoApiKey(effectiveKey)) throw new Error('DIMO_KEY_FORMAT_INVALID');
  } else {
    effectiveKey = await secretStore.read();
    if (!effectiveKey) throw new Error('DIMO_KEY_REQUIRED');
  }
  const client = clientFactory({ baseUrl: normalizedUrl, apiKey: effectiveKey });
  const me = await client.getMe();
  if (apiKey) await secretStore.save(effectiveKey);
  const metadata = {
    base_url: client.baseUrl,
    key_id: me.key_id ?? parseDimoApiKey(effectiveKey)?.keyId ?? null,
    name: me.name ?? null,
    owner: me.owner ?? null,
    scopes: Array.isArray(me.scopes) ? me.scopes : [],
    scope_labels: me.scope_labels && typeof me.scope_labels === 'object' ? me.scope_labels : {},
    expires_at: me.expires_at ?? null,
    days_left: Number.isFinite(me.days_left) ? me.days_left : null,
    checked_at: now(),
  };
  setSetting(db, 'dimo_connection', metadata);
  dimoNamespace(db);
  return getDimoConnection(db, secretStore);
}

export async function disconnectDimo(db, secretStore) {
  await secretStore.remove();
  setSetting(db, 'dimo_connection', null);
  return getDimoConnection(db, secretStore);
}

function cleanObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  }
  return out;
}

function deriveStayBounds(promo, rates) {
  const starts = [promo.stay_start, ...rates.map(r => r.stay_start)].filter(Boolean).sort();
  const ends = [promo.stay_end, ...rates.map(r => r.stay_end)].filter(Boolean).sort();
  return {
    stay_from: starts[0] ?? undefined,
    stay_to: ends.at(-1) ?? undefined,
  };
}

// "Giường phụ: 450.000 ₫/giường/đêm (gồm ăn sáng) · 01/01/2027 – 31/12/2027" for one surcharge row of a rate sheet.
function surchargeSentence(line, sheet) {
  const amount = String(line.currency ?? 'VND').toUpperCase() === 'VND' ? moneyText(line.price) : line.price + ' ' + line.currency;
  const unit = String(line.unit ?? '').replace(/^\s*(?:vn[dđ]|đ|₫)\s*\/\s*/iu, '').trim();
  const dates = (line.stay_start && line.stay_start !== sheet.stay_start) || (line.stay_end && line.stay_end !== sheet.stay_end)
    ? ' · ' + [dateText(line.stay_start), dateText(line.stay_end)].filter(Boolean).join(' – ') : '';
  return line.room.trim() + ': ' + amount + (unit ? '/' + unit : '') + (line.meal_plan ? ' (' + line.meal_plan + ')' : '') +
    (line.days ? ' · ' + line.days : '') + dates;
}

// Adds surcharge sentences to a room row's conditions, each field kept within DIMO's 2000 characters.
function withSurcharges(conditions, surchargeText) {
  const out = { ...conditions };
  for (const [field, sentences] of Object.entries(surchargeText)) {
    const text = [out[field], ...sentences].filter(Boolean).join('; ');
    out[field] = text.length > 2000 ? text.slice(0, 1999) + '…' : text;
  }
  return out;
}

export function collectPushData(db, dirs) {
  if (!hasTable(db, 'properties')) throw new Error('PROPERTIES_NOT_AVAILABLE');
  backfillProperties(db);

  const hotelDimoIds = hasTable(db, 'dimo_item_results')
    ? new Map(db.prepare("SELECT ref,dimo_id FROM dimo_item_results WHERE kind='hotel' AND dimo_id IS NOT NULL").all().map(r => [r.ref, r.dimo_id]))
    : new Map();

  const propertyRows = db.prepare('SELECT * FROM properties ORDER BY id').all();
  const propById = new Map();
  const hotels = [];
  for (const row of propertyRows) {
    const ref = propertyRef(row.property_key);
    let evidence = [];
    try {
      const parsed = parse(row.evidence ?? '[]');
      if (Array.isArray(parsed)) {
        evidence = parsed.slice(0, 20).map(item => ({
          ...item,
          ...(item?.excerpt ? { excerpt: maskForeignPhones(item.excerpt, row.phone) } : {}),
        }));
      }
    } catch {}
    const hotel = cleanObject({
      ref,
      dimo_hotel_id: hotelDimoIds.get(ref) ?? undefined,
      name: row.name.slice(0, 200),
      province_city: row.province_city?.slice(0, 200),
      address: row.address?.slice(0, 500),
      phone: row.phone?.slice(0, 100),
      email: row.email?.slice(0, 200),
      website_url: row.website_url?.slice(0, 500),
      star_rating: row.star_rating ?? undefined,
      ...(mapsForSync(row) ?? {}),
      ...(row.gdrive_album_url && parseAlbumUrl(row.gdrive_album_url).url ? { gdrive_album_url: parseAlbumUrl(row.gdrive_album_url).url } : {}),
      ...(evidence.length ? { evidence } : {}),
    });
    propById.set(row.id, { row, ref, hotel });
    hotels.push(hotel);
  }

  // Eligible promotions: kind promotion/price_update, active groups, NOT archived, NOT needs_review, NOT awaiting_image.
  // Expired promotions ARE sent so DIMO decides SKIPPED_EXPIRED_INCOMING or REPLACED_EXPIRED.
  const hasPromoType = hasColumn(db, 'promotions', 'promo_type');
  const promoRows = db.prepare(`SELECT p.*, g.supplier AS group_supplier, g.name AS group_name
    FROM promotions p JOIN groups g ON g.id=p.group_id
    WHERE g.state='active'
      AND p.kind IN ('promotion','price_update')
      AND p.verification != 'needs_review'
      AND NOT EXISTS (SELECT 1 FROM promotion_archives a WHERE a.promotion_id=p.id)
      AND NOT EXISTS (
        SELECT 1 FROM promotion_sources ps JOIN messages m ON m.id=ps.message_id
        WHERE ps.promotion_id=p.id AND m.processing_status='awaiting_image'
      )
    ORDER BY p.id`).all();

  const rateStmt = db.prepare(`SELECT room,price,original_price,currency,unit,stay_start,stay_end,conditions
    FROM promotion_rates WHERE promotion_id=? ORDER BY id LIMIT 30`);
  const sourceStmt = db.prepare(`SELECT ps.excerpt, m.source_key, m.sent_at, m.collected_at, g.name AS group_name, a.sha256 AS file_sha256
    FROM promotion_sources ps
    JOIN messages m ON m.id=ps.message_id
    JOIN groups g ON g.id=m.group_id
    LEFT JOIN attachments a ON a.id=ps.attachment_id
    WHERE ps.promotion_id=?
    ORDER BY ps.id LIMIT 12`);

  const promotions = [];
  const localWarnings = [];
  for (const row of promoRows) {
    const propInfo = row.property_id ? propById.get(row.property_id) : null;
    if (!propInfo) {
      localWarnings.push({ kind: 'promotion', ref: 'zl:' + row.id + ':v' + row.version, code: 'PROPERTY_MISSING',
        message: 'Ưu đãi #' + row.id + ' chưa gắn hồ sơ khách sạn cục bộ nên chưa gửi được.' });
      continue;
    }
    const rates = rateStmt.all(row.id).map(rate => ({ ...rate, conditions: parse(rate.conditions ?? '{}') }));
    const conditions = parse(row.conditions ?? '{}');
    const sources = sourceStmt.all(row.id).map(src => {
      const masked = maskForeignPhones(src.excerpt, propInfo.row.phone).trim().slice(0, 380);
      return cleanObject({
        excerpt: masked || src.excerpt.slice(0, 380),
        channel: 'zalo',
        group: src.group_name?.slice(0, 200),
        message_key: src.source_key?.slice(0, 200),
        at: (src.sent_at ?? src.collected_at)?.slice(0, 40),
        file_sha256: src.file_sha256?.slice(0, 64),
      });
    });
    const stay = deriveStayBounds(row, rates);
    const lines = rates.map(rate => {
      const lineCond = cleanObject({ ...rate.conditions });
      const dayType = lineCond.day_type ?? undefined;
      return {
        room: rate.room?.slice(0, 250) ?? null,
        price: rate.price ?? null,
        original_price: rate.original_price ?? null,
        currency: rate.currency ?? null,
        unit: rate.unit?.slice(0, 100) ?? null,
        stay_from: rate.stay_start ?? null,
        stay_to: rate.stay_end ?? null,
        day_type: dayType ?? null,
        conditions: lineCond,
      };
    });
    const promoConditions = {};
    for (const key of ['cancellation', 'children', 'extra_bed', 'inclusions', 'taxes_fees',
      'weekend_surcharge', 'holiday_surcharge', 'excluded_days', 'other', 'minimum_guests',
      'offer_valid_from', 'offer_valid_through']) {
      if (conditions[key] !== undefined && conditions[key] !== null) promoConditions[key] = conditions[key];
    }
    const promo = cleanObject({
      ref: 'zl:' + row.id + ':v' + row.version,
      external_id: 'zl:' + row.id,
      version: row.version,
      hotel_ref: propInfo.ref,
      title: row.title?.slice(0, 200),
      promo_type: hasPromoType ? (row.promo_type ?? undefined) : undefined,
      supplier: (row.group_supplier ?? row.supplier)?.slice(0, 200),
      booking_from: row.booking_start ?? undefined,
      booking_to: row.booking_end ?? undefined,
      stay_from: stay.stay_from,
      stay_to: stay.stay_to,
      discount_percent: conditions.discount_percent ?? undefined,
      min_nights: conditions.min_nights ?? undefined,
      status: row.status ?? 'active',
      verification: row.verification === 'verified' ? 'verified' : 'unverified',
      ...(lines.length ? { lines } : {}),
      ...(Object.keys(promoConditions).length ? { conditions: promoConditions } : {}),
      sources,
    });
    promotions.push(promo);
  }

  // Confirmed contracts (L4b). Early-validate before sending.
  const contracts = [];
  const contractFiles = new Map();
  if (hasTable(db, 'property_contracts')) {
    const rows = db.prepare("SELECT * FROM property_contracts WHERE status='confirmed' ORDER BY id").all();
    for (const row of rows) {
      const propInfo = propById.get(row.property_id);
      if (!propInfo) continue;
      const ref = contractRef(row.sha256);
      const check = validateContractFile(dirs, row);
      if (!check.ok) {
        localWarnings.push({
          kind: 'contract',
          ref,
          filename: row.filename,
          code: check.code,
          message: row.filename + ': ' + check.message,
        });
        continue;
      }
      const item = cleanObject({
        ref,
        hotel_ref: propInfo.ref,
        filename: row.filename.slice(0, 260),
        sha256: row.sha256,
        size_bytes: row.size_bytes,
        media_type: check.media_type ?? row.media_type ?? undefined,
        contract_number: row.contract_number?.slice(0, 100),
        valid_from: row.valid_from ?? undefined,
        valid_to: row.valid_to ?? undefined,
        supplier: row.supplier?.slice(0, 200),
        source: { source_kind: row.source_kind, confirmed_at: row.confirmed_at },
      });
      contracts.push(item);
      contractFiles.set(ref, row);
    }
  }

  // Rate sheets that passed every check against their file, or that a person confirmed. Sheets in review stay local.
  const rateSheets = [];
  const rateSheetFiles = new Map();
  if (hasTable(db, 'rate_sheets')) {
    const rows = db.prepare('SELECT * FROM rate_sheets ORDER BY id').all();
    const lineStmt = db.prepare('SELECT * FROM rate_sheet_lines WHERE sheet_id=? ORDER BY position');
    const sourceStmt = db.prepare(`SELECT s.source_kind,g.name AS group_name,msg.source_key,msg.sent_at,msg.collected_at,
      m.subject,m.received_at,m.message_key FROM rate_sheet_sources s LEFT JOIN groups g ON g.id=s.group_id
      LEFT JOIN messages msg ON msg.id=s.message_id LEFT JOIN supplier_mail_files f ON f.id=s.mail_file_id
      LEFT JOIN supplier_mail m ON m.id=f.mail_id WHERE s.sheet_id=? ORDER BY s.saved_at LIMIT 20`);
    for (const row of rows) {
      const ref = rateSheetRef(row);
      const rawLines = lineStmt.all(row.id);
      if (hasNoRoomLines(row, rawLines)) {
        localWarnings.push({ kind: 'rate_sheet', ref, code: 'RATE_SHEET_PACKAGE_NOT_ROOM',
          message: 'Tệp ' + row.property + ' (' + row.file_name + ') chỉ có gói combo / phụ thu, không có giá hạng phòng nên không gửi vào bảng giá phòng DIMO.' });
        continue;
      }
      if (row.verification === 'needs_review') {
        localWarnings.push({ kind: 'rate_sheet', ref, code: 'RATE_SHEET_NEEDS_REVIEW',
          message: 'Bảng giá ' + row.property + ' (' + row.file_name + ') còn cần duyệt nên chưa gửi.' });
        continue;
      }
      const propInfo = row.property_id ? propById.get(row.property_id) : null;
      if (!propInfo) continue;
      const check = validateContractFile(dirs, { filename: row.file_name, sha256: row.file_sha256, size_bytes: row.file_bytes });
      if (!check.ok) {
        localWarnings.push({ kind: 'rate_sheet', ref, filename: row.file_name, code: check.code, message: row.file_name + ': ' + check.message });
        continue;
      }
      const phone = propInfo.row.phone;
      // Combos are not room prices and DIMO has no place for them: left out, with a warning naming them.
      // Surcharges and add-ons are contract data: written as text into the conditions of the room rows.
      const kinds = new Map(rawLines.map(line => [line, rateLineKind(line)]));
      const comboLines = rawLines.filter(line => kinds.get(line).kind === 'combo');
      if (comboLines.length) {
        localWarnings.push({ kind: 'rate_sheet', ref, code: 'RATE_SHEET_PACKAGE_LINES_SKIPPED',
          message: 'Bảng giá ' + row.property + ' (' + row.file_name + '): ' + comboLines.length +
            ' dòng là gói combo nên không gửi vào bảng giá phòng DIMO (' +
            comboLines.slice(0, 3).map(line => line.room).join(', ') + (comboLines.length > 3 ? ', …' : '') + ').' });
      }
      const surchargeText = {};
      for (const line of rawLines.filter(item => kinds.get(item).kind === 'surcharge')) {
        const field = kinds.get(line).field;
        (surchargeText[field] ??= []).push(surchargeSentence(line, row));
      }
      const lines = rawLines.filter(line => kinds.get(line).kind === 'room').map(line => {
        const conditions = withSurcharges(parse(line.conditions ?? '{}'), surchargeText);
        return cleanObject({
          room: line.room.slice(0, 250), guests: line.guests ?? undefined, occupancy: line.occupancy ?? undefined,
          meal_plan: line.meal_plan ?? undefined, price: line.price, currency: line.currency, unit: line.unit,
          booking_from: line.booking_start ?? undefined, booking_to: line.booking_end ?? undefined,
          stay_from: line.stay_start, stay_to: line.stay_end, season: line.season ?? undefined,
          day_type: line.day_type ?? undefined, days: line.days ?? undefined,
          ...(Object.keys(conditions).length ? { conditions } : {}),
          source: cleanObject({ excerpt: maskForeignPhones(line.excerpt, phone).slice(0, 500), page: line.page ?? undefined }),
        });
      });
      const conditions = parse(row.conditions ?? '{}');
      const evidence = parse(row.evidence ?? '[]').map(item => maskForeignPhones(item, phone).slice(0, 500));
      const sheet = cleanObject({
        ref, external_id: rateSheetExternalId(row), version: row.version, hotel_ref: propInfo.ref, rate_type: row.rate_type,
        title: row.title ?? undefined, supplier: row.supplier?.slice(0, 200), currency: row.currency ?? undefined,
        booking_from: row.booking_start ?? undefined, booking_to: row.booking_end ?? undefined,
        stay_from: row.stay_start ?? undefined, stay_to: row.stay_end ?? undefined, verification: row.verification,
        ...(Object.keys(conditions).length ? { conditions } : {}), ...(evidence.length ? { evidence } : {}),
        lines,
        file: cleanObject({ ref: contractRef(row.file_sha256), filename: row.file_name.slice(0, 260), sha256: row.file_sha256,
          size_bytes: row.file_bytes, media_type: check.media_type ?? row.file_mime ?? undefined }),
        sources: sourceStmt.all(row.id).map(src => cleanObject(src.source_kind === 'mail_file'
          ? { channel: 'email', subject: src.subject?.slice(0, 300), message_key: src.message_key?.slice(0, 200),
            at: src.received_at?.slice(0, 40), file_sha256: row.file_sha256 }
          : { channel: 'zalo', group: src.group_name?.slice(0, 200), message_key: src.source_key?.slice(0, 200),
            at: (src.sent_at ?? src.collected_at)?.slice(0, 40), file_sha256: row.file_sha256 })),
      });
      // API v2 needs both stay dates on every line; an open-ended table ("Từ 01/01/2027") goes to DIMO through CSV v3.
      if (lines.some(line => line.stay_from && !line.stay_to)) {
        localWarnings.push({ kind: 'rate_sheet', ref, code: 'RATE_SHEET_OPEN_PERIOD',
          message: 'Bảng giá ' + row.property + ' (' + row.file_name + ') có giá mở chưa ghi ngày kết thúc: giữ ở kho cục bộ, gửi DIMO qua CSV v3.' });
        continue;
      }
      const valid = rateSheetSchema.safeParse(sheet);
      if (!valid.success) {
        const issue = valid.error.issues[0];
        localWarnings.push({ kind: 'rate_sheet', ref, code: 'RATE_SHEET_INVALID',
          message: 'Bảng giá ' + row.property + ' (' + row.file_name + ') chưa gửi được: trường ' + issue.path.join('.') + ' — ' + issue.message });
        continue;
      }
      rateSheets.push(sheet);
      rateSheetFiles.set(ref, { filename: row.file_name, sha256: row.file_sha256, size_bytes: row.file_bytes });
    }
  }

  return { hotels, promotions, contracts, contractFiles, rateSheets, rateSheetFiles, localWarnings };
}

// Split hotels, promotions and contracts into valid DIMO chunks while keeping each chunk self-contained
// (every hotel_ref referenced by promotions/contracts in a chunk is present in that chunk's hotels list).
export function buildPushChunks({ client_run_id, namespace, dry_run, hotels, promotions, contracts, rate_sheets = [] }) {
  const hotelMap = new Map(hotels.map(hotel => [hotel.ref, hotel]));
  const chunks = [];

  const createEmpty = () => ({
    client_run_id,
    namespace,
    dry_run: Boolean(dry_run),
    hotels: [],
    promotions: [],
    contracts: [],
    rate_sheets: [],
    _hotelRefs: new Set(),
  });
  let current = createEmpty();

  const fits = (candidate, addHotel, addPromo, addContract, addSheet = null) => {
    const needHotel = addHotel && !candidate._hotelRefs.has(addHotel.ref) ? 1 : 0;
    if (candidate.hotels.length + needHotel > MAX_HOTELS_PER_BATCH) return false;
    if (candidate.promotions.length + (addPromo ? 1 : 0) > MAX_PROMOTIONS_PER_BATCH) return false;
    if (candidate.contracts.length + (addContract ? 1 : 0) > MAX_CONTRACTS_PER_BATCH) return false;
    if (candidate.rate_sheets.length + (addSheet ? 1 : 0) > MAX_RATE_SHEETS_PER_BATCH) return false;
    const probe = {
      client_run_id: candidate.client_run_id,
      namespace: candidate.namespace,
      dry_run: candidate.dry_run,
      hotels: needHotel ? [...candidate.hotels, addHotel] : candidate.hotels,
      promotions: addPromo ? [...candidate.promotions, addPromo] : candidate.promotions,
      contracts: addContract ? [...candidate.contracts, addContract] : candidate.contracts,
      rate_sheets: addSheet ? [...candidate.rate_sheets, addSheet] : candidate.rate_sheets,
    };
    return Buffer.byteLength(JSON.stringify(probe), 'utf8') <= SAFE_BATCH_BYTES;
  };

  const flush = () => {
    if (!current.hotels.length && !current.promotions.length && !current.contracts.length && !current.rate_sheets.length) return;
    const { _hotelRefs, rate_sheets: sheets, ...rest } = current;
    // rate_sheets is left out when empty, so a DIMO without rate sheets still accepts the payload.
    const payload = sheets.length ? { ...rest, rate_sheets: sheets } : rest;
    chunks.push(pushPayloadSchema.parse(payload));
    current = createEmpty();
  };

  const includeHotel = hotel => {
    if (!hotel || current._hotelRefs.has(hotel.ref)) return;
    current.hotels.push(hotel);
    current._hotelRefs.add(hotel.ref);
  };

  const sentHotels = new Set();

  for (const promo of promotions) {
    const hotel = hotelMap.get(promo.hotel_ref);
    if (!fits(current, hotel, promo, null)) flush();
    includeHotel(hotel);
    if (hotel) sentHotels.add(hotel.ref);
    current.promotions.push(promo);
  }

  for (const contract of contracts) {
    const hotel = hotelMap.get(contract.hotel_ref);
    if (!fits(current, hotel, null, contract)) flush();
    includeHotel(hotel);
    if (hotel) sentHotels.add(hotel.ref);
    current.contracts.push(contract);
  }

  for (const sheet of rate_sheets) {
    const hotel = hotelMap.get(sheet.hotel_ref);
    if (!fits(current, hotel, null, null, sheet)) flush();
    includeHotel(hotel);
    if (hotel) sentHotels.add(hotel.ref);
    current.rate_sheets.push(sheet);
  }

  for (const hotel of hotels) {
    if (sentHotels.has(hotel.ref)) continue;
    if (!fits(current, hotel, null, null)) flush();
    includeHotel(hotel);
    sentHotels.add(hotel.ref);
  }

  flush();
  if (!chunks.length) {
    chunks.push(pushPayloadSchema.parse({
      client_run_id, namespace, dry_run: Boolean(dry_run), hotels: [], promotions: [], contracts: [],
    }));
  }
  return chunks;
}

export function saveItemResults(db, items) {
  if (!hasTable(db, 'dimo_item_results') || !Array.isArray(items) || !items.length) return;
  const time = now();
  const mapsColumns = hasColumn(db, 'dimo_item_results', 'maps_result');
  const saveMaps = mapsColumns ? db.prepare(`UPDATE dimo_item_results SET maps_result=?,maps_pending_id=?,
    warnings=COALESCE(?,warnings),updated_at=? WHERE ref=? AND kind='hotel'`) : null;
  const saveAlbum = hasColumn(db, 'dimo_item_results', 'album_result')
    ? db.prepare("UPDATE dimo_item_results SET album_result=?,album_pending_id=?,updated_at=? WHERE ref=? AND kind='hotel'") : null;
  const upsert = db.prepare(`INSERT INTO dimo_item_results
    (ref,kind,external_id,result,dimo_id,pending_id,upload_id,promo_type,type_note,scan_status,error_code,message,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(ref) DO UPDATE SET
      kind=excluded.kind,
      external_id=COALESCE(excluded.external_id, dimo_item_results.external_id),
      result=excluded.result,
      dimo_id=COALESCE(excluded.dimo_id, dimo_item_results.dimo_id),
      pending_id=excluded.pending_id,
      upload_id=COALESCE(excluded.upload_id, dimo_item_results.upload_id),
      promo_type=COALESCE(excluded.promo_type, dimo_item_results.promo_type),
      type_note=excluded.type_note,
      scan_status=COALESCE(excluded.scan_status, dimo_item_results.scan_status),
      error_code=excluded.error_code,
      message=excluded.message,
      updated_at=excluded.updated_at`);
  transaction(db, () => {
    for (const item of items) {
      if (!item?.ref || !item?.kind || !item?.result) continue;
      if (item.kind === 'hotel_maps') {
        // OVERWRITTEN or SKIPPED for the Google Maps link of a hotel already pushed.
        saveMaps?.run(item.result, item.result === 'PENDING' ? item.pending_id ?? null : null, null, time, item.ref);
        continue;
      }
      if (item.kind === 'hotel_album') {
        // OVERWRITTEN or SKIPPED for the Drive album of a hotel already pushed.
        saveAlbum?.run(item.result, item.result === 'PENDING' ? item.pending_id ?? null : null, time, item.ref);
        continue;
      }
      if (!['hotel', 'promotion', 'contract', 'rate_sheet'].includes(item.kind)) continue;
      const extId = item.kind === 'promotion' || item.kind === 'rate_sheet' ? extractExternalId(item.ref) : null;
      upsert.run(
        item.ref, item.kind, extId, item.result,
        item.dimo_id ?? null, item.pending_id ?? null, item.upload_id ?? null,
        item.promo_type ?? null, item.type_note ?? null, item.scan_status ?? null,
        item.error_code ?? null, item.message ?? null, time,
      );
      if (saveMaps && item.kind === 'hotel' && (item.maps_result || item.warnings?.length)) {
        saveMaps.run(item.maps_result ?? null, item.maps_pending_id ?? null,
          Array.isArray(item.warnings) && item.warnings.length ? json(item.warnings) : null, time, item.ref);
      }
      if (saveAlbum && item.kind === 'hotel' && item.album_result) {
        saveAlbum.run(item.album_result, item.album_pending_id ?? null, time, item.ref);
      }
    }
  });
}

export function ownPending(db, items) {
  if (!Array.isArray(items)) return items;
  const namespace = setting(db, 'dimo_namespace', null);
  return items.filter(item => !item?.namespace || !namespace || item.namespace === namespace);
}

export function replacePendingCache(db, pendingItems) {
  if (!hasTable(db, 'dimo_pending_cache') || !Array.isArray(pendingItems)) return;
  pendingItems = ownPending(db, pendingItems);
  const time = now();
  transaction(db, () => {
    db.prepare('DELETE FROM dimo_pending_cache').run();
    const insert = db.prepare(`INSERT INTO dimo_pending_cache
      (pending_id,kind,ref,hotel_ref,reason,payload,updated_at) VALUES (?,?,?,?,?,?,?)`);
    for (const item of pendingItems) {
      if (!item?.pending_id) continue;
      insert.run(item.pending_id, item.kind ?? 'hotel', item.ref ?? '', item.hotel_ref ?? null,
        item.reason ?? '', json(item), item.updated_at ?? time);
    }
  });
}

function updateCachedPendingItem(db, pending) {
  if (!hasTable(db, 'dimo_pending_cache') || !pending?.pending_id) return;
  db.prepare(`INSERT INTO dimo_pending_cache(pending_id,kind,ref,hotel_ref,reason,payload,updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(pending_id) DO UPDATE SET kind=excluded.kind,ref=excluded.ref,hotel_ref=excluded.hotel_ref,
      reason=excluded.reason,payload=excluded.payload,updated_at=excluded.updated_at`)
    .run(pending.pending_id, pending.kind ?? 'hotel', pending.ref ?? '', pending.hotel_ref ?? null,
      pending.reason ?? '', json(pending), pending.updated_at ?? now());
}

function removeCachedPendingItem(db, pendingId) {
  if (!hasTable(db, 'dimo_pending_cache')) return;
  db.prepare('DELETE FROM dimo_pending_cache WHERE pending_id=?').run(pendingId);
}

export function readCachedPending(db) {
  if (!hasTable(db, 'dimo_pending_cache')) return [];
  return db.prepare('SELECT payload FROM dimo_pending_cache ORDER BY updated_at ASC, pending_id ASC').all()
    .map(row => parse(row.payload));
}

function recordRun(db, { run_id, client_run_id, dry_run, started_at, finished_at, status, counts, items, error }) {
  if (!hasTable(db, 'dimo_runs')) return;
  db.prepare(`INSERT INTO dimo_runs(run_id,client_run_id,dry_run,started_at,finished_at,status,counts,items,error)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET finished_at=excluded.finished_at,status=excluded.status,
      counts=excluded.counts,items=excluded.items,error=excluded.error`)
    .run(run_id, client_run_id, Number(Boolean(dry_run)), started_at, finished_at ?? null,
      status, json(counts ?? {}), json(items ?? []), error ?? null);
}

export async function pushToDimo(db, dirs, secretStore, {
  dryRun = false,
  clientFactory = createDimoClient,
  onProgress = null,
  signal = undefined,
} = {}) {
  const client = await dimoClient(db, secretStore, { clientFactory });
  const namespace = dimoNamespace(db);
  const clientRunId = randomUUID();
  const startedAt = now();
  const collected = collectPushData(db, dirs);
  const chunks = buildPushChunks({
    client_run_id: clientRunId,
    namespace,
    dry_run: dryRun,
    hotels: collected.hotels,
    promotions: collected.promotions,
    contracts: collected.contracts,
    rate_sheets: collected.rateSheets,
  });

  const allItems = [];
  let latestCounts = {};
  let serverRunId = null;
  let latestPending = null;
  let finishedAt = null;

  for (let index = 0; index < chunks.length; index++) {
    onProgress?.({ stage: 'push', done: index, total: chunks.length });
    const response = await client.pushSync(chunks[index], { signal });
    if (response.run_id) {
      serverRunId = response.run_id;
      if (!dryRun) setSetting(db, 'dimo_active_run_id', serverRunId);
    }
    latestCounts = response.counts ?? latestCounts;
    if (Array.isArray(response.items)) allItems.push(...response.items);
    if (Array.isArray(response.pending)) latestPending = ownPending(db, response.pending);
    finishedAt = response.finished_at ?? now();
    if (!dryRun && serverRunId) {
      recordRun(db, {
        run_id: serverRunId, client_run_id: clientRunId, dry_run: false,
        started_at: startedAt, finished_at: null, status: 'running',
        counts: latestCounts, items: allItems, error: null,
      });
    }
  }

  const uploads = [];
  if (!dryRun) {
    saveItemResults(db, allItems);
    if (latestPending) replacePendingCache(db, latestPending);

    // Upload contract files requested with UPLOAD_NEEDED, one file at a time with progress.
    // Rate sheet files use the same upload endpoint; DIMO keeps them with the hotel next to the sheet.
    const needed = allItems.filter(item => (item.kind === 'contract' || item.kind === 'rate_sheet') &&
      item.result === 'UPLOAD_NEEDED' && item.upload_id);
    for (let index = 0; index < needed.length; index++) {
      const item = needed[index];
      const contractRow = item.kind === 'rate_sheet' ? collected.rateSheetFiles.get(item.ref) : collected.contractFiles.get(item.ref);
      const filename = contractRow?.filename ?? item.ref;
      onProgress?.({ stage: 'upload', done: index, total: needed.length, filename });
      if (!contractRow) {
        uploads.push({ ref: item.ref, upload_id: item.upload_id, ok: false, error: 'CONTRACT_FILE_MISSING',
          message: 'Không tìm thấy bản ghi tệp hợp đồng cục bộ.' });
        continue;
      }
      const check = validateContractFile(dirs, contractRow);
      if (!check.ok) {
        uploads.push({ ref: item.ref, upload_id: item.upload_id, ok: false, error: check.code, message: check.message });
        saveItemResults(db, [{
          ref: item.ref, kind: item.kind, result: 'INVALID', upload_id: item.upload_id,
          error_code: check.code, message: check.message,
        }]);
        continue;
      }
      try {
        const reply = await client.uploadContract(item.upload_id, check.bytes, { signal });
        const resultItem = reply?.result ?? uploadedDefault(item.ref, item.kind);
        saveItemResults(db, [resultItem]);
        uploads.push({ ref: item.ref, upload_id: item.upload_id, ok: true, result: resultItem });
        const idx = allItems.findIndex(entry => entry.kind === item.kind && entry.ref === item.ref);
        if (idx >= 0) allItems[idx] = resultItem;
        const countPrefix = item.kind === 'rate_sheet' ? 'rate_sheets_' : 'contracts_';
        if (latestCounts[countPrefix + 'upload_needed'] > 0) latestCounts[countPrefix + 'upload_needed']--;
        const nextCountKey = countPrefix + String(resultItem.result ?? 'linked').toLowerCase();
        latestCounts[nextCountKey] = (latestCounts[nextCountKey] ?? 0) + 1;
      } catch (error) {
        const code = error instanceof DimoApiError ? error.code : 'UPLOAD_FAILED';
        const message = error instanceof DimoApiError && error.dimoMessage ? error.dimoMessage : 'Không gửi được tệp hợp đồng lên DIMO.';
        uploads.push({ ref: item.ref, upload_id: item.upload_id, ok: false, error: code, message });
        // Keep upload_id when retryable (CHECKSUM_MISMATCH or network error) so user can retry same upload_id.
        const keepUpload = code === 'CHECKSUM_MISMATCH' || code === 'DIMO_NETWORK_ERROR' || code === 'DIMO_TIMEOUT';
        saveItemResults(db, [{
          ref: item.ref, kind: item.kind, result: keepUpload ? 'UPLOAD_NEEDED' : 'INVALID',
          upload_id: keepUpload ? item.upload_id : null, error_code: code, message,
        }]);
      }
    }
    if (needed.length) onProgress?.({ stage: 'upload', done: needed.length, total: needed.length });

    // Refresh pending list if any upload created a pending confirmation.
    if (uploads.some(u => u.result?.result === 'PENDING')) {
      try {
        const freshPending = await client.getPending({ signal });
        if (Array.isArray(freshPending?.items)) {
          latestPending = ownPending(db, freshPending.items);
          replacePendingCache(db, latestPending);
        }
      } catch {}
    }

    // Pull review statuses for pushed promotions.
    try { await refreshDimoPromotions(db, secretStore, { clientFactory, signal }); } catch {}

    finishedAt = now();
    const runKey = serverRunId ?? ('local_' + clientRunId);
    recordRun(db, {
      run_id: runKey, client_run_id: clientRunId, dry_run: false,
      started_at: startedAt, finished_at: finishedAt, status: 'done',
      counts: latestCounts, items: allItems, error: null,
    });
    setSetting(db, 'dimo_active_run_id', null);
  }

  return {
    run_id: serverRunId,
    client_run_id: clientRunId,
    dry_run: Boolean(dryRun),
    finished_at: finishedAt ?? now(),
    counts: latestCounts,
    items: allItems,
    pending: latestPending ?? readCachedPending(db),
    uploads,
    localWarnings: collected.localWarnings,
    batches: chunks.length,
  };
}

const uploadedDefault = (ref, kind) => kind === 'rate_sheet'
  ? { ref, kind, result: 'CREATED', message: 'Đã gửi tệp gốc của bảng giá lên DIMO.' }
  : { ref, kind, result: 'LINKED', message: 'Đã gửi tệp hợp đồng lên DIMO.' };

function uploadRow(db, ref, kind) {
  if (kind === 'rate_sheet') {
    const match = /^zr:([0-9a-f]{24}):v(\d+)$/u.exec(ref);
    if (!match || !hasTable(db, 'rate_sheets')) return null;
    const sheet = db.prepare("SELECT * FROM rate_sheets WHERE substr(sheet_key,1,24)=? AND version=? AND verification!='needs_review'")
      .get(match[1], Number(match[2]));
    return sheet ? { filename: sheet.file_name, sha256: sheet.file_sha256, size_bytes: sheet.file_bytes } : null;
  }
  if (!hasTable(db, 'property_contracts')) return null;
  return db.prepare("SELECT * FROM property_contracts WHERE status='confirmed'").all().find(item => contractRef(item.sha256) === ref) ?? null;
}

export async function retryContractUpload(db, dirs, secretStore, ref, { clientFactory = createDimoClient, signal = undefined } = {}) {
  if (!hasTable(db, 'dimo_item_results')) throw new Error('CONTRACTS_NOT_AVAILABLE');
  const saved = db.prepare("SELECT * FROM dimo_item_results WHERE ref=? AND kind IN ('contract','rate_sheet')").get(ref);
  if (!saved?.upload_id) throw new Error('UPLOAD_NOT_FOUND');
  const row = uploadRow(db, ref, saved.kind);
  if (!row) throw new Error('CONTRACT_FILE_MISSING');
  const check = validateContractFile(dirs, row);
  if (!check.ok) throw new DimoApiError(check.code, { status: 422, dimoMessage: check.message });
  const client = await dimoClient(db, secretStore, { clientFactory });
  const reply = await client.uploadContract(saved.upload_id, check.bytes, { signal });
  const resultItem = reply?.result ?? uploadedDefault(ref, saved.kind);
  saveItemResults(db, [resultItem]);
  if (resultItem.result === 'PENDING') {
    try {
      const fresh = await client.getPending({ signal });
      if (Array.isArray(fresh?.items)) replacePendingCache(db, fresh.items);
    } catch {}
  }
  return resultItem;
}

export async function resumeDimoRun(db, secretStore, runId = null, { clientFactory = createDimoClient, signal = undefined } = {}) {
  const targetRunId = runId ?? setting(db, 'dimo_active_run_id', null);
  if (!targetRunId) return null;
  const client = await dimoClient(db, secretStore, { clientFactory });
  const result = await client.getRun(targetRunId, { signal });
  saveItemResults(db, result.items ?? []);
  recordRun(db, {
    run_id: result.run_id ?? targetRunId,
    client_run_id: result.run_id ?? targetRunId,
    dry_run: false,
    started_at: now(),
    finished_at: now(),
    status: 'done',
    counts: result.counts ?? {},
    items: result.items ?? [],
    error: null,
  });
  if (setting(db, 'dimo_active_run_id', null) === targetRunId) setSetting(db, 'dimo_active_run_id', null);
  return result;
}

export async function fetchDimoPending(db, secretStore, { clientFactory = createDimoClient, signal = undefined } = {}) {
  try {
    const client = await dimoClient(db, secretStore, { clientFactory });
    const data = await client.getPending({ signal });
    const items = ownPending(db, Array.isArray(data?.items) ? data.items : []);
    replacePendingCache(db, items);
    return { items, offline: false };
  } catch (error) {
    if (error.message === 'DIMO_NOT_CONNECTED') return { items: readCachedPending(db), offline: false, connected: false };
    return {
      items: readCachedPending(db),
      offline: true,
      error: error instanceof DimoApiError ? error.code : error.message,
      message: error instanceof DimoApiError ? error.dimoMessage : null,
    };
  }
}

export async function searchDimoHotels(db, secretStore, { search = '', province = '', page = 1, per_page = 20 } = {}, {
  clientFactory = createDimoClient,
  signal = undefined,
} = {}) {
  const client = await dimoClient(db, secretStore, { clientFactory });
  return client.searchHotels({ search, province, page, per_page }, { signal });
}

// Hotels whose prices DIMO labels as missing next year or running out, minus those with new prices awaiting approval.
export async function listDimoHotelsNeedingPrices(db, secretStore, { province = '' } = {}, {
  clientFactory = createDimoClient,
  signal = undefined,
} = {}) {
  const client = await dimoClient(db, secretStore, { clientFactory });
  return listHotelsNeedingNewPrices(client, { db, province, signal });
}

// A new link may only point at a hotel DIMO lists in GET /hotels right now. DIMO hides duplicates there, but an old
// suggestion or a typed id can still name one. `hotels` is [{ id, name }]; nothing is sent when one is not listed.
async function requireListedHotels(client, hotels, { signal = undefined } = {}) {
  const wanted = new Map(hotels.filter(hotel => hotel.id).map(hotel => [String(hotel.id), hotel.name ?? null]));
  if (!wanted.size) return;
  const listed = new Set((await fetchAllHotels(client, {}, { signal })).items.map(item => String(item?.hotel_id ?? item?.id)));
  const missing = [...wanted].filter(([id]) => !listed.has(id));
  if (!missing.length) return;
  const names = missing.map(([, name]) => name).filter(Boolean).slice(0, 3).map(name => '"' + name + '"').join(', ');
  throw new DimoApiError('DIMO_HOTEL_NOT_LISTED', {
    status: 409,
    dimoMessage: 'Khách sạn ' + (names ? names + ' ' : 'đã chọn ') + 'không có trong danh sách khách sạn của DIMO (có thể đã ẩn vì trùng). ' +
      'Chưa gửi gì lên DIMO. Hãy tìm và chọn khách sạn khác.',
  });
}

// The DIMO hotels these decisions would link to: the one picked by hand, or the one DIMO suggested.
async function hotelsToLink(db, client, decisions, { signal = undefined } = {}) {
  const linking = decisions.filter(item => ['SELECT_HOTEL', 'LINK', 'LINK_ALSO', 'OVERWRITE'].includes(item.action));
  if (!linking.length) return [];
  let pending = readCachedPending(db);
  if (linking.some(item => !pending.some(entry => entry.pending_id === item.pending_id))) {
    pending = (await client.getPending({ signal }))?.items ?? [];
  }
  return linking.flatMap(item => {
    const entry = pending.find(row => row.pending_id === item.pending_id);
    if (item.dimo_hotel_id) {
      const known = [entry?.dimo, ...(entry?.candidates ?? [])].find(hotel => String(hotel?.hotel_id) === String(item.dimo_hotel_id));
      return [{ id: item.dimo_hotel_id, name: known?.name }];
    }
    return entry?.kind === 'hotel' && entry.dimo?.hotel_id ? [{ id: entry.dimo.hotel_id, name: entry.dimo.name }] : [];
  });
}

// CSV v3: ids typed by hand for hotels that are not linked yet. Without typed ids DIMO is not called.
export async function checkTypedDimoHotels(db, secretStore, targetOverrides, { clientFactory = createDimoClient, signal = undefined } = {}) {
  const hotels = Object.values(targetOverrides ?? {}).filter(item => item?.targetHotelId).map(item => ({ id: item.targetHotelId, name: item.expectedName }));
  if (hotels.length) await requireListedHotels(await dimoClient(db, secretStore, { clientFactory }), hotels, { signal });
}

export async function decideDimoPending(db, dirs, secretStore, pendingId, payload, {
  clientFactory = createDimoClient,
  signal = undefined,
} = {}) {
  const client = await dimoClient(db, secretStore, { clientFactory });
  await requireListedHotels(client, await hotelsToLink(db, client, [{ ...payload, pending_id: pendingId }], { signal }), { signal });
  try {
    const response = await client.decidePending(pendingId, payload, { signal });
    const results = Array.isArray(response?.results) ? response.results : [];
    saveItemResults(db, results);
    removeCachedPendingItem(db, pendingId);

    // If resolving a hotel triggered a waiting contract upload, upload it automatically using its upload_id.
    for (let index = 0; index < results.length; index++) {
      const item = results[index];
      if ((item.kind === 'contract' || item.kind === 'rate_sheet') && item.result === 'UPLOAD_NEEDED' && item.upload_id) {
        try {
          const uploaded = await retryContractUpload(db, dirs, secretStore, item.ref, { clientFactory, signal });
          results[index] = uploaded;
        } catch {}
      }
    }

    // Refresh pending list from DIMO so chained items (e.g. a waiting contract entering PENDING) stay accurate.
    let pending = null;
    try {
      const fresh = await client.getPending({ signal });
      if (Array.isArray(fresh?.items)) {
        pending = ownPending(db, fresh.items);
        replacePendingCache(db, pending);
      }
    } catch {}
    try { await refreshDimoPromotions(db, secretStore, { clientFactory, signal }); } catch {}

    return { ok: true, stale: false, results, pending: pending ?? readCachedPending(db) };
  } catch (error) {
    if (error instanceof DimoApiError && error.code === 'STALE') {
      const latest = error.detail?.pending ?? null;
      if (latest) updateCachedPendingItem(db, latest);
      return {
        ok: false,
        stale: true,
        error: 'STALE',
        message: error.dimoMessage ?? 'Dữ liệu trên DIMO vừa thay đổi. Xem lại bản so sánh mới rồi xác nhận lại.',
        pending: latest,
      };
    }
    throw error;
  }
}

export async function decideDimoPendingBatch(db, dirs, secretStore, decisions, {
  clientFactory = createDimoClient,
  signal = undefined,
} = {}) {
  if (!Array.isArray(decisions) || !decisions.length || decisions.length > 100) throw new Error('INVALID_ARGUMENTS');
  const client = await dimoClient(db, secretStore, { clientFactory });
  await requireListedHotels(client, await hotelsToLink(db, client, decisions, { signal }), { signal });
  const response = await client.decidePendingBatch(decisions, { signal });
  const items = Array.isArray(response?.items) ? response.items : [];
  for (const entry of items) {
    if (Array.isArray(entry.results)) {
      saveItemResults(db, entry.results);
      removeCachedPendingItem(db, entry.pending_id);
      for (let i = 0; i < entry.results.length; i++) {
        const item = entry.results[i];
        if ((item.kind === 'contract' || item.kind === 'rate_sheet') && item.result === 'UPLOAD_NEEDED' && item.upload_id) {
          try {
            entry.results[i] = await retryContractUpload(db, dirs, secretStore, item.ref, { clientFactory, signal });
          } catch {}
        }
      }
    } else if (entry.error?.error === 'STALE' && entry.error?.pending) {
      updateCachedPendingItem(db, entry.error.pending);
    }
  }
  let pending = null;
  try {
    const fresh = await client.getPending({ signal });
    if (Array.isArray(fresh?.items)) {
      pending = ownPending(db, fresh.items);
      replacePendingCache(db, pending);
    }
  } catch {}
  try { await refreshDimoPromotions(db, secretStore, { clientFactory, signal }); } catch {}
  return { items, pending: pending ?? readCachedPending(db) };
}

export async function refreshDimoPromotions(db, secretStore, { clientFactory = createDimoClient, signal = undefined } = {}) {
  if (!hasTable(db, 'dimo_item_results')) return { updated: 0 };
  const client = await dimoClient(db, secretStore, { clientFactory });
  const namespace = dimoNamespace(db);
  const updatedSince = setting(db, 'dimo_promotions_cursor', null);
  const data = await client.listPromotions({ updated_since: updatedSince, namespace }, { signal });
  const items = Array.isArray(data?.items) ? data.items : [];
  const time = now();
  if (items.length) {
    transaction(db, () => {
      const updateExisting = db.prepare(`UPDATE dimo_item_results SET
        dimo_id=COALESCE(?, dimo_id),
        promo_type=COALESCE(?, promo_type),
        review_status=?, review_label=?, dimo_state=?, state_label=?, superseded_by=?, updated_at=?
        WHERE external_id=?`);
      const insertFallback = db.prepare(`INSERT OR IGNORE INTO dimo_item_results
        (ref,kind,external_id,result,dimo_id,promo_type,review_status,review_label,dimo_state,state_label,superseded_by,updated_at)
        VALUES (?,'promotion',?,'CREATED',?,?,?,?,?,?,?,?)`);
      for (const item of items) {
        if (!item?.external_id) continue;
        const changes = updateExisting.run(
          item.dimo_id ?? null, item.promo_type ?? null,
          item.review_status ?? null, item.review_label ?? null,
          item.state ?? null, item.state_label ?? null, item.superseded_by ?? null,
          time, item.external_id,
        ).changes;
        if (!changes) {
          const ref = item.external_version ? item.external_id + ':v' + item.external_version : item.external_id;
          insertFallback.run(
            ref, item.external_id, item.dimo_id ?? null, item.promo_type ?? null,
            item.review_status ?? null, item.review_label ?? null,
            item.state ?? null, item.state_label ?? null, item.superseded_by ?? null, time,
          );
        }
      }
    });
  }
  if (data?.server_time) setSetting(db, 'dimo_promotions_cursor', data.server_time);
  return { updated: items.length, server_time: data?.server_time ?? null };
}

export function promotionDimoStatuses(db) {
  const map = new Map();
  if (!hasTable(db, 'dimo_item_results')) return map;
  const rows = db.prepare("SELECT * FROM dimo_item_results WHERE kind='promotion' ORDER BY updated_at ASC").all();
  for (const row of rows) {
    const id = extractPromotionId(row.external_id ?? row.ref);
    if (!id) continue;
    let state = 'candidate';
    let label = 'Chờ duyệt';
    let tone = 'info';
    let detail = row.message ?? null;
    if (row.result === 'PENDING') {
      state = 'pending';
      label = 'Chờ xác nhận';
      tone = 'warning';
    } else if (row.result === 'SKIPPED_EXPIRED_INCOMING' || row.result === 'INVALID' || row.result === 'SKIPPED') {
      state = 'not_written';
      label = 'DIMO không ghi';
      tone = row.result === 'INVALID' ? 'error' : 'warning';
    } else if (row.dimo_state === 'SUPERSEDED' || row.superseded_by) {
      state = 'superseded';
      label = row.state_label || 'Đã bị thay thế';
      tone = 'warning';
    } else if (row.review_status === 'APPROVED') {
      state = 'approved';
      label = row.review_label || 'Đã duyệt';
      tone = 'success';
    } else if (row.review_status === 'REJECTED') {
      state = 'rejected';
      label = row.review_label || 'Từ chối';
      tone = 'error';
    } else if (row.review_status === 'CANDIDATE') {
      state = 'candidate';
      label = row.review_label || 'Chờ duyệt';
      tone = 'info';
    }
    map.set(id, {
      state,
      label,
      tone,
      detail,
      result: row.result,
      dimo_id: row.dimo_id ?? null,
      promo_type: row.promo_type ?? null,
      type_note: row.type_note ?? null,
      review_status: row.review_status ?? null,
      dimo_state: row.dimo_state ?? null,
      state_label: row.state_label ?? null,
      updated_at: row.updated_at,
    });
  }
  return map;
}
