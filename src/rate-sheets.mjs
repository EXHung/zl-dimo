// Rate sheets (TA, contract or net room rates) read by the analysis from a partner file (a Zalo attachment or a file
// kept from an email) or from prices typed in the text of a Zalo message. They are stored apart from promotions, one row per price with the verbatim excerpt it came from,
// so each row can be checked against the original file. The backend never trusts the model's reading on its own:
// a row whose quote is not in the file is refused, and a row whose price, unit, currency or dates the file does not
// state, that the model flagged, or that another file contradicts, keeps the whole sheet in "Cần duyệt" and out of sync.
import { readFileSync } from 'node:fs';
import { rateLineKind } from '../frontend/rate-line-kind.mjs';
import { extname } from 'node:path';
import { z } from 'zod';
import { attachmentText, blobPath, messageById, setting, setSetting, transaction } from './database.mjs';
import { extractDocumentText, maxDocumentText } from './documents.mjs';
import { dateSchema, idSchema, mentionsDate } from './extraction.mjs';
import { recognizeImage } from './ocr.mjs';
import { ensureProperty, hasColumn, hasTable, propertyKey } from './properties.mjs';
import { normalizeRateConditions, SUN_TO_THU, weekdayDaysUnclear } from './dimo-v3-rules.mjs';
import { invalidMealPlanLabel, mealPlanKey, normalizeRateOccupancy } from './rate-occupancy.mjs';
import { fold, json, now, parse, sha256 } from './runtime.mjs';

// Same pattern as collector.mjs, kept here so this module does not import the collector (and its scan loop) in a cycle.
const identifier = z.string().min(1).max(160).regex(/^[\p{L}\p{N}_.:@-]+$/u);

export const rateTypes = ['TA', 'CONTRACT', 'NET', 'PUBLIC', 'OTHER'];
export const rateTypeLabels = { TA: 'Giá TA', CONTRACT: 'Giá hợp đồng', NET: 'Giá net', PUBLIC: 'Giá công bố', OTHER: 'Bảng giá khác' };
const short = z.string().trim().min(1).max(250);
const label = max => z.string().trim().min(1).max(max);
const quote = z.string().trim().min(1).max(500);
const detail = z.string().trim().min(1).max(1200);
const money = z.number().int().positive().max(1_000_000_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/u);
const ordered = (from, through) => !from || !through || from <= through;
const leaseMs = 30 * 60000;
const pageSize = 12000;

const lineSchema = z.strictObject({
  room: short,
  guests: z.number().int().min(1).max(100).nullable().default(null),
  occupancy: label(50).nullable().default(null),
  meal_plan: label(50).nullable().default(null),
  price: money.nullable(),
  currency: currency.nullable().default(null),
  unit: label(100).nullable(),
  booking_start: dateSchema.nullable().default(null),
  booking_end: dateSchema.nullable().default(null),
  stay_start: dateSchema.nullable().default(null),
  stay_end: dateSchema.nullable().default(null),
  season: label(100).nullable().default(null),
  day_type: z.enum(['weekday', 'weekend', 'holiday', 'all']).nullable().default(null),
  days: label(100).nullable().default(null),
  conditions: z.lazy(() => conditionsSchema).default({}),
  // The verbatim text of this row as the file shows it, with the room and the price.
  excerpt: quote,
  page: z.number().int().min(1).max(500).nullable().default(null),
  // Set by the model when a cell, column or the unit is not clear in the file: the row then waits for a person.
  unclear: short.nullable().default(null),
}).refine(line => ordered(line.stay_start, line.stay_end) && ordered(line.booking_start, line.booking_end), 'Invalid period');

const conditionKeys = ['inclusions', 'taxes_fees', 'children', 'extra_bed', 'surcharge', 'cancellation', 'payment', 'other'];
const conditionsSchema = z.strictObject(Object.fromEntries(conditionKeys.map(key => [key, detail.nullable().optional()])));
export const rateSheetInput = z.strictObject({
  // A Zalo attachment of an approved group or 1-1 conversation (groupId, messageId, attachmentId), the text of a Zalo
  // message itself (groupId, messageId), or an email file.
  groupId: identifier.optional(),
  source: z.union([
    z.strictObject({ messageId: idSchema, attachmentId: idSchema }),
    z.strictObject({ messageId: idSchema }),
    z.strictObject({ mailFileId: idSchema }),
  ]),
  property: z.strictObject({ name: short, province_city: short.nullable().optional() }),
  rate_type: z.enum(rateTypes),
  title: short.nullable().optional(),
  currency: currency.nullable().optional(),
  booking_start: dateSchema.nullable().optional(),
  booking_end: dateSchema.nullable().optional(),
  stay_start: dateSchema.nullable().optional(),
  stay_end: dateSchema.nullable().optional(),
  conditions: conditionsSchema.optional(),
  // Verbatim quotes stating what applies to the whole sheet: the unit ("giá phòng/đêm"), the currency ("Đơn vị: VNĐ"),
  // the validity period and the conditions. Each must be found in the file.
  sheet_excerpts: z.array(quote).max(12).default([]),
  lines: z.array(lineSchema).min(1).max(200),
  unclear: short.nullable().optional(),
}).refine(item => ordered(item.stay_start, item.stay_end) && ordered(item.booking_start, item.booking_end), 'Invalid period')
  .refine(item => 'messageId' in item.source ? !!item.groupId : !item.groupId, 'groupId goes with a Zalo source only');

// Consent: email files are partner data like Zalo groups; in the live store the user approves AI reading them once.
export const mailAiKey = 'ai_mail_approved';
export const mailAiAllowed = db => setting(db, 'mode') !== 'live' || setting(db, mailAiKey, false) === true;
export function ensureMailAiAllowed(db) {
  if (!mailAiAllowed(db)) throw new Error('PARTNER_AI_APPROVAL_REQUIRED');
}
export function setMailAi(db, allowed) { setSetting(db, mailAiKey, allowed === true); return { allowed: allowed === true }; }

const hasQueue = db => hasTable(db, 'mail_file_analysis');
export const mailPendingCount = db => hasQueue(db) && mailAiAllowed(db)
  ? db.prepare("SELECT COUNT(*) AS count FROM mail_file_analysis WHERE status='pending'").get().count : 0;

// Puts stored email files back in the analysis queue (for example files kept before this queue existed).
export function queueMailFiles(db, ids) {
  if (!hasQueue(db)) throw new Error('RATE_SHEETS_NOT_AVAILABLE');
  const time = now();
  const exists = db.prepare('SELECT 1 FROM supplier_mail_files WHERE id=?');
  const upsert = db.prepare(`INSERT INTO mail_file_analysis(mail_file_id,status,queued_at,updated_at) VALUES(?,'pending',?,?)
    ON CONFLICT(mail_file_id) DO UPDATE SET status='pending',lease_engine=NULL,lease_until=NULL,outcome=NULL,reason=NULL,updated_at=excluded.updated_at`);
  return transaction(db, () => {
    let queued = 0;
    for (const id of ids) {
      if (!exists.get(id)) throw new Error('MAIL_FILE_NOT_FOUND');
      queued += upsert.run(id, time, time).changes;
    }
    return { queued };
  });
}

const mailFileRow = (db, id) => db.prepare(`SELECT f.id,f.name,f.mime,f.bytes,f.sha256,m.id AS mail_id,m.sender,m.subject,
  m.received_at${hasColumn(db, 'supplier_mail', 'body') ? ',m.body' : ',NULL AS body'},q.status,q.text,q.text_status,q.lease_engine,q.lease_until
  FROM supplier_mail_files f JOIN supplier_mail m ON m.id=f.mail_id LEFT JOIN mail_file_analysis q ON q.mail_file_id=f.id
  WHERE f.id=?`).get(id);

function describeMailFile(db, row) {
  const siblings = db.prepare('SELECT id,name,mime,bytes FROM supplier_mail_files WHERE mail_id=? AND id!=? ORDER BY id').all(row.mail_id, row.id);
  return {
    mail_file_id: row.id, name: row.name, mime: row.mime, bytes: row.bytes, sha256: row.sha256,
    kind: row.mime?.startsWith('image/') ? 'image' : 'document',
    mail: { sender: row.sender, subject: row.subject, received_at: row.received_at,
      body: row.body ? row.body.slice(0, 6000) : null, other_files: siblings },
  };
}

// Leases up to `limit` waiting email files to this engine for 30 minutes; a lease left by a stopped session is resumed.
export function claimMailFiles(db, { limit = 3, engine = 'codex' } = {}) {
  if (!hasQueue(db)) return { files: [], remaining: 0 };
  ensureMailAiAllowed(db);
  return transaction(db, () => {
    const time = now();
    const until = new Date(Date.now() + leaseMs).toISOString();
    const rows = db.prepare(`SELECT mail_file_id FROM mail_file_analysis WHERE status='pending'
      AND (lease_until IS NULL OR lease_until<=? OR lease_engine IS ?) ORDER BY mail_file_id LIMIT ?`).all(time, engine, limit);
    const lease = db.prepare('UPDATE mail_file_analysis SET lease_engine=?,lease_until=?,updated_at=? WHERE mail_file_id=?');
    for (const row of rows) lease.run(engine, until, time, row.mail_file_id);
    const files = rows.map(row => describeMailFile(db, mailFileRow(db, row.mail_file_id)));
    return { files, remaining: db.prepare("SELECT COUNT(*) AS count FROM mail_file_analysis WHERE status='pending'").get().count,
      lease_until: rows.length ? until : null };
  });
}

function loadMailBytes(dirs, row) {
  const bytes = readFileSync(blobPath(dirs, row.sha256));
  if (bytes.length !== row.bytes || sha256(bytes) !== row.sha256) throw new Error('ATTACHMENT_INTEGRITY_ERROR');
  return bytes;
}

const imageMime = { 'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff' };
const isImage = row => Object.hasOwn(imageMime, row.mime) || ['.png', '.jpg', '.jpeg'].includes(extname(row.name).toLowerCase());

// Text of one email file, read once and kept with its queue entry: a document's text, or the OCR of a picture.
export async function readMailFile(db, dirs, id, { offset = 0, ocr = recognizeImage, ...options } = {}) {
  if (!hasQueue(db)) throw new Error('RATE_SHEETS_NOT_AVAILABLE');
  ensureMailAiAllowed(db);
  const row = mailFileRow(db, id);
  if (!row) throw new Error('MAIL_FILE_NOT_FOUND');
  if (!row.status) throw new Error('MAIL_FILE_NOT_QUEUED');
  let { text, text_status: status } = row;
  if (text === null || text === undefined) {
    const bytes = loadMailBytes(dirs, row);
    if (isImage(row)) {
      const result = await ocr(dirs, bytes);
      text = result.text ?? '';
      status = !text ? 'empty' : result.confidence >= 75 ? 'complete' : 'low_confidence';
    } else {
      const result = await extractDocumentText(bytes, row.name, options);
      text = result.text;
      status = text ? 'complete' : 'empty';
    }
    text = text.slice(0, maxDocumentText);
    db.prepare('UPDATE mail_file_analysis SET text=?,text_status=?,updated_at=? WHERE mail_file_id=?').run(text, status, now(), id);
  }
  const start = Math.max(0, Math.min(offset, text.length));
  return { mail_file_id: id, name: row.name, status, characters: text.length, offset: start,
    text: text.slice(start, start + pageSize), next_offset: start + pageSize < text.length ? start + pageSize : null };
}

export function mailFileImage(db, dirs, id) {
  ensureMailAiAllowed(db);
  const row = mailFileRow(db, id);
  if (!row) throw new Error('MAIL_FILE_NOT_FOUND');
  const bytes = loadMailBytes(dirs, row);
  const mime = Object.keys(imageMime).find(type => bytes.subarray(0, imageMime[type].length / 2).toString('hex') === imageMime[type]);
  if (!mime || bytes.length > 2 * 1024 * 1024) throw new Error('ATTACHMENT_IMAGE_NOT_SUPPORTED');
  return { content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }] };
}

export const completeMailFileInput = z.strictObject({
  mailFileId: idSchema,
  outcome: z.enum(['rate_sheet', 'promotion', 'policy_only', 'irrelevant', 'needs_review']),
  reason: short.optional(),
});

// Closes one email file: done once its rate sheets are saved, irrelevant when it holds no rates, or left for a person.
export function completeMailFile(db, input, { engine = null } = {}) {
  const { mailFileId, outcome, reason } = completeMailFileInput.parse(input);
  ensureMailAiAllowed(db);
  const row = mailFileRow(db, mailFileId);
  if (!row || !row.status) throw new Error('MAIL_FILE_NOT_QUEUED');
  if (outcome === 'rate_sheet' && !db.prepare('SELECT 1 FROM rate_sheet_sources WHERE mail_file_id=?').get(mailFileId)) {
    throw new Error('RATE_SHEET_NOT_SAVED');
  }
  if (outcome !== 'rate_sheet' && !reason) throw new Error('REVIEW_REASON_REQUIRED');
  const status = outcome === 'rate_sheet' ? 'done' : outcome === 'irrelevant' ? 'irrelevant' : 'needs_review';
  db.prepare(`UPDATE mail_file_analysis SET status=?,outcome=?,reason=?,engine=?,lease_engine=NULL,lease_until=NULL,updated_at=?
    WHERE mail_file_id=?`).run(status, outcome, reason ?? null, engine, now(), mailFileId);
  return { mail_file_id: mailFileId, status };
}

// ---- Checks against the file ----

const flat = text => String(text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

// PDF extraction writes a marker for each physical page with text. Only a
// verbatim excerpt on another page proves a contradiction. An OCR gap, Word
// section, repeated amount or page without a marker cannot establish a page.
export function ratePageLookup(text) {
  const parts = String(text ?? '').split(/^=== Trang (\d+) ===\r?$/gmu);
  const pages = [];
  for (let i = 1; i < parts.length; i += 2) pages.push([Number(parts[i]), flat(parts[i + 1])]);
  return ({ excerpt, page }) => {
    const needle = flat(excerpt);
    const hits = needle ? pages.filter(([, body]) => body.includes(needle)).map(([n]) => n) : [];
    return { conflict: Boolean(page && hits.length && !hits.includes(page)), page: page ?? (hits.length === 1 ? hits[0] : null) };
  };
}

// Collapse PDF glyph-kerning spaces inside formatted numbers (e.g. "1. 920 .000", "5 5 0,000")
// without merging a separate count column like "2 1.850.000" or "2 550,000".
function normalizeSpacedNumbers(source) {
  let out = source;
  for (let i = 0; i < 3; i++) {
    out = out.replace(/([.,])[ \t]*(\d)[ \t]*(\d)[ \t]*(\d)(?!\d)/gu, '$1$2$3$4');
  }
  out = out.replace(/(\d)[ \t]+([.,])(?=\d{3}(?!\d))/gu, '$1$2');
  out = out.replace(/(?<!\d)(\d[ \t]+\d[ \t]+\d)([.,]\d{3}(?:[.,]\d{3})*)(?!\d)/gu,
    (_, head, tail) => head.replace(/[ \t]+/gu, '') + tail);
  out = out.replace(/(?<!\d)(\d[ \t]+\d)([.,]\d{3})(?![.,\d])/gu,
    (_, head, tail) => head.replace(/[ \t]+/gu, '') + tail);
  return out;
}

// Consume a complete token once. Alternative readings are evidence of a
// formatting mistake, never additional candidate prices for this row.
function rateAmountEvidence(text) {
  const values = new Set(), mistakes = new Set();
  const base = fold(String(text ?? '')).replace(/[\u00a0\u202f]/gu, ' ')
    .replace(/\b(?:\d{1,2}([./-])\d{1,2}\1\d{4}|\d{4}([/-])\d{1,2}\2\d{1,2})\b/gu, ' ')
    .replace(/\d+(?:[.,]\d+)?\s*(?:m2\b|m²|cm\b|mm\b)/gu, ' ')
    .replace(/(\d[.,]\d{3}|\d+tr\d{1,3}|\d{4,}),[ \t]+(?=\d)/gu, '$1 | ');
  const source = normalizeSpacedNumbers(base);
  const token = /(\d+)[ \t]*tr[ \t]*(\d{1,3})(?!\d|[.,]\d)|(\d+(?:[.,]\d+)*)(?:[ \t]*(trieu|tr|nghin|ngan|k|m)\b)?/gu;
  for (const match of source.matchAll(token)) {
    const [, millions, tail, raw, suffix] = match;
    if (millions) {
      values.add(Number(millions) * 1_000_000 + Number(tail.padEnd(3, '0')) * 1000);
      mistakes.add(Number(millions));
      mistakes.add(Number(tail));
      continue;
    }
    const after = source.slice(match.index + match[0].length);
    if (/^\s*%/u.test(after)) continue;
    const factor = !suffix ? 1 : ['k', 'nghin', 'ngan'].includes(suffix) ? 1000 : 1_000_000;
    const digits = Number(raw.replace(/[.,]/gu, ''));
    const decimal = Number(raw.replace(',', '.'));
    if (suffix === 'm' && !/^\s*(?:vnd\b|dong\b|d\b|₫)/u.test(after)
        && !/\bvnd\s*$/u.test(source.slice(0, match.index))) {
      // "m" alone can be metres, including the sizes of beds and rooms.
      mistakes.add(decimal * factor);
      mistakes.add(digits * factor);
      continue;
    }
    if (/^\d+$/u.test(raw)) {
      values.add(digits * factor);
    } else if (/^\d{1,3}([.,])\d{3}(?:\1\d{3})*$/u.test(raw)) {
      // 950,000 is 950000, never 950. 1.250k means 1250 thousand.
      if (factor !== 1_000_000) values.add(digits * factor);
      else mistakes.add(digits * factor);
      if (Number.isFinite(decimal)) mistakes.add(Math.round(decimal * factor));
    } else if (/^\d+[.,]\d{1,2}$/u.test(raw)) {
      // Integer money only. Compute 1,2 triệu without rounding decimals
      // or dropping the separator and multiplying the result by ten.
      const scale = 10 ** raw.split(/[.,]/u)[1].length;
      if (Number.isSafeInteger(digits * factor / scale)) values.add(digits * factor / scale);
      mistakes.add(digits * factor);
    } else {
      // Bad grouping such as 1700.000: do not silently rewrite the source.
      mistakes.add(digits * factor);
      if (Number.isFinite(decimal)) mistakes.add(Math.round(decimal * factor));
    }
  }
  return { values, mistakes };
}

export function amountsIn(text) {
  return rateAmountEvidence(text).values;
}

export function ambiguousRateAmount(excerpt, price) {
  const { values, mistakes } = rateAmountEvidence(excerpt);
  const amount = Number(price);
  return Number.isSafeInteger(amount) && amount > 0 && !values.has(amount) && mistakes.has(amount);
}

const nightWords = /\b(dem|night|nights|rn|r\/n)\b|\/\s*dem|ngay\s*\d+\s*dem|\d\s*n\s*\d\s*d\b/u;
const personWords = /\b(pax|person|persons|guest|guests|adult|adults)\b|\/\s*(nguoi|khach|pax|nl)\b|\b(nguoi|khach)\s*\/|moi\s+nguoi|per\s+(person|pax)/u;
const roomWords = /\/\s*(phong|room)\b|\b(phong|room)\s*\/|per\s+room|moi\s+phong/u;
const unitKinds = text => {
  const value = fold(String(text ?? ''));
  return { night: nightWords.test(value), person: personWords.test(value), room: roomWords.test(value) };
};
const currencyStated = (code, text) => {
  const value = fold(String(text ?? ''));
  if (code === 'VND') return /\b(vnd|vnđ|dong|vn d)\b|₫|\d\s*d\b|\d\s*(k|tr|trieu|nghin|ngan)\b/u.test(value);
  if (code === 'USD') return /\busd\b|us\s*\$|\$/u.test(value);
  return value.includes(code.toLowerCase());
};

// The model's unit must say what the file says: a price per night needs the file to name nights, per person persons.
function unitIssue(unit, evidence) {
  if (!unit) return 'unit_missing';
  const claimed = unitKinds(unit);
  const stated = unitKinds(evidence);
  if (!claimed.night && !claimed.person && !claimed.room) return stated.night || stated.person || stated.room ? null : 'unit_not_stated';
  if ((claimed.night && !stated.night) || (claimed.person && !stated.person) || (claimed.room && !stated.room && !stated.person)) {
    return 'unit_not_stated';
  }
  return null;
}

const coreName = name => fold(name).replace(/\b(khach san|hotel|resort|homestay|villa|spa|the|and|&)\b/gu, ' ')
  .replace(/[^a-z0-9]+/gu, ' ').trim().split(' ').filter(word => word.length > 1);
const namesProperty = (name, text) => {
  const haystack = ' ' + fold(String(text ?? '')).replace(/[^a-z0-9]+/gu, ' ') + ' ';
  const words = coreName(name);
  return words.length > 0 && words.every(word => haystack.includes(' ' + word + ' '));
};

// Prices typed in a message have no file: the sheet is named after the day the message was sent (Vietnam time).
const messageFileName = message => {
  const day = message.sent_at ? new Date(message.sent_at).toLocaleDateString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh' }).replaceAll('/', '-') : null;
  return 'Tin nhắn Zalo ' + (day ?? message.id) + '.txt';
};

function sourceFor(db, input, { vision }) {
  if ('mailFileId' in input.source) {
    const row = mailFileRow(db, input.source.mailFileId);
    if (!row) throw new Error('MAIL_FILE_NOT_FOUND');
    if (row.text === null || row.text === undefined) throw new Error('SOURCE_TEXT_NOT_READ');
    const image = isImage(row);
    if (image && row.text_status !== 'complete' && !vision) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
    return { kind: 'mail_file', mailFileId: row.id, text: row.text, image, textComplete: row.text_status === 'complete',
      context: [row.subject, row.body, row.sender].filter(Boolean).join('\n'), supplier: row.sender,
      file: { sha256: row.sha256, name: row.name, mime: row.mime, bytes: row.bytes } };
  }
  const message = messageById(db, input.source.messageId);
  if (!message || message.recalled || message.group_id !== input.groupId) throw new Error('EVIDENCE_SCOPE_MISMATCH');
  const metadata = parse(db.prepare('SELECT metadata FROM groups WHERE id=?').get(message.group_id)?.metadata ?? '{}');
  const groupContext = [message.group_name, metadata?.property?.name, ...(metadata?.property?.aliases ?? [])];
  if (!input.source.attachmentId) {
    const text = message.body ?? '';
    if (!text.trim()) throw new Error('SOURCE_TEXT_NOT_READ');
    return { kind: 'message', messageId: message.id, groupId: message.group_id, text, image: false, textComplete: true,
      context: groupContext.filter(Boolean).join('\n'), supplier: message.supplier ?? null,
      file: { sha256: sha256(text), name: messageFileName(message), mime: 'text/plain', bytes: Buffer.byteLength(text) } };
  }
  const row = db.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id
    WHERE a.id=? AND a.message_id=? AND a.revision=m.revision AND a.download_status='stored'`).get(input.source.attachmentId, message.id);
  if (!row) throw new Error('EVIDENCE_ATTACHMENT_MISMATCH');
  const image = row.kind === 'image';
  const text = attachmentText(db, row.id);
  if (!image && !text) throw new Error('SOURCE_TEXT_NOT_READ');
  if (image && row.ocr_status !== 'complete' && !vision) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
  return { kind: 'attachment', messageId: message.id, attachmentId: row.id, groupId: message.group_id, text: text ?? '', image,
    textComplete: !image || row.ocr_status === 'complete',
    context: [message.body, ...groupContext].filter(Boolean).join('\n'),
    supplier: message.supplier ?? null, file: { sha256: row.sha256, name: row.name || 'attachment-' + row.id + (nameExtensions[row.mime] ?? ''), mime: row.mime, bytes: row.bytes } };
}

// A Zalo image often has no name; DIMO accepts a rate sheet file only with an extension it knows.
const nameExtensions = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf' };

const overlaps = (a, b) => (!a.stay_start || !b.stay_end || a.stay_start <= b.stay_end) && (!b.stay_start || !a.stay_end || b.stay_start <= a.stay_end);
const variantKey = line => {
  const { occupancy, meal_plan } = normalizeRateOccupancy(line);
  return json([fold(line.room), line.guests, occupancy && fold(occupancy), mealPlanKey(meal_plan),
    line.unit && fold(line.unit), line.day_type, line.days && fold(line.days), line.season && fold(line.season)]);
};

// Only a positive pricing scope separates overlapping rates. Do not use the
// whole note as a key: different amenities, cancellation terms, or a request
// for a separate group quotation cannot explain two different prices.
function explicitPriceSegment(line) {
  const conditions = typeof line.conditions === 'string' ? parse(line.conditions) : line.conditions;
  const text = fold(conditions?.other ?? '');
  const fit = /\b(?:fit|khach le)\b/u.test(text);
  const git = /\b(?:git|khach doan|gia doan|group rate)\b/u.test(text);
  if (fit === git) return null;
  for (const clause of text.split(/[;\n·]/u)) {
    const clean = clause.replace(/[():,.]/gu, ' ').replace(/\s+/gu, ' ').trim();
    const label = /^(?:gia )?(?:(?:ap dung|danh) cho )?(?:khach le(?: fit)?|fit|khach doan(?: git)?|git|gia doan|group rate)\b/u.exec(clean);
    if (!label) continue;
    const range = clean.slice(label[0].length).trim();
    if (!range || /^(?:(?:tu|duoi|tren|from|under|over|[<>]=?|[≥≤])\s*)?\d{1,3}(?:\s*(?:[-–]|den|to)\s*\d{1,3})?\s*(?:phong|rooms?)(?: tro len)?$/u.test(range)) {
      return fit ? 'FIT' : 'GIT';
    }
  }
  return null;
}

function variantsOverlap(a, b) {
  if (variantKey(a) !== variantKey(b) || !overlaps(a, b)) return false;
  const left = explicitPriceSegment(a), right = explicitPriceSegment(b);
  return !left || !right || left === right;
}

// Recheck legacy lines at export too. A sheet-level confirmation cannot
// distinguish two amounts with the same scope and unrelated amenities.
export function ambiguousRateVariants(lines) {
  const groups = new Map(), ambiguous = new Set();
  for (const line of lines) {
    const key = variantKey(line);
    const previous = groups.get(key) ?? [];
    for (const other of previous) {
      if (line.price !== other.price && variantsOverlap(line, other)) {
        ambiguous.add(line);
        ambiguous.add(other);
      }
    }
    previous.push(line);
    groups.set(key, previous);
  }
  return ambiguous;
}

// Validates the model's reading against the file and returns the rows with their issues. Throws when a quote is not
// in the file at all, so the model has to quote it again rather than leave an unverifiable row behind.
export function checkRateSheet(db, input, { vision = true } = {}) {
  const value = rateSheetInput.parse(input);
  const source = sourceFor(db, value, { vision });
  const text = flat(source.text);
  const inFile = excerpt => text.includes(flat(excerpt));
  const sheetIssues = [];
  for (const excerpt of value.sheet_excerpts) {
    if (!inFile(excerpt)) {
      if (source.image && vision) sheetIssues.push('image_quote_not_in_ocr');
      else throw new Error('EVIDENCE_EXCERPT_MISMATCH');
    }
  }
  if (source.image && !source.textComplete) sheetIssues.push('image_text_not_confirmed');
  if (!namesProperty(value.property.name, source.text + '\n' + source.context)) sheetIssues.push('property_not_in_source');
  if (value.unclear) sheetIssues.push('ai: ' + value.unclear);
  const sheetText = value.sheet_excerpts.join('\n');
  const locate = ratePageLookup(source.kind === 'message' ? '' : source.text);
  const lines = value.lines.map((line, index) => {
    const issues = [];
    const location = locate(line);
    if (location.conflict) issues.push('excerpt_page_mismatch');
    if (!inFile(line.excerpt)) {
      if (source.image && vision) issues.push('image_quote_not_in_ocr');
      else throw new Error('EVIDENCE_EXCERPT_MISMATCH');
    }
    const lineCurrency = line.currency ?? value.currency ?? null;
    if (line.price === null) issues.push('price_missing');
    else if (ambiguousRateAmount(line.excerpt, line.price)) issues.push('price_format_ambiguous');
    else if (!amountsIn(line.excerpt).has(line.price)) issues.push('price_not_in_excerpt');
    if (!lineCurrency) issues.push('currency_missing');
    else if (!currencyStated(lineCurrency, line.excerpt + '\n' + sheetText)) issues.push('currency_not_stated');
    const unit = unitIssue(line.unit, line.excerpt + '\n' + sheetText);
    if (unit) issues.push(unit);
    const kind = rateLineKind(line).kind;
    if (kind === 'combo') issues.push('package_not_room_rate');
    else if (kind === 'surcharge') issues.push('surcharge_not_room_rate');
    const stayStart = line.stay_start ?? value.stay_start ?? null;
    const stayEnd = line.stay_end ?? value.stay_end ?? null;
    // "Từ 01/01/2027" with no end is a usable price from its start date (DIMO's open period); only a missing start is a gap.
    if (!stayStart) issues.push('stay_period_missing');
    for (const day of [stayStart, stayEnd, line.booking_start ?? value.booking_start, line.booking_end ?? value.booking_end]) {
      if (day && !mentionsDate(source.text, day) && !mentionsDate(source.context, day)) { issues.push('date_not_in_source'); break; }
    }
    if (line.unclear) issues.push('ai: ' + line.unclear);
    const { occupancy, meal_plan, conflict } = normalizeRateOccupancy(line);
    if (conflict) issues.push('ai: Cấu hình phòng mâu thuẫn với nhãn đặt nhầm ở gói ăn. Kiểm tra lại tiêu đề cột.');
    const wrongScope = invalidMealPlanLabel(meal_plan);
    if (wrongScope) issues.push('ai: Đã ghi ' + wrongScope + ' vào gói ăn. Kiểm tra lại tiêu đề cột.');
    return { ...line, page: location.page, occupancy, meal_plan, position: index + 1, currency: lineCurrency, stay_start: stayStart, stay_end: stayEnd,
      booking_start: line.booking_start ?? value.booking_start ?? null, booking_end: line.booking_end ?? value.booking_end ?? null, issues };
  });
  // Two prices for the same room, guests, unit and period need a label telling them apart.
  for (const line of ambiguousRateVariants(lines)) line.issues.push('rate_variant_unlabeled');
  return { value, source, lines, sheetIssues };
}

const sheetFields = row => ({ property: row.property, location: row.location, rate_type: row.rate_type, title: row.title,
  currency: row.currency, booking_start: row.booking_start, booking_end: row.booking_end, stay_start: row.stay_start,
  stay_end: row.stay_end, conditions: typeof row.conditions === 'string' ? parse(row.conditions) : row.conditions });
const lineFields = line => ({ room: line.room, guests: line.guests, occupancy: line.occupancy, meal_plan: line.meal_plan,
  price: line.price, currency: line.currency, unit: line.unit, booking_start: line.booking_start, booking_end: line.booking_end,
  stay_start: line.stay_start, stay_end: line.stay_end, season: line.season, day_type: line.day_type, days: line.days,
  conditions: typeof line.conditions === 'string' ? parse(line.conditions) : line.conditions, excerpt: line.excerpt, page: line.page });
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const same = (a, b) => json(sorted(a)) === json(sorted(b));

// Saves one checked sheet. The same file read again for the same hotel and rate type updates that sheet (no duplicate,
// new version only when a value changed); another file with a different price for the same row blocks both sheets.
export function saveRateSheet(db, input, { vision = true, engine = null } = {}) {
  if (!hasTable(db, 'rate_sheets')) throw new Error('RATE_SHEETS_NOT_AVAILABLE');
  const { value, source, lines, sheetIssues } = checkRateSheet(db, input, { vision });
  return transaction(db, () => {
    const time = now();
    const property = ensureProperty(db, { name: value.property.name, province_city: value.property.province_city ?? null });
    const key = sha256(json([source.file.sha256, propertyKey(property.name, property.province_city), value.rate_type]));
    // An edited message keeps its sheet: the text, and so the key, changes but the message is the same.
    const previous = db.prepare('SELECT * FROM rate_sheets WHERE sheet_key=?').get(key) ?? (source.kind === 'message'
      ? db.prepare(`SELECT s.* FROM rate_sheets s JOIN rate_sheet_sources r ON r.sheet_id=s.id
        WHERE r.source_kind='message' AND r.message_id=? AND s.property_id=? AND s.rate_type=? ORDER BY s.id DESC LIMIT 1`)
        .get(source.messageId, property.id, value.rate_type) : undefined);
    const fields = { property: property.name, location: property.province_city ?? null, rate_type: value.rate_type,
      title: value.title ?? null, currency: value.currency ?? null, booking_start: value.booking_start ?? null,
      booking_end: value.booking_end ?? null, stay_start: value.stay_start ?? null, stay_end: value.stay_end ?? null,
      conditions: Object.fromEntries(Object.entries(value.conditions ?? {}).filter(([, text]) => text)) };
    // Rows of other files for the same hotel and rate type that give another price for the same room and period.
    const others = db.prepare(`SELECT l.*,s.id AS other_sheet FROM rate_sheet_lines l JOIN rate_sheets s ON s.id=l.sheet_id
      WHERE s.property_id=? AND s.rate_type=? AND s.sheet_key!=? AND s.file_sha256!=?`).all(property.id, value.rate_type, previous?.sheet_key ?? key, source.file.sha256);
    const conflicting = new Set();
    for (const line of lines) {
      for (const other of others) {
        if (other.price !== null && line.price !== other.price && variantsOverlap(line, other)) {
          if (!line.issues.includes('conflicting_source')) line.issues.push('conflicting_source');
          conflicting.add(other.other_sheet);
        }
      }
    }
    const reviewLines = lines.filter(line => line.issues.length).length;
    const issues = [...new Set([...sheetIssues, ...lines.flatMap(line => line.issues)])];
    let verification = sheetIssues.length || reviewLines ? 'needs_review' : 'unverified';
    const evidence = value.sheet_excerpts;
    let id = previous?.id;
    let change = 'created';
    let version = 1;
    if (previous) {
      const oldLines = db.prepare('SELECT * FROM rate_sheet_lines WHERE sheet_id=? ORDER BY position').all(previous.id).map(lineFields);
      const unchanged = previous.file_sha256 === source.file.sha256 && same(sheetFields(previous), fields) && same(oldLines, lines.map(lineFields)) &&
        same(parse(previous.evidence), evidence) && same(parse(previous.issues), issues);
      if (unchanged) change = 'unchanged';
      else {
        change = 'updated';
        version = previous.version + 1;
        if (previous.verification === 'verified') { issues.push('changed_after_verification'); verification = 'needs_review'; }
      }
    }
    if (change === 'created') {
      id = Number(db.prepare(`INSERT INTO rate_sheets(sheet_key,property_id,property,location,rate_type,title,supplier,file_sha256,
        file_name,file_mime,file_bytes,currency,booking_start,booking_end,stay_start,stay_end,conditions,evidence,verification,issues,
        engine,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        key, property.id, fields.property, fields.location, fields.rate_type, fields.title, source.supplier, source.file.sha256,
        source.file.name, source.file.mime ?? null, source.file.bytes, fields.currency, fields.booking_start, fields.booking_end,
        fields.stay_start, fields.stay_end, json(fields.conditions), json(evidence), verification, json(issues), engine, 1, time, time)
        .lastInsertRowid);
    } else if (change === 'updated') {
      db.prepare(`UPDATE rate_sheets SET property_id=?,property=?,location=?,file_sha256=?,file_bytes=?,title=?,currency=?,booking_start=?,booking_end=?,
        stay_start=?,stay_end=?,conditions=?,evidence=?,verification=?,issues=?,engine=?,version=?,reviewed_by=NULL,reviewed_at=NULL,
        updated_at=? WHERE id=?`).run(property.id, fields.property, fields.location, source.file.sha256, source.file.bytes, fields.title, fields.currency,
        fields.booking_start, fields.booking_end, fields.stay_start, fields.stay_end, json(fields.conditions), json(evidence),
        verification, json(issues), engine, version, time, id);
      db.prepare('DELETE FROM rate_sheet_lines WHERE sheet_id=?').run(id);
    } else {
      version = previous.version;
      verification = previous.verification;
    }
    if (change !== 'unchanged') {
      const insert = db.prepare(`INSERT INTO rate_sheet_lines(sheet_id,position,room,guests,occupancy,meal_plan,price,currency,unit,
        booking_start,booking_end,stay_start,stay_end,season,day_type,days,conditions,excerpt,page,status,issues)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const line of lines) {
        insert.run(id, line.position, line.room, line.guests, line.occupancy, line.meal_plan, line.price, line.currency, line.unit,
          line.booking_start, line.booking_end, line.stay_start, line.stay_end, line.season, line.day_type, line.days,
          json(line.conditions), line.excerpt, line.page, line.issues.length ? 'needs_review' : 'ok', json(line.issues));
      }
    }
    for (const other of conflicting) {
      const row = db.prepare('SELECT issues FROM rate_sheets WHERE id=?').get(other);
      const next = [...new Set([...parse(row.issues), 'conflicting_source'])];
      db.prepare("UPDATE rate_sheets SET verification='needs_review',issues=?,updated_at=? WHERE id=?").run(json(next), time, other);
    }
    db.prepare(`INSERT OR IGNORE INTO rate_sheet_sources(sheet_id,source_kind,group_id,message_id,attachment_id,mail_file_id,saved_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, source.kind, source.groupId ?? null, source.messageId ?? null, source.attachmentId ?? null,
      source.mailFileId ?? null, time);
    // Give the extracting agent feedback on the same projection used by V3.
    // This receipt never changes the saved evidence, version or approval.
    const conditionReview = [value, ...lines].flatMap((item, index) => {
      const split = normalizeRateConditions(item.conditions);
      return split.notes.length ? [{ line: index || null, internal_notes: split.notes.length,
        pending_charges: split.held.length, questions: split.toCheck.length, missing_offers: split.notEntered }] : [];
    });
    return { id, property_id: property.id, version, change, verification, lines: lines.length, review_lines: reviewLines,
      issues: [...new Set(issues)], conflicts_with: [...conflicting],
      ...(conditionReview.length ? { condition_review: conditionReview } : {}) };
  });
}

function hydrate(db, row) {
  const lines = db.prepare('SELECT * FROM rate_sheet_lines WHERE sheet_id=? ORDER BY position').all(row.id)
    .map(line => {
      const { occupancy, meal_plan } = normalizeRateOccupancy(line);
      return { ...line, occupancy, meal_plan, conditions: parse(line.conditions), issues: parse(line.issues) };
    });
  const sources = db.prepare(`SELECT s.source_kind,s.group_id,s.message_id,s.attachment_id,s.mail_file_id,s.saved_at,
    g.name AS group_name,m.sender,m.subject,m.received_at,m.source_url
    FROM rate_sheet_sources s LEFT JOIN groups g ON g.id=s.group_id LEFT JOIN supplier_mail_files f ON f.id=s.mail_file_id
    LEFT JOIN supplier_mail m ON m.id=f.mail_id WHERE s.sheet_id=? ORDER BY s.saved_at`).all(row.id);
  return { ...row, conditions: parse(row.conditions), evidence: parse(row.evidence), issues: parse(row.issues),
    rate_type_label: rateTypeLabels[row.rate_type], lines, sources, weekday_unclear: weekdayDaysUnclear(lines),
    weekday_days: setting(db, 'rate_sheet_weekday_days', {})[row.id] === row.version ? SUN_TO_THU : null };
}

// The text of the Zalo message a sheet was read from, or null when the sheet came from a file. `changed` says that the
// partner edited the message after the prices were saved.
export function rateSheetMessage(db, sheet) {
  const source = sheet.sources?.find(item => item.source_kind === 'message');
  if (!source || sheet.sources.some(item => item.source_kind !== 'message')) return null;
  const row = db.prepare('SELECT id,body,sent_at,recalled FROM messages WHERE id=?').get(source.message_id);
  if (!row) return null;
  return { id: row.id, text: row.body ?? '', sent_at: row.sent_at, recalled: !!row.recalled, changed: sha256(row.body ?? '') !== sheet.file_sha256 };
}

export function listRateSheets(db, { propertyId = null, verification = null, limit = 100 } = {}) {
  if (!hasTable(db, 'rate_sheets')) return [];
  return db.prepare(`SELECT * FROM rate_sheets WHERE (? IS NULL OR property_id=?) AND (? IS NULL OR verification=?)
    ORDER BY updated_at DESC,id DESC LIMIT ?`).all(propertyId, propertyId, verification, verification, limit).map(row => hydrate(db, row));
}

export function getRateSheet(db, id) {
  const row = hasTable(db, 'rate_sheets') && db.prepare('SELECT * FROM rate_sheets WHERE id=?').get(id);
  return row ? hydrate(db, row) : null;
}

export const rateSheetReviewSchema = z.strictObject({ id: idSchema, version: idSchema, confirmed: z.literal(true),
  // The operator says that "trong tuần" in this version of the sheet means Sunday to Thursday.
  weekdaySunThu: z.boolean().optional() });

// A person who compared the rows with the file confirms the sheet; only the version they looked at can be confirmed.
export function verifyRateSheet(db, input, { by = 'operator' } = {}) {
  const { id, version, weekdaySunThu } = rateSheetReviewSchema.parse(input);
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM rate_sheets WHERE id=?').get(id);
    if (!row) throw new Error('RATE_SHEET_NOT_FOUND');
    if (row.version !== version) throw new Error('RATE_SHEET_VERSION_CONFLICT');
    db.prepare("UPDATE rate_sheets SET verification='verified',reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=?").run(by, now(), now(), id);
    if (weekdaySunThu !== undefined) {
      const { [id]: _previous, ...answers } = setting(db, 'rate_sheet_weekday_days', {});
      setSetting(db, 'rate_sheet_weekday_days', weekdaySunThu ? { ...answers, [id]: version } : answers);
    }
    return getRateSheet(db, id);
  });
}

export const rateSheetRef = row => 'zr:' + row.sheet_key.slice(0, 24) + ':v' + row.version;
export const rateSheetExternalId = row => 'zr:' + row.sheet_key.slice(0, 24);
