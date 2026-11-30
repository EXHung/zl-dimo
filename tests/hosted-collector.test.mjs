import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { lockCollector, runCollector, systemStatus } from '../src/collector.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { addGroup, openStore, setSetting, setting } from '../src/database.mjs';
import { hostZaloScans } from '../src/hosted-collector.mjs';
import { requestManualScan, scanCandidates, scanStatus } from '../src/manual-scans.mjs';
import { checkPreflightStep } from '../src/preflight.mjs';
import { paths } from '../src/runtime.mjs';
import { createSharedChrome } from '../src/shared-chrome.mjs';
import { launchProfile, zaloUrl } from '../src/web.mjs';
import { skipAutoTours } from './tour-helper.mjs';

// macOS keeps one Chrome for the dashboard, Gmail and Zalo Web, so the dashboard runs the Zalo scan itself.
// Synthetic store, synthetic Zalo page, temporary profile; nothing leaves this machine.

const browser = { skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed' };
const fixture = readFileSync(new URL('./fixtures/web.html', import.meta.url), 'utf8');
const poster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64');
const fixtureSelectors = {
  ready: '#ready', restricted: '#restricted', login: '#login', disconnected: '#offline',
  account: '#account', accountIdAttribute: 'data-id', groupRow: '.group',
  groupIdAttribute: 'data-id', groupName: 'span', messagePanel: '#panel', panelGroupIdAttribute: 'data-id',
  messageRow: 'article', messageIdAttribute: 'data-message-id', time: 'time', timeAttribute: 'datetime',
  text: 'p', edited: '.edited', recalled: '.recalled', replyIdAttribute: 'data-reply-id',
  image: '.poster', document: '.document',
};

function store(t, accountId = 'synthetic') {
  const root = mkdtempSync(join(tmpdir(), 'dimo-hosted-'));
  const dirs = paths('mock', root);
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  });
  const db = openStore(dirs);
  opened.push(() => { try { db.close(); } catch {} });
  setSetting(db, 'account_id', accountId);
  return { dirs, db, keep: close => opened.push(close) };
}

async function until(check, what, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await sleep(100);
  }
  assert.fail('timed out waiting for ' + what);
}

function fakeAdapter() {
  const calls = { catalog: [], snapshot: [] };
  return {
    calls,
    async catalog({ kind = 'group' } = {}) { calls.catalog.push(kind); return [{ id: 'g100000002', name: 'Nhóm mới' }]; },
    async snapshot(group) { calls.snapshot.push(group.id); return { rows: [] }; },
    async close() {},
  };
}

// One Chrome on a temporary profile, as the dashboard opens it on the Mac (headless here). chat.zalo.me is the
// synthetic page; the dashboard on 127.0.0.1 is served for real; nothing else is reachable.
function sharedChromeFor(dirs, page = () => fixture) {
  const chrome = { launches: 0, context: null };
  chrome.shared = createSharedChrome(dirs, { launch: async (paths, headless, options) => {
    chrome.launches++;
    assert.equal(headless, false, 'the Mac opens a visible Chrome');
    chrome.context = await launchProfile(paths, true, options);
    await chrome.context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') return route.continue();
      if (url.href === zaloUrl) return route.fulfill({ body: page(), contentType: 'text/html; charset=utf-8' });
      if (url.href === 'https://chat.zalo.me/synthetic-poster.png') return route.fulfill({ body: poster, contentType: 'image/png' });
      return route.abort();
    });
    return chrome.context;
  } });
  chrome.zaloTabs = () => chrome.context.pages().filter(page => page.url().startsWith(zaloUrl));
  return chrome;
}

test('a scan loop hosted by the dashboard answers the scan buttons with background scanning off and starts rounds once it is on', async t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu', openApproved: true });
  // The previous dashboard closed a while ago. With background scanning off, that is not a gap in the collection.
  setSetting(db, 'heartbeat', new Date(Date.now() - 3600000).toISOString());
  setSetting(db, 'collector_status', 'stopped');
  assert.throws(() => requestManualScan(db, 'catalog', { hosted: true }), /SCAN_COLLECTOR_REQUIRED/, 'no scan loop has answered yet');
  const adapter = fakeAdapter();
  const abort = new AbortController();
  const worker = runCollector(db, dirs, adapter, { signal: abort.signal, intervalMs: 300, background: () => setting(db, 'enabled', false) });
  try {
    await until(() => setting(db, 'collector_status') === 'manual_only', 'the hosted loop');
    assert.equal(systemStatus(db).collector, 'manual_only');
    assert.throws(() => requestManualScan(db, 'catalog'), /SCAN_COLLECTOR_REQUIRED/, 'a background service still needs scanning on');
    requestManualScan(db, 'catalog', { hosted: true });
    await until(() => scanStatus(db)?.status === 'done', 'Quét nhóm');
    assert.deepEqual(scanCandidates(db).rows.map(row => row.id), ['g100000002']);
    await sleep(800);
    assert.deepEqual(adapter.calls.snapshot, [], 'no periodic round while background scanning is off');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM collection_gaps').get().c, 0);
    setSetting(db, 'enabled', true);
    await until(() => adapter.calls.snapshot.includes('g100000001'), 'the periodic round after switching it on');
  } finally {
    abort.abort();
    await worker;
  }
  assert.equal(setting(db, 'collector_status'), 'stopped');
});

test('macOS shared Chrome: the dashboard scans Zalo in its one Zalo tab and never starts a second Chrome', { ...browser, timeout: 120000 }, async t => {
  const { dirs, db, keep } = store(t, 'synthetic-123');
  skipAutoTours(db);
  addGroup(db, { id: 'approved', name: 'Approved test group', openApproved: true });
  // Read before up to message a: the next read saves message b, with its photo.
  db.prepare('UPDATE groups SET checkpoint=? WHERE id=?').run(JSON.stringify({ tail: 'a' }), 'approved');
  writeFileSync(dirs.config, JSON.stringify(fixtureSelectors));
  const chrome = sharedChromeFor(dirs);
  const dashboard = await startDashboard(dirs, { sharedChrome: chrome.shared, zaloScanOptions: { pollMs: 200, intervalMs: 600 } });
  let closed = false;
  keep(async () => { if (!closed) await dashboard.close(); });
  const url = new URL(dashboard.url);
  const token = new URLSearchParams(url.hash.slice(1)).get('session');
  const call = async (path, body) => {
    const reply = await fetch(url.origin + path, { method: 'POST', body: JSON.stringify(body),
      headers: { Origin: url.origin, 'x-dimo-session': token, 'content-type': 'application/json' } });
    return { status: reply.status, body: await reply.json() };
  };
  const scan = async kind => {
    const reply = await call('/api/scan', { kind, confirmed: true });
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    await until(() => !['queued', 'running', 'analyzing'].includes(scanStatus(db)?.status), kind);
    assert.equal(scanStatus(db).status, 'done', kind + ': ' + JSON.stringify(scanStatus(db).errors));
  };

  assert.equal((await call('/api/dashboard-browser', { confirmed: true })).status, 200);
  await until(() => setting(db, 'collector_status') === 'manual_only', 'the scan loop in the dashboard');
  await scan('catalog');
  assert.deepEqual(scanCandidates(db).rows.map(row => row.id), ['outside'], 'Quét nhóm lists the untracked group');
  await scan('saved');
  assert.deepEqual(db.prepare("SELECT source_key FROM messages WHERE group_id='approved'").all().map(row => row.source_key), ['id:b']);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM attachments WHERE kind='image' AND download_status='stored'").get().c, 1,
    'the photo was read through the shared Zalo tab');
  assert.equal(chrome.launches, 1, 'one Chrome for the dashboard and Zalo Web');
  assert.equal(chrome.zaloTabs().length, 1, 'one Zalo Web tab');
  assert.ok(chrome.shared.hasTab('dashboard'), 'the dashboard tab stays open');
  await assert.rejects(runCollector(db, dirs, fakeAdapter(), { once: true }), /COLLECTOR_ALREADY_RUNNING/,
    'a collector in another process cannot read this store meanwhile');

  // The user quits Chrome: the scan stops and waits. It does not start Chrome again by itself.
  await chrome.context.close();
  await sleep(1000);
  assert.equal(chrome.launches, 1);
  assert.equal((await call('/api/scan', { kind: 'saved', confirmed: true })).body.error, 'SCAN_COLLECTOR_REQUIRED');
  // Opening the shortcut again brings the dashboard back, and the scan with it.
  assert.equal((await call('/api/dashboard-browser', { confirmed: true })).status, 200);
  assert.equal(chrome.launches, 2);
  await until(() => setting(db, 'collector_status') === 'manual_only', 'the scan loop after Chrome reopened');
  await scan('saved');
  assert.equal(chrome.zaloTabs().length, 1);

  await dashboard.close();
  closed = true;
  assert.equal(chrome.shared.isOpen(), false, 'closing the dashboard closes its Chrome');
  assert.equal(setting(db, 'collector_status'), 'stopped');
  lockCollector(dirs, 'synthetic-123')();
});

test('macOS shared Chrome: Kiểm tra hệ thống reads the Zalo session in the same tab and resumes a scan paused for sign-in', { ...browser, timeout: 90000 }, async t => {
  const { dirs, db, keep } = store(t, 'synthetic-123');
  addGroup(db, { id: 'approved', name: 'Approved test group', openApproved: true });
  writeFileSync(dirs.config, JSON.stringify(fixtureSelectors));
  setSetting(db, 'enabled', false);
  setSetting(db, 'collector_status', 'action_required');
  let signedIn = false;
  const chrome = sharedChromeFor(dirs, () => signedIn ? fixture : '<!doctype html><meta charset="utf-8"><div id="login">Đăng nhập</div>');
  await chrome.shared.openTab('dashboard', 'about:blank');
  const scans = hostZaloScans(dirs, chrome.shared, { pollMs: 200, intervalMs: 600 });
  keep(async () => { scans.stop(); await chrome.shared.close(); await scans.done; });
  // The Mac store is live; the check itself only reads the database and the Zalo tab.
  const live = { ...dirs, mode: 'live' };
  const check = () => checkPreflightStep(db, live, 'zalo', { sharedChrome: chrome.shared, zaloScans: scans });

  let result = await check();
  assert.deepEqual([result.ok, result.code, result.canLogin], [false, 'LOGIN_REQUIRED', true]);
  assert.equal(setting(db, 'enabled'), false);
  // Mở đăng nhập Zalo brings the same tab to the front; the user signs in there and Zalo Web reloads.
  await chrome.shared.openTab('zalo', zaloUrl);
  assert.equal(chrome.zaloTabs().length, 1);
  signedIn = true;
  await chrome.zaloTabs()[0].reload();
  result = await check();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(setting(db, 'browser_session'), 'connected');
  assert.equal(setting(db, 'enabled'), true, 'the scan that stopped for the sign-in is back on');
  assert.equal(chrome.zaloTabs().length, 1, 'the check used the same tab');
  assert.equal(chrome.launches, 1);
});
