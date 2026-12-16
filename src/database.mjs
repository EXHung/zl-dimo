import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dateWindow, fold, json, maxAttachment, now, parse, privateDirectory, sha256 } from './runtime.mjs';

const migrations = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, supplier TEXT, metadata TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL CHECK(state IN ('active','paused','removed')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_collected_at TEXT,
    checkpoint TEXT, open_approved INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), source TEXT NOT NULL,
    account_id TEXT NOT NULL, source_id TEXT, source_key TEXT NOT NULL,
    sent_at TEXT, collected_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    sender TEXT, kind TEXT NOT NULL, body TEXT, body_search TEXT NOT NULL,
    reply_id TEXT, edited INTEGER, recalled INTEGER, metadata TEXT NOT NULL,
    content_hash TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    processing_status TEXT NOT NULL DEFAULT 'pending', processed_at TEXT,
    UNIQUE (source, account_id, group_id, source_key)
  );
  CREATE INDEX messages_group_date ON messages(group_id,sent_at,id);
  CREATE INDEX messages_collected ON messages(collected_at);
  CREATE INDEX messages_queue ON messages(processing_status,id);
  CREATE TABLE message_versions (
    message_id INTEGER NOT NULL REFERENCES messages(id), revision INTEGER NOT NULL,
    snapshot TEXT NOT NULL, PRIMARY KEY (message_id, revision)
  );
  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id),
    revision INTEGER NOT NULL, slot INTEGER NOT NULL, kind TEXT NOT NULL,
    name TEXT, mime TEXT, bytes INTEGER, sha256 TEXT, download_status TEXT NOT NULL,
    ocr_status TEXT NOT NULL DEFAULT 'pending', ocr_text TEXT,
    UNIQUE(message_id, revision, slot)
  );
  CREATE TABLE collection_gaps (
    id INTEGER PRIMARY KEY, group_id TEXT REFERENCES groups(id),
    started_at TEXT NOT NULL, ended_at TEXT, reason TEXT NOT NULL
  );
  CREATE INDEX gaps_date ON collection_gaps(started_at,ended_at);
  CREATE UNIQUE INDEX gaps_open ON collection_gaps(COALESCE(group_id,'')) WHERE ended_at IS NULL;
  CREATE TABLE collection_errors (
    id INTEGER PRIMARY KEY, group_id TEXT REFERENCES groups(id), occurred_at TEXT NOT NULL, code TEXT NOT NULL
  );
  CREATE INDEX collection_errors_date ON collection_errors(occurred_at);
  CREATE TABLE processing_runs (
    id TEXT PRIMARY KEY, started_at TEXT NOT NULL, expires_at TEXT NOT NULL, finished_at TEXT,
    status TEXT NOT NULL, extractor TEXT, submission TEXT, summary TEXT
  );
  CREATE TABLE batch_messages (
    run_id TEXT NOT NULL REFERENCES processing_runs(id), message_id INTEGER NOT NULL REFERENCES messages(id),
    revision INTEGER NOT NULL, PRIMARY KEY(run_id,message_id)
  );
  CREATE INDEX batch_message_lookup ON batch_messages(message_id,run_id);
  CREATE TABLE promotions (
    id INTEGER PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id),
    supplier TEXT, property TEXT, location TEXT, title TEXT, kind TEXT NOT NULL,
    status TEXT NOT NULL, verification TEXT NOT NULL, confidence REAL,
    conditions TEXT NOT NULL, booking_start TEXT, booking_end TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL,
    source_order_at TEXT NOT NULL, source_order_id INTEGER NOT NULL
  );
  CREATE INDEX promotions_filters ON promotions(group_id,status,booking_end,id);
  CREATE TABLE promotion_rates (
    id INTEGER PRIMARY KEY, promotion_id INTEGER NOT NULL REFERENCES promotions(id),
    room TEXT, price INTEGER, original_price INTEGER, currency TEXT, unit TEXT,
    stay_start TEXT, stay_end TEXT, conditions TEXT NOT NULL
  );
  CREATE INDEX rates_promotion ON promotion_rates(promotion_id,price);
  CREATE TABLE promotion_sources (
    id INTEGER PRIMARY KEY, promotion_id INTEGER NOT NULL REFERENCES promotions(id),
    message_id INTEGER NOT NULL REFERENCES messages(id), revision INTEGER NOT NULL,
    attachment_id INTEGER REFERENCES attachments(id), excerpt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX promotion_source_identity
    ON promotion_sources(promotion_id,message_id,revision,COALESCE(attachment_id,0),excerpt);
  CREATE TABLE promotion_versions (
    promotion_id INTEGER NOT NULL REFERENCES promotions(id), version INTEGER NOT NULL,
    recorded_at TEXT NOT NULL, run_id TEXT REFERENCES processing_runs(id),
    change_type TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(promotion_id,version)
  );
  CREATE INDEX promotion_versions_date ON promotion_versions(recorded_at);
  CREATE TABLE review_items (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES processing_runs(id), message_id INTEGER,
    promotion_id INTEGER REFERENCES promotions(id), reason TEXT NOT NULL,
    proposal TEXT, created_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE promotion_archives (
    promotion_id INTEGER PRIMARY KEY REFERENCES promotions(id),
    archived_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE weekly_local_offers (
    property TEXT NOT NULL,
    location TEXT NOT NULL,
    basis TEXT NOT NULL,
    discount_percent REAL NOT NULL CHECK(discount_percent > 0 AND discount_percent <= 100),
    source_group TEXT NOT NULL,
    source_local_time TEXT NOT NULL,
    observed_status TEXT NOT NULL,
    expires_on TEXT,
    room_type TEXT,
    property_reference TEXT NOT NULL,
    scan_from TEXT NOT NULL,
    scan_through TEXT NOT NULL,
    PRIMARY KEY(property, basis, source_group, source_local_time)
  );
  `,
  `
  CREATE TABLE supplier_mail (
    id INTEGER PRIMARY KEY, mailbox TEXT NOT NULL, message_key TEXT NOT NULL, sender TEXT NOT NULL,
    subject TEXT NOT NULL, received_at TEXT NOT NULL, source_url TEXT,
    UNIQUE(mailbox,message_key)
  );
  CREATE TABLE supplier_mail_files (
    id INTEGER PRIMARY KEY, mail_id INTEGER NOT NULL REFERENCES supplier_mail(id), attachment_key TEXT NOT NULL,
    name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
    UNIQUE(mail_id,attachment_key)
  );
  CREATE TABLE supplier_mail_records (
    id INTEGER PRIMARY KEY, mail_id INTEGER NOT NULL REFERENCES supplier_mail(id),
    record_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('rate_sheet','promotion','policy')), payload TEXT NOT NULL,
    UNIQUE(mail_id,record_key)
  );
  `,
  `
  ALTER TABLE supplier_mail_records ADD COLUMN created_at TEXT;
  `,
  // Zalo messages read without a visible clock were stored undated; their id carries the send time (ms) after the "@".
  `
  UPDATE messages SET sent_at=strftime('%Y-%m-%dT%H:%M:%fZ', CAST(substr(source_key,18,13) AS INTEGER) / 1000.0, 'unixepoch')
  WHERE sent_at IS NULL AND source='zalo-web' AND substr(source_key,1,3)='id:' AND substr(source_key,17,1)='@'
    AND substr(source_key,31,1)='_' AND substr(source_key,4,13) NOT GLOB '*[^0-9]*' AND substr(source_key,18,13) NOT GLOB '*[^0-9]*'
    AND CAST(substr(source_key,18,13) AS INTEGER) BETWEEN 1420070400000 AND 4102444800000;
  `,
  // An engine that cannot see images (Gemini) leaves messages that need the original image for a vision engine (Codex).
  // Each request is tied to the message revision it was made for; leases record which queue they were claimed from.
  `
  ALTER TABLE processing_runs ADD COLUMN queue TEXT NOT NULL DEFAULT 'pending';
  CREATE TABLE image_requests (
    message_id INTEGER NOT NULL REFERENCES messages(id), revision INTEGER NOT NULL,
    reason TEXT NOT NULL, requested_by TEXT NOT NULL, request_run TEXT NOT NULL REFERENCES processing_runs(id),
    requested_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting'
      CHECK(status IN ('waiting','resolved','needs_review','superseded')),
    resolved_by TEXT, resolve_run TEXT REFERENCES processing_runs(id), resolved_at TEXT,
    PRIMARY KEY(message_id, revision)
  );
  CREATE INDEX image_requests_status ON image_requests(status, message_id);
  `,
  // L1: local hotel profiles to gather evidenced facts for DIMO sync, promo_type hint and promotion-level stay dates.
  `
  CREATE TABLE properties (
    id INTEGER PRIMARY KEY,
    property_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    province_city TEXT,
    address TEXT,
    phone TEXT,
    email TEXT,
    star_rating INTEGER CHECK(star_rating IS NULL OR (star_rating BETWEEN 1 AND 5)),
    website_url TEXT,
    evidence TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE promotions ADD COLUMN property_id INTEGER REFERENCES properties(id);
  ALTER TABLE promotions ADD COLUMN promo_type TEXT;
  ALTER TABLE promotions ADD COLUMN stay_start TEXT;
  ALTER TABLE promotions ADD COLUMN stay_end TEXT;
  CREATE INDEX promotions_property ON promotions(property_id);
  `,
  // L2-L4b: local copy of DIMO sync runs, item statuses, pending confirmations and confirmed hotel contracts.
  `
  CREATE TABLE dimo_runs (
    run_id TEXT PRIMARY KEY,
    client_run_id TEXT NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    counts TEXT NOT NULL DEFAULT '{}',
    items TEXT NOT NULL DEFAULT '[]',
    error TEXT
  );
  CREATE INDEX dimo_runs_started ON dimo_runs(started_at DESC);
  CREATE TABLE dimo_item_results (
    ref TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('hotel','promotion','contract')),
    external_id TEXT,
    result TEXT NOT NULL,
    dimo_id TEXT,
    pending_id TEXT,
    upload_id TEXT,
    promo_type TEXT,
    type_note TEXT,
    scan_status TEXT,
    error_code TEXT,
    message TEXT,
    review_status TEXT,
    review_label TEXT,
    dimo_state TEXT,
    state_label TEXT,
    superseded_by TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX dimo_item_results_external ON dimo_item_results(external_id);
  CREATE TABLE dimo_pending_cache (
    pending_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    hotel_ref TEXT,
    reason TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE property_contracts (
    id INTEGER PRIMARY KEY,
    property_id INTEGER NOT NULL REFERENCES properties(id),
    source_kind TEXT NOT NULL CHECK(source_kind IN ('attachment','mail_file')),
    attachment_id INTEGER REFERENCES attachments(id),
    mail_file_id INTEGER REFERENCES supplier_mail_files(id),
    sha256 TEXT NOT NULL,
    filename TEXT NOT NULL,
    media_type TEXT,
    size_bytes INTEGER NOT NULL,
    contract_number TEXT,
    valid_from TEXT,
    valid_to TEXT,
    supplier TEXT,
    status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','rejected')),
    confirmed_by TEXT,
    confirmed_at TEXT NOT NULL,
    CHECK((source_kind='attachment' AND attachment_id IS NOT NULL AND mail_file_id IS NULL) OR
          (source_kind='mail_file' AND mail_file_id IS NOT NULL AND attachment_id IS NULL))
  );
  CREATE UNIQUE INDEX property_contracts_attachment ON property_contracts(property_id, attachment_id) WHERE attachment_id IS NOT NULL;
  CREATE UNIQUE INDEX property_contracts_mail_file ON property_contracts(property_id, mail_file_id) WHERE mail_file_id IS NOT NULL;
  `,
  // Rate sheets read by the analysis from partner files (Zalo attachments and email files), one evidenced row per price,
  // kept apart from promotions; the email files waiting for that analysis; verified Google Maps places of hotels.
  `
  CREATE TABLE rate_sheets (
    id INTEGER PRIMARY KEY,
    sheet_key TEXT NOT NULL UNIQUE,
    property_id INTEGER REFERENCES properties(id),
    property TEXT NOT NULL,
    location TEXT,
    rate_type TEXT NOT NULL CHECK(rate_type IN ('TA','CONTRACT','NET','PUBLIC','OTHER')),
    title TEXT,
    supplier TEXT,
    file_sha256 TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_mime TEXT,
    file_bytes INTEGER NOT NULL,
    currency TEXT,
    booking_start TEXT,
    booking_end TEXT,
    stay_start TEXT,
    stay_end TEXT,
    conditions TEXT NOT NULL DEFAULT '{}',
    evidence TEXT NOT NULL DEFAULT '[]',
    verification TEXT NOT NULL CHECK(verification IN ('needs_review','unverified','verified')),
    issues TEXT NOT NULL DEFAULT '[]',
    engine TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX rate_sheets_property ON rate_sheets(property_id, rate_type);
  CREATE TABLE rate_sheet_lines (
    id INTEGER PRIMARY KEY,
    sheet_id INTEGER NOT NULL REFERENCES rate_sheets(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    room TEXT NOT NULL,
    guests INTEGER,
    occupancy TEXT,
    meal_plan TEXT,
    price INTEGER,
    currency TEXT,
    unit TEXT,
    booking_start TEXT,
    booking_end TEXT,
    stay_start TEXT,
    stay_end TEXT,
    season TEXT,
    day_type TEXT,
    days TEXT,
    conditions TEXT NOT NULL DEFAULT '{}',
    excerpt TEXT NOT NULL,
    page INTEGER,
    status TEXT NOT NULL CHECK(status IN ('ok','needs_review')),
    issues TEXT NOT NULL DEFAULT '[]',
    UNIQUE(sheet_id, position)
  );
  CREATE TABLE rate_sheet_sources (
    sheet_id INTEGER NOT NULL REFERENCES rate_sheets(id) ON DELETE CASCADE,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('attachment','mail_file')),
    group_id TEXT,
    message_id INTEGER REFERENCES messages(id),
    attachment_id INTEGER REFERENCES attachments(id),
    mail_file_id INTEGER REFERENCES supplier_mail_files(id),
    saved_at TEXT NOT NULL,
    CHECK((source_kind='attachment' AND attachment_id IS NOT NULL AND mail_file_id IS NULL) OR
          (source_kind='mail_file' AND mail_file_id IS NOT NULL AND attachment_id IS NULL))
  );
  CREATE UNIQUE INDEX rate_sheet_sources_attachment ON rate_sheet_sources(sheet_id, attachment_id) WHERE attachment_id IS NOT NULL;
  CREATE UNIQUE INDEX rate_sheet_sources_mail_file ON rate_sheet_sources(sheet_id, mail_file_id) WHERE mail_file_id IS NOT NULL;
  ALTER TABLE supplier_mail ADD COLUMN body TEXT;
  CREATE TABLE mail_file_analysis (
    mail_file_id INTEGER PRIMARY KEY REFERENCES supplier_mail_files(id),
    status TEXT NOT NULL CHECK(status IN ('pending','done','needs_review','irrelevant')),
    lease_engine TEXT,
    lease_until TEXT,
    text TEXT,
    text_status TEXT,
    outcome TEXT,
    reason TEXT,
    engine TEXT,
    queued_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX mail_file_analysis_status ON mail_file_analysis(status, mail_file_id);
  ALTER TABLE properties ADD COLUMN google_maps_url TEXT;
  ALTER TABLE properties ADD COLUMN maps_status TEXT;
  ALTER TABLE properties ADD COLUMN maps_evidence TEXT;
  CREATE TABLE dimo_item_results_v2 (
    ref TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('hotel','promotion','contract','rate_sheet')),
    external_id TEXT,
    result TEXT NOT NULL,
    dimo_id TEXT,
    pending_id TEXT,
    upload_id TEXT,
    promo_type TEXT,
    type_note TEXT,
    scan_status TEXT,
    error_code TEXT,
    message TEXT,
    review_status TEXT,
    review_label TEXT,
    dimo_state TEXT,
    state_label TEXT,
    superseded_by TEXT,
    updated_at TEXT NOT NULL,
    maps_result TEXT,
    maps_pending_id TEXT,
    warnings TEXT
  );
  INSERT INTO dimo_item_results_v2(ref,kind,external_id,result,dimo_id,pending_id,upload_id,promo_type,type_note,scan_status,
    error_code,message,review_status,review_label,dimo_state,state_label,superseded_by,updated_at)
    SELECT ref,kind,external_id,result,dimo_id,pending_id,upload_id,promo_type,type_note,
    scan_status,error_code,message,review_status,review_label,dimo_state,state_label,superseded_by,updated_at FROM dimo_item_results;
  DROP TABLE dimo_item_results;
  ALTER TABLE dimo_item_results_v2 RENAME TO dimo_item_results;
  CREATE INDEX dimo_item_results_external ON dimo_item_results(external_id);
  `,
  // 11: the Google Drive album of a hotel and its photos sorted into DIMO room types (contract v3). One row per Drive
  // file of the album: what was read from Drive, what the image check and the AI found, the operator's choice and
  // what DIMO answered. Downloaded files live in the store's photo cache, outside Git and the backup.
  `
  ALTER TABLE properties ADD COLUMN gdrive_album_url TEXT;
  ALTER TABLE dimo_item_results ADD COLUMN album_result TEXT;
  ALTER TABLE dimo_item_results ADD COLUMN album_pending_id TEXT;
  CREATE TABLE room_photos (
    id INTEGER PRIMARY KEY,
    property_id INTEGER NOT NULL REFERENCES properties(id),
    folder_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    resource_key TEXT,
    name TEXT NOT NULL,
    folder_path TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL,
    size_bytes INTEGER,
    md5 TEXT,
    modified_at TEXT,
    local_status TEXT NOT NULL DEFAULT 'listed'
      CHECK(local_status IN ('listed','ready','too_large','too_small','download_failed','broken','cannot_convert','gone')),
    original_sha256 TEXT,
    width INTEGER,
    height INTEGER,
    format TEXT,
    phash TEXT,
    sharpness REAL,
    brightness REAL,
    send_sha256 TEXT,
    send_mime TEXT,
    send_size INTEGER,
    converted INTEGER NOT NULL DEFAULT 0,
    ai_label TEXT,
    ai_confidence REAL,
    ai_reason TEXT,
    ai_scene TEXT,
    ai_poor INTEGER,
    ai_engine TEXT,
    ai_at TEXT,
    plan_state TEXT CHECK(plan_state IN ('proposed','excluded','chosen')),
    plan_by TEXT CHECK(plan_by IN ('auto','operator')),
    plan_room TEXT,
    plan_note TEXT,
    plan_reason TEXT,
    result TEXT,
    status TEXT,
    photo_id TEXT,
    sent_room TEXT,
    sent_sha256 TEXT,
    error_code TEXT,
    message TEXT,
    reject_reason TEXT,
    sent_at TEXT,
    checked_at TEXT,
    listed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(property_id, file_id)
  );
  CREATE INDEX room_photos_property ON room_photos(property_id, local_status);
  `,
  // 12: verbatim offer posts. One post is the consecutive messages of one sender (text, album, files) that the AI marked
  // as an offer; its text is joined from messages.body and its parts are the stored attachments, never rewritten.
  `
  CREATE TABLE offer_posts (
    id INTEGER PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id),
    post_key TEXT NOT NULL UNIQUE,
    sender TEXT,
    first_message_id INTEGER NOT NULL REFERENCES messages(id),
    sent_at TEXT NOT NULL,
    selection TEXT NOT NULL,
    text_verbatim TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('ready','incomplete','blocked','stopped','published','retracting','retracted')),
    block_reason TEXT,
    forced_at TEXT,
    ai_label TEXT NOT NULL,
    ai_confidence REAL NOT NULL,
    ai_reason TEXT,
    ai_engine TEXT,
    hotel_hints TEXT NOT NULL DEFAULT '[]',
    booking_to TEXT,
    stay_to TEXT,
    missing_parts INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    published_version INTEGER,
    publish_after TEXT,
    dimo_post_id TEXT,
    dimo_state TEXT,
    hidden_reason TEXT,
    published_at TEXT,
    retracted_at TEXT,
    retract_reason TEXT,
    error_code TEXT,
    message TEXT,
    run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX offer_posts_queue ON offer_posts(state, publish_after);
  CREATE INDEX offer_posts_group ON offer_posts(group_id, sent_at);
  CREATE TABLE offer_post_parts (
    post_id INTEGER NOT NULL REFERENCES offer_posts(id),
    seq INTEGER NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id),
    revision INTEGER NOT NULL,
    attachment_id INTEGER REFERENCES attachments(id),
    kind TEXT NOT NULL CHECK(kind IN ('text','image','file')),
    sha256 TEXT,
    mime TEXT,
    name TEXT,
    bytes INTEGER,
    status TEXT NOT NULL CHECK(status IN ('ok','missing','not_allowed','rejected')),
    dimo_media_id TEXT,
    dimo_media_kind TEXT,
    PRIMARY KEY(post_id, seq)
  );
  CREATE INDEX offer_post_parts_message ON offer_post_parts(message_id);
  `,
  // 13: a rate sheet can come from the text of a Zalo message, not only from a file. SQLite cannot change a CHECK, so
  // the table is rebuilt; nothing references it.
  `
  CREATE TABLE rate_sheet_sources_13 (
    sheet_id INTEGER NOT NULL REFERENCES rate_sheets(id) ON DELETE CASCADE,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('attachment','mail_file','message')),
    group_id TEXT,
    message_id INTEGER REFERENCES messages(id),
    attachment_id INTEGER REFERENCES attachments(id),
    mail_file_id INTEGER REFERENCES supplier_mail_files(id),
    saved_at TEXT NOT NULL,
    CHECK((source_kind='attachment' AND attachment_id IS NOT NULL AND mail_file_id IS NULL) OR
          (source_kind='mail_file' AND mail_file_id IS NOT NULL AND attachment_id IS NULL) OR
          (source_kind='message' AND message_id IS NOT NULL AND attachment_id IS NULL AND mail_file_id IS NULL))
  );
  INSERT INTO rate_sheet_sources_13(sheet_id,source_kind,group_id,message_id,attachment_id,mail_file_id,saved_at)
    SELECT sheet_id,source_kind,group_id,message_id,attachment_id,mail_file_id,saved_at FROM rate_sheet_sources;
  DROP TABLE rate_sheet_sources;
  ALTER TABLE rate_sheet_sources_13 RENAME TO rate_sheet_sources;
  CREATE UNIQUE INDEX rate_sheet_sources_attachment ON rate_sheet_sources(sheet_id, attachment_id) WHERE attachment_id IS NOT NULL;
  CREATE UNIQUE INDEX rate_sheet_sources_mail_file ON rate_sheet_sources(sheet_id, mail_file_id) WHERE mail_file_id IS NOT NULL;
  CREATE UNIQUE INDEX rate_sheet_sources_message ON rate_sheet_sources(sheet_id, message_id) WHERE source_kind='message';
  `,
  // 14: where a photo's bytes came from: Zalo's viewer ("Lưu về máy", full size) or the chat preview, and why the
  // preview was kept. Not part of the message snapshot, so older messages keep their content hash.
  db => {
    const columns = new Set(db.prepare('PRAGMA table_info(attachments)').all().map(column => column.name));
    if (!columns.has('image_source')) db.exec('ALTER TABLE attachments ADD COLUMN image_source TEXT');
    if (!columns.has('image_note')) db.exec('ALTER TABLE attachments ADD COLUMN image_note TEXT');
  },
];

export function openStore(dirs) {
  privateDirectory(dirs.root);
  const db = new DatabaseSync(dirs.db, { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version > migrations.length) throw new Error('DATABASE_VERSION_TOO_NEW');
      for (let index = version; index < migrations.length; index++) {
        if (typeof migrations[index] === 'function') migrations[index](db);
        else db.exec(migrations[index]);
        db.exec('PRAGMA user_version=' + (index + 1));
      }
      backfillLegacyProperties(db);
      db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)').run('mode', json(dirs.mode));
      if (setting(db, 'mode') !== dirs.mode) throw new Error('DATA_DIRECTORY_MODE_MISMATCH');
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function backfillLegacyProperties(db) {
  const unlinked = db.prepare('SELECT id,property,location FROM promotions WHERE property IS NOT NULL AND property_id IS NULL ORDER BY id').all();
  if (!unlinked.length) return;
  const slug = value => fold(String(value ?? '').normalize('NFKC')).replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
  const makeKey = (name, province) => {
    const base = slug(name);
    if (!base) return null;
    const prov = province ? slug(province) : '';
    const combined = prov ? base + '--' + prov : base;
    return combined.length <= 180 ? combined : combined.slice(0, 171).replace(/-+$/gu, '') + '-' + sha256(combined).slice(0, 8);
  };
  const find = db.prepare('SELECT id FROM properties WHERE property_key=?');
  const insert = db.prepare('INSERT INTO properties(property_key,name,province_city,created_at,updated_at) VALUES (?,?,?,?,?)');
  const link = db.prepare('UPDATE promotions SET property_id=? WHERE id=?');
  const time = now();
  for (const row of unlinked) {
    const name = String(row.property ?? '').trim();
    const province = row.location?.trim() || null;
    const key = makeKey(name, province);
    if (!key) continue;
    let target = find.get(key)?.id;
    if (!target) target = Number(insert.run(key, name, province, time, time).lastInsertRowid);
    link.run(target, row.id);
  }
}

export function transaction(db, callback) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function setting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, json(value));
}

export function groups(db, activeOnly = false) {
  return db.prepare(`
    SELECT g.id,g.name,g.supplier,g.metadata,g.state,g.created_at,g.updated_at,g.last_collected_at,
      (SELECT COUNT(*) FROM messages m WHERE m.group_id=g.id) AS messages,
      EXISTS(SELECT 1 FROM collection_gaps c WHERE c.group_id=g.id AND c.ended_at IS NULL) AS open_gap
    FROM groups g WHERE ${activeOnly ? "g.state='active'" : "g.state!='removed'"} ORDER BY g.name,g.id
  `).all().map(row => ({...row, metadata: parse(row.metadata)}));
}

export function addGroup(db, { id, name, supplier, metadata, openApproved }) {
  const time = now();
  db.prepare(`
    INSERT INTO groups(id,name,supplier,metadata,state,created_at,updated_at,open_approved)
    VALUES(?,?,?,?,'active',?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, supplier=excluded.supplier,
      -- The operator's offer-post switch (set in the dashboard) survives a re-enrollment from the scan list or config.
      metadata=CASE WHEN json_type(groups.metadata,'$.offer_publish') IS NULL THEN excluded.metadata
        ELSE json_set(excluded.metadata,'$.offer_publish',groups.metadata -> '$.offer_publish') END,
      updated_at=excluded.updated_at, open_approved=excluded.open_approved,
      state=CASE WHEN groups.state='removed' THEN 'paused' ELSE groups.state END
  `).run(id, name, supplier ?? null, json(metadata ?? {}), time, time, Number(!!openApproved));
}

export function changeGroup(db, id, state) {
  const time = now();
  return transaction(db, () => {
    const previous = db.prepare('SELECT state FROM groups WHERE id=?').get(id)?.state;
    if (!previous || previous === 'removed') throw new Error('GROUP_NOT_AVAILABLE');
    if (state === previous) return;
    db.prepare("UPDATE groups SET state=?,updated_at=?,checkpoint=NULL WHERE id=?").run(state, time, id);
    if (state !== 'active') beginGap(db, id, time, 'group_' + state);
    else endGap(db, id, time);
  });
}

export function beginGap(db, groupId, start, reason) {
  db.prepare('INSERT OR IGNORE INTO collection_gaps(group_id,started_at,reason) VALUES(?,?,?)')
    .run(groupId, start, reason);
}

export function endGap(db, groupId, end) {
  db.prepare('UPDATE collection_gaps SET ended_at=MAX(started_at,?) WHERE group_id IS ? AND ended_at IS NULL')
    .run(end, groupId);
}

export function readGaps(db, { from, until, groupId, after = 0, limit = 100 } = {}) {
  return db.prepare(`SELECT id,group_id,started_at,ended_at,reason FROM collection_gaps c
    WHERE id>? AND (? IS NULL OR COALESCE(ended_at,'9999')>=?) AND (? IS NULL OR started_at<?)
    AND (? IS NULL OR group_id IS NULL OR group_id=?)
    AND (group_id IS NULL OR EXISTS(SELECT 1 FROM groups g WHERE g.id=c.group_id AND g.state='active'))
    ORDER BY id LIMIT ?`).all(after, from ?? null, from ?? null, until ?? null, until ?? null,
      groupId ?? null, groupId ?? null, limit);
}

export function blobPath(dirs, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('INVALID_ATTACHMENT_HASH');
  return join(dirs.attachments, hash);
}

export function saveBlob(dirs, bytes) {
  const hash = sha256(bytes);
  privateDirectory(dirs.attachments);
  const target = blobPath(dirs, hash);
  if (!existsSync(target)) {
    const temp = target + '.' + randomUUID() + '.part';
    try {
      writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return hash;
}

function attachmentRecord(dirs, item, slot) {
  const stored = Buffer.isBuffer(item.bytes) && item.bytes.length > 0 && item.bytes.length <= maxAttachment;
  return {
    slot, kind: item.kind, name: item.name ?? null, mime: item.mime ?? null,
    bytes: stored ? item.bytes.length : null, sha256: stored ? saveBlob(dirs, item.bytes) : null,
    // "stored" always means the bytes are in the blob store; a cached description without bytes is resolved below.
    download_status: stored ? 'stored' : item.downloadStatus === 'stored' ? 'unavailable' : (item.downloadStatus ?? 'unavailable'),
    image_source: stored && item.kind === 'image' ? item.imageSource ?? null : null,
    image_note: stored && item.kind === 'image' ? item.imageNote ?? null : null,
  };
}

// The snapshot (and so the content hash) of a message leaves out where a photo came from.
const snapshotFile = ({ image_source: _source, image_note: _note, ...item }) => item;

function storeEvent(db, dirs, groupId, event, collectedAt) {
  if (event.groupId !== groupId || event.source !== (dirs.mode === 'mock' ? 'mock' : 'zalo-web')) {
    throw new Error('MESSAGE_SCOPE_MISMATCH');
  }
  if (!event.sourceId && !event.occurrence) throw new Error('MESSAGE_ID_UNAVAILABLE');
  const sourceKey = event.sourceId ? 'id:' + event.sourceId : 'occurrence:' + event.occurrence;
  const previous = db.prepare(`SELECT id,revision,content_hash,metadata,sent_at FROM messages
    WHERE source=? AND account_id=? AND group_id=? AND source_key=?`)
    .get(event.source, event.accountId, groupId, sourceKey);
  const observedAttachments = (event.attachments ?? []).map((item, slot) => attachmentRecord(dirs, item, slot));
  const previousMetadata = previous ? parse(previous.metadata) : {};
  const sameAttachments = previous && previousMetadata.attachment_version === event.metadata?.attachment_version;
  const attachments = sameAttachments ? observedAttachments.map(item => {
    if (item.download_status === 'stored' || event.recalled) return item;
    const old = db.prepare(`SELECT kind,name,mime,bytes,sha256,download_status,image_source,image_note FROM attachments
      WHERE message_id=? AND revision=? AND slot=?`).get(previous.id, previous.revision, item.slot);
    if (old?.download_status === 'stored' && old.sha256 && old.kind === item.kind && old.name === item.name) {
      return { slot: item.slot, ...old };
    }
    return item;
  }) : observedAttachments;
  const value = {
    sentAt: event.sentAt ?? previous?.sent_at ?? null, sender: event.sender ?? null, kind: event.kind,
    body: event.text ?? null, replyId: event.replyId ?? null, edited: event.edited ?? null,
    recalled: event.recalled ?? null, metadata: {
      ...(previousMetadata.historical_evidence ? { historical_evidence: true } : {}),
      ...event.metadata,
    }, attachments: attachments.map(snapshotFile),
  };
  const snapshot = json(value);
  const hash = sha256(snapshot);
  if (previous?.content_hash === hash) return 0;
  const revision = (previous?.revision ?? 0) + 1;
  const bindings = [
    value.sentAt, collectedAt, value.sender, value.kind, value.body, fold(value.body ?? ''),
    value.replyId, value.edited === null ? null : Number(value.edited),
    value.recalled === null ? null : Number(value.recalled), json(value.metadata), hash, revision,
  ];
  let id = previous?.id;
  if (id) {
    db.prepare(`UPDATE messages SET sent_at=?,updated_at=?,sender=?,kind=?,body=?,body_search=?,reply_id=?,
      edited=?,recalled=?,metadata=?,content_hash=?,revision=?,processing_status='pending',processed_at=NULL WHERE id=?`)
      .run(...bindings, id);
    // A new revision goes back to the normal queue; a wait for the image of an older revision no longer applies.
    db.prepare("UPDATE image_requests SET status='superseded' WHERE message_id=? AND revision<? AND status='waiting'").run(id, revision);
  } else {
    id = Number(db.prepare(`INSERT INTO messages(sent_at,updated_at,sender,kind,body,body_search,reply_id,
      edited,recalled,metadata,content_hash,revision,group_id,source,account_id,source_id,source_key,collected_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(...bindings, groupId, event.source, event.accountId, event.sourceId ?? null, sourceKey, collectedAt).lastInsertRowid);
  }
  db.prepare('INSERT INTO message_versions VALUES (?,?,?)').run(id, revision, snapshot);
  const insert = db.prepare(`INSERT INTO attachments(message_id,revision,slot,kind,name,mime,bytes,sha256,download_status,image_source,image_note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const item of attachments) {
    insert.run(id, revision, item.slot, item.kind, item.name, item.mime, item.bytes, item.sha256, item.download_status,
      item.image_source ?? null, item.image_note ?? null);
  }
  return 1;
}

export function ingest(db, dirs, group, result, collectedAt = now()) {
  return transaction(db, () => {
    const current = db.prepare('SELECT state,checkpoint,open_approved FROM groups WHERE id=?').get(group.id);
    if (current?.state !== 'active' || current.checkpoint !== group.checkpoint ||
      (dirs.mode === 'live' && !current.open_approved)) return 0;
    if (result.gap) {
      beginGap(db, group.id, group.last_collected_at ?? collectedAt, result.gap);
      db.prepare('INSERT INTO collection_errors(group_id,occurred_at,code) VALUES(?,?,?)')
        .run(group.id, collectedAt, result.gap);
    }
    let count = 0;
    for (const event of result.events) {
      if (event.accountId !== setting(db, 'account_id', dirs.mode === 'mock' ? 'synthetic' : null)) {
        throw new Error('MESSAGE_ACCOUNT_MISMATCH');
      }
      count += storeEvent(db, dirs, group.id, event, collectedAt);
    }
    if (!result.preserveCollectionMark) {
      db.prepare('UPDATE groups SET checkpoint=?,last_collected_at=? WHERE id=?')
        .run(result.preserveCheckpoint ? current.checkpoint : json(result.checkpoint), collectedAt, group.id);
      endGap(db, group.id, collectedAt);
    }
    return count;
  });
}

export function importHistoricalEvidence(db, dirs, { groupId, day, sourceId, sentAt, text }) {
  const [from, until] = dateWindow(day);
  const timestamp = new Date(sentAt).toISOString();
  if (dirs.mode !== 'live' || timestamp < from || timestamp >= until ||
    !sourceId.endsWith('_' + groupId) || !text.trim() || text.length > 16000) {
    throw new Error('HISTORICAL_EVIDENCE_SCOPE_MISMATCH');
  }
  return transaction(db, () => {
    const group = db.prepare("SELECT open_approved FROM groups WHERE id=? AND state='active'").get(groupId);
    const accountId = setting(db, 'account_id');
    if (!group?.open_approved || !accountId) throw new Error('HISTORICAL_EVIDENCE_SCOPE_MISMATCH');
    const lookup = db.prepare(`SELECT id,body FROM messages
      WHERE source='zalo-web' AND account_id=? AND group_id=? AND source_key=?`);
    const sourceKey = 'id:' + sourceId;
    const existing = lookup.get(accountId, groupId, sourceKey);
    if (existing) {
      if (existing.body !== text) throw new Error('HISTORICAL_EVIDENCE_CHANGED');
      return existing.id;
    }
    storeEvent(db, dirs, groupId, { source: 'zalo-web', accountId, groupId, sourceId,
      sentAt: timestamp, kind: 'text', text, metadata: { historical_evidence: true } }, now());
    return lookup.get(accountId, groupId, sourceKey).id;
  });
}

// `conversation` says whether the message comes from a Zalo group or a 1–1 chat with a person ('contact').
const messageFields = `m.id,m.group_id,g.name AS group_name,g.supplier,
 CASE WHEN json_extract(g.metadata,'$.kind')='contact' THEN 'contact' ELSE 'group' END AS conversation,m.source,m.source_id,m.sent_at,
 m.collected_at,m.updated_at,m.kind,m.body,m.reply_id,m.edited,m.recalled,m.revision,m.processing_status`;

export function messages(db, { groupId, from, until, kind, term, after = 0, limit = 50 } = {}) {
  const lower = term ? fold(term) : null;
  return db.prepare(`SELECT ${messageFields}
    FROM messages m JOIN groups g ON m.group_id=g.id
    WHERE g.state='active' AND m.id>? AND (? IS NULL OR m.group_id=?)
      AND (? IS NULL OR m.kind=?) AND (? IS NULL OR m.sent_at>=?)
      AND (? IS NULL OR m.sent_at<?) AND (? IS NULL OR instr(m.body_search,?)>0)
    ORDER BY m.id LIMIT ?`).all(after, groupId ?? null, groupId ?? null, kind ?? null, kind ?? null,
      from ?? null, from ?? null, until ?? null, until ?? null, lower, lower, limit);
}

export function messageById(db, id) {
  return db.prepare(`SELECT ${messageFields} FROM messages m JOIN groups g ON g.id=m.group_id
    WHERE m.id=? AND g.state='active'`).get(id);
}

export function messageRevision(db, id, revision) {
  const message = messageById(db, id);
  const row = message && db.prepare('SELECT snapshot FROM message_versions WHERE message_id=? AND revision=?')
    .get(id, revision);
  if (!row) throw new Error('MESSAGE_REVISION_NOT_AVAILABLE');
  const { sender, metadata, attachments, ...value } = parse(row.snapshot);
  return { id, group_id: message.group_id, revision, ...value };
}

export function messageContext(db, id, radius) {
  const target = messageById(db, id);
  if (!target) throw new Error('MESSAGE_NOT_AVAILABLE');
  const query = `SELECT ${messageFields} FROM messages m JOIN groups g ON g.id=m.group_id
    WHERE g.state='active' AND m.group_id=? AND m.id`;
  const before = db.prepare(query + '<? ORDER BY m.id DESC LIMIT ?').all(target.group_id, id, radius);
  const after = db.prepare(query + '>? ORDER BY m.id LIMIT ?').all(target.group_id, id, radius);
  const reply = target.reply_id && db.prepare(query.replace(/m\.id$/, 'm.source_id') + '=?')
    .get(target.group_id, target.reply_id);
  return { target, reply: reply || null, nearby: [...before.reverse(), ...after] };
}

export function attachmentsFor(db, id, revision) {
  if (!messageById(db, id)) throw new Error('MESSAGE_NOT_AVAILABLE');
  return db.prepare(`SELECT a.id,a.message_id,a.revision,a.kind,a.name,a.mime,a.bytes,a.sha256,
    a.download_status,a.ocr_status,substr(a.ocr_text,1,12000) AS ocr_text
    FROM attachments a JOIN messages m ON m.id=a.message_id
    WHERE m.id=? AND a.revision=COALESCE(?,m.revision) ORDER BY a.slot LIMIT 20`).all(id, revision ?? null);
}

// Full transcribed text of one attachment (OCR or file text); evidence is checked against all of it.
export function attachmentText(db, id) {
  return db.prepare('SELECT ocr_text FROM attachments WHERE id=?').get(id)?.ocr_text ?? null;
}

// Puts the full-size copy of a stored photo in place of its preview (call inside a transaction): the given row and the
// same photo in the message's latest revision, whose snapshot and content hash follow, so the next scan, which reads
// the file back from that row, sees no new revision. Returns the latest revision's row id.
export function replaceStoredImage(db, dirs, attachmentId, bytes, mime) {
  const row = db.prepare("SELECT * FROM attachments WHERE id=? AND kind='image' AND download_status='stored'").get(attachmentId);
  if (!row) throw new Error('ATTACHMENT_NOT_AVAILABLE');
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxAttachment) throw new Error('ATTACHMENT_TOO_LARGE');
  const hash = saveBlob(dirs, bytes);
  const update = db.prepare("UPDATE attachments SET sha256=?,bytes=?,mime=?,image_source='viewer',image_note=NULL WHERE id=?");
  update.run(hash, bytes.length, mime, row.id);
  const message = db.prepare('SELECT revision FROM messages WHERE id=?').get(row.message_id);
  const latest = message && db.prepare("SELECT id FROM attachments WHERE message_id=? AND revision=? AND slot=? AND kind='image' AND download_status='stored'")
    .get(row.message_id, message.revision, row.slot);
  if (latest) {
    update.run(hash, bytes.length, mime, latest.id);
    const version = db.prepare('SELECT snapshot FROM message_versions WHERE message_id=? AND revision=?').get(row.message_id, message.revision);
    if (version) {
      const value = parse(version.snapshot);
      value.attachments = (value.attachments ?? []).map(item => item.slot === row.slot ? { ...item, mime, bytes: bytes.length, sha256: hash } : item);
      const snapshot = json(value);
      db.prepare('UPDATE message_versions SET snapshot=? WHERE message_id=? AND revision=?').run(snapshot, row.message_id, message.revision);
      db.prepare('UPDATE messages SET content_hash=? WHERE id=?').run(sha256(snapshot), row.message_id);
    }
  }
  return { id: latest?.id ?? row.id, sha256: hash, bytes: bytes.length, previous_sha256: row.sha256 };
}

// A photo whose latest revision holds a preview while an earlier revision of the same message kept the full-size copy
// (an older collector read it again): puts that copy back in the latest revision. Returns how many were restored.
export function restoreFullSizeImages(db, dirs) {
  const rows = db.prepare(`SELECT a.id,a.message_id,a.slot FROM attachments a JOIN messages m ON m.id=a.message_id AND a.revision=m.revision
    WHERE a.kind='image' AND a.download_status='stored' AND COALESCE(a.image_source,'')<>'viewer'
      AND EXISTS (SELECT 1 FROM attachments b WHERE b.message_id=a.message_id AND b.slot=a.slot AND b.kind='image'
        AND b.download_status='stored' AND b.image_source='viewer')`).all();
  const best = db.prepare(`SELECT id,mime FROM attachments WHERE message_id=? AND slot=? AND kind='image' AND download_status='stored'
    AND image_source='viewer' ORDER BY bytes DESC LIMIT 1`);
  let restored = 0;
  for (const row of rows) {
    const copy = best.get(row.message_id, row.slot);
    try {
      const bytes = loadAttachment(db, dirs, copy.id).bytes;
      transaction(db, () => replaceStoredImage(db, dirs, row.id, bytes, copy.mime));
      restored++;
    } catch {}
  }
  return restored;
}

export function loadAttachment(db, dirs, id) {
  const row = db.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id
    JOIN groups g ON g.id=m.group_id WHERE g.state='active' AND a.id=? AND a.download_status='stored'`).get(id);
  if (!row || row.bytes > maxAttachment) throw new Error('ATTACHMENT_NOT_AVAILABLE');
  const bytes = readFileSync(blobPath(dirs, row.sha256));
  if (bytes.length !== row.bytes || sha256(bytes) !== row.sha256) throw new Error('ATTACHMENT_INTEGRITY_ERROR');
  return { row, bytes };
}
