import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backfillGroup, collectGroup, runCollector } from '../src/collector.mjs';
import { addGroup, ingest, openStore, setSetting, setting } from '../src/database.mjs';
import { checkPreflightStep, launchZaloLogin, startCollectorService } from '../src/preflight.mjs';
import { paths } from '../src/runtime.mjs';
import { desktopChromeExecutable } from '../src/work-browser.mjs';

// A live store whose background scan stopped itself because the Zalo Web session was logged out.
function pausedStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-recovery-'));
  const dirs = paths('live', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  setSetting(db, 'account_id', 'synthetic-recovery-account');
  addGroup(db, { id: 'approved-group', name: 'Nhóm mẫu đã duyệt', openApproved: true });
  setSetting(db, 'enabled', false);
  setSetting(db, 'collector_status', 'action_required');
  setSetting(db, 'browser_session', 'LOGIN_REQUIRED');
  setSetting(db, 'heartbeat', new Date(Date.now() - 30 * 60000).toISOString());
  return { db, dirs };
}

// The real lock also writes a per-account file next to the live store; the tests record the calls instead.
function lockSpy() {
  const calls = { taken: 0, released: 0 };
  return { calls, lock: () => { calls.taken++; return () => { calls.released++; }; } };
}

test('a scan paused by an expired Zalo login lets preflight offer the login instead of asking to start the scan', {
  skip: !desktopChromeExecutable() && 'Google Chrome is not installed',
}, async t => {
  const { db, dirs } = pausedStore(t);
  const chrome = await checkPreflightStep(db, dirs, 'chrome');
  assert.equal(chrome.ok, true);
  assert.match(chrome.detail, /tạm dừng chờ xử lý phiên Zalo/u);
  const zalo = await checkPreflightStep(db, dirs, 'zalo');
  assert.equal(zalo.code, 'LOGIN_REQUIRED');
  assert.equal(zalo.canLogin, true);
  assert.doesNotMatch(chrome.detail + zalo.message, /Collector/u);
  // A scan stopped because its window left Zalo Web is brought back the same way.
  setSetting(db, 'browser_session', 'WEB_ORIGIN_UNEXPECTED');
  const offPage = await checkPreflightStep(db, dirs, 'zalo');
  assert.deepEqual([offPage.code, offPage.canLogin], ['WEB_ORIGIN_UNEXPECTED', true]);
  assert.match(offPage.message, /Mở đăng nhập Zalo/u);
  // A scan someone switched off on purpose is still reported as not running.
  setSetting(db, 'collector_status', 'stopped');
  setSetting(db, 'browser_session', 'closed');
  const stopped = await checkPreflightStep(db, dirs, 'chrome');
  assert.equal(stopped.code, 'COLLECTOR_NOT_RUNNING');
  assert.doesNotMatch(stopped.message, /Collector/u);
});

test('after a successful Zalo login the paused background scan is switched back on', async t => {
  const { db, dirs } = pausedStore(t);
  const { calls, lock } = lockSpy();
  const started = [];
  const result = await launchZaloLogin(db, dirs, {
    lock, login: async () => {}, verify: async (_dirs, account) => { assert.equal(account, 'synthetic-recovery-account'); },
    startService: async target => { started.push(target.mode); },
  });
  assert.deepEqual(result, { ok: true, resumed: true });
  assert.deepEqual(started, ['live']);
  assert.equal(setting(db, 'enabled'), true);
  assert.equal(setting(db, 'browser_session'), 'connected');
  assert.equal(setting(db, 'collector_status'), 'connecting');
  assert.deepEqual(calls, { taken: 1, released: 1 });
});

test('a failed login check, a deliberate stop or a missing service never fakes a running scan', async t => {
  const { db, dirs } = pausedStore(t);
  const { calls, lock } = lockSpy();
  let started = 0;
  const startService = async () => { started++; };
  // Window closed without logging in.
  const notLoggedIn = await launchZaloLogin(db, dirs, { lock, startService, login: async () => {},
    verify: async () => { throw new Error('LOGIN_REQUIRED'); } });
  assert.deepEqual(notLoggedIn, { ok: false, code: 'LOGIN_REQUIRED', resumed: false });
  assert.equal(setting(db, 'enabled'), false);
  assert.equal(started, 0);
  // Unexpected errors become a readable code rather than a raw message.
  const odd = await launchZaloLogin(db, dirs, { lock, startService, login: async () => {},
    verify: async () => { throw new Error('page crashed: target closed'); } });
  assert.equal(odd.code, 'WEB_APP_NOT_READY');
  // The login window itself failing still releases the lock.
  await assert.rejects(launchZaloLogin(db, dirs, { lock, startService, verify: async () => {},
    login: async () => { throw new Error('BROWSER_UNAVAILABLE'); } }), /BROWSER_UNAVAILABLE/u);
  assert.equal(calls.taken, calls.released);
  // A scan that was switched off on purpose stays off after logging in.
  setSetting(db, 'collector_status', 'stopped');
  const kept = await launchZaloLogin(db, dirs, { lock, startService, login: async () => {}, verify: async () => {} });
  assert.deepEqual(kept, { ok: true, resumed: false });
  assert.equal(setting(db, 'enabled'), false);
  assert.equal(started, 0);
  // The service cannot be started: logged in, reported honestly.
  setSetting(db, 'collector_status', 'action_required');
  const noService = await launchZaloLogin(db, dirs, { lock, login: async () => {}, verify: async () => {},
    startService: async () => { throw new Error('COLLECTOR_SERVICE_UNAVAILABLE'); } });
  assert.deepEqual(noService, { ok: true, resumed: false, code: 'COLLECTOR_SERVICE_UNAVAILABLE' });
  await assert.rejects(launchZaloLogin(db, { ...dirs, mode: 'mock' }), /LIVE_MODE_REQUIRED/u);
});

test('the background scan service is started through the installed task, never registered', async () => {
  const commands = [];
  const run = async (file, args) => { commands.push([file, ...args]); };
  if (process.platform === 'win32') {
    await startCollectorService({ mode: 'live' }, run);
    assert.deepEqual(commands, [['schtasks.exe', '/Run', '/TN', 'DIMO Zalo Intelligence (live)']]);
  } else if (process.platform === 'darwin') {
    await startCollectorService({ mode: 'live' }, run);
    assert.deepEqual(commands, [['launchctl', 'kickstart', 'gui/' + process.getuid() + '/com.dimo.zalo-intelligence.live']]);
  } else {
    await assert.rejects(startCollectorService({ mode: 'live' }, run), /COLLECTOR_SERVICE_UNAVAILABLE/u);
  }
  await assert.rejects(startCollectorService({ mode: 'live' }, async () => { throw new Error('access denied'); }),
    /COLLECTOR_SERVICE_UNAVAILABLE/u);
});

// Groups the fake Zalo Web opens: ids listed in `opens` succeed, the rest cannot be opened.
async function scanRound(t, { opens = [], probe } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-probe-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  for (let index = 1; index <= 6; index++) addGroup(db, { id: 'g' + index, name: 'Nhóm mẫu ' + index });
  setSetting(db, 'enabled', true);
  const adapter = {
    opened: [], probes: 0,
    async snapshot(group) {
      this.opened.push(group.id);
      if (!opens.includes(group.id)) throw new Error('GROUP_UNAVAILABLE');
      return { rows: [] };
    },
    async close() {},
  };
  if (probe) adapter.probeSession = async () => { adapter.probes++; await probe(); };
  const result = await runCollector(db, dirs, adapter, { once: true });
  const errors = db.prepare('SELECT group_id AS groupId, code FROM collection_errors ORDER BY id').all().map(row => ({ ...row }));
  return { db, adapter, result, errors };
}

test('a signed-out Zalo Web is caught after three unopened groups instead of a whole round', async t => {
  const { db, adapter, result, errors } = await scanRound(t, { probe: async () => { throw new Error('LOGIN_REQUIRED'); } });
  assert.deepEqual(adapter.opened, ['g1', 'g2', 'g3']);
  assert.equal(adapter.probes, 1);
  assert.equal(result.failed, true);
  assert.equal(setting(db, 'collector_status'), 'action_required');
  assert.equal(setting(db, 'enabled'), false);
  assert.equal(setting(db, 'browser_session'), 'LOGIN_REQUIRED');
  assert.deepEqual(errors.at(-1), { groupId: null, code: 'LOGIN_REQUIRED' });
});

test('a chat list that never shows ends the round early but keeps the scan switched on', async t => {
  const { db, adapter, errors } = await scanRound(t, { probe: async () => { throw new Error('WEB_APP_NOT_READY'); } });
  assert.deepEqual(adapter.opened, ['g1', 'g2', 'g3']);
  assert.equal(setting(db, 'enabled'), true);
  assert.equal(setting(db, 'collector_error').code, 'WEB_APP_NOT_READY');
  assert.deepEqual(errors.at(-1), { groupId: null, code: 'WEB_APP_NOT_READY' });
});

test('a healthy session after the check lets the round finish, with at most one check per round', async t => {
  const healthy = await scanRound(t, { probe: async () => {} });
  assert.deepEqual(healthy.adapter.opened, ['g1', 'g2', 'g3', 'g4', 'g5', 'g6']);
  assert.equal(healthy.adapter.probes, 1);
  assert.equal(setting(healthy.db, 'enabled'), true);
  // A group that opens in between resets the count, so scattered failures never trigger a reload.
  const scattered = await scanRound(t, { opens: ['g3', 'g6'], probe: async () => { throw new Error('LOGIN_REQUIRED'); } });
  assert.deepEqual(scattered.adapter.opened, ['g1', 'g2', 'g3', 'g4', 'g5', 'g6']);
  assert.equal(scattered.adapter.probes, 0);
  assert.equal(setting(scattered.db, 'enabled'), true);
});

// Zalo message ids carry the send time (ms) after the "@"; the group id closes the id.
const zaloId = (sentMs, n) => '1690000000' + String(n).padStart(3, '0') + '@' + sentMs + '_' + String(1000000 + n) + '_g100000001';
const zaloRow = (index, base = Date.UTC(2026, 10, 27, 2, 0)) => {
  const sentMs = base + index * 60000;
  return { sourceId: zaloId(sentMs, index), kind: 'text', text: 'Tin mẫu ' + index, sentAt: new Date(sentMs).toISOString(), attachments: [] };
};

test('a group with more new messages than Zalo Web shows is read back to the previous checkpoint', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-catchup-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu' });
  const rows = Array.from({ length: 20 }, (_, index) => zaloRow(index + 1));
  const groupRow = () => db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  // Earlier visit: messages 1-3 saved, checkpoint on message 3.
  ingest(db, dirs, groupRow(), { events: rows.slice(0, 3).map(row => ({ ...row, source: 'mock', accountId: 'synthetic', groupId: 'g100000001' })),
    checkpoint: { tail: rows[2].sourceId } });
  let historyCalls = 0;
  const adapter = {
    // The chat opens on its last 15 messages (6-20); message 3 is no longer on screen.
    async snapshot() { return { rows: rows.slice(5) }; },
    async history(_group, { onRows, since }) {
      historyCalls++;
      await onRows(rows.slice(5));
      await onRows(rows.slice(0, 5));
      return { tail: rows.at(-1).sourceId, complete: rows.slice(0, 5).some(row => Date.parse(row.sentAt) < since) };
    },
    async close() {},
  };
  const saved = await collectGroup(db, dirs, adapter, groupRow(), 'synthetic');
  assert.equal(historyCalls, 1);
  assert.equal(saved, 17);
  const keys = db.prepare('SELECT source_key FROM messages ORDER BY sent_at').all().map(row => row.source_key);
  assert.deepEqual(keys, rows.map(row => 'id:' + row.sourceId));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM collection_errors WHERE code='checkpoint_outside_viewport'").get().count, 0);
  assert.equal(JSON.parse(groupRow().checkpoint).tail, rows.at(-1).sourceId);
  // When the history cannot reach the checkpoint (for example Zalo Web's 14-day limit), the gap is still recorded.
  const later = Array.from({ length: 20 }, (_, index) => zaloRow(index + 30));
  const partial = { async snapshot() { return { rows: later.slice(5) }; },
    async history(_group, { onRows }) { await onRows(later.slice(5)); return { tail: later.at(-1).sourceId, complete: false }; }, async close() {} };
  await collectGroup(db, dirs, partial, groupRow(), 'synthetic');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM collection_errors WHERE code='checkpoint_outside_viewport'").get().count, 1);
});

test('messages stored without a send time get it back from their Zalo id', t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-times-'));
  const dirs = paths('live', root);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const db = openStore(dirs);
  setSetting(db, 'account_id', 'synthetic');
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu', openApproved: true });
  const row = zaloRow(1);
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  ingest(db, dirs, group, { events: [{ ...row, sentAt: null, source: 'zalo-web', accountId: 'synthetic', groupId: group.id },
    { sourceId: 'not-a-zalo-id', kind: 'text', text: 'Tin khác', sentAt: null, attachments: [], source: 'zalo-web', accountId: 'synthetic', groupId: group.id }],
  checkpoint: { tail: 'not-a-zalo-id' } });
  // Take the store back to schema 5, before migrations 6–11, then reopen it to verify full upgrade.
  const version = db.prepare('PRAGMA user_version').get().user_version;
  db.exec(`DROP TABLE offer_post_parts; DROP TABLE offer_posts; DROP TABLE room_photos; DROP TABLE rate_sheet_sources; DROP TABLE rate_sheet_lines; DROP TABLE rate_sheets; DROP TABLE mail_file_analysis;
    ALTER TABLE supplier_mail DROP COLUMN body; DROP TABLE property_contracts; DROP TABLE dimo_pending_cache; DROP TABLE dimo_item_results; DROP TABLE dimo_runs;
    DROP INDEX promotions_property; ALTER TABLE promotions DROP COLUMN stay_end; ALTER TABLE promotions DROP COLUMN stay_start;
    ALTER TABLE promotions DROP COLUMN promo_type; ALTER TABLE promotions DROP COLUMN property_id; DROP TABLE properties;
    DROP TABLE image_requests; ALTER TABLE processing_runs DROP COLUMN queue; PRAGMA user_version=5`);
  db.close();
  const reopened = openStore(dirs);
  try {
    const times = Object.fromEntries(reopened.prepare('SELECT source_key, sent_at FROM messages').all().map(item => [item.source_key, item.sent_at]));
    assert.equal(times['id:' + row.sourceId], row.sentAt);
    assert.equal(times['id:not-a-zalo-id'], null);
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, version);
  } finally { reopened.close(); }
});

test('a history scan completes a message saved before its file could be read, then leaves it alone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-refill-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu' });
  const group = () => db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  const base = zaloRow(1);
  // Stored earlier as an unreadable bubble: no text, no file.
  ingest(db, dirs, group(), { events: [{ ...base, kind: 'other', text: null, source: 'mock', accountId: 'synthetic', groupId: 'g100000001' }],
    checkpoint: { tail: base.sourceId } });
  const pdf = Buffer.from('%PDF-1.4 Bảng giá mẫu %%EOF');
  let downloads = 0;
  const row = { ...base, kind: 'document', text: null, attachmentCount: 1, attachmentVersion: 'file-v1',
    loadAttachments: async () => { downloads++; return [{ kind: 'document', name: 'Bảng giá TA 2027.pdf', mime: 'application/pdf', bytes: pdf }]; } };
  const adapter = { async history(_group, { onRows }) { await onRows([row]); return { tail: row.sourceId, complete: true }; }, async close() {} };
  const first = await backfillGroup(db, dirs, adapter, group(), 'synthetic', () => true);
  assert.deepEqual(first, { saved: 1, complete: true });
  const message = db.prepare("SELECT id, kind, revision FROM messages WHERE source_key=?").get('id:' + base.sourceId);
  assert.equal(message.kind, 'document');
  const file = db.prepare('SELECT name, mime, bytes, download_status FROM attachments WHERE message_id=? AND revision=?').get(message.id, message.revision);
  assert.deepEqual({ ...file }, { name: 'Bảng giá TA 2027.pdf', mime: 'application/pdf', bytes: pdf.length, download_status: 'stored' });
  // Once the file is kept, later history scans do not download it again.
  await backfillGroup(db, dirs, adapter, group(), 'synthetic', () => true);
  assert.equal(downloads, 1);
});

test('a stored photo seen again before it loads keeps its file and creates no new revision', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-photo-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu', openApproved: true });
  const group = () => db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  const photo = zaloRow(1);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const row = version => ({ ...photo, kind: 'image', text: null, attachmentCount: 1, attachmentVersion: version });
  const read = loaded => ({ async snapshot() { return { rows: [{ ...row(loaded ? 'with-picture' : 'placeholder'),
    loadAttachments: async () => [loaded ? { kind: 'image', mime: 'image/png', bytes: png } : { kind: 'image' }] }] }; }, async close() {} });
  ingest(db, dirs, group(), { events: [], checkpoint: { tail: 'start' } });
  // First visit after the checkpoint: the picture loads and is kept.
  db.prepare('UPDATE groups SET checkpoint=? WHERE id=?').run(JSON.stringify({ tail: 'start' }), 'g100000001');
  const first = read(true);
  first.snapshot = async () => ({ rows: [{ sourceId: 'start', kind: 'text', text: 'mốc', attachments: [] },
    { ...row('with-picture'), loadAttachments: async () => [{ kind: 'image', mime: 'image/png', bytes: png }] }] });
  await collectGroup(db, dirs, first, group(), 'synthetic');
  const message = () => db.prepare('SELECT id, revision FROM messages WHERE source_key=?').get('id:' + photo.sourceId);
  const before = message();
  // Next visit the bubble is on screen without its picture yet: nothing new, nothing lost.
  await collectGroup(db, dirs, read(false), group(), 'synthetic');
  assert.equal(message().revision, before.revision);
  const file = db.prepare('SELECT download_status, bytes FROM attachments WHERE message_id=? AND revision=?').get(before.id, before.revision);
  assert.deepEqual({ ...file }, { download_status: 'stored', bytes: png.length });
});
