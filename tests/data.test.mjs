import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockCollector, collectGroup, lockCollector, runCollector } from '../src/collector.mjs';
import { addGroup, attachmentsFor, changeGroup, groups, ingest, messages, openStore, readGaps, setSetting } from '../src/database.mjs';
import { archiveExpiredPromotion, claimBatch, completeBatch, promotionHistory, queryPromotions, restoreArchivedPromotion,
  submissionSchema, submitBatch, verifyPromotion } from '../src/extraction.mjs';
import { createBackup, restoreBackup } from '../src/maintenance.mjs';
import { buildReport, renderReport } from '../src/reporting.mjs';
import { dateWindow, localDate, paths } from '../src/runtime.mjs';
import { evidencedPrices } from '../src/price-evidence.mjs';
import { importWeeklyLocalOffers, weeklyLocalOffers } from '../src/weekly-local-offers.mjs';
import { importHistoricalEvidence } from '../src/database.mjs';
import { analysisArgs, analysisEngine, requestManualScan,scanFailures,scanStatus } from '../src/manual-scans.mjs';
import { codexModelState, scanCodexModels, selectCodexModel, selectedAnalysisModel, selectedCodexModel } from '../src/codex-models.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true, maxRetries: 4 });
});
const open = () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-test-'));
  roots.push(root);
  const dirs = paths('mock', root);
  return { dirs, db: openStore(dirs) };
};
const sentAt = '2026-11-26T02:00:00.000Z';
const group = (db, id = 'hotel-a') => db.prepare('SELECT * FROM groups WHERE id=?').get(id);
const add = (db, id = 'hotel-a') => addGroup(db, { id, name: 'Synthetic hotel group ' + id,
  supplier: 'Synthetic supplier', openApproved: false });
const event = (sourceId, text, options) => ({
  source: 'mock', accountId: 'synthetic', groupId: 'hotel-a', sourceId, kind: 'text', text, sentAt, ...options,
});
const seed = (db, dirs, ...events) => ingest(db, dirs, group(db), { events, checkpoint: { tail: events.at(-1).sourceId } });

test('time-based continuation saves only messages from the next second and skips a group without a mark',async()=>{
  const {dirs,db}=open();
  const stop=new AbortController();
  let run;
  try {
    add(db);
    add(db,'without-mark');
    const previous=Math.floor((Date.now()-60000)/1000)*1000;
    const at=ms=>new Date(ms).toISOString();
    db.prepare('UPDATE groups SET last_collected_at=? WHERE id=?').run(at(previous),'hotel-a');
    setSetting(db,'enabled',true);
    setSetting(db,'heartbeat',at(Date.now()));
    requestManualScan(db,'next');
    const create=(id,ms)=>({sourceId:id,text:id,kind:'text',sentAt:ms===null ? null : at(ms),attachments:[]});
    const adapter={
      async snapshot() {return {rows:[]};},
      async history(current,{since,onRows}) {
        assert.equal(current.id,'hotel-a');
        assert.equal(since,previous+1000);
        await onRows([create('old',previous-1000),create('same-second',previous+999),create('boundary',previous+1000),
          create('fresh',previous+1800),create('future',Date.now()+3600000),create('unclear',null)]);
        return {complete:true,tail:'fresh'};
      },
      async close() {},
    };
    run=runCollector(db,dirs,adapter,{signal:stop.signal,intervalMs:500});
    for(let attempt=0;attempt<40 && scanStatus(db).status!=='done';attempt++) await delay(20);
    const job=scanStatus(db);
    assert.equal(job.status,'done');
    assert.equal(job.saved,2);
    assert.equal(job.partial,1);
    assert.equal(job.errors[0].code,'SCAN_NO_PREVIOUS_MARK');
    assert.deepEqual(messages(db,{groupId:'hotel-a'}).map(item=>item.body),['boundary','fresh']);
  } finally {stop.abort(); try {await run;} finally {db.close();}}
});

test('migrations, transaction rollback, WAL, scoped messages and stable identifier deduplication', () => {
  const { dirs, db } = open();
  try {
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    add(db);
    assert.throws(() => seed(db, dirs, event('a', 'same'), event('b', 'outside', { groupId: 'outside' })), /SCOPE/);
    assert.equal(messages(db).length, 0);
    assert.equal(seed(db, dirs, event('a', 'Phú Quốc'), event('b', 'Phú Quốc')), 2);
    assert.equal(seed(db, dirs, event('a', 'Phú Quốc')), 0);
    assert.equal(messages(db, { term: 'phu quoc' }).length, 2);
    assert.equal(messages(db, { term: "' OR 1=1 --" }).length, 0);
    assert.equal(messages(db, { after: messages(db)[0].id }).length, 1);
    assert.equal(seed(db, dirs, event('a', 'Updated', { edited: true })), 1);
    assert.equal(seed(db, dirs, event('a', null, { recalled: true })), 1);
    assert.equal(messages(db)[0].revision, 3);
    changeGroup(db, 'hotel-a', 'paused');
    assert.equal(messages(db).length, 0);
    assert.equal(seed(db, dirs, event('c', 'blocked')), 0);
    changeGroup(db, 'hotel-a', 'active');
    assert.equal(groups(db, true)[0].messages, 2);
  } finally { db.close(); }
});

test('no baseline history, new snapshot, offline gap and reconnect, missing tail, one collector lock', async () => {
  const { dirs, db } = open();
  const fixture = join(dirs.root, 'fixture.json');
  const input = groups => writeFileSync(fixture, JSON.stringify({ groups }));
  const adapter = new MockCollector(fixture);
  const snapshot = () => collectGroup(db, dirs, adapter, group(db), 'synthetic');
  try {
    add(db);
    const old = { sourceId: 'old', text: 'old', sentAt };
    const next = { sourceId: 'new', text: 'new', sentAt };
    input({ 'hotel-a': [old], outside: [next] });
    assert.equal(await snapshot(), 0);
    input({ 'hotel-a': [old, next], outside: [next] });
    assert.equal(await snapshot(), 1);
    assert.equal(messages(db).length, 1);
    writeFileSync(fixture, '{"status":"OFFLINE"}');
    assert.equal((await runCollector(db, dirs, adapter, { once: true })).failed, true);
    input({ 'hotel-a': [{ sourceId: 'unknown', text: 'after missing tail' }] });
    assert.equal((await runCollector(db, dirs, adapter, { once: true })).failed, false);
    assert.equal(messages(db).length, 1);
    assert.ok(readGaps(db).some(gap => gap.reason === 'offline'));
    input({ 'hotel-a': [{ sourceId: 'unknown', text: 'anchor' }, { sourceId: 'latest', text: 'after gap' }] });
    assert.equal(await snapshot(), 1);
    const release = lockCollector(dirs);
    try { assert.throws(() => lockCollector(dirs), /ALREADY_RUNNING/); }
    finally { release(); }
  } finally { db.close(); }
});

const rate = price => ({
  room: 'Deluxe', price, currency: 'VND', unit: 'phòng/đêm',
  stay_start: '2026-12-01', stay_end: '2026-12-15',
});
const makeSubmission = (run, body, fields, promotion) => submissionSchema.parse({
  batch_id: run.id,
  results: run.messages.map(message => ({ message_id: message.id, disposition: 'relevant' })),
  promotions: [{
    ...(promotion && { promotion_id: promotion.id, expected_version: promotion.version }),
    fields, sources: [{ message_id: run.messages[0].id, excerpt: body }],
  }],
});
test('staged batch survives restart, persists auditable price changes, and respects verification', () => {
  const opened = open();
  let { dirs, db } = opened;
  try {
    add(db);
    seed(db, dirs, event('m1', 'Khách sạn Mẫu có ưu đãi Deluxe 1tr2 VND/phòng/đêm'));
    const run = claimBatch(db);
    const first = makeSubmission(run, 'Khách sạn Mẫu có ưu đãi Deluxe 1tr2 VND/phòng/đêm', {
      property: 'Khách sạn Mẫu', location: 'Phú Quốc', title: 'Khuyến mãi mẫu', status: 'active',
      verification: 'unverified', rates: [rate(1200000)],
    });
    assert.throws(() => submitBatch(db, makeSubmission(run, 'invented', first.promotions[0].fields)), /EXCERPT/);
    submitBatch(db, first);
    assert.equal(messages(db)[0].processing_status, 'pending');
    db.close();
    db = openStore(dirs);
    assert.equal(claimBatch(db).status, 'staged');
    const completed = completeBatch(db, run.id);
    assert.equal(completed.new, 1);
    assert.deepEqual(completeBatch(db, run.id), completed);
    const initial = queryPromotions(db, { location: 'Phú Quốc' })[0];
    seed(db, dirs, event('m2', 'Giảm Deluxe còn 950K'));
    const next = claimBatch(db);
    submitBatch(db, makeSubmission(next, '950K', { rates: [rate(950000)] }, initial));
    assert.equal(completeBatch(db, next.id).updated, 1);
    const changed = queryPromotions(db, { maxPrice: 1000000, currency: 'VND' })[0];
    const history = promotionHistory(db, changed.id);
    assert.equal(history.versions[0].change_type, 'price');
    assert.equal(history.versions[1].snapshot.rates[0].price, 1200000);
    assert.equal(history.sources.length, 2);
    verifyPromotion(db, changed.id, changed.version);
    const verified = queryPromotions(db)[0];
    seed(db, dirs, event('m3', 'Stop sell toàn bộ'));
    const conflict = claimBatch(db);
    submitBatch(db, makeSubmission(conflict, 'Stop sell', { status: 'stop_sell' }, verified));
    assert.equal(completeBatch(db, conflict.id).reviews, 1);
    assert.equal(queryPromotions(db)[0].status, 'active');
    const report = buildReport(db, { from: localDate() });
    assert.equal(report.counts.price_changes, 1);
    const md = renderReport(report, 'md');
    assert.match(md, /Khuyến mãi mẫu/);
    // The report is read by staff: dates as dd/mm/yyyy, money as "950.000 ₫", states in words, no ids or codes.
    assert.match(md, /950\.000 ₫/u);
    assert.match(md, /\d{2}\/\d{2}\/\d{4}/u);
    assert.doesNotMatch(md, /\d{4}-\d{2}-\d{2}|Asia\/Ho_Chi_Minh|ID \/ phiên bản|VND/u);
    assert.doesNotMatch(md.replaceAll('\_', '_'), /(?:active|verified|unverified|needs_review|stop_sell|sold_out|cancelled|expired|unknown|null|undefined|true|false)/u);
    assert.match(renderReport(report, 'csv'), /950000/);
    assert.equal(JSON.parse(renderReport(report, 'json')).counts.processed, 3);
  } finally { db.close(); }
});

test('edited revision invalidates an outstanding batch and new revision can be claimed', () => {
  const { dirs, db } = open();
  try {
    add(db);
    seed(db, dirs, event('m1', 'initial'));
    const run = claimBatch(db);
    submitBatch(db, { batch_id: run.id, results: [{ message_id: run.messages[0].id, disposition: 'irrelevant' }], promotions: [] });
    seed(db, dirs, event('m1', 'updated', { edited: true }));
    assert.throws(() => completeBatch(db, run.id), /BATCH_MESSAGE_CHANGED/);
    assert.equal(claimBatch(db).messages[0].revision, 2);
  } finally { db.close(); }
});

test('snapshot backup and new-directory restore include blobs and disable services', async () => {
  const { dirs, db } = open();
  try {
    add(db);
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    seed(db, dirs, event('img', null, { kind: 'image', attachments: [{ kind: 'image', mime: 'image/png', bytes: png }] }),
      event('doc', null, { kind: 'document', attachments: [{ kind: 'document', name: 'synthetic.pdf' }] }));
    setSetting(db, 'enabled', true);
    const backup = await createBackup(db, dirs);
    const restore = paths('mock', join(dirs.root, 'restored'));
    restoreBackup(backup, restore);
    assert.throws(() => restoreBackup(backup, restore), /NEW_DIRECTORY/);
    const restored = openStore(restore);
    try {
      assert.equal(messages(restored).length, 2);
      assert.equal(attachmentsFor(restored, 1)[0].download_status, 'stored');
      assert.equal(attachmentsFor(restored, 2)[0].download_status, 'unavailable');
      assert.equal(restored.prepare("SELECT value FROM settings WHERE key='enabled'").get().value, 'false');
    } finally { restored.close(); }
  } finally { db.close(); }
});

test('re-seen image keeps its stored blob without a new revision and backup skips rows without bytes', async () => {
  const { dirs, db } = open();
  try {
    add(db);
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const image = (sourceId, attachment) => event(sourceId, null, { kind: 'image', metadata: { attachment_version: 'v1' },
      attachments: [{ kind: 'image', name: sourceId + '.png', mime: 'image/png', ...attachment }] });
    seed(db, dirs, image('img', { bytes: png }));
    // Collector cache path: same attachment version, description only, no bytes.
    assert.equal(seed(db, dirs, image('img', { downloadStatus: 'stored' })), 0);
    const [kept] = attachmentsFor(db, 1);
    assert.equal(kept.download_status, 'stored');
    assert.match(kept.sha256, /^[a-f0-9]{64}$/);
    assert.equal(messages(db)[0].revision, 1);
    assert.equal(messages(db)[0].processing_status, 'pending');
    // A description without bytes and nothing earlier to reuse is never marked as stored.
    seed(db, dirs, image('img2', { downloadStatus: 'stored' }));
    assert.equal(attachmentsFor(db, 2)[0].download_status, 'unavailable');
    assert.equal(attachmentsFor(db, 2)[0].sha256, null);
    // Rows damaged by the earlier bug (stored without a hash) must not block a backup.
    db.prepare("UPDATE attachments SET download_status='stored' WHERE message_id=2").run();
    const backup = await createBackup(db, dirs);
    const restore = paths('mock', join(dirs.root, 'restored'));
    restoreBackup(backup, restore);
    const restored = openStore(restore);
    try { assert.equal(attachmentsFor(restored, 1)[0].sha256, kept.sha256); }
    finally { restored.close(); }
  } finally { db.close(); }
});

test('known image row read before its image renders keeps the stored file and queue state', async () => {
  const { dirs, db } = open();
  try {
    addGroup(db, { id: 'hotel-a', name: 'Synthetic hotel group hotel-a', openApproved: true });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    let downloads = 0;
    // Same shape as readVisible: a lazy image leaves no attachment, no attachmentVersion and kind other/text.
    const row = (sourceId, { image = false, text = null, recalled = null } = {}) => {
      const attachments = image ? [{ kind: 'image' }] : [];
      return {
        sourceId, sentAt, text, edited: null, recalled, replyId: null, attachments,
        kind: image ? (text ? 'mixed' : 'image') : text ? 'text' : 'other',
        attachmentVersion: image ? 'synthetic-' + sourceId : undefined, attachmentCount: attachments.length,
        loadAttachments: async () => attachments.map(() => (downloads++, { kind: 'image', mime: 'image/png', bytes: png })),
      };
    };
    let rows = [row('anchor', { text: 'anchor' })];
    const adapter = { async snapshot() { return { rows }; }, async close() {} };
    const collect = () => collectGroup(db, dirs, adapter, group(db), 'synthetic');
    const state = () => db.prepare(`SELECT m.source_id,m.kind,m.body,m.revision,m.recalled,m.processing_status,
      (SELECT COUNT(*) FROM message_versions v WHERE v.message_id=m.id) AS versions,
      (SELECT json_group_array(a.download_status || ':' || COALESCE(a.sha256,'')) FROM attachments a
        WHERE a.message_id=m.id AND a.revision=m.revision) AS files
      FROM messages m WHERE m.source_id IN ('img','caption') ORDER BY m.source_id`).all();
    assert.equal(await collect(), 0);
    const loaded = () => [row('anchor', { text: 'anchor' }), row('img', { image: true }),
      row('caption', { image: true, text: 'Ưu đãi mẫu' })];
    rows = loaded();
    assert.equal(await collect(), 2);
    assert.equal(downloads, 2);
    db.prepare("UPDATE messages SET processing_status='processed'").run();
    const stored = state();
    assert.deepEqual(stored.map(item => [item.kind, item.revision]), [['mixed', 1], ['image', 1]]);
    assert.ok(stored.every(item => /^\["stored:[a-f0-9]{64}"\]$/.test(item.files)));
    // Background Chrome or lazy loading: the same rows arrive without their images, then with them again.
    const lazy = () => [row('anchor', { text: 'anchor' }), row('img'), row('caption', { text: 'Ưu đãi mẫu' })];
    for (const next of [lazy, loaded, lazy, loaded]) {
      rows = next();
      assert.equal(await collect(), 0);
    }
    assert.deepEqual(state(), stored);
    assert.equal(downloads, 2);
    // Real changes are still recorded: a recall of the image and an edited caption.
    rows = [row('anchor', { text: 'anchor' }), row('img', { recalled: true }), row('caption', { text: 'Ưu đãi đã sửa' })];
    assert.equal(await collect(), 2);
    const [caption, img] = state();
    assert.deepEqual([caption.body, caption.revision, caption.processing_status], ['Ưu đãi đã sửa', 2, 'pending']);
    assert.deepEqual([img.recalled, img.revision, img.files, img.processing_status], [1, 2, '[]', 'pending']);
  } finally { db.close(); }
});

test('Vietnam report days convert to UTC and reject invalid or reversed dates', () => {
  assert.deepEqual(dateWindow('2026-11-26'), ['2026-11-25T17:00:00.000Z','2026-11-26T17:00:00.000Z']);
  assert.throws(() => dateWindow('2026-02-29'), /INVALID_DATE/);
  assert.throws(() => dateWindow('2026-11-26', '2026-11-25'), /INVALID_DATE_RANGE/);
});

test('Vietnam price spellings and filtering exclude ordinary rates and unsupported amounts', () => {
  const spellings = [
    ['1tr2', 1200000], ['1.2tr', 1200000], ['1.250k', 1250000], ['1.250.000', 1250000],
    ['1,250,000', 1250000], ['1250K', 1250000], ['950.000 VNĐ/phòng', 950000],
  ];
  for (const [value, amount] of spellings) {
    assert.ok(evidencedPrices('Giá ưu đãi là ' + value).has(amount), value);
  }
  assert.equal(evidencedPrices('Đặt đến 30/11/2026, lưu trú 01–15/12/2026').size, 0);
  const { dirs, db } = open();
  try {
    add(db);
    const ordinary = 'Khách sạn Mẫu áp dụng rack rate 950K VND/phòng/đêm.';
    seed(db, dirs, event('ordinary', ordinary));
    const one = claimBatch(db);
    const fields = { property: 'Khách sạn Mẫu', title: 'Deluxe', rates: [rate(950000)] };
    submitBatch(db, makeSubmission(one, ordinary, fields));
    assert.equal(completeBatch(db, one.id).reviews, 1);
    assert.equal(queryPromotions(db).length, 0);
    const promo = 'Khách sạn Mẫu ưu đãi Deluxe 1.250k VND/phòng/đêm.';
    seed(db, dirs, event('promo', promo));
    const two = claimBatch(db);
    submitBatch(db, makeSubmission(two, promo, fields));
    assert.equal(completeBatch(db, two.id).reviews, 1);
    assert.equal(queryPromotions(db).length, 0);
    seed(db, dirs, event('correct', promo));
    const three = claimBatch(db);
    submitBatch(db, makeSubmission(three, promo, { ...fields, rates: [rate(1250000)] }));
    assert.equal(completeBatch(db, three.id).new, 1);
    assert.equal(queryPromotions(db)[0].rates[0].price, 1250000);
  } finally { db.close(); }
});

test('verified group alias normalizes the hotel without replacing rate evidence', () => {
  const { dirs, db } = open();
  try {
    addGroup(db, { id: 'hotel-a', name: 'TA - Dimo Travel - Resort Mẫu', metadata: { property: {
      name: 'Resort Mẫu Tên Chuẩn', aliases: ['Resort Mẫu'], location: 'Huế',
      source_url: 'https://hotel.example/vi/',
    } } });
    const offer = 'Ưu đãi Deluxe 950K VND/phòng/đêm.';
    const fields = { property: 'Resort Mẫu', title: 'Ưu đãi Deluxe', rates: [rate(950000)] };
    seed(db, dirs, event('memo', offer));
    let batch = claimBatch(db);
    submitBatch(db, makeSubmission(batch, offer, { ...fields, property: 'Dimo Travel' }));
    assert.equal(completeBatch(db, batch.id).reviews, 1);
    assert.equal(queryPromotions(db).length, 0);
    seed(db, dirs, event('offer', offer));
    batch = claimBatch(db);
    submitBatch(db, makeSubmission(batch, offer, fields));
    assert.equal(completeBatch(db, batch.id).new, 1);
    const [saved] = queryPromotions(db);
    assert.equal(saved.property, 'Resort Mẫu Tên Chuẩn');
    assert.equal(saved.location, 'Huế');
    assert.equal(saved.rates[0].price, 950000);
  } finally { db.close(); }
});

test('historical room discount keeps the checkpoint and rejects an event price', () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-day-evidence-'));
  roots.push(root);
  const dirs = paths('live', root);
  const db = openStore(dirs);
  try {
    addGroup(db, { id: 'hotel-a', name: 'Resort mẫu', openApproved: true });
    setSetting(db, 'account_id', 'test-account');
    const checkpoint = '{"tail":"current-anchor"}';
    db.prepare('UPDATE groups SET checkpoint=? WHERE id=?').run(checkpoint, 'hotel-a');
    const text = 'Resort Mẫu ưu đãi Gala Dinner 𝟰𝟰𝟬.𝟬𝟬𝟬 VNĐ/khách.\nGiảm 10% giá phòng khi đặt cả tiệc.';
    const entry = { groupId: 'hotel-a', day: '2026-11-13', sourceId: 'test_hotel-a',
      sentAt: '2026-11-13T09:00:00.000Z', text };
    assert.throws(() => importHistoricalEvidence(db, dirs, { ...entry, day: '2026-11-12' }), /SCOPE/);
    const id = importHistoricalEvidence(db, dirs, entry);
    assert.equal(importHistoricalEvidence(db, dirs, entry), id);
    assert.equal(group(db).checkpoint, checkpoint);
    const batch = claimBatch(db);
    const shared = { property: 'Resort Mẫu', title: 'Ưu đãi phòng khi đặt tiệc', rates: [],
      conditions: { discount_percent: 10, offer_valid_from: '2026-11-07', offer_valid_through: '2027-01-31' } };
    const draft = makeSubmission(batch, text, shared);
    draft.promotions.push({ ...draft.promotions[0], fields: { ...shared, title: 'Giá tiệc sai',
      rates: [{ ...rate(440000), original_price: null, conditions: {} }] } });
    submitBatch(db, draft);
    const result = completeBatch(db, batch.id);
    assert.equal(result.new, 1);
    assert.equal(result.reviews, 1);
    const [promotion] = queryPromotions(db);
    assert.equal(promotion.conditions.discount_percent, 10);
    assert.equal(promotion.rates.length, 0);
    assert.match(renderReport(buildReport(db, { from: localDate() }), 'md'), /Giảm 10%/);
  } finally { db.close(); }
});

test('last day is inclusive and expired promotions can be archived without losing evidence', () => {
  const { dirs, db } = open();
  try {
    add(db);
    const body = 'Khách sạn Mẫu ưu đãi Deluxe 950K VND/phòng/đêm.';
    seed(db, dirs, event('expiring', body));
    const batch = claimBatch(db);
    submitBatch(db, makeSubmission(batch, body, {
      property: 'Khách sạn Mẫu', title: 'Ưu đãi có hạn', status: 'active',
      booking_end: '2026-11-26', conditions: { offer_valid_through: '2026-11-30' },
      rates: [rate(950000)],
    }));
    completeBatch(db, batch.id);
    const [current] = queryPromotions(db, { asOf: '2026-11-26' });
    assert.equal(current.expires_on, '2026-11-26');
    assert.equal(current.status, 'active');
    assert.throws(() => archiveExpiredPromotion(db, current.id, current.version, '2026-11-26'), /NOT_EXPIRED/);
    assert.equal(queryPromotions(db, { asOf: '2026-11-27' }).length, 0);
    const [expired] = queryPromotions(db, { status: 'expired', asOf: '2026-11-27' });
    assert.equal(expired.id, current.id);
    assert.throws(() => archiveExpiredPromotion(db, expired.id, expired.version + 1, '2026-11-27'), /VERSION_CONFLICT/);
    archiveExpiredPromotion(db, expired.id, expired.version, '2026-11-27');
    assert.equal(queryPromotions(db, { status: 'expired', asOf: '2026-11-27' }).length, 0);
    const [archived] = queryPromotions(db, { archived: true, asOf: '2026-11-27' });
    assert.equal(archived.id, expired.id);
    assert.equal(archived.rates[0].price, 950000);
    assert.equal(promotionHistory(db, archived.id).sources.length, 1);
    restoreArchivedPromotion(db, archived.id);
    assert.throws(() => restoreArchivedPromotion(db, archived.id), /NOT_ARCHIVED/);
    assert.equal(queryPromotions(db, { archived: true, asOf: '2026-11-27' }).length, 0);
    assert.equal(queryPromotions(db, { status: 'expired', asOf: '2026-11-27' }).length, 1);
    assert.equal(messages(db).length, 1);
  } finally { db.close(); }
});

test('weekly results persist locally and reject excluded or out-of-window sources', () => {
  const { db } = open();
  try {
    setSetting(db, 'excluded_group_names', ['Nhóm nội bộ mẫu', 'Nhóm bán hàng mẫu']);
    const offer = {
      property: 'Khách sạn Mẫu', location: 'Huế', discount_percent: 5, basis: 'Giá TA so với giá web',
      source_group: 'Nhóm tổng hợp', source_local_time: '2026-11-26 11:01:30',
      observed_status: 'Báo giá trong ngày', expires_on: null, room_type: null,
      property_reference: 'https://hotel.example.vn/',
    };
    const report = { from: '2026-11-20', through: '2026-11-26', group_count: 1,
      messages_in_scope: 2, visually_checked_images: 0, offers: [offer] };
    for (const bad of [
      { source_group: 'nhom-noi-bo_mau' },
      { source_group: 'Nhóm bán hàng mẫu' },
      { source_local_time: '2026-11-19 23:59:59' },
      { source_local_time: '2026-11-25 11:01:30' },
      { expires_on: '2026-11-25' },
    ]) {
      assert.throws(() => importWeeklyLocalOffers(db, { ...report, offers: [offer, { ...offer, ...bad }] },
        '2026-11-26'), /OUTSIDE_SCOPE/);
      assert.deepEqual(weeklyLocalOffers(db, { through: report.through }), []);
    }
    importWeeklyLocalOffers(db, report, '2026-11-26');
    importWeeklyLocalOffers(db, report, '2026-11-26');
    const saved = weeklyLocalOffers(db, { through: report.through });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].discount_percent, 5);
    assert.equal(messages(db).length, 0);
    assert.equal(groups(db).length, 0);
    assert.equal(queryPromotions(db).length, 0);
  } finally { db.close(); }
});

test('web history cutoff preserves checkpoint, ingests later messages, and keeps real failures on retry', async () => {
  const { dirs, db } = open();
  const stop = new AbortController();
  let run;
  try {
    const cutoffAt = '2026-11-12T17:00:00.000Z';
    const oldMs = Date.parse('2026-11-12T04:40:51.857Z');
    const newMs = Date.parse('2026-11-27T06:00:00.000Z');
    const qid = (ms, id) => `8999999999999@${ms}_1234567890123456789_${id}`;
    const quietId = 'g2000000000000000001';
    const emptyId = 'g2000000000000000002';
    const staleId = 'g2000000000000000003';
    for (const [id, name] of [
      [quietId, 'Nhóm yên lặng ngoài 14 ngày'],
      [emptyId, 'Nhóm trống chưa xác định'],
      [staleId, 'Nhóm mốc cũ trước giới hạn web'],
    ]) {
      addGroup(db, { id, name, openApproved: true });
    }
    const quietTail = qid(oldMs, quietId);
    const staleTail = qid(oldMs, staleId);
    db.prepare('UPDATE groups SET checkpoint=?,last_collected_at=? WHERE id=?')
      .run(JSON.stringify({ tail: quietTail }), '2026-11-26T16:48:00.000Z', quietId);
    db.prepare('UPDATE groups SET checkpoint=?,last_collected_at=? WHERE id=?')
      .run(JSON.stringify({ tail: staleTail }), '2026-11-12T10:00:00.000Z', staleId);

    const webHistory = { limited: true, cutoffAt };
    const quietAdapter = { async snapshot() { return { rows: [], webHistory }; }, async close() {} };
    assert.equal(await collectGroup(db, dirs, quietAdapter, group(db, quietId), 'synthetic'), 0);
    assert.equal(group(db, quietId).checkpoint, JSON.stringify({ tail: quietTail }));
    assert.equal(readGaps(db, { groupId: quietId }).length, 0);

    await assert.rejects(
      collectGroup(db, dirs, quietAdapter, group(db, staleId), 'synthetic'),
      /GROUP_WEB_HISTORY_LIMIT/,
    );
    await assert.rejects(
      collectGroup(db, dirs, quietAdapter, group(db, emptyId), 'synthetic'),
      /GROUP_WEB_HISTORY_LIMIT/,
    );

    const freshId = qid(newMs, quietId);
    const freshRow = {
      sourceId: freshId, sentAt: new Date(newMs).toISOString(), text: 'Ưu đãi mới sau 14 ngày',
      kind: 'text', attachments: [],
    };
    const resumedAdapter = { async snapshot() { return { rows: [freshRow], webHistory }; }, async close() {} };
    assert.equal(await collectGroup(db, dirs, resumedAdapter, group(db, quietId), 'synthetic'), 1);
    assert.equal(await collectGroup(db, dirs, resumedAdapter, group(db, quietId), 'synthetic'), 0);
    assert.equal(group(db, quietId).checkpoint, JSON.stringify({ tail: freshId }));
    assert.equal(messages(db, { groupId: quietId }).length, 1);

    db.prepare('UPDATE groups SET checkpoint=?,last_collected_at=? WHERE id=?')
      .run(JSON.stringify({ tail: quietTail }), '2026-11-26T16:48:00.000Z', quietId);
    setSetting(db, 'enabled', true);
    setSetting(db, 'heartbeat', new Date().toISOString());
    setSetting(db, 'manual_scan_failures', {
      kind: 'saved',
      rows: [
        { id: quietId, name: 'Nhóm yên lặng ngoài 14 ngày', code: 'GROUP_HISTORY_NOT_VISIBLE' },
        { id: emptyId, name: 'Nhóm trống chưa xác định', code: 'GROUP_HISTORY_NOT_VISIBLE' },
        { id: staleId, name: 'Nhóm mốc cũ trước giới hạn web', code: 'GROUP_HISTORY_NOT_VISIBLE' },
      ],
    });
    requestManualScan(db, 'retry');
    const retryAdapter = {
      async snapshot(current) {
        if (current.id === emptyId) throw new Error('GROUP_HISTORY_NOT_VISIBLE');
        return { rows: [], webHistory };
      },
      async close() {},
    };
    run = runCollector(db, dirs, retryAdapter, { signal: stop.signal, intervalMs: 500 });
    for (let attempt = 0; attempt < 50 && scanStatus(db).status !== 'done'; attempt++) await delay(20);
    const job = scanStatus(db);
    assert.equal(job.status, 'done');
    assert.equal(job.groups, 3);
    assert.equal(job.done, 3);
    assert.equal(job.saved, 0);
    assert.equal(job.errors.length, 2);
    assert.deepEqual(
      scanFailures(db).rows.map(item => [item.id, item.code]).sort((a, b) => a[0].localeCompare(b[0])),
      [[emptyId, 'GROUP_HISTORY_NOT_VISIBLE'], [staleId, 'GROUP_WEB_HISTORY_LIMIT']],
    );
    db.prepare('INSERT INTO collection_errors(group_id,occurred_at,code) VALUES(?,?,?)')
      .run(staleId, new Date().toISOString(), 'GROUP_WEB_HISTORY_LIMIT');
    const md = renderReport(buildReport(db, { from: localDate() }), 'md');
    assert.match(md, /14 ngày gần đây/);
    assert.doesNotMatch(md, /GROUP_WEB_HISTORY_LIMIT/);
  } finally {
    stop.abort();
    try { await run; } finally { db.close(); }
  }
});

test('Codex CLI model scan persists visible models, validates selection, and passes -m to analysisArgs', async () => {
  const { dirs, db } = open();
  try {
    assert.deepEqual(codexModelState(db), { selected: null, selectedProvider: null, scannedAt: null, providers: null, models: [],
      geminiLocked: process.platform === 'darwin' });
    assert.throws(() => selectCodexModel(db, 'gpt-6.2-astra'), /CODEX_MODEL_NOT_IN_CATALOG/);
    const fakeServer = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
        } else if (msg.method === 'model/list') {
          if (!msg.params?.cursor) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {
              data: [
                { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', description: 'Nhanh', isDefault: true, hidden: false },
                { id: 'secret-hidden', model: 'secret-hidden', displayName: 'Hidden', hidden: true },
              ],
              nextCursor: 'page2',
            } }) + '\\n');
          } else {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {
              data: [
                { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', description: 'Chuyên sâu', isDefault: false, hidden: false },
              ],
              nextCursor: null,
            } }) + '\\n');
          }
        }
      });
    `;
    const fakeGemini = `console.log('Fetching available models...\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-3.8-flash-low\\tGemini 3.8 Flash (Low)');`;
    const scanned = await scanCodexModels(db, {
      command: process.execPath, args: ['-e', fakeServer],
      geminiCommand: process.execPath, geminiArgs: ['-e', fakeGemini],
    });
    assert.equal(scanned.selected, null);
    assert.ok(scanned.scannedAt);
    assert.deepEqual(scanned.models.map(m => [m.provider, m.id]), [
      ['gemini', 'gemini-4-neon-high'],
      ['gemini', 'gemini-3.8-flash-low'],
      ['codex', 'gpt-6.2-sol'],
      ['codex', 'gpt-6.2-astra'],
    ]);
    assert.equal(analysisArgs(db, dirs).includes('-m'), false);

    const chosen = selectCodexModel(db, 'gpt-6.2-astra', 'codex');
    assert.equal(chosen.selected, 'gpt-6.2-astra');
    assert.equal(chosen.selectedProvider, 'codex');
    assert.equal(selectedCodexModel(db), 'gpt-6.2-astra');
    const argsWithModel = analysisArgs(db, dirs);
    const flagIndex = argsWithModel.indexOf('-m');
    assert.ok(flagIndex > 0);
    assert.equal(argsWithModel[flagIndex + 1], 'gpt-6.2-astra');

    // Gemini is locked on macOS for now: it cannot be chosen there, and a choice made elsewhere runs on Codex.
    assert.throws(() => selectCodexModel(db, 'gemini-4-neon-high', 'gemini', { platform: 'darwin' }), /GEMINI_LOCKED_ON_MACOS/);
    assert.equal(selectedCodexModel(db), 'gpt-6.2-astra');
    const chosenGemini = selectCodexModel(db, 'gemini-4-neon-high', 'gemini', { platform: 'win32' });
    assert.equal(chosenGemini.selected, 'gemini-4-neon-high');
    assert.equal(chosenGemini.selectedProvider, 'gemini');
    assert.deepEqual(selectedAnalysisModel(db), { provider: 'gemini', id: 'gemini-4-neon-high' });
    assert.deepEqual(analysisEngine(db, 'win32'), { provider: 'gemini', id: 'gemini-4-neon-high' });
    assert.deepEqual(analysisEngine(db, 'darwin'), { provider: 'codex', id: 'gpt-6.2-sol' }, 'the default Codex model from the last scan');
    // agy runs over ACP; the model is chosen inside the session.
    if (process.platform !== 'darwin') assert.deepEqual(analysisArgs(db, dirs), ['acp', '--disable-telemetry']);
    else assert.deepEqual(analysisArgs(db, dirs).slice(analysisArgs(db, dirs).indexOf('-m'), analysisArgs(db, dirs).indexOf('-m') + 2), ['-m', 'gpt-6.2-sol']);

    assert.equal(selectCodexModel(db, null).selected, null);
    assert.equal(analysisArgs(db, dirs).includes('-m'), false);
  } finally {
    db.close();
  }
});
