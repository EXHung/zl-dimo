import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { attachmentsFor, messageById, setting, transaction } from './database.mjs';
import { dateWindow, json, localDate, now, parse } from './runtime.mjs';
import { matchesGroupProperty, priceEvidenceIssue } from './price-evidence.mjs';

export const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const dateSchema = z.iso.date();
const short = z.string().trim().min(1).max(250);
const detail = z.string().trim().min(1).max(1200);
const money = z.number().int().nonnegative().max(1_000_000_000_000);
const confirmation = z.enum(['needs_review','unverified','verified']);
export const promotionStatus = z.enum(['active','sold_out','stop_sell','cancelled','expired','unknown']);
const kind = z.enum(['promotion','rate_sheet','price_update','availability','conditions','other']);
const conditionFields = z.strictObject({
  discount_percent: z.number().positive().max(100).nullable().optional(),
  offer_valid_from: dateSchema.nullable().optional(),
  offer_valid_through: dateSchema.nullable().optional(),
  minimum_guests: z.number().int().positive().max(10000).nullable().optional(),
  taxes_fees: detail.nullable().optional(),
  excluded_days: z.array(short).max(30).nullable().optional(),
  weekend_surcharge: detail.nullable().optional(),
  holiday_surcharge: detail.nullable().optional(),
  guest_count: z.number().int().positive().max(100).nullable().optional(),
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
  status: promotionStatus.optional(),
  verification: confirmation.exclude(['verified']).optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  booking_start: dateSchema.nullable().optional(),
  booking_end: dateSchema.nullable().optional(),
  conditions: conditionFields.optional(),
  rates: z.array(rateSchema).max(30).optional(),
});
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
  disposition: z.enum(['relevant','irrelevant','needs_review']),
  reason: short.optional(),
});
export const batchId = z.uuid();
export const submissionSchema = z.strictObject({
  batch_id: batchId,
  results: z.array(result).min(1).max(30),
  promotions: z.array(proposal).max(25),
});

function batchData(db, id) {
  const run = db.prepare('SELECT id,status,expires_at FROM processing_runs WHERE id=?').get(id);
  const rows = db.prepare('SELECT message_id,revision FROM batch_messages WHERE run_id=? ORDER BY message_id').all(id);
  const messages = rows.map(row => {
    const message = messageById(db, row.message_id);
    if (!message || message.revision !== row.revision) return null;
    return { ...message, attachments: attachmentsFor(db, message.id).map(item => ({
      id: item.id, kind: item.kind, download_status: item.download_status, ocr_status: item.ocr_status,
    })) };
  });
  return { ...run, messages };
}

export function claimBatch(db, { limit = 8, extractor = 'codex' } = {}) {
  return transaction(db, () => {
    const time = now();
    db.prepare(`UPDATE processing_runs SET status='expired',finished_at=? WHERE
      status IN ('open','staged') AND expires_at<=?`).run(time, time);
    let active = db.prepare("SELECT id FROM processing_runs WHERE status IN ('open','staged') LIMIT 1").get();
    if (active) {
      const data = batchData(db, active.id);
      if (data.messages.every(Boolean)) return data;
      db.prepare("UPDATE processing_runs SET status='invalidated',finished_at=? WHERE id=?").run(time, active.id);
      active = null;
    }
    const pending = db.prepare(`SELECT m.id,m.revision FROM messages m JOIN groups g ON g.id=m.group_id
      WHERE g.state='active' AND m.processing_status='pending' ORDER BY m.id LIMIT ?`).all(limit);
    if (!pending.length) return { id: null, messages: [] };
    const id = randomUUID();
    const expiry = new Date(Date.now() + 30 * 60000).toISOString();
    db.prepare(`INSERT INTO processing_runs(id,started_at,expires_at,status,extractor)
      VALUES (?,?,?,'open',?)`).run(id, time, expiry, extractor);
    for (const row of pending) db.prepare('INSERT INTO batch_messages VALUES (?,?,?)').run(id, row.id, row.revision);
    return batchData(db, id);
  });
}

function validateSubmission(db, input) {
  const batch = batchData(db, input.batch_id);
  if (batch.messages.some(message => !message)) throw new Error('BATCH_MESSAGE_CHANGED');
  const members = new Map(batch.messages.map(message => [message.id, message]));
  const results = new Map(input.results.map(item => [item.message_id, item]));
  if (results.size !== input.results.length || results.size !== members.size ||
      [...results.keys()].some(id => !members.has(id))) throw new Error('BATCH_RESULTS_MISMATCH');
  const used = new Set();
  const targets = new Set();
  const flat = text => (text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  const proposals = input.promotions.map(item => {
    if (!!item.promotion_id !== !!item.expected_version) throw new Error('EXPECTED_VERSION_REQUIRED');
    if (item.promotion_id && targets.has(item.promotion_id)) throw new Error('DUPLICATE_PROMOTION_TARGET');
    if (item.promotion_id) targets.add(item.promotion_id);
    if (Object.keys(item.fields).length === 0) throw new Error('EMPTY_PROMOTION');
    const sources = item.sources.map(source => {
      const message = messageById(db, source.message_id);
      if (!message || message.recalled) throw new Error('EVIDENCE_NOT_AVAILABLE');
      const attachment = source.attachment_id &&
        attachmentsFor(db, message.id).find(file => file.id === source.attachment_id);
      if (source.attachment_id && !attachment) throw new Error('EVIDENCE_ATTACHMENT_MISMATCH');
      const body = attachment ? attachment.ocr_text : message.body;
      // Untranscribed images can be referenced, but their excerpts always require human review.
      if (attachment && !body && (attachment.kind !== 'image' || attachment.download_status !== 'stored')) {
        throw new Error('EVIDENCE_NOT_AVAILABLE');
      }
      if (body ? !flat(body).includes(flat(source.excerpt)) : !attachment) throw new Error('EVIDENCE_EXCERPT_MISMATCH');
      if (members.has(message.id)) {
        if (results.get(message.id).disposition === 'irrelevant') throw new Error('EVIDENCE_DISPOSITION_MISMATCH');
        used.add(message.id);
      }
      return { ...source, message, unverified_image: !!attachment && attachment.ocr_status !== 'complete' };
    });
    const groupId = sources[0].message.group_id;
    if (sources.some(source => source.message.group_id !== groupId) ||
        !sources.some(source => members.has(source.message_id))) throw new Error('EVIDENCE_SCOPE_MISMATCH');
    return { ...item, groupId, sources };
  });
  for (const item of input.results) {
    if (item.disposition === 'relevant' && !used.has(item.message_id)) throw new Error('RELEVANT_RESULT_REQUIRES_EVIDENCE');
    if (item.disposition === 'needs_review' && !item.reason) throw new Error('REVIEW_REASON_REQUIRED');
  }
  return proposals;
}

export function submitBatch(db, input) {
  return transaction(db, () => {
    const payload = json(input);
    const run = db.prepare('SELECT status,submission,expires_at FROM processing_runs WHERE id=?').get(input.batch_id);
    if (!run || !['open','staged','complete'].includes(run.status)) throw new Error('BATCH_NOT_AVAILABLE');
    if (run.submission === payload && run.status === 'complete') return { status: 'complete', id: input.batch_id };
    if (run.expires_at <= now()) throw new Error('BATCH_EXPIRED');
    if (run.status !== 'open' && run.submission !== payload) throw new Error('BATCH_SUBMISSION_CONFLICT');
    validateSubmission(db, input);
    db.prepare("UPDATE processing_runs SET status='staged',submission=? WHERE id=?").run(payload, input.batch_id);
    return { status: 'staged', id: input.batch_id };
  });
}

const empty = {
  property: null, location: null, title: null, kind: 'promotion', status: 'unknown',
  verification: 'needs_review', confidence: null, booking_start: null, booking_end: null,
  conditions: {}, rates: [],
};
const columns = ['property','location','title','kind','status','verification','confidence','booking_start','booking_end','conditions'];

function asValue(row, db) {
  const value = Object.fromEntries(columns.map(key => [key, row[key]]));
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

function writePromotion(db, run, item, time, batchIds) {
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
  if (fields.conditions.offer_valid_from && fields.conditions.offer_valid_through &&
    fields.conditions.offer_valid_through < fields.conditions.offer_valid_from) return mark('invalid_offer_period');
  if (!previous && !fields.property && !fields.title) return mark('promotion_identity_missing');
  const evidenceIssue = priceEvidenceIssue(fields, previous && old, item.sources, property);
  if (evidenceIssue) return mark(evidenceIssue);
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
  const values = columns.map(key => key === 'conditions' ? json(fields[key]) : fields[key]);
  let promotionId = previous?.id;
  if (previous) {
    db.prepare(`UPDATE promotions SET ${columns.map(key => key + '=?').join(',')},
      updated_at=?,version=?,source_order_at=?,source_order_id=? WHERE id=?`)
      .run(...values, time, version, signalTime, signal.id, promotionId);
    db.prepare('DELETE FROM promotion_rates WHERE promotion_id=?').run(promotionId);
  } else {
    promotionId = Number(db.prepare(`INSERT INTO promotions
      (group_id,supplier,${columns.join(',')},created_at,updated_at,version,source_order_at,source_order_id)
      VALUES (?,?,${columns.map(() => '?').join(',')},?,?,?,?,?)`).run(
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

export function completeBatch(db, id) {
  return transaction(db, () => {
    const run = db.prepare('SELECT * FROM processing_runs WHERE id=?').get(id);
    if (run?.status === 'complete') return parse(run.summary);
    if (run?.status !== 'staged' || run.expires_at <= now()) throw new Error('BATCH_NOT_STAGED');
    const input = parse(run.submission);
    const proposals = validateSubmission(db, input);
    const batchIds = new Set(input.results.map(item => item.message_id));
    const time = now();
    const summary = { id, processed: input.results.length, new: 0, updated: 0, reviews: 0 };
    for (const item of proposals) {
      const outcome = writePromotion(db, id, item, time, batchIds);
      if (outcome === 'created') summary.new++;
      else if (outcome === 'review') summary.reviews++;
      else if (outcome !== 'unchanged') summary.updated++;
    }
    const mark = db.prepare("UPDATE messages SET processing_status='processed',processed_at=? WHERE id=?");
    for (const item of input.results) {
      if (item.disposition === 'needs_review') {
        review(db, id, item.reason, { message: item.message_id }, time);
        summary.reviews++;
      }
      mark.run(time, item.message_id);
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
    id: row.id, group_id: row.group_id, supplier: row.supplier, version: row.version,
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
