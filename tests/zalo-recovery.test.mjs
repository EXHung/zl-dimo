import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCollector } from '../src/collector.mjs';
import { addGroup, openStore, setSetting, setting } from '../src/database.mjs';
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
