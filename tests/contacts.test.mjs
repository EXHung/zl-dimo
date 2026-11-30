import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { addGroup, ingest, messageById, openStore, setSetting } from '../src/database.mjs';
import { runCollector } from '../src/collector.mjs';
import { claimBatch } from '../src/extraction.mjs';
import { enrollScanGroups, requestManualScan, runManualScan, scanCandidates, scanStatus } from '../src/manual-scans.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { paths } from '../src/runtime.mjs';
import { defaultWebSelectors, launchProfile, readVisible, WebCollector } from '../src/web.mjs';
import { skipAutoTours } from './tour-helper.mjs';

// Synthetic 1–1 chats: two people with the same display name, a renamed person, the account's own chat and a group row.
const contactList = [
  { id: '2000000001', name: 'Anh Minh' }, { id: '2000000002', name: 'Anh Minh' }, { id: '2000000001', name: 'Anh Minh' },
  { id: '2000000003', name: 'Chị Lan' }, { id: 'synthetic', name: 'Cloud của tôi' }, { id: 'g100000077', name: 'Nhóm lẫn vào' },
];
const contact = (id, name, approved = true) => ({ id, name, openApproved: approved, metadata: { kind: 'contact' } });

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-contacts-'));
  const dirs = paths('mock', root);
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = openStore(dirs);
  opened.push(() => { try { db.close(); } catch {} });
  setSetting(db, 'account_id', 'synthetic');
  setSetting(db, 'excluded_group_names', ['Nhóm nội bộ mẫu']);
  return { root, dirs, db, keep: close => opened.push(close) };
}

// Records every chat the adapter is asked to open, so a test can prove which ones were never touched.
function fakeAdapter({ groups = [{ id: 'g100000002', name: 'Nhóm mới' }] } = {}) {
  const calls = { catalog: [], history: [], snapshot: [] };
  const row = (sourceId, text) => ({ sourceId, text, kind: 'text', sentAt: new Date(Date.now() - 60000).toISOString(), attachments: [] });
  return {
    calls,
    async catalog({ kind = 'group' } = {}) { calls.catalog.push(kind); return kind === 'contact' ? contactList : groups; },
    async snapshot(group) { calls.snapshot.push(group.id); return { rows: [] }; },
    async history(group, { onRows, since }) {
      calls.history.push({ id: group.id, since });
      await onRows([row('m-' + group.id, 'Ưu đãi mẫu từ ' + group.name)]);
      return { complete: true, tail: 'm-' + group.id };
    },
    async close() {},
  };
}

const ready = db => { setSetting(db, 'enabled', true); setSetting(db, 'heartbeat', new Date().toISOString()); };

test('Quét người lists 1–1 chats by conversation id without opening any, and enrolls each person once', async t => {
  const { dirs, db } = store(t);
  addGroup(db, contact('2000000003', 'Chị Lan (tên cũ)'));
  ready(db);
  const adapter = fakeAdapter();
  requestManualScan(db, 'contacts');
  await runManualScan(db, dirs, adapter, async () => { throw new Error('must not read'); }, () => true);
  assert.deepEqual(adapter.calls, { catalog: ['contact'], history: [], snapshot: [] }, 'only the conversation list is read');
  const catalog = scanCandidates(db);
  assert.equal(catalog.kind, 'contact');
  assert.deepEqual(catalog.rows, [{ id: '2000000001', name: 'Anh Minh' }, { id: '2000000002', name: 'Anh Minh' }],
    'same-name people stay apart; own chat, group rows, repeats and tracked people are left out');
  assert.equal(db.prepare("SELECT name FROM groups WHERE id='2000000003'").get().name, 'Chị Lan', 'a renamed person keeps their row');
  assert.deepEqual(enrollScanGroups(db, catalog.id, ['2000000001', '2000000002', '2000000001']), { added: 2, kind: 'contact' });
  const rows = db.prepare("SELECT id,name,metadata,open_approved FROM groups WHERE id LIKE '2%' ORDER BY id").all();
  assert.deepEqual(rows.map(row => [row.id, JSON.parse(row.metadata).kind, row.open_approved]),
    [['2000000001', 'contact', 1], ['2000000002', 'contact', 1], ['2000000003', 'contact', 1]]);
  assert.throws(() => enrollScanGroups(db, catalog.id, ['2000000001']), /SCAN_GROUP_NOT_IN_CATALOG/u, 'a tracked person is not added twice');
  // Quét nhóm still lists groups only, and an older saved list without a kind is read as groups.
  ready(db);
  requestManualScan(db, 'catalog');
  await runManualScan(db, dirs, adapter, async () => { throw new Error('must not read'); }, () => true);
  assert.deepEqual(scanCandidates(db).rows.map(row => row.id), ['g100000002']);
  setSetting(db, 'manual_scan_catalog', { id: '00000000-0000-4000-8000-000000000000', updatedAt: new Date().toISOString(),
    rows: [{ id: 'g100000003', name: 'Nhóm lưu từ bản trước' }] });
  assert.equal(scanCandidates(db).kind, 'group');
});

test('scan buttons read approved groups and people from their own marks; unapproved people and the background round never open a 1–1 chat', async t => {
  const { dirs, db } = store(t);
  // Group rows saved before 1–1 chats existed have no kind at all.
  addGroup(db, { id: 'g100000001', name: 'Nhóm cũ', openApproved: true });
  addGroup(db, { id: 'g100000009', name: 'Nhóm nội bộ mẫu', openApproved: true });
  addGroup(db, contact('2000000001', 'Anh Minh'));
  addGroup(db, contact('2000000002', 'Nhóm nội bộ mẫu'));
  addGroup(db, contact('2000000005', 'Người chưa duyệt', false));
  const marks = { g100000001: '2026-11-29T01:00:00.400Z', g100000009: '2026-11-29T01:00:00.000Z', '2000000001': '2026-11-30T03:00:00.000Z',
    '2000000002': '2026-11-30T04:00:00.000Z', '2000000005': '2026-11-30T05:00:00.000Z' };
  for (const [id, at] of Object.entries(marks)) db.prepare('UPDATE groups SET last_collected_at=?,checkpoint=? WHERE id=?').run(at, '{"tail":"t0"}', id);
  ready(db);
  requestManualScan(db, 'next');
  const adapter = fakeAdapter();
  const abort = new AbortController();
  const worker = runCollector(db, dirs, adapter, { signal: abort.signal, intervalMs: 200 });
  try {
    for (let wait = 0; wait < 100 && (scanStatus(db)?.status !== 'done' || !adapter.calls.snapshot.length); wait++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally { abort.abort(); await worker; }
  assert.equal(scanStatus(db).status, 'done');
  const since = id => Math.floor(Date.parse(marks[id]) / 1000) * 1000 + 1000;
  assert.deepEqual(adapter.calls.history.map(call => [call.id, call.since]).sort(),
    [['2000000001', since('2000000001')], ['2000000002', since('2000000002')], ['g100000001', since('g100000001')]].sort(),
    'each chat from its own mark; a person may share a name with an excluded group');
  assert.ok(!adapter.calls.history.some(call => call.id === '2000000005'), 'an unapproved person is never opened');
  assert.ok(!adapter.calls.history.some(call => call.id === 'g100000009'), 'group name exclusions still apply');
  assert.ok(adapter.calls.snapshot.length && adapter.calls.snapshot.every(id => id.startsWith('g')), 'the background round reads groups only');
  const saved = id => messageById(db, db.prepare('SELECT id FROM messages WHERE group_id=?').get(id).id);
  assert.deepEqual([saved('2000000001').conversation, saved('2000000001').group_name], ['contact', 'Anh Minh']);
  assert.equal(saved('g100000001').conversation, 'group');
  assert.equal(scanStatus(db).done, 3);
});

test('analysis batches name the 1–1 chat a message came from', t => {
  const { dirs, db } = store(t);
  addGroup(db, contact('2000000001', 'Anh Minh'));
  const group = db.prepare("SELECT * FROM groups WHERE id='2000000001'").get();
  ingest(db, dirs, group, { checkpoint: { tail: 'c1' }, events: [{ source: 'mock', accountId: 'synthetic', groupId: group.id, sourceId: 'c1',
    kind: 'text', sentAt: new Date().toISOString(), text: 'Khách sạn Mẫu gửi riêng giá Deluxe 1.500.000 VND/phòng/đêm.' }] });
  const batch = claimBatch(db);
  assert.deepEqual(batch.messages.map(message => [message.group_id, message.group_name, message.conversation]),
    [['2000000001', 'Anh Minh', 'contact']]);
});

test('Zalo DOM fixture lists 1–1 chats without clicking and reads only messages of the opened chat', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 60000,
}, async t => {
  const { root, keep } = store(t);
  const context = await launchProfile(paths('mock', join(root, 'profile')), true);
  keep(() => context.close());
  await context.route('**/*', route => route.request().url() === 'https://chat.zalo.me/'
    ? route.fulfill({ body: '<!doctype html><meta charset="utf-8">', contentType: 'text/html' }) : route.abort());
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto('https://chat.zalo.me/');
  const sent = Date.UTC(2026, 10, 30, 2, 0);
  const qid = suffix => '8999999999999@' + sent + '_1234567890123456789_' + suffix;
  await page.evaluate(({ first }) => {
    const item = (id, name, selected = false) => `<div class="msg-item" anim-data-id="${id}"><div class="conv-item${selected ? ' selected' : ''}">` +
      `<span class="conv-item-title__name"><span class="truncate">${name}</span></span></div></div>`;
    document.body.innerHTML = `
      <div id="sidebarNav"><div class="nav__tabs__zalo"><img data-ava-uid="synthetic"></div></div>
      <div id="conversationList">${item('g100000001', 'Nhóm mẫu')}${item('2000000001', 'Anh Minh')}${item('2000000002', 'Anh Minh', true)}${item('filehelper', 'Cloud của tôi')}</div>
      <input id="contact-search-input"><div id="unknown-item-2000000042"><span class="conv-item-title__name"><span class="truncate">Anh Minh</span></span></div>
      <div id="chatViewContainer"><div class="header-title">Anh Minh</div>
        <div id="messageViewScroll"><div class="chat-message"><div class="message-frame" data-qid="${first}">
          <div class="text-message__container">Giá riêng Deluxe 1.500.000 VND</div></div></div></div></div>`;
    window.clicks = 0;
    document.addEventListener('click', () => { window.clicks++; }, true);
  }, { first: qid('2000000002') });
  const s = defaultWebSelectors();
  const adapter = new WebCollector(paths('mock', root), s, 'synthetic');
  adapter.page = page;
  assert.deepEqual(await adapter.catalog({ full: true, kind: 'contact' }),
    [{ id: '2000000001', name: 'Anh Minh' }, { id: '2000000002', name: 'Anh Minh' }]);
  assert.deepEqual((await adapter.catalog({ full: true })).map(row => row.id), ['g100000001']);
  assert.equal(await page.evaluate(() => window.clicks), 0, 'listing never opens a chat');
  await assert.rejects(adapter.snapshot({ id: '2000000042', name: 'Anh Minh', open_approved: 1,
    metadata: '{"kind":"contact"}' }), /GROUP_UNAVAILABLE/u);
  assert.equal(await page.evaluate(() => window.clicks), 0, 'an unverified search result is never opened');
  const [message] = await readVisible(page, s, '2000000002', undefined, true);
  assert.deepEqual([message.sourceId, message.text], [qid('2000000002'), 'Giá riêng Deluxe 1.500.000 VND']);
  // Zalo may put one letter before the person's id in a message id; the same id with another person is refused.
  const setSuffix = suffix => page.locator('[data-qid]').evaluate((node, value) => { node.dataset.qid = value; }, qid(suffix));
  await setSuffix('u2000000002');
  assert.equal((await readVisible(page, s, '2000000002', undefined, true)).length, 1);
  await setSuffix('2000000001');
  await assert.rejects(readVisible(page, s, '2000000002', undefined, true), /GROUP_ID_MISMATCH/u);
  await setSuffix('2000000002');
  await assert.rejects(readVisible(page, s, '2000000002', undefined, false), /GROUP_ID_MISMATCH/u, 'a 1–1 chat is never read as a group');
  await page.locator('.header-title').evaluate(node => { node.textContent = 'Người khác'; });
  await assert.rejects(readVisible(page, s, '2000000002', undefined, true), /GROUP_ID_MISMATCH/u, 'the chat title must match');
});

test('dashboard adds people from Quét người and lets them be paused or no longer followed in Chrome', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { dirs, db, keep } = store(t);
  skipAutoTours(db);
  setSetting(db, 'enabled', true);
  const adapter = fakeAdapter();
  const abort = new AbortController();
  const worker = runCollector(db, dirs, adapter, { signal: abort.signal, intervalMs: 300 });
  keep(async () => { abort.abort(); await worker; });
  const dashboard = await startDashboard(dirs);
  keep(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  keep(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);
  await page.getByRole('heading', { name: 'Thao tác', exact: true }).waitFor();
  await page.locator('#content[aria-busy=false]').waitFor();
  await page.getByRole('button', { name: 'Quét người', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Liên hệ chưa theo dõi' });
  await picker.waitFor();
  assert.deepEqual((await picker.locator('label').allInnerTexts()).map(text => text.trim()), ['Anh Minh · mã …0001', 'Anh Minh · mã …0002', 'Chị Lan']);
  assert.equal(adapter.calls.history.length + adapter.calls.snapshot.filter(id => !id.startsWith('g')).length, 0);
  await picker.getByLabel('Anh Minh · mã …0002').check();
  await picker.getByRole('button', { name: 'Thêm vào theo dõi' }).click();
  await page.getByText('Đã thêm 1 liên hệ vào danh sách theo dõi.').waitFor();
  await page.locator('[data-view=groups]').click();
  const people = page.locator('[data-tour="zalo-contacts"]');
  await people.getByText('Liên hệ Zalo 1–1 (1)').waitFor();
  await people.locator('.badge.contact', { hasText: 'Liên hệ' }).waitFor();
  await people.getByRole('button', { name: 'Tạm dừng' }).click();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await people.getByRole('button', { name: 'Tiếp tục' }).waitFor();
  assert.equal(db.prepare("SELECT state FROM groups WHERE id='2000000002'").get().state, 'paused');
  await people.getByRole('button', { name: 'Bỏ theo dõi' }).click();
  await page.getByText('Bỏ theo dõi liên hệ này?', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await people.getByText('Liên hệ Zalo 1–1 (0)').waitFor();
  assert.equal(db.prepare("SELECT state FROM groups WHERE id='2000000002'").get().state, 'removed');
  assert.deepEqual(errors, []);
});
