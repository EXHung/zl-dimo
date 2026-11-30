import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { normalizeRateLimits, quotaBlock, quotaForecast, quotaMessage, recordQuotaSample, refreshCodexQuota } from '../src/codex-quota.mjs';
import { analysisJob, analysisState, requestAnalysisRun, runAnalysisJob } from '../src/analysis-job.mjs';
import { analyze, codexSession, pendingCount } from '../src/manual-scans.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { codeStamp, paths } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

const hour = 3600;
const nowSec = () => Math.floor(Date.now() / 1000);
// Same shape as App Server `account/rateLimits/read`, with synthetic numbers.
const limits = (fiveHour, week, { allowed = true, weekReset = nowSec() + 24 * hour } = {}) => ({
  ordinaryUsageAllowed: allowed,
  rateLimits: { limitId: 'codex', primary: { usedPercent: fiveHour, windowDurationMins: 300, resetsAt: nowSec() + 4 * hour },
    secondary: { usedPercent: week, windowDurationMins: 10080, resetsAt: weekReset }, credits: { hasCredits: false }, planType: 'team' },
  rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'synthetic-credit' }] },
});

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-analysis-quota-'));
  const dirs = paths('live', root);
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = openStore(dirs);
  opened.push(() => { try { db.close(); } catch {} });
  setSetting(db, 'account_id', 'synthetic');
  setSetting(db, 'ai_approve_tracked', true);
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu', openApproved: true });
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  ingest(db, dirs, group, { events: Array.from({ length: 10 }, (_, index) => ({ sourceId: 'm' + index, kind: 'text', text: 'Tin ' + index,
    attachments: [], source: 'zalo-web', accountId: 'synthetic', groupId: group.id })), checkpoint: { tail: 'm9' } });
  return { dirs, db, keep: close => opened.push(close) };
}

const settle = (db, count) => db.prepare(`UPDATE messages SET processing_status='processed'
  WHERE id IN (SELECT id FROM messages WHERE processing_status='pending' LIMIT ?)`).run(count);

test('Codex usage windows are read without account details and a full window blocks until it resets', () => {
  const quota = normalizeRateLimits(limits(12.4, 100, { allowed: false }), '2026-11-29T15:00:00.000Z');
  assert.deepEqual(quota.windows.map(item => [item.kind, item.usedPercent]), [['5h', 12], ['1w', 100]]);
  assert.equal(quota.allowed, false);
  assert.ok(!JSON.stringify(quota).includes('synthetic-credit'), 'reset-credit ids are not kept');
  assert.equal(quotaBlock(quota).window, '1w');
  assert.equal(quotaBlock(quota, Date.parse(quota.windows[1].resetsAt) + 1000), null, 'a window past its reset time no longer blocks');
  assert.equal(quotaBlock(normalizeRateLimits(limits(40, 60))), null);
  assert.deepEqual(quotaBlock(normalizeRateLimits(limits(40, 60, { allowed: false }))), { window: null, resetsAt: null });
  // An API-key login (the macOS runner) has no usage windows and is never blocked.
  assert.equal(quotaBlock(normalizeRateLimits({ ordinaryUsageAllowed: false, rateLimits: { limitId: 'codex', primary: null, secondary: null } })), null);
  assert.equal(quotaMessage("You've hit your usage limit. Try again later."), true);
  assert.equal(quotaMessage('stream disconnected'), false);
});

test('analysis stops before Codex starts when a window is used up and reports quota_exhausted', async t => {
  const { dirs, db } = store(t);
  let sessions = 0;
  const outcome = await analyze(db, dirs, undefined, { runSession: async () => { sessions++; return 'pending'; },
    quota: async () => normalizeRateLimits(limits(10, 100)) });
  assert.deepEqual([outcome, sessions, pendingCount(db)], ['quota_exhausted', 0, 10]);
});

test('a run cut short by the limit reports quota_exhausted and its usage becomes a forecast', async t => {
  const { dirs, db } = store(t);
  const readings = [limits(20, 40), limits(26, 44)];
  const outcome = await analyze(db, dirs, undefined, {
    runSession: async () => { settle(db, 4); return 'quota'; },
    quota: async () => normalizeRateLimits(readings.shift()) });
  assert.deepEqual([outcome, pendingCount(db)], ['quota_exhausted', 6]);
  const forecast = quotaForecast(db, 6, normalizeRateLimits(limits(26, 44)));
  assert.deepEqual(forecast.windows.map(item => [item.kind, item.perMessage, item.capacity]), [['5h', 1.5, 49], ['1w', 1, 56]]);
  assert.deepEqual([forecast.capacity, forecast.enough], [49, true]);
  // A failed session while the window is now full is reported the same way.
  const later = [limits(30, 99), limits(30, 100, { weekReset: nowSec() + hour })];
  const again = await analyze(db, dirs, undefined, { runSession: async () => 'failed', quota: async () => normalizeRateLimits(later.shift()) });
  assert.equal(again, 'quota_exhausted');
  // Without quota trouble the outcome is unchanged.
  assert.equal(await analyze(db, dirs, undefined, { runSession: async () => 'failed', quota: async () => normalizeRateLimits(limits(30, 50)) }), 'failed');
  assert.equal(recordQuotaSample(db, normalizeRateLimits(limits(1, 1)), normalizeRateLimits(limits(2, 2)), 0), null, 'no sample without settled messages');
});

test('codex exec reporting a usage limit ends the session as quota', async t => {
  const { dirs, db } = store(t);
  const outcome = await codexSession(db, dirs, undefined, { tool: { command: process.execPath, prefix: [] }, timeoutMs: 15000,
    args: ['-e', 'console.log(JSON.stringify({type:"turn.failed",error:{message:"You have hit your usage limit."}})); process.exit(1);'] });
  assert.equal(outcome, 'quota');
});

test('"Tiếp tục phân tích" runs once, refuses while the quota is out and keeps pending messages', async t => {
  const { dirs, db } = store(t);
  setSetting(db, 'codex_quota', normalizeRateLimits(limits(5, 100)));
  assert.throws(() => requestAnalysisRun(db), /CODEX_QUOTA_EXHAUSTED/u);
  assert.equal(analysisState(db).block.window, '1w');
  await refreshCodexQuota(db, { read: async () => limits(5, 30) });
  assert.equal(analysisState(db).block, null, 'a fresh reading after the reset unblocks it');
  const first = requestAnalysisRun(db);
  const again = requestAnalysisRun(db);
  assert.deepEqual([first.started, again.started, again.job.id], [true, false, first.job.id]);
  const done = await runAnalysisJob(db, dirs, { runAnalyze: async () => { settle(db, 7); return 'pending'; } });
  assert.deepEqual([done.status, done.analysis, done.processed, done.remaining], ['done', 'pending', 7, 3]);
  setSetting(db, 'analysis_job', { ...done, status: 'running', ownerPid: 999999999, updatedAt: new Date().toISOString() });
  assert.equal(analysisJob(db).status, 'interrupted');
  settle(db, 10);
  assert.throws(() => requestAnalysisRun(db), /ANALYSIS_NOTHING_PENDING/u);
});

test('an idle dashboard reports its code stamp and can be replaced, a busy one keeps running', async t => {
  const { dirs, db, keep } = store(t);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let stops = 0;
  const dashboard = await startDashboard(dirs, { onShutdown: () => { stops++; }, readQuota: null,
    analysisRunner: async () => { await hold; return 'processed'; } });
  keep(() => dashboard.close());
  const { origin } = new URL(dashboard.url);
  const token = new URL(dashboard.url).hash.split('session=')[1];
  const call = (path, init = {}) => fetch(origin + path, { ...init, headers: { Origin: origin, 'x-dimo-session': token, 'content-type': 'application/json' } });
  const health = await (await call('/api/health')).json();
  assert.deepEqual([health.build, health.busy], [codeStamp(), false]);
  assert.equal((await call('/api/analysis/continue', { method: 'POST', body: '{"confirmed":true}' })).status, 202);
  assert.equal((await (await call('/api/health')).json()).busy, true);
  const refused = await call('/api/shutdown', { method: 'POST', body: '{"confirmed":true}' });
  assert.deepEqual([refused.status, (await refused.json()).error, stops], [409, 'DASHBOARD_BUSY', 0]);
  release();
  for (let i = 0; i < 40 && (await (await call('/api/health')).json()).busy; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await call('/api/shutdown', { method: 'POST', body: '{"confirmed":true}' })).status, 202);
  for (let i = 0; i < 40 && !stops; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(stops, 1);
});

test('dashboard shows the Codex quota, waits for the reset and continues the analysis in Chrome', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { dirs, db, keep } = store(t);
  skipAutoTours(db);
  setSetting(db, 'manual_scan_job', { id: 'scan', kind: 'next', status: 'done', updatedAt: new Date(Date.now() - 60000).toISOString(),
    groups: 1, done: 1, saved: 10, partial: 0, errors: [], analysis: 'quota_exhausted' });
  let reading = limits(12, 100);
  setSetting(db, 'codex_quota', normalizeRateLimits(reading));
  const runs = [];
  const dashboard = await startDashboard(dirs, { readQuota: async () => reading,
    analysisRunner: async store => { runs.push(1); await new Promise(resolve => setTimeout(resolve, 600)); settle(store, 10); return 'processed'; } });
  keep(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  keep(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);
  await page.getByText('Đã quét xong, phân tích bị gián đoạn').waitFor();
  await page.getByText('Codex đã hết quota 1 tuần. Phân tích đang tạm dừng.').waitFor();
  await page.locator('.quota-row[data-window="5h"]').getByText('Còn lại 88%').waitFor();
  assert.equal(await page.locator('.quota-row[data-window="5h"] .quota-meter i').evaluate(node => node.style.width), '88%');
  assert.equal(await page.locator('.quota-row[data-window="1w"] .quota-meter').getAttribute('class'), 'quota-meter quota-empty');
  assert.equal(await page.getByRole('button', { name: 'Tiếp tục phân tích' }).isDisabled(), true);
  // The bubble in the corner shows the lower of the two windows and opens the details.
  const orb = page.locator('#quota-orb');
  await page.locator('#quota-buddy[data-mood="empty"]').waitFor();
  assert.equal(await page.locator('#quota-orb-value').textContent(), '0%');
  await orb.click();
  await page.locator('#quota-pop .pop-row[data-window="5h"]').getByText('Còn 88%').waitFor();
  await page.locator('#quota-pop').getByText('Đang hết quota 1 tuần. Phân tích tạm dừng', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#quota-pop').isHidden(), true);
  // The window resets: Kiểm tra lại quota turns the button on, and the bubble fills up.
  reading = limits(0, 0);
  await page.getByRole('button', { name: 'Kiểm tra lại quota' }).click();
  await page.getByText('10 tin chờ phân tích.').waitFor();
  await page.locator('#quota-buddy[data-mood="ok"]').waitFor();
  assert.equal(await page.locator('#quota-orb-value').textContent(), '100%');
  // On another page the bubble stays and its own button reads the quota again.
  await page.getByRole('button', { name: 'Báo cáo' }).click();
  await orb.click();
  reading = limits(70, 30);
  await page.locator('#quota-pop').getByRole('button', { name: 'Kiểm tra lại' }).click();
  await page.locator('#quota-buddy[data-mood="mid"]').waitFor();
  assert.equal(await page.locator('#quota-orb-value').textContent(), '30%');
  await page.getByRole('button', { name: 'Thao tác' }).click();
  await page.getByText('10 tin chờ phân tích.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Tiếp tục phân tích' }).isDisabled(), false);
  await page.getByRole('button', { name: 'Tiếp tục phân tích' }).dblclick();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await page.locator('#analysis-scene .scan-scene[data-scene="ai"]').waitFor();
  await page.getByText('Đã xử lý 10 tin, còn 0 tin chờ.').waitFor({ timeout: 15000 });
  await page.locator('#analysis-scene .scan-scene[data-scene="done"]').waitFor();
  assert.equal(runs.length, 1);
  assert.deepEqual(errors, []);
});
