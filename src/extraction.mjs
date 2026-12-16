import { randomUUID } from 'node:crypto';
import { offerPostInput, saveOfferPosts, validateOfferPosts } from './offer-posts.mjs';
import { z } from 'zod';
import { attachmentText, attachmentsFor, messageById, setting, transaction } from './database.mjs';
import { dateWindow, json, localDate, now, parse } from './runtime.mjs';
import { matchesGroupProperty, priceEvidenceIssue } from './price-evidence.mjs';
import { ensureProperty, hasColumn, hasPropertiesTable } from './properties.mjs';

export const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
// Engines that can look at an original image. Gemini runs over agy, which only hands images to the model as files,
// so it works from message text and OCR and leaves image-dependent messages for a vision engine.
export const visionEngines = new Set(['codex', 'claude']);
export const canSeeImages = engine => visionEngines.has(engine ?? 'codex');
export const analysisQueue = z.enum(['pending', 'image']);
export const dateSchema = z.iso.date();
const short = z.string().trim().min(1).max(250);
const detail = z.string().trim().min(1).max(1200);
const money = z.number().int().nonnegative().max(1_000_000_000_000);
const confirmation = z.enum(['needs_review','unverified','verified']);
export const promotionStatus = z.enum(['active','sold_out','stop_sell','cancelled','expired','unknown']);
export const promoTypes = ['PERCENT_OFF','SPECIAL_RATE','EARLY_BIRD','LAST_MINUTE','LONG_STAY','FREE_NIGHT','PACKAGE','OTHER'];
export const promoTypeSchema = z.enum(promoTypes);
export const promoTypeLabels = {
  PERCENT_OFF: 'Giảm theo %',
  SPECIAL_RATE: 'Giá phòng ưu đãi',
  EARLY_BIRD: 'Đặt sớm',
  LAST_MINUTE: 'Phút chót',
  LONG_STAY: 'Ở dài ngày',
  FREE_NIGHT: 'Tặng đêm',
  PACKAGE: 'Combo / gói',
  OTHER: 'Khác',
};
const kind = z.enum(['promotion','rate_sheet','price_update','availability','conditions','other']);
const conditionFields = z.strictObject({
  discount_percent: z.number().positive().max(100).nullable().optional(),
  offer_valid_from: dateSchema.nullable().optional(),
  offer_valid_through: dateSchema.nullable().optional(),
  minimum_guests: z.number().int().positive().max(10000).nullable().optional(),
  min_nights: z.number().int().min(1).max(365).nullable().optional(),
  taxes_fees: detail.nullable().optional(),
  excluded_days: z.array(short).max(30).nullable().optional(),
  weekend_surcharge: detail.nullable().optional(),
  holiday_surcharge: detail.nullable().optional(),
  guest_count: z.number().int().positive().max(100).nullable().optional(),
  // Which days a rate line is for when the source prices them apart (for example weekday vs Friday-Saturday).
  day_type: z.enum(['weekday', 'weekend', 'holiday', 'all']).nullable().optional(),
  days: short.nullable().optional(),
  children: detail.nullable().optional(),
  extra_bed: detail.nullable().optional(),
  cancellation: detail.nullable().optional(),
  inclusions: detail.nullable().optional(),
  other: detail.nullable().optional(),
});
const rateSchema = z.strictObject({
  room: short.nullable(),
  price: money.nullable(),
  original_price: money.nullable().default(null),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  unit: short.nullable(),
  stay_start: dateSchema.nullable(),
  stay_end: dateSchema.nullable(),
  conditions: conditionFields.default({}),
}).refine(rate => !rate.stay_start || !rate.stay_end || rate.stay_end >= rate.stay_start, 'Invalid stay period');
const proposalFields = z.strictObject({
  property: short.nullable().optional(),
  location: short.nullable().optional(),
  title: short.nullable().optional(),
  kind: kind.optional(),
  promo_type: promoTypeSchema.nullable().optional(),
  status: promotionStatus.optional(),
  verification: confirmation.exclude(['verified']).optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  booking_start: dateSchema.nullable().optional(),
  booking_end: dateSchema.nullable().optional(),
  stay_start: dateSchema.nullable().optional(),
  stay_end: dateSchema.nullable().optional(),
  conditions: conditionFields.optional(),
  rates: z.array(rateSchema).max(30).optional(),
}).refine(item => !item.stay_start || !item.stay_end || item.stay_end >= item.stay_start, 'Invalid stay period');
const evidence = z.strictObject({
  message_id: idSchema,
  attachment_id: idSchema.optional(),
  excerpt: z.string().trim().min(1).max(380),
});
const proposal = z.strictObject({
  promotion_id: idSchema.optional(),
  expected_version: idSchema.optional(),
  fields: proposalFields,
  sources: z.array(evidence).min(1).max(12),
});
const result = z.strictObject({
  message_id: idSchema,
  disposition: z.enum(['relevant','irrelevant','needs_review','needs_image']),
  reason: short.optional(),
});
export const batchId = z.uuid();
export const submissionSchema = z.strictObject({
  batch_id: batchId,
  results: z.array(result).min(1).max(30),
  promotions: z.array(proposal).max(25),
  // Verbatim offer posts: which messages form one post as the partner sent it, and its label. No text from the model.
  offer_posts: z.array(offerPostInput).max(10).optional(),
});

function batchData(db, id) {
  const run = db.prepare('SELECT id,status,expires_at,extractor,queue FROM processing_runs WHERE id=?').get(id);
  const rows = db.prepare(`SELECT b.message_id,b.revision FROM batch_messages b JOIN messages m ON m.id=b.message_id
    WHERE b.run_id=? ORDER BY COALESCE(m.sent_at,m.collected_at),m.id`).all(id);
  const request = db.prepare("SELECT reason,requested_by FROM image_requests WHERE message_id=? AND revision=? AND status='waiting'");
  const messages = rows.map(row => {
    const message = messageById(db, row.message_id);
    if (!message || message.revision !== row.revision) return null;
    // A lease from the image queue stays valid only while the wait still applies to this revision.
    const waiting = run?.queue === 'image' ? request.get(row.message_id, row.revision) : null;
    if (run?.queue === 'image' && run.status !== 'complete' && (!waiting || message.processing_status !== 'awaiting_image')) return null;
    return { ...message, attachments: attachmentsFor(db, message.id).map(item => ({
      id: item.id, kind: item.kind, name: item.name, download_status: item.download_status, ocr_status: item.ocr_status,
    })), ...(waiting ? { image_request: waiting } : {}) };
  });
  return { ...run, messages };
}

// `queue` is 'pending' for the normal backlog or 'image' for messages waiting for a model that can read images.
// Each engine resumes only its own lease for that queue; a message leased by another engine is never handed out twice.
export function claimBatch(db, { limit = 8, extractor = 'codex', queue = 'pending' } = {}) {
  analysisQueue.parse(queue);
  return transaction(db, () => {
    const time = now();
    db.prepare(`UPDATE processing_runs SET status='expired',finished_at=? WHERE
      status IN ('open','staged') AND expires_at<=?`).run(time, time);
    let active = db.prepare(`SELECT id FROM processing_runs WHERE status IN ('open','staged') AND extractor IS ? AND queue=?
      ORDER BY started_at LIMIT 1`).get(extractor, queue);
    if (active) {
      const data = batchData(db, active.id);
      if (data.messages.length && data.messages.every(Boolean)) return data;
      db.prepare("UPDATE processing_runs SET status='invalidated',finished_at=? WHERE id=?").run(time, active.id);
      active = null;
    }
    const leased = `m.id NOT IN (SELECT b.message_id FROM batch_messages b JOIN processing_runs r ON r.id=b.run_id
      WHERE r.status IN ('open','staged'))`;
    const source = queue === 'pending'
      ? `FROM messages m JOIN groups g ON g.id=m.group_id WHERE g.state='active' AND m.processing_status='pending' AND ${leased}`
      : `FROM messages m JOIN groups g ON g.id=m.group_id JOIN image_requests q ON q.message_id=m.id AND q.revision=m.revision
        AND q.status='waiting' WHERE g.state='active' AND m.processing_status='awaiting_image' AND ${leased}`;
    // One group per batch, in sending order, so a program spread over a photo, its text and later edits stays together.
    const first = db.prepare(`SELECT m.group_id ${source} ORDER BY COALESCE(m.sent_at,m.collected_at),m.id LIMIT 1`).get();
    const pending = first ? db.prepare(`SELECT m.id,m.revision ${source} AND m.group_id=?
      ORDER BY COALESCE(m.sent_at,m.collected_at),m.id LIMIT ?`).all(first.group_id, limit) : [];
    if (!pending.length) return { id: null, messages: [] };
    const id = randomUUID();
    const expiry = new Date(Date.now() + 30 * 60000).toISOString();
    db.prepare(`INSERT INTO processing_runs(id,started_at,expires_at,status,extractor,queue)
      VALUES (?,?,?,'open',?,?)`).run(id, time, expiry, extractor, queue);
    for (const row of pending) db.prepare('INSERT INTO batch_messages VALUES (?,?,?)').run(id, row.id, row.revision);
    return batchData(db, id);
  });
}

// Does the text name this calendar day (1/12, 01-12, 1.12, 1 tháng 12, 2026-12-01 ...)?
export function mentionsDate(text, day) {
  if (!text) return false;
  const [, month, date] = day.split('-').map(Number);
  const folded = String(text).normalize('NFC').toLowerCase();
  return folded.includes(day) || new RegExp('(^|[^0-9])0?' + date + '\\s*[/.-]\\s*0?' + month + '(?![0-9])', 'u').test(folded) ||
    new RegExp('(^|[^0-9])0?' + date + '\\s*tháng\\s*0?' + month + '(?![0-9])', 'u').test(folded) ||
    // A range that writes its month once, as in "6-10.2.2027" or "28 – 30/4", names its first day too.
    new RegExp('(^|[^0-9./])0?' + date + '\\s*[-–]\\s*[0-9]{1,2}\\s*[/.]\\s*0?' + month + '(?![0-9])', 'u').test(folded) ||
    // "Tháng 12.2026" is the whole month: its first and last day are in the text.
    ((date === 1 || date === new Date(Date.UTC(Number(day.slice(0, 4)), month, 0)).getUTCDate()) &&
      new RegExp('tháng\\s*0?' + month + '\\s*(?:[/.-]|năm)\\s*' + day.slice(0, 4) + '(?![0-9])', 'u').test(folded));
}

function validateSubmission(db, input) {
  const batch = batchData(db, input.batch_id);
  if (batch.messages.some(message => !message)) throw new Error('BATCH_MESSAGE_CHANGED');
  const members = new Map(batch.messages.map(message => [message.id, message]));
  const results = new Map(input.results.map(item => [item.message_id, item]));
  if (results.size !== input.results.length || results.size !== members.size ||
      [...results.keys()].some(id => !members.has(id))) throw new Error('BATCH_RESULTS_MISMATCH');
  const vision = canSeeImages(batch.extractor);
  // A message reported as needing its original image is not evidence for anything in the same submission.
  const awaitingImage = new Set(input.results.filter(item => item.disposition === 'needs_image').map(item => {
    if (!item.reason) throw new Error('NEEDS_IMAGE_REASON_REQUIRED');
    return item.message_id;
  }));
  const used = new Set();
  const targets = new Set();
  const flat = text => (text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  const proposals = input.promotions.map(item => {
    if (!!item.promotion_id !== !!item.expected_version) throw new Error('EXPECTED_VERSION_REQUIRED');
    if (item.promotion_id && targets.has(item.promotion_id)) throw new Error('DUPLICATE_PROMOTION_TARGET');
    if (item.promotion_id) targets.add(item.promotion_id);
    if (Object.keys(item.fields).length === 0) throw new Error('EMPTY_PROMOTION');
    const sources = item.sources.map(source => {
      if (awaitingImage.has(source.message_id)) throw new Error('IMAGE_PENDING_EVIDENCE');
      const message = messageById(db, source.message_id);
      if (!message || message.recalled) throw new Error('EVIDENCE_NOT_AVAILABLE');
      const attachment = source.attachment_id &&
        attachmentsFor(db, message.id).find(file => file.id === source.attachment_id);
      if (source.attachment_id && !attachment) throw new Error('EVIDENCE_ATTACHMENT_MISMATCH');
      const body = attachment ? attachmentText(db, attachment.id) : message.body;
      const unverifiedImage = !!attachment && attachment.kind === 'image' && attachment.download_status === 'stored' &&
        attachment.ocr_status !== 'complete';
      // Quoting what an image shows beyond its OCR needs an engine that saw the image; others report needs_image.
      if (unverifiedImage && !vision) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
      // Untranscribed or low-confidence images can be referenced visually, and stay flagged for human review.
      if (attachment && !body && !unverifiedImage) {
        throw new Error('EVIDENCE_NOT_AVAILABLE');
      }
      if (!unverifiedImage && (body ? !flat(body).includes(flat(source.excerpt)) : !attachment)) {
        throw new Error('EVIDENCE_EXCERPT_MISMATCH');
      }
      if (members.has(message.id)) {
        if (results.get(message.id).disposition === 'irrelevant') throw new Error('EVIDENCE_DISPOSITION_MISMATCH');
        used.add(message.id);
      }
      return { ...source, message, body, attachment_kind: attachment?.kind ?? null,
        unverified_image: !!attachment && attachment.ocr_status !== 'complete' };
    });
    const groupId = sources[0].message.group_id;
    // The day a message was sent is not the day booking opens: accept it only when the source itself names that date.
    const bookingStart = item.fields.booking_start;
    if (bookingStart && sources.some(source => source.message.sent_at && localDate(new Date(source.message.sent_at)) === bookingStart) &&
      !sources.some(source => mentionsDate(source.unverified_image ? source.excerpt : (source.body ?? source.excerpt), bookingStart))) {
      throw new Error('BOOKING_START_FROM_SEND_DATE');
    }
    // Two prices for the same room, unit and stay need a label telling them apart (day_type/days, guests, inclusions...).
    const variants = new Map();
    for (const rate of item.fields.rates ?? []) {
      const key = json(canonical({ room: rate.room, unit: rate.unit, currency: rate.currency, stay_start: rate.stay_start,
        stay_end: rate.stay_end, conditions: rate.conditions ?? {} }));
      if (variants.has(key) && variants.get(key) !== rate.price) throw new Error('RATE_VARIANT_UNLABELED');
      variants.set(key, rate.price);
      // Holiday prices apply to named holidays; one row spanning months reads as if they applied to the whole period.
      if (rate.conditions?.day_type === 'holiday' && rate.stay_start && rate.stay_end &&
          (Date.parse(rate.stay_end) - Date.parse(rate.stay_start)) / 86400000 + 1 > 16) throw new Error('HOLIDAY_RATE_SPAN_TOO_LONG');
    }
    if (sources.some(source => source.message.group_id !== groupId) ||
        !sources.some(source => members.has(source.message_id))) throw new Error('EVIDENCE_SCOPE_MISMATCH');
    return { ...item, groupId, sources };
  });
  const offers = validateOfferPosts(db, input.offer_posts, { members, results });
  for (const messageId of offers.used) used.add(messageId);
  proposals.offerPosts = offers.posts;
  for (const item of input.results) {
    if (item.disposition === 'relevant' && !used.has(item.message_id)) throw new Error('RELEVANT_RESULT_REQUIRES_EVIDENCE');
    if (item.disposition === 'needs_review' && !item.reason) throw new Error('REVIEW_REASON_REQUIRED');
  }
  return proposals;
}

// `engine` is the identity the analysis runner gave this MCP process; only the engine that claimed a batch may submit it.
export function submitBatch(db, input, { engine = null } = {}) {
  return transaction(db, () => {
    const payload = json(input);
    const run = db.prepare('SELECT status,submission,expires_at,extractor FROM processing_runs WHERE id=?').get(input.batch_id);
    if (!run || !['open','staged','complete'].includes(run.status)) throw new Error('BATCH_NOT_AVAILABLE');
    if (engine && run.extractor && engine !== run.extractor) throw new Error('BATCH_ENGINE_MISMATCH');
    if (run.submission === payload && run.status === 'complete') return { status: 'complete', id: input.batch_id };
    if (run.expires_at <= now()) throw new Error('BATCH_EXPIRED');
    if (run.status !== 'open' && run.submission !== payload) throw new Error('BATCH_SUBMISSION_CONFLICT');
    validateSubmission(db, input);
    db.prepare("UPDATE processing_runs SET status='staged',submission=? WHERE id=?").run(payload, input.batch_id);
    return { status: 'staged', id: input.batch_id };
  });
}

const empty = {
  property: null, location: null, title: null, kind: 'promotion', promo_type: null, status: 'unknown',
  verification: 'needs_review', confidence: null, booking_start: null, booking_end: null,
  stay_start: null, stay_end: null, conditions: {}, rates: [],
};
const columns = ['property','location','title','kind','promo_type','status','verification','confidence',
  'booking_start','booking_end','stay_start','stay_end','conditions'];

function asValue(row, db) {
  const value = Object.fromEntries(columns.map(key => [key, row[key] ?? null]));
  value.conditions = parse(row.conditions);
  value.rates = db.prepare(`SELECT room,price,original_price,currency,unit,stay_start,stay_end,conditions
    FROM promotion_rates WHERE promotion_id=? ORDER BY id`).all(row.id)
    .map(rate => ({ ...rate, conditions: parse(rate.conditions) }));
  return value;
}

function review(db, run, reason, { message, promotionId = null, proposal: value = null }, time) {
  db.prepare(`INSERT INTO review_items(run_id,message_id,promotion_id,reason,proposal,created_at)
    VALUES (?,?,?,?,?,?)`).run(run, message, promotionId, reason, value && json(value), time);
}

function linkEvidence(db, promotionId, sources) {
  const insert = db.prepare(`INSERT OR IGNORE INTO promotion_sources
    (promotion_id,message_id,revision,attachment_id,excerpt) VALUES(?,?,?,?,?)`);
  for (const source of sources) {
    insert.run(promotionId, source.message_id, source.message.revision, source.attachment_id ?? null, source.excerpt);
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
const equal = (a, b) => json(canonical(a)) === json(canonical(b));

// With `deferImages` (an engine that cannot see images), a price or condition that the OCR text does not prove sends the
// image messages behind it to the image queue instead of a review item: a vision engine can still read them.
function writePromotion(db, run, item, time, batchIds, { deferImages = false } = {}) {
  let previous = item.promotion_id && db.prepare('SELECT * FROM promotions WHERE id=?').get(item.promotion_id);
  const signal = item.sources.filter(source => batchIds.has(source.message_id)).map(source => source.message)
    .sort((a, b) => (b.sent_at ?? b.collected_at).localeCompare(a.sent_at ?? a.collected_at) || b.id - a.id)[0];
  const signalTime = signal.sent_at ?? signal.collected_at;
  const mark = reason => {
    review(db, run, reason, {
      message: signal.id, promotionId: previous?.group_id === item.groupId ? previous.id : null,
      proposal: { fields: item.fields, sources: item.sources.map(s => ({
        message_id: s.message_id, revision: s.message.revision, excerpt: s.excerpt, attachment_id: s.attachment_id,
      })) },
    }, time);
    return 'review';
  };
  if (item.promotion_id && previous?.group_id !== item.groupId) return mark('promotion_scope_mismatch');
  if (previous && previous.version !== item.expected_version) return mark('promotion_version_conflict');
  if (previous && (signalTime < previous.source_order_at ||
      (signalTime === previous.source_order_at && signal.id < previous.source_order_id))) {
    return mark('older_message_than_current_version');
  }
  const old = previous ? asValue(previous, db) : empty;
  const fields = { ...old, ...item.fields, conditions: { ...old.conditions, ...item.fields.conditions } };
  const groupMetadata = db.prepare('SELECT metadata FROM groups WHERE id=?').get(item.groupId)?.metadata;
  const property = groupMetadata && parse(groupMetadata).property;
  if (fields.booking_start && fields.booking_end && fields.booking_end < fields.booking_start) return mark('invalid_booking_period');
  if (fields.stay_start && fields.stay_end && fields.stay_end < fields.stay_start) return mark('invalid_stay_period');
  if (fields.conditions.offer_valid_from && fields.conditions.offer_valid_through &&
    fields.conditions.offer_valid_through < fields.conditions.offer_valid_from) return mark('invalid_offer_period');
  if (!previous && !fields.property && !fields.title) return mark('promotion_identity_missing');
  const evidenceIssue = priceEvidenceIssue(fields, previous && old, item.sources, property);
  if (evidenceIssue) {
    const images = deferImages ? item.sources.filter(source => source.attachment_kind === 'image' && batchIds.has(source.message_id)) : [];
    if (images.length) return { defer: images.map(source => [source.message_id, 'evidence:' + evidenceIssue]) };
    return mark(evidenceIssue);
  }
  if (matchesGroupProperty(fields.property, property)) {
    fields.property = property.name;
    fields.location ??= typeof property.location === 'string' ? property.location : null;
  }
  if (item.sources.some(source => source.unverified_image) || !fields.property || !fields.title ||
      (fields.rates.some(rate => rate.price !== null && (!rate.unit || !rate.currency)))) {
    fields.verification = 'needs_review';
  }
  if (previous?.verification === 'verified' && !equal(old, { ...fields, verification: old.verification })) {
    return mark('verified_promotion_conflict');
  }
  if (previous?.verification === 'verified') fields.verification = 'verified';
  if (!previous) {
    const candidates = db.prepare(`SELECT * FROM promotions WHERE group_id=? AND property IS ? AND title IS ?
      AND booking_start IS ? AND booking_end IS ? ORDER BY id DESC LIMIT 50`)
      .all(item.groupId, fields.property, fields.title, fields.booking_start, fields.booking_end);
    for (const candidate of candidates) {
      if (!equal(asValue(candidate, db), fields)) continue;
      const seen = db.prepare('SELECT 1 FROM promotion_sources WHERE promotion_id=? AND message_id=?');
      if (!item.sources.some(source => seen.get(candidate.id, source.message_id))) return mark('possible_duplicate');
      previous = candidate;
      break;
    }
  }
  if (previous && equal(asValue(previous, db), fields)) {
    linkEvidence(db, previous.id, item.sources);
    db.prepare(`UPDATE promotions SET source_order_at=?,source_order_id=? WHERE id=?
      AND (source_order_at<? OR (source_order_at=? AND source_order_id<?))`)
      .run(signalTime, signal.id, previous.id, signalTime, signalTime, signal.id);
    return 'unchanged';
  }
  const version = previous ? previous.version + 1 : 1;
  const hasM8 = hasPropertiesTable(db) && hasColumn(db, 'promotions', 'property_id');
  let propertyId = previous?.property_id ?? null;
  if (hasM8 && fields.property && (!propertyId || (previous && (fields.property !== old.property || fields.location !== old.location)))) {
    propertyId = ensureProperty(db, { name: fields.property, province_city: fields.location })?.id ?? propertyId;
  }
  const writeCols = hasM8 ? [...columns, 'property_id'] : columns.filter(key => !['promo_type','stay_start','stay_end'].includes(key));
  const values = writeCols.map(key => key === 'conditions' ? json(fields[key]) : key === 'property_id' ? propertyId : fields[key]);
  let promotionId = previous?.id;
  if (previous) {
    db.prepare(`UPDATE promotions SET ${writeCols.map(key => key + '=?').join(',')},
      updated_at=?,version=?,source_order_at=?,source_order_id=? WHERE id=?`)
      .run(...values, time, version, signalTime, signal.id, promotionId);
    db.prepare('DELETE FROM promotion_rates WHERE promotion_id=?').run(promotionId);
  } else {
    promotionId = Number(db.prepare(`INSERT INTO promotions
      (group_id,supplier,${writeCols.join(',')},created_at,updated_at,version,source_order_at,source_order_id)
      VALUES (?,?,${writeCols.map(() => '?').join(',')},?,?,?,?,?)`).run(
      item.groupId, signal.supplier, ...values, time, time, version, signalTime, signal.id).lastInsertRowid);
  }
  const insertRate = db.prepare(`INSERT INTO promotion_rates(promotion_id,room,price,
    original_price,currency,unit,stay_start,stay_end,conditions) VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const rate of fields.rates) {
    insertRate.run(promotionId, rate.room, rate.price, rate.original_price, rate.currency, rate.unit,
      rate.stay_start, rate.stay_end, json(rate.conditions));
  }
  linkEvidence(db, promotionId, item.sources);
  const prices = value => ({
    rates: value.rates.map(({ room, price, original_price, currency, unit }) =>
      ({ room, price, original_price, currency, unit })),
    discount_percent: value.conditions.discount_percent ?? null,
  });
  const change = !previous ? 'created' : old.status !== fields.status ? 'status'
    : !equal(prices(old), prices(fields)) ? 'price' : 'terms';
  db.prepare('INSERT INTO promotion_versions VALUES (?,?,?,?,?,?)')
    .run(promotionId, version, time, run, change, json(fields));
  return change;
}

export function completeBatch(db, id, { engine = null } = {}) {
  return transaction(db, () => {
    const run = db.prepare('SELECT * FROM processing_runs WHERE id=?').get(id);
    if (engine && run?.extractor && engine !== run.extractor) throw new Error('BATCH_ENGINE_MISMATCH');
    if (run?.status === 'complete') return parse(run.summary);
    if (run?.status !== 'staged' || run.expires_at <= now()) throw new Error('BATCH_NOT_STAGED');
    const input = parse(run.submission);
    const proposals = validateSubmission(db, input);
    const vision = canSeeImages(run.extractor);
    const batchIds = new Set(input.results.map(item => item.message_id));
    const revisions = new Map(db.prepare('SELECT message_id,revision FROM batch_messages WHERE run_id=?').all(id)
      .map(row => [row.message_id, row.revision]));
    const time = now();
    const summary = { id, processed: 0, new: 0, updated: 0, reviews: 0, awaiting_image: 0, offer_posts: 0 };
    // Messages this engine could not settle without the original image: they wait for a vision engine.
    const deferred = new Map(input.results.filter(item => item.disposition === 'needs_image' && !vision)
      .map(item => [item.message_id, item.reason]));
    for (const item of proposals) {
      const outcome = writePromotion(db, id, item, time, batchIds, { deferImages: !vision });
      if (outcome?.defer) {
        for (const [messageId, reason] of outcome.defer) if (!deferred.has(messageId)) deferred.set(messageId, reason);
      } else if (outcome === 'created') summary.new++;
      else if (outcome === 'review') summary.reviews++;
      else if (outcome !== 'unchanged') summary.updated++;
    }
    summary.offer_posts = saveOfferPosts(db, proposals.offerPosts, { runId: id, engine: run.extractor, time }).saved;
    const mark = db.prepare("UPDATE messages SET processing_status='processed',processed_at=? WHERE id=?");
    const wait = db.prepare("UPDATE messages SET processing_status='awaiting_image',processed_at=NULL WHERE id=?");
    const request = db.prepare(`INSERT INTO image_requests(message_id,revision,reason,requested_by,request_run,requested_at,status)
      VALUES (?,?,?,?,?,?,'waiting') ON CONFLICT(message_id,revision) DO UPDATE SET reason=excluded.reason,
      requested_by=excluded.requested_by,request_run=excluded.request_run,requested_at=excluded.requested_at,status='waiting',
      resolved_by=NULL,resolve_run=NULL,resolved_at=NULL`);
    const settle = db.prepare(`UPDATE image_requests SET status=?,resolved_by=?,resolve_run=?,resolved_at=?
      WHERE message_id=? AND revision=? AND status='waiting'`);
    for (const item of input.results) {
      if (deferred.has(item.message_id)) {
        wait.run(item.message_id);
        request.run(item.message_id, revisions.get(item.message_id), deferred.get(item.message_id).slice(0, 250), run.extractor, id, time);
        summary.awaiting_image++;
        continue;
      }
      // A vision engine that still cannot read the image hands the message to a person.
      const unreadable = item.disposition === 'needs_image';
      if (item.disposition === 'needs_review' || unreadable) {
        review(db, id, unreadable ? 'image_unreadable: ' + item.reason : (item.reason ?? 'needs_review'), { message: item.message_id }, time);
        summary.reviews++;
      }
      mark.run(time, item.message_id);
      summary.processed++;
      if (run.queue === 'image') {
        settle.run(item.disposition === 'needs_review' || unreadable ? 'needs_review' : 'resolved', run.extractor, id, time,
          item.message_id, revisions.get(item.message_id));
      }
    }
    db.prepare("UPDATE processing_runs SET status='complete',finished_at=?,summary=? WHERE id=?")
      .run(time, json(summary), id);
    return summary;
  });
}

export function aiAllowed(db, groupId) {
  if (setting(db, 'mode') !== 'live') return true;
  const approved = new Set(setting(db, 'ai_groups', []));
  const denied = new Set(setting(db, 'ai_denied_groups', []));
  const approveTracked = setting(db, 'ai_approve_tracked', false) === true;
  const active = db.prepare("SELECT id,open_approved FROM groups WHERE state='active' AND (? IS NULL OR id=?)")
    .all(groupId ?? null,groupId ?? null);
  return active.length > 0 && active.every(group => group.open_approved && !denied.has(group.id) &&
    (approveTracked || approved.has(group.id)));
}

export function ensureAiAllowed(db, groupId) {
  if (!aiAllowed(db,groupId)) throw new Error('PARTNER_AI_APPROVAL_REQUIRED');
}

const promotionDeadlines = `WITH dated AS (
    SELECT p.*, COALESCE(MIN(booking_end, json_extract(conditions,'$.offer_valid_through')),
      booking_end, json_extract(conditions,'$.offer_valid_through')) AS expires_on
    FROM promotions p
  ), effective AS (
    SELECT dated.*, CASE WHEN expires_on < ? THEN 'expired' ELSE status END AS effective_status
    FROM dated
  )`;

export function queryPromotions(db, filters = {}) {
  const { groupId, id, property, location, status, includeExpired = false, archived = false,
    expiresFrom, expiresBy, maxPrice, currency, after = 0, limit = 20, asOf = localDate() } = filters;
  const like = value => value ? '%' + value.replace(/[\\%_]/g, '\\$&') + '%' : null;
  return db.prepare(`${promotionDeadlines}
    SELECT p.*, a.archived_at FROM effective p JOIN groups g ON g.id=p.group_id
    LEFT JOIN promotion_archives a ON a.promotion_id=p.id
    WHERE g.state='active' AND p.id>? AND (? IS NULL OR p.id=?) AND (? IS NULL OR p.group_id=?)
      AND (? IS NULL OR p.property LIKE ? ESCAPE '\\') AND (? IS NULL OR p.location LIKE ? ESCAPE '\\')
      AND (a.promotion_id IS NOT NULL)=?
      AND (? OR p.effective_status!='expired')
      AND (? IS NULL OR p.effective_status=?) AND (? IS NULL OR p.expires_on>=?) AND (? IS NULL OR p.expires_on<=?)
      AND ((? IS NULL AND ? IS NULL) OR EXISTS (SELECT 1 FROM promotion_rates r WHERE r.promotion_id=p.id
        AND (? IS NULL OR r.price<=?) AND (? IS NULL OR r.currency=?)))
    ORDER BY p.id LIMIT ?`).all(asOf, after, id ?? null, id ?? null, groupId ?? null, groupId ?? null,
    property ?? null, like(property), location ?? null, like(location), Number(archived),
    Number(archived || includeExpired || status === 'expired'), status ?? null, status ?? null,
    expiresFrom ?? null, expiresFrom ?? null, expiresBy ?? null, expiresBy ?? null,
    maxPrice ?? null, currency ?? null, maxPrice ?? null,
    maxPrice ?? null, currency ?? null, currency ?? null, limit).map(row => ({
    id: row.id, group_id: row.group_id, supplier: row.supplier, property_id: row.property_id ?? null, version: row.version,
    updated_at: row.updated_at, ...asValue(row, db), status: row.effective_status, expires_on: row.expires_on,
    archived_at: row.archived_at,
  }));
}

export function promotionHistory(db, id, { beforeVersion = Number.MAX_SAFE_INTEGER, limit = 10 } = {}) {
  const exists = db.prepare(`SELECT 1 FROM promotions p JOIN groups g ON g.id=p.group_id
    WHERE p.id=? AND g.state='active'`).get(id);
  if (!exists) throw new Error('PROMOTION_NOT_AVAILABLE');
  const rows = db.prepare(`SELECT version,recorded_at,change_type,snapshot FROM promotion_versions
    WHERE promotion_id=? AND version<? ORDER BY version DESC LIMIT ?`).all(id, beforeVersion, limit);
  const sources = db.prepare(`SELECT s.message_id,s.revision,s.attachment_id,s.excerpt,m.group_id,m.sent_at
    FROM promotion_sources s JOIN messages m ON m.id=s.message_id JOIN groups g ON g.id=m.group_id
    WHERE s.promotion_id=? AND g.state='active' ORDER BY s.id DESC LIMIT 30`).all(id);
  return { versions: rows.map(row => ({ ...row, snapshot: parse(row.snapshot) })), sources };
}

export function archiveExpiredPromotion(db, id, expectedVersion, asOf = localDate()) {
  return transaction(db, () => {
    const row = db.prepare(`${promotionDeadlines}
      SELECT version, effective_status FROM effective WHERE id=?`).get(asOf, id);
    if (!row) throw new Error('PROMOTION_NOT_AVAILABLE');
    if (row.version !== expectedVersion) throw new Error('PROMOTION_VERSION_CONFLICT');
    if (row.effective_status !== 'expired') throw new Error('PROMOTION_NOT_EXPIRED');
    db.prepare('INSERT OR IGNORE INTO promotion_archives VALUES(?,?)').run(id, now());
  });
}

export function restoreArchivedPromotion(db, id) {
  const result = db.prepare('DELETE FROM promotion_archives WHERE promotion_id=?').run(id);
  if (!result.changes) throw new Error('PROMOTION_NOT_ARCHIVED');
}

export function verifyPromotion(db, id, expectedVersion) {
  return transaction(db, () => {
    const row = db.prepare(`SELECT p.* FROM promotions p JOIN groups g ON g.id=p.group_id
      WHERE p.id=? AND g.state='active'`).get(id);
    if (!row || row.version !== expectedVersion) throw new Error('PROMOTION_VERSION_CONFLICT');
    if (row.verification === 'verified') return;
    const time = now();
    const version = row.version + 1;
    db.prepare("UPDATE promotions SET verification='verified',version=?,updated_at=? WHERE id=?").run(version, time, id);
    db.prepare('INSERT INTO promotion_versions VALUES(?,?,?,?,?,?)')
      .run(id, version, time, null, 'verified', json({ ...asValue(row, db), verification: 'verified' }));
  });
}

export function reviewItems(db, { after = 0, limit = 50 } = {}) {
  return db.prepare(`SELECT r.* FROM review_items r JOIN messages m ON m.id=r.message_id
    JOIN groups g ON g.id=m.group_id WHERE g.state='active' AND r.id>? ORDER BY r.id LIMIT ?`)
    .all(after, limit).map(row => ({...row, proposal: row.proposal ? parse(row.proposal) : null}));
}

export function bounds(from, through) {
  if (!from && through) throw new Error('FROM_DATE_REQUIRED');
  if (!from) return {};
  const [start, until] = dateWindow(from, through ?? from);
  return { from: start, until };
}

// Messages waiting for a model that can read images, for the dashboard and the analysis loop. A store opened before
// migration 7 has no image queue yet.
export function imageQueueSummary(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='image_requests'").get()) {
    return { available: false, waiting: 0, reasons: [], needsReview: 0 };
  }
  const rows = db.prepare(`SELECT q.reason FROM image_requests q JOIN messages m ON m.id=q.message_id AND m.revision=q.revision
    JOIN groups g ON g.id=m.group_id WHERE q.status='waiting' AND m.processing_status='awaiting_image' AND g.state='active'`).all();
  const counts = new Map();
  for (const { reason } of rows) {
    const label = reason.startsWith('evidence:') ? 'evidence' : reason.trim().slice(0, 160);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return {
    available: true, waiting: rows.length,
    reasons: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count })),
    needsReview: db.prepare("SELECT COUNT(*) AS n FROM image_requests WHERE status='needs_review'").get().n,
  };
}
