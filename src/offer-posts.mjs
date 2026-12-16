// Verbatim offer posts: what a partner sent as an offer (not a TA, net or contract rate), copied word for word with its
// pictures and files, published to the DIMO "Ưu đãi" section for DIMO staff without a review step.
//
// The AI only says which messages form one post and labels it; the text is joined here from messages.body and the parts
// are the stored attachments, so nothing the model writes reaches DIMO. Instead of a review, automatic gates decide:
// the conversation must be switched on by the operator, the label must be an offer with confidence ≥ 0.85, no sign of an
// agent-only rate, no spreadsheet, not expired; a 15-minute hold lets an edit or recall settle and lets the operator stop it.
// Logs carry ids, codes and states only, never a key or the post text.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { loadAttachment, replaceStoredImage, setSetting, setting, transaction } from './database.mjs';
import { dimoHotelHold } from './hotel-names.mjs';
import { offerPlaces, postOnHiddenHotel } from './offer-places.mjs';
import { sniffImage } from './photo-images.mjs';
import { hasTable, propertyRef } from './properties.mjs';
import { fold, json, localDate, now, parse, privateDirectory } from './runtime.mjs';

export const OFFER_SCOPE = 'offers:publish';
export const OFFER_HOLD_MINUTES = 15;
export const OFFER_MIN_CONFIDENCE = 0.85;
export const OFFER_MAX_GAP_MINUTES = 10;
export const OFFER_MAX_SPAN_MINUTES = 120;
export const OFFER_INCOMPLETE_HOURS = 6;
export const OFFER_EXPIRE_DAYS = 30;
export const OFFER_TEXT_MAX = 20_000;
export const OFFER_MEDIA_MAX = 30;
export const OFFER_IMAGE_MAX = 15 * 1024 * 1024;
export const OFFER_FILE_MAX = 25 * 1024 * 1024;
export const offerLabels = ['offer_post', 'ta_rate', 'net_rate', 'contract_rate', 'rate_sheet', 'other'];

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const offerPostInput = z.strictObject({
  message_ids: z.array(id).min(1).max(20),
  exclude_attachment_ids: z.array(id).max(30).optional(),
  label: z.enum(offerLabels),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(300),
  hotel_hints: z.array(z.strictObject({
    property_id: id.optional(),
    name: z.string().trim().min(1).max(200),
    confidence: z.number().min(0).max(1),
  })).max(5).optional(),
  booking_to: z.iso.date().nullable().optional(),
  stay_to: z.iso.date().nullable().optional(),
});

const imageTypes = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/heic', 'heic'], ['image/heif', 'heif']]);
const fileTypes = new Map([
  ['application/pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
]);
const spreadsheetTypes = new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel',
  'text/csv', 'application/vnd.oasis.opendocument.spreadsheet']);
const extensionTypes = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', csv: 'text/csv',
  ods: 'application/vnd.oasis.opendocument.spreadsheet' };

// Signs that a text is an agent-only price list. These win over the AI label: the post is held for the operator.
const taSignals = [
  [/\bgia net\b|\bnet rate\b|\bnett? price\b/u, 'giá net'],
  [/\bgia ta\b|\bta rate\b|\bgia cho ta\b/u, 'giá TA'],
  [/\bgia dai l[yi]\b|\bchi gui dai l[yi]\b|\bdanh cho dai l[yi]\b/u, 'giá đại lý'],
  [/\bgia hop dong\b|\bcontract rate\b/u, 'giá hợp đồng'],
  [/\bhoa hong\b|\bcommission\b/u, 'hoa hồng'],
  [/\ballotment\b/u, 'allotment'],
  [/\bkhong (duoc )?(public|cong khai)\b|\bkhong (duoc )?dang( len| lai| tai)?\b(?!\s*k[yi])/u, 'không công khai'],
  [/\bnoi bo\b|\bconfidential\b|\binternal only\b/u, 'nội bộ'],
];

export function taSignal(text) {
  const folded = fold(String(text ?? ''));
  for (const [pattern, label] of taSignals) if (pattern.test(folded)) return label;
  return null;
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const minutes = n => n * 60_000;
const later = (time, ms) => new Date(Date.parse(time) + ms).toISOString();

function offerLog(dirs, entry) {
  if (!dirs?.logs) return;
  try {
    privateDirectory(dirs.logs);
    appendFileSync(join(dirs.logs, 'offer-posts.log'), json({ at: now(), ...entry }) + '\n', { mode: 0o600 });
  } catch {}
}

// ---------- Per-conversation switch ----------

export function offerPublishSetting(db, groupId) {
  const row = db.prepare('SELECT metadata,open_approved FROM groups WHERE id=?').get(groupId);
  const value = parse(row?.metadata ?? '{}')?.offer_publish ?? {};
  // Withdrawing the read approval switches publishing off too.
  return { enabled: value.enabled === true && Boolean(row?.open_approved), label: value.label ?? null, show_sender: value.show_sender !== false,
    enabled_at: value.enabled_at ?? null, updated_at: value.updated_at ?? null };
}

const publishInput = z.strictObject({
  groupId: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  label: z.string().trim().min(1).max(120).nullable().optional(),
  show_sender: z.boolean().optional(),
});

// The operator switches automatic publishing on for one approved group or contact. Posts sent before it was switched on
// stay local unless the operator publishes them one by one.
export function setOfferPublish(db, input) {
  const value = publishInput.parse(input);
  return transaction(db, () => {
    const group = db.prepare("SELECT id,name,metadata,open_approved,state FROM groups WHERE id=?").get(value.groupId);
    if (!group || group.state === 'removed') throw new Error('GROUP_NOT_FOUND');
    if (value.enabled && !group.open_approved) throw new Error('GROUP_READ_APPROVAL_REQUIRED');
    const metadata = parse(group.metadata ?? '{}') ?? {};
    const previous = metadata.offer_publish ?? {};
    const time = now();
    metadata.offer_publish = {
      ...previous,
      enabled: value.enabled,
      label: value.label === undefined ? (previous.label ?? null) : value.label,
      show_sender: value.show_sender ?? previous.show_sender ?? true,
      enabled_at: value.enabled ? (previous.enabled === true ? previous.enabled_at : time) : (previous.enabled_at ?? null),
      updated_at: time,
    };
    db.prepare('UPDATE groups SET metadata=?,updated_at=? WHERE id=?').run(json(metadata), time, group.id);
    return { groupId: group.id, ...offerPublishSetting(db, group.id) };
  });
}

// ---------- Validation of what the AI submits ----------

// Checks one submission's posts against the leased batch. Returns the normalized posts and the batch messages they use.
export function validateOfferPosts(db, posts, { members, results }) {
  const used = new Set();
  const seen = new Set();
  const normalized = (posts ?? []).map(item => {
    const ids = [...new Set(item.message_ids)];
    if (ids.length !== item.message_ids.length) throw new Error('OFFER_MESSAGE_TWICE');
    const rows = ids.map(messageId => db.prepare(`SELECT m.id,m.group_id,m.sender,m.sent_at,m.collected_at,m.recalled,m.revision,m.body
      FROM messages m JOIN groups g ON g.id=m.group_id WHERE m.id=? AND g.state='active'`).get(messageId));
    if (rows.some(row => !row || row.recalled)) throw new Error('EVIDENCE_NOT_AVAILABLE');
    rows.sort((a, b) => (a.sent_at ?? a.collected_at).localeCompare(b.sent_at ?? b.collected_at) || a.id - b.id);
    const groupId = rows[0].group_id;
    if (rows.some(row => row.group_id !== groupId)) throw new Error('OFFER_SCOPE_MISMATCH');
    if (!rows.some(row => members.has(row.id))) throw new Error('OFFER_SCOPE_MISMATCH');
    const senders = new Set(rows.map(row => row.sender).filter(Boolean));
    if (senders.size > 1) throw new Error('OFFER_SENDER_MISMATCH');
    const times = rows.map(row => Date.parse(row.sent_at ?? row.collected_at));
    for (let index = 1; index < times.length; index++) {
      if (times[index] - times[index - 1] > minutes(OFFER_MAX_GAP_MINUTES)) throw new Error('OFFER_NOT_CONSECUTIVE');
    }
    if (times.at(-1) - times[0] > minutes(OFFER_MAX_SPAN_MINUTES)) throw new Error('OFFER_NOT_CONSECUTIVE');
    for (const row of rows) {
      if (seen.has(row.id)) throw new Error('OFFER_MESSAGE_TWICE');
      seen.add(row.id);
      if (members.has(row.id)) {
        if (results.get(row.id)?.disposition === 'irrelevant') throw new Error('EVIDENCE_DISPOSITION_MISMATCH');
        if (results.get(row.id)?.disposition === 'needs_image') throw new Error('IMAGE_PENDING_EVIDENCE');
        used.add(row.id);
      }
    }
    const exclude = (item.exclude_attachment_ids ?? []).map(attachmentId => {
      const file = db.prepare(`SELECT a.message_id,a.slot FROM attachments a JOIN messages m ON m.id=a.message_id
        WHERE a.id=? AND a.revision=m.revision`).get(attachmentId);
      if (!file || !ids.includes(file.message_id)) throw new Error('OFFER_ATTACHMENT_MISMATCH');
      return { message_id: file.message_id, slot: file.slot };
    });
    const hints = (item.hotel_hints ?? []).map(hint => {
      if (hint.property_id && !db.prepare('SELECT 1 FROM properties WHERE id=?').get(hint.property_id)) throw new Error('PROPERTY_NOT_FOUND');
      return hint;
    });
    return { ...item, groupId, message_ids: rows.map(row => row.id), exclude, hotel_hints: hints };
  });
  return { posts: normalized, used };
}

// ---------- Building a post from the stored messages ----------

function partType(row) {
  const extension = String(row.name ?? '').toLowerCase().match(/\.([a-z0-9]{2,5})$/u)?.[1];
  const mime = String(row.mime ?? '').toLowerCase().split(';')[0].trim() || extensionTypes[extension] || '';
  const image = row.kind === 'image' || mime.startsWith('image/');
  return { mime, image, spreadsheet: spreadsheetTypes.has(mime) || ['xlsx', 'xls', 'csv', 'ods'].includes(extension) };
}

// rejected: SHA-256 of files DIMO refused (virus, macro, size); they stay out of the post and count as missing parts.
function buildPost(db, selection, rejected = new Set()) {
  const rows = selection.message_ids.map(messageId => db.prepare(`SELECT id,group_id,sender,sent_at,collected_at,recalled,revision,body,
    source_key FROM messages WHERE id=?`).get(messageId)).filter(Boolean);
  rows.sort((a, b) => (a.sent_at ?? a.collected_at).localeCompare(b.sent_at ?? b.collected_at) || a.id - b.id);
  const excluded = new Set((selection.exclude ?? []).map(item => item.message_id + ':' + item.slot));
  const parts = [];
  const texts = [];
  const extra = [];
  let spreadsheet = false;
  for (const row of rows) {
    const body = String(row.body ?? '').replace(/\r\n?/gu, '\n');
    if (body.trim()) {
      texts.push(body);
      parts.push({ message_id: row.id, revision: row.revision, attachment_id: null, kind: 'text', status: 'ok' });
    }
    const files = db.prepare('SELECT * FROM attachments WHERE message_id=? AND revision=? ORDER BY slot').all(row.id, row.revision);
    for (const file of files) {
      if (excluded.has(row.id + ':' + file.slot)) continue;
      const type = partType(file);
      if (type.spreadsheet) spreadsheet = true;
      const allowed = type.image ? imageTypes.has(type.mime) && (file.bytes ?? 0) <= OFFER_IMAGE_MAX
        : fileTypes.has(type.mime) && (file.bytes ?? 0) <= OFFER_FILE_MAX;
      const stored = file.download_status === 'stored' && /^[0-9a-f]{64}$/u.test(file.sha256 ?? '');
      parts.push({ message_id: row.id, revision: row.revision, attachment_id: file.id, kind: type.image ? 'image' : 'file',
        sha256: file.sha256 ?? null, mime: type.mime || null, name: file.name ?? null, bytes: file.bytes ?? null,
        status: !stored ? 'missing' : !allowed || type.spreadsheet ? 'not_allowed' : rejected.has(file.sha256) ? 'rejected' : 'ok' });
      extra.push(file.name ?? '', file.ocr_text ?? '');
    }
  }
  const text = texts.join('\n');
  // The partner's content: text, the files as sent (a later refusal by DIMO does not change it) and how many parts are not
  // available here, so two posts that differ only by a missing photo never share a hash.
  const media = parts.filter(part => part.kind !== 'text' && (part.status === 'ok' || part.status === 'rejected'));
  const unavailable = parts.filter(part => part.status === 'missing' || part.status === 'not_allowed').length;
  return {
    rows, parts, text, spreadsheet,
    recalled: rows.length !== selection.message_ids.length || rows.some(row => row.recalled),
    signal: taSignal([text, ...extra].join('\n')),
    content_sha256: sha256(text + '\n' + media.map(part => part.sha256).join('\n') + '\n' + unavailable),
    sender: rows.find(row => row.sender)?.sender ?? null,
    sent_at: rows[0]?.sent_at ?? rows[0]?.collected_at ?? null,
  };
}

// Decides the state of one post from its gates. Terminal and operator states are kept.
function decide(db, post, built, time) {
  const published = post.published_version !== null && post.published_version !== undefined;
  if (post.state === 'retracted' || post.state === 'retracting') return { state: post.state };
  if (built.recalled) {
    return published ? { state: 'retracting', retract_reason: 'RECALLED' }
      : { state: 'retracted', retract_reason: 'RECALLED', retracted_at: time };
  }
  if (post.state === 'stopped' && !post.forced_at) return { state: 'stopped' };
  const settings = offerPublishSetting(db, post.group_id);
  const media = built.parts.filter(part => part.kind !== 'text');
  const okMedia = media.filter(part => part.status === 'ok');
  const missing = media.filter(part => part.status === 'missing').length;
  const notAllowed = media.filter(part => part.status === 'not_allowed' || part.status === 'rejected').length;
  const expiresOn = post.booking_to ?? (built.sent_at ? localDate(new Date(Date.parse(built.sent_at) + OFFER_EXPIRE_DAYS * 86_400_000)) : null);
  let block = null;
  if (!built.text.trim() && !okMedia.length) block = 'EMPTY';
  else if (built.text.length > OFFER_TEXT_MAX) block = 'TEXT_TOO_LONG';
  else if (okMedia.length > OFFER_MEDIA_MAX) block = 'TOO_MANY_MEDIA';
  else if (!post.forced_at) {
    if (post.ai_label !== 'offer_post') block = 'NOT_OFFER:' + post.ai_label;
    else if (post.ai_confidence < OFFER_MIN_CONFIDENCE) block = 'LOW_CONFIDENCE';
    else if (built.signal) block = 'TA_SIGNAL:' + built.signal;
    else if (built.spreadsheet) block = 'RATE_SHEET_FILE';
    else if (!settings.enabled || !settings.enabled_at || (built.sent_at && built.sent_at < settings.enabled_at)) block = 'NOT_ENABLED';
    else if (!published && expiresOn && expiresOn < localDate(new Date(time))) block = 'EXPIRED';
  }
  if (block) {
    // Something published that now reads as an agent rate (after an edit) is taken down; other reasons leave it up.
    if (published && /^(NOT_OFFER|LOW_CONFIDENCE|TA_SIGNAL|RATE_SHEET_FILE)/u.test(block)) {
      return { state: 'retracting', retract_reason: 'BLOCKED_AFTER_EDIT', block_reason: block };
    }
    if (published) return { state: 'published', block_reason: null };
    return { state: 'blocked', block_reason: block };
  }
  if (missing && Date.parse(time) - Date.parse(post.created_at) < OFFER_INCOMPLETE_HOURS * 3_600_000) {
    return { state: 'incomplete', block_reason: null, missing_parts: missing + notAllowed };
  }
  return { state: 'ready', block_reason: null, missing_parts: missing + notAllowed };
}

function writeParts(db, postId, parts) {
  const previous = new Map(db.prepare('SELECT sha256,dimo_media_id,dimo_media_kind FROM offer_post_parts WHERE post_id=? AND dimo_media_id IS NOT NULL')
    .all(postId).map(row => [row.sha256, row]));
  db.prepare('DELETE FROM offer_post_parts WHERE post_id=?').run(postId);
  const insert = db.prepare(`INSERT INTO offer_post_parts(post_id,seq,message_id,revision,attachment_id,kind,sha256,mime,name,bytes,status,
    dimo_media_id,dimo_media_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  parts.forEach((part, index) => {
    const kept = part.sha256 && part.status === 'ok' ? previous.get(part.sha256) : null;
    insert.run(postId, index + 1, part.message_id, part.revision, part.attachment_id, part.kind, part.sha256 ?? null, part.mime ?? null,
      part.name ?? null, part.bytes ?? null, part.status, kept?.dimo_media_id ?? null, kept?.dimo_media_kind ?? null);
  });
}

// Rebuilds one post from the current messages (edits, recalls, late downloads) and moves it to its next state.
function settlePost(db, post, time) {
  const selection = parse(post.selection);
  const rejected = new Set(db.prepare("SELECT sha256 FROM offer_post_parts WHERE post_id=? AND status='rejected'").all(post.id).map(row => row.sha256));
  const built = buildPost(db, selection, rejected);
  const changed = built.content_sha256 !== post.content_sha256;
  const published = post.published_version !== null && post.published_version !== undefined;
  const version = changed && published && post.version === post.published_version ? post.version + 1 : post.version;
  // DIMO refused this content (too large, wrong type...) or a file could not be read here: it waits for an edit or the operator, never a blind retry.
  const dimoRefused = post.state === 'blocked' && /^(DIMO|LOCAL):/u.test(post.block_reason ?? '') && !post.forced_at && !changed && !built.recalled;
  const next = dimoRefused ? { state: 'blocked' } : decide(db, { ...post, version }, built, time);
  let state = next.state;
  // Ready with nothing new for DIMO: it is already there.
  if (state === 'ready' && published && version === post.published_version) state = 'published';
  const becameReady = state === 'ready' && (post.state !== 'ready' || changed);
  const publishAfter = becameReady ? (post.forced_at && !changed && post.state !== 'ready' ? time : later(time, minutes(OFFER_HOLD_MINUTES)))
    : post.publish_after;
  db.prepare(`UPDATE offer_posts SET text_verbatim=?,content_sha256=?,sender=?,state=?,block_reason=?,missing_parts=?,version=?,
    publish_after=?,retract_reason=COALESCE(?,retract_reason),retracted_at=COALESCE(?,retracted_at),updated_at=? WHERE id=?`).run(
    built.text, built.content_sha256, built.sender ?? post.sender, state,
    Object.hasOwn(next, 'block_reason') ? next.block_reason : post.block_reason, next.missing_parts ?? post.missing_parts, version,
    state === 'ready' ? publishAfter : null, next.retract_reason ?? null, next.retracted_at ?? null,
    changed || state !== post.state ? time : post.updated_at, post.id);
  if (changed || !db.prepare('SELECT 1 FROM offer_post_parts WHERE post_id=?').get(post.id)) writeParts(db, post.id, built.parts);
  return { id: post.id, state, changed };
}

// Saves the posts of one completed batch (inside completeBatch's transaction). A post sharing a message with an existing
// one extends it, so an album that arrives in the next batch joins the text it belongs to.
export function saveOfferPosts(db, posts, { runId = null, engine = null, time = now() } = {}) {
  if (!posts?.length || !hasTable(db, 'offer_posts')) return { saved: 0 };
  let saved = 0;
  for (const item of posts) {
    const existing = db.prepare(`SELECT DISTINCT p.* FROM offer_posts p JOIN offer_post_parts x ON x.post_id=p.id
      WHERE x.message_id IN (${item.message_ids.map(() => '?').join(',')}) AND p.state<>'retracted' ORDER BY p.id LIMIT 1`).get(...item.message_ids);
    const fields = [item.label, item.confidence, item.reason, engine, json(item.hotel_hints ?? []), item.booking_to ?? null, item.stay_to ?? null];
    let post;
    if (existing) {
      const previous = parse(existing.selection);
      const selection = {
        message_ids: [...new Set([...previous.message_ids, ...item.message_ids])],
        exclude: [...new Map([...(previous.exclude ?? []), ...item.exclude].map(entry => [entry.message_id + ':' + entry.slot, entry])).values()],
      };
      db.prepare(`UPDATE offer_posts SET selection=?,ai_label=?,ai_confidence=?,ai_reason=?,ai_engine=?,hotel_hints=?,booking_to=?,stay_to=?,
        run_id=?,updated_at=? WHERE id=?`).run(json(selection), ...fields, runId, time, existing.id);
      post = db.prepare('SELECT * FROM offer_posts WHERE id=?').get(existing.id);
    } else {
      const selection = { message_ids: item.message_ids, exclude: item.exclude };
      const built = buildPost(db, selection);
      const first = built.rows[0];
      const key = sha256(first.group_id + '\n' + first.source_key).slice(0, 32);
      const info = db.prepare(`INSERT INTO offer_posts(group_id,post_key,sender,first_message_id,sent_at,selection,text_verbatim,content_sha256,
        state,ai_label,ai_confidence,ai_reason,ai_engine,hotel_hints,booking_to,stay_to,run_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'', 'incomplete',?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(post_key) DO NOTHING`).run(first.group_id, key, built.sender, first.id, built.sent_at, json(selection), '',
        ...fields, runId, time, time);
      if (!info.changes) continue;
      post = db.prepare('SELECT * FROM offer_posts WHERE id=?').get(info.lastInsertRowid);
    }
    settlePost(db, post, time);
    saved++;
  }
  return { saved };
}

// Re-reads every open post: edits, recalls, attachments downloaded later, the conversation switch and expiry.
export function refreshOfferPosts(db, { time = now() } = {}) {
  if (!hasTable(db, 'offer_posts')) return { checked: 0 };
  return transaction(db, () => {
    const rows = db.prepare("SELECT * FROM offer_posts WHERE state NOT IN ('retracted') ORDER BY id").all();
    for (const post of rows) settlePost(db, post, time);
    return { checked: rows.length };
  });
}

// ---------- Operator actions ----------

export function offerPostAction(db, { id: postId, action }, { time = now() } = {}) {
  z.enum(['stop', 'publish', 'retract']).parse(action);
  return transaction(db, () => {
    const post = db.prepare('SELECT * FROM offer_posts WHERE id=?').get(postId);
    if (!post) throw new Error('OFFER_POST_NOT_FOUND');
    const published = post.published_version !== null;
    if (action === 'stop') {
      if (!['ready', 'incomplete', 'blocked'].includes(post.state)) throw new Error('OFFER_POST_NOT_STOPPABLE');
      db.prepare("UPDATE offer_posts SET state='stopped',forced_at=NULL,publish_after=NULL,updated_at=? WHERE id=?").run(time, post.id);
    } else if (action === 'publish') {
      if (!['blocked', 'stopped', 'incomplete'].includes(post.state)) throw new Error('OFFER_POST_NOT_PUBLISHABLE');
      db.prepare("UPDATE offer_posts SET forced_at=?,state='blocked',updated_at=? WHERE id=?").run(time, time, post.id);
      settlePost(db, { ...db.prepare('SELECT * FROM offer_posts WHERE id=?').get(post.id) }, time);
    } else {
      if (post.state === 'retracted' || post.state === 'retracting') throw new Error('OFFER_POST_ALREADY_RETRACTED');
      if (published) db.prepare("UPDATE offer_posts SET state='retracting',retract_reason='OPERATOR',updated_at=? WHERE id=?").run(time, post.id);
      else db.prepare("UPDATE offer_posts SET state='retracted',retract_reason='OPERATOR',retracted_at=?,publish_after=NULL,updated_at=? WHERE id=?")
        .run(time, time, post.id);
    }
    return offerPost(db, post.id);
  });
}

export function setOfferPublishingPaused(db, paused) {
  setSetting(db, 'offer_publish_paused', Boolean(paused));
  return { paused: Boolean(paused) };
}

// ---------- Reading ----------

const externalId = post => 'zlpost:' + post.post_key.slice(0, 24);

export function offerPost(db, postId) {
  const post = db.prepare(`SELECT p.*,g.name AS group_name,CASE WHEN json_extract(g.metadata,'$.kind')='contact' THEN 'contact' ELSE 'group' END AS conversation
    FROM offer_posts p JOIN groups g ON g.id=p.group_id WHERE p.id=?`).get(postId);
  if (!post) return null;
  const parts = db.prepare('SELECT seq,message_id,attachment_id,kind,sha256,mime,name,bytes,status,dimo_media_id,dimo_media_kind FROM offer_post_parts WHERE post_id=? ORDER BY seq')
    .all(post.id);
  const { selection, ...rest } = post;
  return { ...rest, external_id: externalId(post), hotel_hints: parse(post.hotel_hints ?? '[]'), parts,
    publish_setting: offerPublishSetting(db, post.group_id) };
}

export function listOfferPosts(db, { state = null, groupId = null, limit = 50, after = 0 } = {}) {
  if (!hasTable(db, 'offer_posts')) return { available: false, posts: [], paused: false };
  const rows = db.prepare(`SELECT id FROM offer_posts WHERE (? IS NULL OR state=?) AND (? IS NULL OR group_id=?) AND id>?
    ORDER BY sent_at DESC,id DESC LIMIT ?`).all(state, state, groupId, groupId, after, Math.min(limit, 200));
  const counts = Object.fromEntries(db.prepare('SELECT state,COUNT(*) n FROM offer_posts GROUP BY state').all().map(row => [row.state, row.n]));
  return { available: true, paused: setting(db, 'offer_publish_paused', false) === true, counts,
    posts: rows.map(row => offerPost(db, row.id)) };
}

// ---------- DIMO ----------

// Answers that concern the whole connection: the run stops and the posts wait for the next one. Any 5xx too
// (SCAN_UNAVAILABLE, STORAGE_FULL, STORAGE_ERROR...) and a network failure after the client's own retries.
const stopRun = new Set(['SCOPE_DENIED', 'SCOPE_MISSING', 'INTEGRATIONS_DISABLED', 'INVALID_API_KEY', 'API_KEY_EXPIRED', 'API_KEY_REVOKED',
  'RATE_LIMITED', 'DIMO_NETWORK_ERROR', 'DIMO_TIMEOUT', 'DIMO_REQUEST_ABORTED']);
// DIMO refuses one file (virus, Office macro or embedded object, spreadsheet, size): the post goes up without it.
const fileRefused = new Set(['MEDIA_INFECTED', 'MEDIA_TYPE_NOT_ALLOWED', 'MEDIA_TOO_LARGE']);
const heicTypes = new Set(['image/heic', 'image/heif']);

const oneLine = value => String(value ?? '').replace(/\s+/gu, ' ').trim();

const offerExpiresOn = post => post.booking_to ?? localDate(new Date(Date.parse(post.sent_at) + OFFER_EXPIRE_DAYS * 86_400_000));

// A 422 that names the places field: DIMO does not accept the labels, so the run stops and the answer is shown word for word.
const placesRefused = error => error.status === 422 &&
  /place/iu.test([error.code, error.dimoMessage, JSON.stringify(error.detail ?? null)].join(' '));
const placesAnswer = error => ({ status: error.status, code: error.code ?? null, message: error.dimoMessage ?? null, detail: error.detail ?? null });

// Which version of each post DIMO already has with its places: {post id: {version, places}}.
const PLACES_SENT = 'offer_places_sent';
function markPlacesSent(db, postId, version, places) {
  const sent = setting(db, PLACES_SENT, {}) ?? {};
  sent[postId] = { version, places };
  setSetting(db, PLACES_SENT, sent);
}

function payloadFor(db, post, parts, mediaIds) {
  const settings = offerPublishSetting(db, post.group_id);
  const keys = parse(post.selection).message_ids.map(messageId => db.prepare('SELECT source_key FROM messages WHERE id=?').get(messageId)?.source_key)
    .filter(Boolean).map(key => key.slice(0, 200));
  const hotelRefs = parse(post.hotel_hints ?? '[]').filter(hint => hint.property_id).map(hint =>
    db.prepare('SELECT property_key FROM properties WHERE id=?').get(hint.property_id)?.property_key).filter(Boolean).map(propertyRef)
    .filter(ref => !dimoHotelHold(db, ref));
  // Where the offer is (0–5 names) and the hotels a place lookup tied to it; a lookup ref is only one DIMO still lists.
  const placed = offerPlaces(db, post);
  hotelRefs.push(...placed.hotel_refs.filter(ref => !dimoHotelHold(db, ref)));
  const expiresOn = offerExpiresOn(post);
  return {
    version: post.version,
    content_sha256: post.content_sha256,
    text: post.text_verbatim,
    sent_at: post.sent_at,
    source: {
      channel: 'zalo',
      conversation: post.conversation,
      label: oneLine(settings.label ?? post.group_name ?? '').slice(0, 200),
      ...(settings.show_sender && oneLine(post.sender) ? { sender_name: oneLine(post.sender).slice(0, 200) } : {}),
      message_keys: keys,
    },
    media: parts.filter(part => part.kind !== 'text' && part.status === 'ok').map((part, index) => ({
      media_id: mediaIds.get(part.seq).id, kind: mediaIds.get(part.seq).kind, order: index + 1, ...(part.kind === 'file' && part.name ? { filename: part.name.slice(0, 260) } : {}),
    })),
    missing_parts: post.missing_parts,
    hotel_refs: [...new Set(hotelRefs)],
    places: placed.places,
    booking_to: post.booking_to ?? null,
    stay_to: post.stay_to ?? null,
    expires_on: expiresOn,
  };
}

function saveResult(db, postId, fields, time) {
  const keys = Object.keys(fields);
  db.prepare('UPDATE offer_posts SET ' + keys.map(key => key + '=?').join(',') + ',updated_at=? WHERE id=?')
    .run(...keys.map(key => fields[key]), time, postId);
}

// Sends what is due: retractions first, then posts whose hold has passed (media first, then the post). Stops at the
// first answer that concerns the whole connection (scope, key, rate limit, network) so nothing is hammered.
// HEIC goes up as JPEG (DIMO cannot preview HEIC); the original is sent only when converting fails.
async function heicToJpeg(bytes) {
  const { createImageWorker } = await import('./photo-images.mjs');
  const worker = createImageWorker();
  try { return await worker.toJpeg(bytes, 'heic'); }
  finally { await worker.close(); }
}

export async function publishOfferPosts(db, dirs, { client, time = now(), signal, limit = 20, convertHeic = heicToJpeg } = {}) {
  if (!hasTable(db, 'offer_posts')) return { available: false };
  const outcome = { published: [], retracted: [], failed: [], hidden: [], stopped: null };
  if (setting(db, 'offer_publish_paused', false) === true) return { ...outcome, stopped: 'PAUSED' };
  const connection = setting(db, 'dimo_connection', null);
  let scopes = connection?.scopes ?? [];
  // The key's scopes as DIMO sees them now (GET /me), kept for the dashboard.
  if (client.getMe) {
    try {
      const me = await client.getMe({ signal });
      if (Array.isArray(me?.scopes)) {
        scopes = me.scopes;
        if (connection) setSetting(db, 'dimo_connection', { ...connection, scopes });
      }
    } catch (error) {
      return { ...outcome, stopped: error.code ?? 'DIMO_ERROR' };
    }
  }
  if (!scopes.includes(OFFER_SCOPE)) return { ...outcome, stopped: 'SCOPE_MISSING' };
  refreshOfferPosts(db, { time });

  for (const post of db.prepare("SELECT * FROM offer_posts WHERE state='retracting' ORDER BY id LIMIT ?").all(limit)) {
    if (outcome.stopped) break;
    try {
      await client.deleteOfferPost(externalId(post), post.retract_reason ?? 'OPERATOR', { signal });
      saveResult(db, post.id, { state: 'retracted', retracted_at: time, dimo_state: 'RETRACTED', error_code: null, message: null }, time);
      outcome.retracted.push(post.id);
      offerLog(dirs, { action: 'retract', post: post.id, reason: post.retract_reason });
    } catch (error) {
      if (error.status === 404 || error.code === 'POST_NOT_FOUND') {
        saveResult(db, post.id, { state: 'retracted', retracted_at: time, dimo_state: 'RETRACTED', error_code: null }, time);
        outcome.retracted.push(post.id);
        continue;
      }
      saveResult(db, post.id, { error_code: error.code ?? 'DIMO_ERROR', message: error.dimoMessage ?? null }, time);
      outcome.failed.push({ id: post.id, code: error.code ?? 'DIMO_ERROR' });
      if (stopRun.has(error.code) || !error.status || error.status >= 500) outcome.stopped = error.code ?? 'DIMO_ERROR';
    }
  }

  const due = db.prepare("SELECT p.*,g.name AS group_name,CASE WHEN json_extract(g.metadata,'$.kind')='contact' THEN 'contact' ELSE 'group' END AS conversation FROM offer_posts p JOIN groups g ON g.id=p.group_id WHERE p.state='ready' AND p.publish_after<=? AND COALESCE(p.dimo_state,'')<>'HIDDEN_BY_DIMO' ORDER BY p.publish_after,p.id LIMIT ?")
    .all(time, limit);
  for (const post of due) {
    if (outcome.stopped) break;
    let parts = db.prepare('SELECT * FROM offer_post_parts WHERE post_id=? ORDER BY seq').all(post.id);
    const mediaIds = new Map();
    // One upload per distinct file: the same picture twice in a post reuses its media id.
    const bySha = new Map(parts.filter(item => item.dimo_media_id).map(item => [item.sha256, { id: item.dimo_media_id, kind: item.dimo_media_kind ?? item.kind }]));
    let refused = 0;
    try {
      for (const part of parts.filter(item => item.kind !== 'text' && item.status === 'ok')) {
        if (bySha.has(part.sha256)) { mediaIds.set(part.seq, bySha.get(part.sha256)); continue; }
        let bytes;
        // A file this store cannot hand out (paused group, over the local size limit, damaged) blocks this post only.
        try { ({ bytes } = loadAttachment(db, dirs, part.attachment_id)); }
        catch (error) { throw Object.assign(new Error(error.message), { code: error.message, status: 400, local: true }); }
        const ext = imageTypes.get(part.mime) ?? fileTypes.get(part.mime) ?? 'bin';
        let upload = { bytes, mime: part.mime, filename: part.name || ('media-' + part.seq + '.' + ext), sha256: part.sha256 };
        if (heicTypes.has(part.mime)) {
          try {
            const jpeg = await convertHeic(bytes);
            if (jpeg?.length) upload = { bytes: jpeg, mime: 'image/jpeg', sha256: sha256(jpeg),
              filename: String(upload.filename).replace(/\.(heic|heif)$/iu, '') + '.jpg' };
          } catch {}
        }
        let answer;
        try { answer = await client.uploadOfferMedia(upload, { signal }); }
        catch (error) {
          if (!fileRefused.has(error.code)) throw error;
          db.prepare("UPDATE offer_post_parts SET status='rejected',dimo_media_id=NULL,dimo_media_kind=NULL WHERE post_id=? AND sha256=?").run(post.id, part.sha256);
          refused++;
          offerLog(dirs, { action: 'media', post: post.id, part: part.seq, error: error.code });
          continue;
        }
        if (!answer?.media_id) throw Object.assign(new Error('MEDIA_NOT_STORED'), { code: 'MEDIA_NOT_STORED', status: 502 });
        const media = { id: answer.media_id, kind: answer.kind === 'image' || answer.kind === 'file' ? answer.kind : part.kind };
        db.prepare('UPDATE offer_post_parts SET dimo_media_id=?,dimo_media_kind=? WHERE post_id=? AND sha256=?').run(media.id, media.kind, post.id, part.sha256);
        mediaIds.set(part.seq, media);
        bySha.set(part.sha256, media);
      }
      if (refused) {
        parts = db.prepare('SELECT * FROM offer_post_parts WHERE post_id=? ORDER BY seq').all(post.id);
        post.missing_parts = parts.filter(item => item.kind !== 'text' && item.status !== 'ok').length;
        db.prepare('UPDATE offer_posts SET missing_parts=? WHERE id=?').run(post.missing_parts, post.id);
      }
      const payload = payloadFor(db, post, parts, mediaIds);
      const answer = await client.putOfferPost(externalId(post), payload, { signal });
      markPlacesSent(db, post.id, post.version, payload.places);
      saveResult(db, post.id, { state: 'published', published_version: post.version, dimo_post_id: answer?.post_id ?? post.dimo_post_id,
        dimo_state: answer?.state ?? 'VISIBLE', published_at: post.published_at ?? time, error_code: null,
        message: answer?.result === 'MERGED_SOURCE' ? 'DIMO gộp vào bài cùng nội dung đã có.' : null }, time);
      outcome.published.push({ id: post.id, version: post.version, result: answer?.result ?? 'CREATED' });
      offerLog(dirs, { action: 'publish', post: post.id, version: post.version, result: answer?.result ?? null, media: mediaIds.size });
    } catch (error) {
      const code = error.code ?? 'DIMO_ERROR';
      offerLog(dirs, { action: 'publish', post: post.id, version: post.version, error: code });
      if (code === 'HIDDEN_BY_DIMO') {
        // Hidden by a DIMO manager: nothing is sent until DIMO shows it again (GET /offer-posts says VISIBLE).
        saveResult(db, post.id, { dimo_state: 'HIDDEN_BY_DIMO', error_code: null, message: null }, time);
        outcome.hidden.push(post.id);
        continue;
      }
      if (code === 'POST_RETRACTED') {
        saveResult(db, post.id, { state: 'retracted', dimo_state: 'RETRACTED', retracted_at: time, retract_reason: post.retract_reason ?? 'DIMO',
          publish_after: null, error_code: null }, time);
        continue;
      }
      if (placesRefused(error)) {
        // Not this post's fault: it stays ready and nothing more is sent until the places are fixed.
        saveResult(db, post.id, { error_code: code, message: error.dimoMessage ?? null }, time);
        outcome.failed.push({ id: post.id, code });
        outcome.places_error = { id: post.id, external_id: externalId(post), ...placesAnswer(error) };
        outcome.stopped = 'PLACES_REFUSED';
        continue;
      }
      if (code === 'MEDIA_NOT_FOUND') db.prepare('UPDATE offer_post_parts SET dimo_media_id=NULL WHERE post_id=?').run(post.id);
      outcome.failed.push({ id: post.id, code });
      if (stopRun.has(code) || !error.status || error.status >= 500 || code === 'MEDIA_NOT_FOUND') {
        saveResult(db, post.id, { error_code: code, message: error.dimoMessage ?? null }, time);
        outcome.stopped = code;
      } else {
        // An answer about this post only (too large, wrong type, version conflict...): it waits for the operator.
        saveResult(db, post.id, { state: 'blocked', block_reason: (error.local ? 'LOCAL:' : 'DIMO:') + code, error_code: code, message: error.dimoMessage ?? null,
          publish_after: null, forced_at: null }, time);
      }
    }
  }
  return outcome;
}

// Sends the posts DIMO already shows again, with their places: version+1, the same text, files and source. Only posts
// still in date and visible on DIMO, and only those whose published version went up without places. Each PUT goes
// straight out (the post never re-enters the ready queue). Stops at a 422 about places and keeps DIMO's answer as is.
export async function resendOfferPostsWithPlaces(db, dirs, { client, time = now(), signal, limit = 200, dryRun = false } = {}) {
  if (!hasTable(db, 'offer_posts')) return { available: false };
  const outcome = { dry_run: dryRun, sent: [], planned: [], skipped: [], failed: [], hidden: [], stopped: null, places_error: null };
  if (setting(db, 'offer_publish_paused', false) === true) return { ...outcome, stopped: 'PAUSED' };
  if (!dryRun) {
    if (client.getMe) {
      try {
        const me = await client.getMe({ signal });
        if (Array.isArray(me?.scopes) && !me.scopes.includes(OFFER_SCOPE)) return { ...outcome, stopped: 'SCOPE_MISSING' };
      } catch (error) {
        return { ...outcome, stopped: error.code ?? 'DIMO_ERROR' };
      }
    }
  }
  const today = localDate(new Date(time));
  const sent = setting(db, PLACES_SENT, {}) ?? {};
  const rows = db.prepare(`SELECT p.*,g.name AS group_name,CASE WHEN json_extract(g.metadata,'$.kind')='contact' THEN 'contact' ELSE 'group' END AS conversation
    FROM offer_posts p JOIN groups g ON g.id=p.group_id
    WHERE p.state='published' AND p.published_version IS NOT NULL AND p.version=p.published_version
      AND COALESCE(p.dimo_state,'') NOT IN ('HIDDEN_BY_DIMO','RETRACTED','EXPIRED') ORDER BY p.sent_at DESC,p.id DESC`).all()
    .filter(post => offerExpiresOn(post) >= today && sent[post.id]?.version !== post.published_version)
    .slice(0, limit);
  let failures = 0;
  for (const post of rows) {
    if (outcome.stopped) break;
    const parts = db.prepare('SELECT * FROM offer_post_parts WHERE post_id=? ORDER BY seq').all(post.id);
    const media = parts.filter(part => part.kind !== 'text' && part.status === 'ok');
    // The files go as DIMO already has them; a post whose file id is gone here is left for the normal queue.
    if (media.some(part => !part.dimo_media_id)) { outcome.skipped.push({ id: post.id, reason: 'MEDIA_ID_MISSING' }); continue; }
    const mediaIds = new Map(media.map(part => [part.seq, { id: part.dimo_media_id, kind: part.dimo_media_kind ?? part.kind }]));
    const version = post.published_version + 1;
    const payload = payloadFor(db, { ...post, version }, parts, mediaIds);
    const item = { id: post.id, external_id: externalId(post), version, places: payload.places, hotel_refs: payload.hotel_refs };
    if (dryRun) { outcome.planned.push(item); continue; }
    try {
      const answer = await client.putOfferPost(externalId(post), payload, { signal });
      transaction(db, () => {
        db.prepare('UPDATE offer_posts SET version=?,published_version=?,dimo_state=?,dimo_post_id=COALESCE(?,dimo_post_id),error_code=NULL,message=?,updated_at=? WHERE id=?')
          .run(version, version, answer?.state ?? post.dimo_state ?? 'VISIBLE', answer?.post_id ?? null,
            answer?.result === 'MERGED_SOURCE' ? 'DIMO gộp vào bài cùng nội dung đã có.' : post.message, time, post.id);
        markPlacesSent(db, post.id, version, payload.places);
      });
      failures = 0;
      outcome.sent.push({ ...item, result: answer?.result ?? null });
      offerLog(dirs, { action: 'resend_places', post: post.id, version, result: answer?.result ?? null, places: payload.places.length });
    } catch (error) {
      const code = error.code ?? 'DIMO_ERROR';
      offerLog(dirs, { action: 'resend_places', post: post.id, version, error: code });
      if (placesRefused(error)) {
        outcome.failed.push({ id: post.id, code });
        outcome.places_error = { id: post.id, external_id: externalId(post), ...placesAnswer(error) };
        outcome.stopped = 'PLACES_REFUSED';
      } else if (code === 'HIDDEN_BY_DIMO') {
        saveResult(db, post.id, { dimo_state: 'HIDDEN_BY_DIMO' }, time);
        outcome.hidden.push(post.id);
      } else {
        outcome.failed.push({ id: post.id, code, status: error.status ?? null, message: error.dimoMessage ?? null });
        // Two refusals in a row: stop and report rather than work around them.
        if (stopRun.has(code) || !error.status || error.status >= 500) outcome.stopped = code;
        else if (++failures >= 2) outcome.stopped = 'TWO_FAILURES_IN_A_ROW';
      }
    }
  }
  return outcome;
}

// ---------- Full-size photos for posts already on DIMO (run once, resumable) ----------

const SHARPENED = 'offer_hd_resend';
const longSide = image => Math.max(image?.width ?? 0, image?.height ?? 0);

// For each post still in date and shown on DIMO, with photos: fetchImage({ post, part, attachment }) returns the
// full-size copy ({ bytes, mime } or { reason }). A photo whose copy has a longer side replaces the one DIMO has; a
// post with at least one such photo goes again with version+1, the same text, order, files, source, hotel_refs and
// places. Posts tied to a hotel DIMO no longer lists are left alone. Each finished post is recorded, so a run that
// stops (time budget, a DIMO error, a sign-in prompt) carries on next time from the first post not done. Any DIMO
// error stops the run with DIMO's answer kept as is; local data changes only after DIMO accepted the post.
export async function sharpenOfferImages(db, dirs, { client, fetchImage, time = now(), deadline = Infinity, dryRun = false, signal } = {}) {
  if (!hasTable(db, 'offer_posts')) return { available: false };
  const outcome = { dry_run: dryRun, checked: 0, sent: [], not_needed: [], skipped: [], preview: [], small: [], replaced: [],
    fetch_ms: [], stopped: null, dimo_error: null, remaining: 0 };
  if (setting(db, 'offer_publish_paused', false) === true) return { ...outcome, stopped: 'PAUSED' };
  if (!dryRun && client.getMe) {
    try {
      const me = await client.getMe({ signal });
      if (Array.isArray(me?.scopes) && !me.scopes.includes(OFFER_SCOPE)) return { ...outcome, stopped: 'SCOPE_MISSING' };
    } catch (error) {
      return { ...outcome, stopped: 'DIMO_ERROR', dimo_error: { status: error.status ?? null, code: error.code ?? null, message: error.dimoMessage ?? null, detail: error.detail ?? null } };
    }
  }
  const today = localDate(new Date(time));
  const done = setting(db, SHARPENED, {}) ?? {};
  const rows = db.prepare(`SELECT p.*,g.name AS group_name,CASE WHEN json_extract(g.metadata,'$.kind')='contact' THEN 'contact' ELSE 'group' END AS conversation
    FROM offer_posts p JOIN groups g ON g.id=p.group_id
    WHERE p.state='published' AND p.published_version IS NOT NULL AND p.version=p.published_version
      AND COALESCE(p.dimo_state,'') NOT IN ('HIDDEN_BY_DIMO','RETRACTED','EXPIRED')
      AND EXISTS (SELECT 1 FROM offer_post_parts x WHERE x.post_id=p.id AND x.kind='image' AND x.status='ok')
    ORDER BY p.sent_at DESC,p.id DESC`).all().filter(post => offerExpiresOn(post) >= today
      // Done, unless the post went to DIMO again since (then its photos are looked at again).
      && (!done[post.id] || (done[post.id].version && done[post.id].version !== post.published_version)));
  // A full-size copy saved earlier for the same photo (same message and place) is used without opening Zalo again.
  const savedCopy = db.prepare(`SELECT b.id,b.mime FROM attachments a JOIN attachments b ON b.message_id=a.message_id AND b.slot=a.slot
    WHERE a.id=? AND b.kind='image' AND b.download_status='stored' AND b.image_source='viewer' ORDER BY b.bytes DESC LIMIT 1`);
  for (const [index, post] of rows.entries()) {
    if (Date.now() > deadline) { outcome.stopped = 'TIME_BUDGET'; outcome.remaining = rows.length - index; break; }
    const external = externalId(post);
    if (postOnHiddenHotel(db, post)) { outcome.skipped.push({ id: post.id, external_id: external, reason: 'HIDDEN_HOTEL' }); continue; }
    const parts = db.prepare('SELECT * FROM offer_post_parts WHERE post_id=? ORDER BY seq').all(post.id);
    const images = parts.filter(part => part.kind === 'image' && part.status === 'ok');
    const sent = parts.filter(part => part.kind !== 'text' && part.status === 'ok');
    if (sent.some(part => !part.dimo_media_id)) { outcome.skipped.push({ id: post.id, external_id: external, reason: 'MEDIA_ID_MISSING' }); continue; }
    outcome.checked++;
    const hotels = parse(post.hotel_hints ?? '[]').map(hint => hint?.name).filter(Boolean);
    const swaps = [];
    let halt = null;
    for (const part of images) {
      // Out of time in the middle of a post: it is not sent and is taken up again next time.
      if (Date.now() > deadline) { halt = 'TIME_BUDGET'; break; }
      const attachment = db.prepare('SELECT * FROM attachments WHERE id=?').get(part.attachment_id);
      const before = sniffImage(loadAttachment(db, dirs, part.attachment_id).bytes);
      const file = 'media-' + part.seq + '.' + (imageTypes.get(part.mime) ?? 'jpg');
      const started = Date.now();
      const copy = savedCopy.get(part.attachment_id);
      const got = copy ? { bytes: loadAttachment(db, dirs, copy.id).bytes, mime: copy.mime, saved: true }
        : await fetchImage({ post, part, attachment }).catch(error => ({ reason: error?.message ?? 'FETCH_FAILED' }));
      if (!got?.saved) outcome.fetch_ms.push(Date.now() - started);
      let best = before;
      if (got?.bytes) {
        const after = sniffImage(got.bytes);
        if (longSide(after) > longSide(before)) { swaps.push({ part, attachment, bytes: got.bytes, mime: got.mime, before, after, file }); best = after; }
      } else {
        outcome.preview.push({ id: post.id, external_id: external, file, reason: got?.reason ?? 'NOT_AVAILABLE' });
        if (got?.reason === 'LOGIN_REQUIRED') { halt = 'LOGIN_REQUIRED'; break; }
      }
      if (longSide(best) < 1000) outcome.small.push({ id: post.id, external_id: external, file, width: best.width, height: best.height, hotels });
    }
    if (halt) {
      if (halt === 'TIME_BUDGET') outcome.checked--;
      outcome.stopped = halt; outcome.remaining = rows.length - index; break;
    }
    const missed = outcome.preview.filter(item => item.id === post.id).length;
    if (!swaps.length) {
      outcome.not_needed.push({ id: post.id, external_id: external });
      // A post with a photo that could not be read this time is looked at again on the next run.
      if (!dryRun && !missed) { done[post.id] = { result: 'NOT_NEEDED', version: post.published_version, at: time }; setSetting(db, SHARPENED, done); }
      continue;
    }
    const changes = swaps.map(swap => ({ id: post.id, external_id: external, file: swap.file,
      before: [swap.before.width, swap.before.height], after: [swap.after.width, swap.after.height] }));
    if (dryRun) { outcome.replaced.push(...changes); outcome.sent.push({ id: post.id, external_id: external, result: 'DRY_RUN', photos: swaps.length }); continue; }
    try {
      const mediaIds = new Map(sent.map(part => [part.seq, { id: part.dimo_media_id, kind: part.dimo_media_kind ?? part.kind }]));
      for (const swap of swaps) {
        const hash = sha256(swap.bytes);
        const answer = await client.uploadOfferMedia({ bytes: swap.bytes, mime: swap.mime, sha256: hash,
          filename: 'media-' + swap.part.seq + '.' + (imageTypes.get(swap.mime) ?? 'jpg') }, { signal });
        if (!answer?.media_id) throw Object.assign(new Error('MEDIA_NOT_STORED'), { code: 'MEDIA_NOT_STORED', status: 502 });
        swap.sha256 = hash;
        swap.media = { id: answer.media_id, kind: answer.kind === 'file' ? 'file' : 'image' };
        mediaIds.set(swap.part.seq, swap.media);
      }
      const bySeq = new Map(swaps.map(swap => [swap.part.seq, swap]));
      const nextParts = parts.map(part => bySeq.has(part.seq)
        ? { ...part, sha256: bySeq.get(part.seq).sha256, mime: bySeq.get(part.seq).mime, bytes: bySeq.get(part.seq).bytes.length } : part);
      // The same content hash the next rebuild of this post computes from its messages (text, files in order, parts not here).
      const media = nextParts.filter(part => part.kind !== 'text' && (part.status === 'ok' || part.status === 'rejected'));
      const unavailable = nextParts.filter(part => part.status === 'missing' || part.status === 'not_allowed').length;
      const contentSha = sha256(post.text_verbatim + '\n' + media.map(part => part.sha256).join('\n') + '\n' + unavailable);
      const version = post.published_version + 1;
      const payload = payloadFor(db, { ...post, version, content_sha256: contentSha }, nextParts, mediaIds);
      // Places stay as DIMO has them.
      const placesSent = (setting(db, PLACES_SENT, {}) ?? {})[post.id];
      if (placesSent) payload.places = placesSent.places;
      const answer = await client.putOfferPost(external, payload, { signal });
      transaction(db, () => {
        for (const swap of swaps) {
          const stored = replaceStoredImage(db, dirs, swap.part.attachment_id, swap.bytes, swap.mime);
          db.prepare('UPDATE offer_post_parts SET attachment_id=?,sha256=?,bytes=?,mime=?,dimo_media_id=?,dimo_media_kind=? WHERE post_id=? AND seq=?')
            .run(stored.id, swap.sha256, swap.bytes.length, swap.mime, swap.media.id, swap.media.kind, post.id, swap.part.seq);
        }
        db.prepare('UPDATE offer_posts SET content_sha256=?,version=?,published_version=?,dimo_state=?,dimo_post_id=COALESCE(?,dimo_post_id),error_code=NULL,updated_at=? WHERE id=?')
          .run(contentSha, version, version, answer?.state ?? post.dimo_state ?? 'VISIBLE', answer?.post_id ?? null, time, post.id);
        markPlacesSent(db, post.id, version, payload.places);
        done[post.id] = { result: answer?.result ?? null, version, photos: swaps.length, at: time };
        setSetting(db, SHARPENED, done);
      });
      outcome.replaced.push(...changes);
      outcome.sent.push({ id: post.id, external_id: external, version, result: answer?.result ?? null, photos: swaps.length });
      offerLog(dirs, { action: 'sharpen_images', post: post.id, version, result: answer?.result ?? null, photos: swaps.length });
    } catch (error) {
      offerLog(dirs, { action: 'sharpen_images', post: post.id, error: error.code ?? 'DIMO_ERROR' });
      outcome.stopped = 'DIMO_ERROR';
      outcome.dimo_error = { id: post.id, external_id: external, status: error.status ?? null, code: error.code ?? null,
        message: error.dimoMessage ?? null, detail: error.detail ?? null };
      outcome.remaining = rows.length - index;
      break;
    }
  }
  return outcome;
}

// DIMO's view of the posts of this key's owner: shown, hidden by a manager (or shown again), expired, retracted. Pages
// follow next_cursor with the same updated_since; the next mark is the server_time of the first page.
export async function refreshOfferPostStatuses(db, { client, signal, pageLimit = 500, maxPages = 50 } = {}) {
  if (!hasTable(db, 'offer_posts')) return { updated: 0 };
  const since = setting(db, 'dimo_offer_posts_cursor', null);
  let cursor = null;
  let mark = null;
  let updated = 0;
  for (let page = 0; page < maxPages; page++) {
    const data = await client.listOfferPosts({ updated_since: since, cursor, limit: pageLimit }, { signal });
    mark ??= data?.server_time ?? null;
    const items = Array.isArray(data?.items) ? data.items : [];
    const time = now();
    transaction(db, () => {
      for (const item of items) {
        if (!/^zlpost:[0-9a-f]{24}$/u.test(item?.external_id ?? '')) continue;
        updated += db.prepare(`UPDATE offer_posts SET dimo_state=?,hidden_reason=?,dimo_post_id=COALESCE(?,dimo_post_id),updated_at=?
          WHERE substr(post_key,1,24)=?`).run(item.state ?? null, item.state === 'HIDDEN_BY_DIMO' ? item.hidden_reason ?? null : null,
          item.post_id ?? null, time, item.external_id.slice(7)).changes;
      }
    });
    cursor = data?.next_cursor ?? null;
    if (!cursor) break;
  }
  if (mark) setSetting(db, 'dimo_offer_posts_cursor', mark);
  return { updated };
}
