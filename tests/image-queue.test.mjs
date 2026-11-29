import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { claimBatch, completeBatch, imageQueueSummary, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { analyze, codexArgs, geminiPrompt } from '../src/manual-scans.mjs';
import { requestVisionRun, runVisionJob, visionJob } from '../src/vision-queue.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { paths, project } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64');
const rate = (room, price) => ({ room, price, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null, conditions: {} });

// One cleanup closes what the test opened, newest first, then removes the folder.
function store(t, mode = 'mock') {
  const root = mkdtempSync(join(tmpdir(), 'dimo-image-queue-'));
  const dirs = paths(mode, root);
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = openStore(dirs);
  opened.push(() => { try { db.close(); } catch {} });
  if (mode === 'live') {
    setSetting(db, 'ai_approve_tracked', true);
    setSetting(db, 'account_id', 'synthetic');
  }
  return { root, dirs, db, keep: close => opened.push(close) };
}

// A mixed group: a text offer, an image whose OCR already has the offer, and an image whose OCR is unreadable.
function seed(db, dirs, groupId = 'hotel') {
  addGroup(db, { id: groupId, name: 'Khách sạn Mẫu ' + groupId, openApproved: true });
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  const at = minute => new Date(Date.UTC(2026, 10, 20, 3, minute)).toISOString();
  const image = name => [{ kind: 'image', name, mime: 'image/png', bytes: png }];
  const source = dirs.mode === 'mock' ? 'mock' : 'zalo-web';
  ingest(db, dirs, group, { checkpoint: { tail: groupId + '-3' }, events: [
    { groupId, sourceId: groupId + '-1', source, accountId: 'synthetic', kind: 'text', sentAt: at(0),
      text: 'Khách sạn Mẫu ưu đãi Deluxe 1.500.000 VND/phòng/đêm, đặt đến 30/12/2026.' },
    { groupId, sourceId: groupId + '-2', source, accountId: 'synthetic', kind: 'image', sentAt: at(1), text: null, attachments: image('a.png') },
    { groupId, sourceId: groupId + '-3', source, accountId: 'synthetic', kind: 'image', sentAt: at(2), text: null, attachments: image('b.png') },
  ] });
  const rows = db.prepare(`SELECT m.id, a.id AS attachment FROM messages m LEFT JOIN attachments a ON a.message_id=m.id
    WHERE m.group_id=? ORDER BY m.sent_at`).all(groupId);
  db.prepare("UPDATE attachments SET ocr_status='complete', ocr_text=? WHERE id=?")
    .run('Khách sạn Mẫu ưu đãi Suite 2.400.000 VND/phòng/đêm', rows[1].attachment);
  db.prepare("UPDATE attachments SET ocr_status='low_confidence', ocr_text='#@ g4r8l3d' WHERE id=?").run(rows[2].attachment);
  return { text: rows[0].id, readable: rows[1].id, readableFile: rows[1].attachment, unreadable: rows[2].id, unreadableFile: rows[2].attachment };
}

const submission = (batch, results, promotions = []) => submissionSchema.parse({ batch_id: batch.id, results, promotions });
const textOffer = ids => ({ fields: { property: 'Khách sạn Mẫu', title: 'Ưu đãi Deluxe', status: 'active', rates: [rate('Deluxe', 1500000)] },
  sources: [{ message_id: ids.text, excerpt: 'Khách sạn Mẫu ưu đãi Deluxe 1.500.000 VND/phòng/đêm' }] });
const imageOffer = (ids, price = 2400000) => ({ fields: { property: 'Khách sạn Mẫu', title: 'Ưu đãi Suite', status: 'active', rates: [rate('Suite', price)] },
  sources: [{ message_id: ids.readable, attachment_id: ids.readableFile, excerpt: 'Khách sạn Mẫu ưu đãi Suite 2.400.000 VND/phòng/đêm' }] });

// Gemini settles what text and OCR prove and leaves the rest waiting for an image reader.
function geminiPass(db, ids) {
  const batch = claimBatch(db, { extractor: 'gemini' });
  submitBatch(db, submission(batch, [
    { message_id: ids.text, disposition: 'relevant' }, { message_id: ids.readable, disposition: 'relevant' },
    { message_id: ids.unreadable, disposition: 'needs_image', reason: 'Cần đọc bảng giá trong ảnh' },
  ], [textOffer(ids), imageOffer(ids)]), { engine: 'gemini' });
  return { batch, summary: completeBatch(db, batch.id, { engine: 'gemini' }) };
}

test('Gemini settles a mixed batch and leaves the image-dependent message waiting for its revision', t => {
  const { dirs, db } = store(t);
  const ids = seed(db, dirs);
  const { batch, summary } = geminiPass(db, ids);
  assert.equal(batch.messages.length, 3, 'a message with a picture still goes to Gemini');
  assert.deepEqual([summary.processed, summary.awaiting_image, summary.new], [2, 1, 2]);
  const status = id => db.prepare('SELECT processing_status FROM messages WHERE id=?').get(id).processing_status;
  assert.deepEqual([status(ids.text), status(ids.readable), status(ids.unreadable)], ['processed', 'processed', 'awaiting_image']);
  const request = db.prepare('SELECT * FROM image_requests WHERE message_id=?').get(ids.unreadable);
  assert.deepEqual([request.revision, request.requested_by, request.status, request.reason], [1, 'gemini', 'waiting', 'Cần đọc bảng giá trong ảnh']);
  assert.deepEqual(imageQueueSummary(db), { available: true, waiting: 1, needsReview: 0,
    reasons: [{ reason: 'Cần đọc bảng giá trong ảnh', count: 1 }] });
  assert.equal(claimBatch(db, { extractor: 'gemini' }).id, null, 'waiting messages never return to the normal queue');
  assert.deepEqual(completeBatch(db, batch.id, { engine: 'gemini' }), summary, 'completing twice changes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM promotions').get().n, 2);
});

test('backend refuses image evidence an engine could not see and image-pending sources', t => {
  const { dirs, db } = store(t);
  const ids = seed(db, dirs);
  const batch = claimBatch(db, { extractor: 'gemini' });
  const results = disposition => [{ message_id: ids.text, disposition: 'relevant' }, { message_id: ids.readable, disposition: 'irrelevant' },
    { message_id: ids.unreadable, ...disposition }];
  const visual = { fields: { property: 'Khách sạn Mẫu', title: 'Ưu đãi ảnh', status: 'active', rates: [rate('Villa', 3000000)] },
    sources: [{ message_id: ids.unreadable, attachment_id: ids.unreadableFile, excerpt: 'Villa 3.000.000 VND/phòng/đêm' }] };
  assert.throws(() => submitBatch(db, submission(batch, results({ disposition: 'relevant' }), [visual]), { engine: 'gemini' }),
    /IMAGE_REQUIRES_VISION_ENGINE/u);
  assert.throws(() => submitBatch(db, submission(batch, results({ disposition: 'needs_image' }))), /NEEDS_IMAGE_REASON_REQUIRED/u);
  assert.throws(() => submitBatch(db, submission(batch, results({ disposition: 'needs_image', reason: 'Cần ảnh' }), [visual])),
    /IMAGE_PENDING_EVIDENCE/u);
  assert.throws(() => submitBatch(db, submission(batch, results({ disposition: 'needs_image', reason: 'Cần ảnh' })), { engine: 'codex' }),
    /BATCH_ENGINE_MISMATCH/u);
});

test('a price the OCR does not prove sends the image message to the image queue instead of review', t => {
  const { dirs, db } = store(t);
  const ids = seed(db, dirs);
  const batch = claimBatch(db, { extractor: 'gemini' });
  submitBatch(db, submission(batch, [{ message_id: ids.text, disposition: 'irrelevant' },
    { message_id: ids.readable, disposition: 'relevant' }, { message_id: ids.unreadable, disposition: 'irrelevant' }],
  [imageOffer(ids, 2500000)]), { engine: 'gemini' });
  const summary = completeBatch(db, batch.id, { engine: 'gemini' });
  assert.deepEqual([summary.processed, summary.awaiting_image, summary.reviews, summary.new], [2, 1, 0, 0]);
  assert.match(db.prepare('SELECT reason FROM image_requests WHERE message_id=?').get(ids.readable).reason, /^evidence:/u);
  assert.equal(imageQueueSummary(db).reasons[0].reason, 'evidence');
});

test('engines keep their own leases and never share a message', t => {
  const { dirs, db } = store(t);
  const first = seed(db, dirs, 'one');
  const second = seed(db, dirs, 'two');
  geminiPass(db, first);
  // Gemini holds an open lease on group "two"; the image pass and a Codex backlog pass leave it alone.
  const geminiLease = claimBatch(db, { extractor: 'gemini' });
  assert.deepEqual(geminiLease.messages.map(message => message.id), [second.text, second.readable, second.unreadable]);
  const imageLease = claimBatch(db, { extractor: 'codex', queue: 'image' });
  assert.equal(imageLease.queue, 'image');
  assert.deepEqual(imageLease.messages.map(message => [message.id, message.image_request.reason]), [[first.unreadable, 'Cần đọc bảng giá trong ảnh']]);
  assert.equal(claimBatch(db, { extractor: 'codex' }).id, null, 'messages in the Gemini lease are not handed to Codex');
  assert.equal(claimBatch(db, { extractor: 'gemini' }).id, geminiLease.id, 'Gemini resumes its own lease');
  assert.equal(claimBatch(db, { extractor: 'codex', queue: 'image' }).id, imageLease.id);
  // Neither engine can stage or finish the other's lease, even after Gemini staged its result.
  submitBatch(db, submission(geminiLease, [{ message_id: second.text, disposition: 'irrelevant' },
    { message_id: second.readable, disposition: 'irrelevant' }, { message_id: second.unreadable, disposition: 'needs_image', reason: 'Cần ảnh' }]),
  { engine: 'gemini' });
  assert.throws(() => completeBatch(db, geminiLease.id, { engine: 'codex' }), /BATCH_ENGINE_MISMATCH/u);
  assert.equal(claimBatch(db, { extractor: 'codex', queue: 'image' }).id, imageLease.id, 'a staged Gemini lease is not handed to Codex');
  assert.equal(completeBatch(db, geminiLease.id, { engine: 'gemini' }).awaiting_image, 1);
});

test('Codex reads waiting images, settles them and hands unreadable ones to a person', t => {
  const { dirs, db } = store(t);
  const first = seed(db, dirs, 'one');
  const second = seed(db, dirs, 'two');
  geminiPass(db, first);
  geminiPass(db, second);
  const lease = claimBatch(db, { extractor: 'codex', queue: 'image' });
  const visual = { fields: { property: 'Khách sạn Mẫu', title: 'Ưu đãi Villa', status: 'active', rates: [rate('Villa', 3000000)] },
    sources: [{ message_id: first.unreadable, attachment_id: first.unreadableFile, excerpt: 'Khách sạn Mẫu ưu đãi Villa 3.000.000 VND/phòng/đêm' }] };
  submitBatch(db, submission(lease, [{ message_id: first.unreadable, disposition: 'relevant' }], [visual]), { engine: 'codex' });
  // What Codex read beyond the OCR is kept as a proposal for a person to confirm, as for any visual-only evidence.
  assert.deepEqual([completeBatch(db, lease.id, { engine: 'codex' }).processed], [1]);
  const unreadable = claimBatch(db, { extractor: 'codex', queue: 'image' });
  submitBatch(db, submission(unreadable, [{ message_id: second.unreadable, disposition: 'needs_image', reason: 'Ảnh quá mờ' }]), { engine: 'codex' });
  const summary = completeBatch(db, unreadable.id, { engine: 'codex' });
  assert.deepEqual([summary.processed, summary.reviews, summary.awaiting_image], [1, 1, 0]);
  const statuses = db.prepare('SELECT message_id,status,resolved_by FROM image_requests ORDER BY message_id').all().map(row => ({ ...row }));
  assert.deepEqual(statuses, [{ message_id: first.unreadable, status: 'resolved', resolved_by: 'codex' },
    { message_id: second.unreadable, status: 'needs_review', resolved_by: 'codex' }]);
  assert.match(db.prepare("SELECT reason FROM review_items WHERE message_id=? ORDER BY id DESC").get(second.unreadable).reason, /^image_unreadable: Ảnh quá mờ/u);
  assert.deepEqual(imageQueueSummary(db).waiting, 0);
  const proposal = db.prepare('SELECT reason,proposal FROM review_items WHERE message_id=? ORDER BY id').get(first.unreadable);
  assert.match(proposal.proposal, /Ưu đãi Villa/u);
});

test('the wait survives a restart and a new message revision sends it back to the normal queue', t => {
  const { dirs, db, keep } = store(t);
  const ids = seed(db, dirs);
  geminiPass(db, ids);
  db.close();
  const reopened = openStore(dirs);
  keep(() => reopened.close());
  assert.equal(imageQueueSummary(reopened).waiting, 1);
  const group = reopened.prepare("SELECT * FROM groups WHERE id='hotel'").get();
  ingest(reopened, dirs, group, { checkpoint: { tail: 'hotel-3' }, events: [{ groupId: 'hotel', sourceId: 'hotel-3', source: 'mock',
    accountId: 'synthetic', kind: 'image', sentAt: new Date(Date.UTC(2026, 10, 20, 3, 2)).toISOString(), text: 'Bảng giá Villa',
    attachments: [{ kind: 'image', name: 'b.png', mime: 'image/png', bytes: png }] }] });
  assert.equal(reopened.prepare('SELECT processing_status FROM messages WHERE id=?').get(ids.unreadable).processing_status, 'pending');
  assert.equal(reopened.prepare('SELECT status FROM image_requests WHERE message_id=?').get(ids.unreadable).status, 'superseded');
  assert.equal(imageQueueSummary(reopened).waiting, 0);
});

test('analysis stops with image_required instead of calling Gemini again when only image work is left', async t => {
  const { dirs, db } = store(t, 'live');
  setSetting(db, 'codex_analysis_model', { provider: 'gemini', id: 'gemini-4-neon-medium' });
  const ids = seed(db, dirs);
  let calls = 0;
  const outcome = await analyze(db, dirs, undefined, { runSession: async () => { calls++; geminiPass(db, ids); return 'processed'; } });
  assert.deepEqual([outcome, calls], ['image_required', 1]);
  assert.equal(await analyze(db, dirs, undefined, { runSession: async () => { calls++; return 'processed'; } }), 'image_required');
  assert.equal(calls, 1, 'no second Gemini session for image-only work');
});

test('the Gemini prompt no longer opens images and Codex passes carry the runner identity', t => {
  const { dirs } = store(t, 'live');
  const prompt = geminiPrompt('Hướng dẫn');
  assert.doesNotMatch(prompt, /gọi get_attachment_image rồi mở/u);
  assert.match(prompt, /không gọi get_attachment_image/u);
  assert.match(prompt, /needs_image/u);
  assert.match(prompt, /truncated \.\.\. in a file at/u, 'long text results moved to a file can still be read');
  const image = codexArgs(dirs, { queue: 'image', model: 'gpt-test' });
  assert.ok(image.includes('mcp_servers.dimo-zalo.env.DIMO_EXTRACTOR="codex"'));
  assert.ok(image.includes('mcp_servers.dimo-zalo.env.DIMO_QUEUE="image"'));
  assert.deepEqual(image.slice(image.indexOf('-m'), image.indexOf('-m') + 2), ['-m', 'gpt-test']);
  assert.match(image.at(-1), /chờ model đọc ảnh/u);
  assert.match(image.at(-1), /# Phân tích khuyến mãi DIMO/u, 'image pass receives the guide without opening a file');
  assert.equal(codexArgs(dirs).includes('mcp_servers.dimo-zalo.env.DIMO_QUEUE="image"'), false);
});

test('MCP blocks original images for Gemini and serves the image queue to Codex', async t => {
  const { root, dirs, db, keep } = store(t);
  const ids = seed(db, dirs);
  geminiPass(db, ids);
  const connect = async env => {
    const client = new Client({ name: 'DIMO test', version: '0.1.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(project, 'src', 'cli.mjs'), 'mcp', '--data-dir', root],
      env: { ...process.env, ...env }, stderr: 'pipe' }));
    keep(() => client.close());
    return client;
  };
  const parse = response => JSON.parse(response.content[0].text);
  const gemini = await connect({ DIMO_EXTRACTOR: 'gemini' });
  assert.deepEqual(parse(await gemini.callTool({ name: 'get_system_status', arguments: {} })).runner,
    { engine: 'gemini', queue: 'pending', can_read_images: false });
  const blocked = await gemini.callTool({ name: 'get_attachment_image', arguments: { attachmentId: ids.unreadableFile } });
  assert.deepEqual([blocked.isError, parse(blocked).error], [true, 'IMAGE_REQUIRES_VISION_ENGINE']);
  const codex = await connect({ DIMO_EXTRACTOR: 'codex', DIMO_QUEUE: 'image' });
  assert.equal(parse(await codex.callTool({ name: 'get_system_status', arguments: {} })).runner.can_read_images, true);
  assert.equal((await codex.callTool({ name: 'get_attachment_image', arguments: { attachmentId: ids.unreadableFile } })).content[0].type, 'image');
  const batch = parse(await codex.callTool({ name: 'get_unprocessed_messages', arguments: { extractor: 'gemini' } }));
  assert.deepEqual(batch.messages.map(message => [message.id, message.image_request.reason]), [[ids.unreadable, 'Cần đọc bảng giá trong ảnh']]);
  assert.equal(db.prepare('SELECT extractor,queue FROM processing_runs WHERE id=?').get(batch.id).extractor, 'codex');
});

// Simulated Codex pass for the dashboard: reads the image queue and settles everything it gets.
function fakeCodex(calls) {
  return async (db, dirs, signal, options) => {
    calls.push(options);
    for (let lease = claimBatch(db, { extractor: 'codex', queue: 'image' }); lease.id; lease = claimBatch(db, { extractor: 'codex', queue: 'image' })) {
      submitBatch(db, submission(lease, lease.messages.map(message => ({ message_id: message.id, disposition: 'irrelevant' }))), { engine: 'codex' });
      completeBatch(db, lease.id, { engine: 'codex' });
    }
    return 'processed';
  };
}

test('the Codex pass is started once, keeps the queue when Codex is not ready and reports what it settled', async t => {
  const { dirs, db } = store(t);
  const ids = seed(db, dirs);
  geminiPass(db, ids);
  const first = requestVisionRun(db);
  const again = requestVisionRun(db);
  assert.deepEqual([first.started, again.started, again.job.id], [true, false, first.job.id], 'a second click joins the same pass');
  const blocked = await runVisionJob(db, dirs, { checkCodex: async () => ({ ok: false, code: 'CODEX_MODEL_SCAN_FAILED', message: 'Chưa đăng nhập' }),
    runSession: async () => { throw new Error('must not run'); } });
  assert.deepEqual([blocked.status, blocked.error, blocked.remaining], ['blocked', 'CODEX_MODEL_SCAN_FAILED', 1]);
  assert.equal(imageQueueSummary(db).waiting, 1, 'the queue is kept');
  setSetting(db, 'codex_analysis_model', { provider: 'gemini', id: 'gemini-4-neon-medium' });
  setSetting(db, 'codex_models_catalog', { models: [{ provider: 'codex', id: 'gpt-default', isDefault: true }] });
  const calls = [];
  requestVisionRun(db);
  const done = await runVisionJob(db, dirs, { checkCodex: async () => ({ ok: true }), runSession: fakeCodex(calls) });
  assert.deepEqual([done.status, done.processed, done.remaining, done.needsReview], ['done', 1, 0, 0]);
  assert.deepEqual(calls, [{ queue: 'image', model: 'gpt-default' }]);
  assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM settings WHERE key='codex_analysis_model'").get().value),
    { provider: 'gemini', id: 'gemini-4-neon-medium' }, 'the saved model choice stays Gemini');
  assert.throws(() => requestVisionRun(db), /VISION_NOTHING_WAITING/u);
  // A pass whose process died is reported as interrupted, and the next click can start again.
  setSetting(db, 'vision_job', { ...done, status: 'running', ownerPid: 999999999, updatedAt: new Date().toISOString() });
  assert.equal(visionJob(db).status, 'interrupted');
});

test('a pass started after an interruption counts the lease it resumed and finished', async t => {
  const { dirs, db } = store(t);
  geminiPass(db, seed(db, dirs));
  // The interrupted pass: Codex staged its result for the waiting message, then the dashboard process died.
  const lease = claimBatch(db, { extractor: 'codex', queue: 'image' });
  submitBatch(db, submission(lease, lease.messages.map(message => ({ message_id: message.id, disposition: 'irrelevant' }))), { engine: 'codex' });
  setSetting(db, 'vision_job', { id: 'old', status: 'running', ownerPid: 999999999, updatedAt: new Date().toISOString(),
    startedAt: new Date(Date.now() - 60000).toISOString() });
  assert.equal(visionJob(db).status, 'interrupted');
  assert.equal(requestVisionRun(db).started, true);
  const calls = [];
  const done = await runVisionJob(db, dirs, { checkCodex: async () => ({ ok: true }), runSession: fakeCodex(calls) });
  assert.deepEqual([done.status, done.processed, done.remaining], ['done', 1, 0]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM processing_runs WHERE extractor='codex' AND queue='image'").get().n, 1, 'the staged lease was resumed, not claimed again');
});

test('the Codex pass waits when the Codex quota is used up, before or during the pass', async t => {
  const { dirs, db } = store(t);
  geminiPass(db, seed(db, dirs));
  const full = { checkedAt: new Date().toISOString(), allowed: false,
    windows: [{ kind: '1w', minutes: 10080, usedPercent: 100, resetsAt: new Date(Date.now() + 3600000).toISOString() }] };
  requestVisionRun(db);
  const before = await runVisionJob(db, dirs, { checkCodex: async () => ({ ok: true }), quota: async () => full,
    runSession: async () => { throw new Error('must not run'); } });
  assert.deepEqual([before.status, before.error, before.remaining, before.resetsAt], ['blocked', 'CODEX_QUOTA_EXHAUSTED', 1, full.windows[0].resetsAt]);
  requestVisionRun(db);
  const during = await runVisionJob(db, dirs, { checkCodex: async () => ({ ok: true }), quota: async () => null, runSession: async () => 'quota' });
  assert.deepEqual([during.status, during.error, during.remaining], ['blocked', 'CODEX_QUOTA_EXHAUSTED', 1]);
  assert.equal(imageQueueSummary(db).waiting, 1, 'the waiting message is kept');
});

test('dashboard shows the waiting messages and runs "Tiếp tục bằng Codex" in Chrome', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { dirs, db, keep } = store(t);
  skipAutoTours(db);
  geminiPass(db, seed(db, dirs, 'one'));
  geminiPass(db, seed(db, dirs, 'two'));
  let ready = false;
  const calls = [];
  const dashboard = await startDashboard(dirs, { visionSession: fakeCodex(calls),
    preflightCheck: async (_db, _dirs, step) => step === 'codex' && ready ? { ok: true } :
      { ok: false, step, code: 'CODEX_MODEL_SCAN_FAILED', message: 'Codex chưa đăng nhập.' } });
  keep(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  keep(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);
  await page.getByText('Có 2 tin cần đọc ảnh gốc. Đổi sang Codex để xử lý tiếp.').waitFor();
  await page.getByText('Lý do chờ').click();
  await page.getByText('Cần đọc bảng giá trong ảnh (2 tin)').waitFor();
  // Codex not signed in: nothing leaves the queue and the user is sent to Kiểm tra hệ thống.
  await page.getByRole('button', { name: 'Tiếp tục bằng Codex' }).click();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await page.getByText('Chưa chạy được Codex.').waitFor();
  await page.getByRole('button', { name: 'Mở Kiểm tra hệ thống' }).waitFor();
  assert.equal(imageQueueSummary(db).waiting, 2);
  assert.equal(calls.length, 0);
  ready = true;
  // A double click, then the confirmation: one pass only.
  await page.getByRole('button', { name: 'Tiếp tục bằng Codex' }).dblclick();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await page.getByText('Codex đã xử lý 2 tin, còn 0 tin chờ.').waitFor({ timeout: 15000 });
  assert.equal(calls.length, 1);
  await page.reload();
  await page.getByText('Codex đã xử lý 2 tin, còn 0 tin chờ.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Tiếp tục bằng Codex' }).isDisabled(), true);
  assert.deepEqual(errors, []);
});
