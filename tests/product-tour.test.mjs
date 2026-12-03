import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { openStore, setSetting } from '../src/database.mjs';
import { recordTour, savedTours, startDashboard, tourKey } from '../src/dashboard.mjs';
import { paths } from '../src/runtime.mjs';
import { pendingTour, tours } from '../frontend/tours.mjs';

const source = ['../frontend/index.html', '../frontend/app.mjs']
  .map(file => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');

test('tour registry is complete, readable and anchored to stable page markers', () => {
  const ids = new Set();
  for (const [key, tour] of Object.entries(tours)) {
    assert.equal(tour.id, key);
    assert.match(tour.id, /^[a-z][a-z0-9-]{1,39}$/u);
    assert.ok(Number.isInteger(tour.version) && tour.version >= 1);
    assert.ok(tour.menu.label && tour.menu.hint && tour.steps.length);
    assert.ok(!ids.has(tour.id));
    ids.add(tour.id);
    for (const step of tour.steps) {
      assert.ok(step.title && step.text, tour.id + ' step needs a title and text');
      const words = [tour.menu.label, tour.menu.hint, step.title, step.text].join(' ');
      assert.doesNotMatch(words, /antigravity/iu);
      assert.doesNotMatch(words, /\b[a-z]+_[a-z_]+\b/u, 'no snake_case codes');
      for (const caps of words.match(/\b[A-Z]{2,}\b/gu) ?? []) assert.ok(['DIMO', 'TA', 'CSV', 'JSON', 'AI'].includes(caps), caps);
      if (step.target) {
        assert.ok(source.includes('data-tour="' + step.target + '"') || source.includes("'" + step.target + "'"),
          'missing data-tour marker ' + step.target);
        assert.doesNotMatch(step.target, /[.#\s>[\]]/u, 'targets are marker names, not CSS paths');
      }
    }
  }
  assert.equal(tours.main.auto, true);
  assert.equal(tours.main.steps[0].kind, 'intro');
});

test('pending tour respects completed, skipped and newer versions', () => {
  assert.equal(pendingTour({}).tour.id, 'main');
  assert.equal(pendingTour({}).steps.length, tours.main.steps.length);
  assert.equal(pendingTour({ main: { version: tours.main.version, status: 'completed' } }), null);
  assert.equal(pendingTour({ main: { version: tours.main.version, status: 'dismissed' } }), null);
  // A later version shows only the steps it introduced; manual tours never open by themselves.
  const registry = {
    main: { id: 'main', version: 2, auto: true, steps: [{ title: 'A', text: 'a' }, { title: 'B', text: 'b', since: 2 }] },
    extra: { id: 'extra', version: 1, auto: false, steps: [{ title: 'C', text: 'c' }] },
  };
  assert.deepEqual(pendingTour({ main: { version: 1 } }, registry).steps.map(step => step.title), ['B']);
  assert.deepEqual(pendingTour({}, registry).steps.map(step => step.title), ['A', 'B']);
  assert.equal(pendingTour({ main: { version: 2 } }, registry), null);
  // Someone who finished the first tour sees only the newer steps; someone who finished version 2 sees only the DIMO sync steps.
  assert.deepEqual(pendingTour({ main: { version: 1, status: 'completed' } }).steps.map(step => step.title),
    ['Phân tích AI', 'Đẩy dữ liệu lên DIMO', 'Chờ xác nhận ghi đè', 'Thời tiết và giao diện', 'Bình quota Codex']);
  assert.deepEqual(pendingTour({ main: { version: 2, status: 'completed' } }).steps.map(step => step.title),
    ['Đẩy dữ liệu lên DIMO', 'Chờ xác nhận ghi đè']);
});

test('tour progress is stored locally, validated and kept across dashboard restarts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-tour-api-'));
  const dirs = paths('mock', join(root, 'data'));
  let dashboard;
  t.after(async () => {
    try { await dashboard?.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  const db = openStore(dirs);
  try {
    assert.deepEqual(savedTours(db), {});
    assert.throws(() => recordTour(db, { tour: '__proto__', version: 1, status: 'completed' }));
    assert.throws(() => recordTour(db, { tour: 'main', version: 1, status: 'later' }));
    assert.equal(recordTour(db, { tour: 'main', version: 3, status: 'completed' }).main.version, 3);
    // Versions never go backwards, so an old page cannot re-open a newer tour.
    assert.equal(recordTour(db, { tour: 'main', version: 1, status: 'dismissed' }).main.version, 3);
    setSetting(db, tourKey, ['not', 'a', 'map']);
    assert.deepEqual(savedTours(db), {});
  } finally { db.close(); }

  dashboard = await startDashboard(dirs);
  let url = new URL(dashboard.url);
  const post = (body, origin = url.origin) => fetch(url.origin + '/api/tour', { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session') },
    body: JSON.stringify(body) });
  const overview = async () => (await (await fetch(url.origin + '/api/data?view=overview', {
    headers: { 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session') } })).json()).tours;
  assert.deepEqual(await overview(), {});
  assert.equal((await post({ tour: 'main', version: 1, status: 'dismissed' }, 'http://127.0.0.1:1')).status, 403);
  assert.equal((await (await post({ tour: 'main', version: 0, status: 'dismissed' })).json()).error, 'INVALID_ARGUMENTS');
  assert.equal((await (await post({ tour: 'main', version: 1, status: 'dismissed', extra: true })).json()).error, 'INVALID_ARGUMENTS');
  assert.equal((await post({ tour: 'main', version: 1, status: 'dismissed' })).status, 200);
  assert.equal((await overview()).main.status, 'dismissed');
  await dashboard.close();
  dashboard = await startDashboard(dirs);
  url = new URL(dashboard.url);
  assert.equal((await overview()).main.status, 'dismissed');
  for (let index = 0; index < 49; index++) assert.equal((await post({ tour: 'tour-' + index, version: 1, status: 'completed' })).status, 200);
  assert.equal((await (await post({ tour: 'one-too-many', version: 1, status: 'completed' })).json()).error, 'INVALID_ARGUMENTS');
});

// Reads the live geometry of the tour and its target from the page.
const geometry = (page, target) => page.evaluate(name => {
  const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
  const node = name ? [...document.querySelectorAll('[data-tour="' + name + '"]')].find(item => item.getClientRects().length) : null;
  const card = document.querySelector('dialog.tour-card');
  return {
    target: node ? box(node) : null, spot: box(document.querySelector('.tour-spot')), card: box(card), side: card.dataset.side,
    centered: document.querySelector('.tour-spot').classList.contains('is-center'),
    arrow: !document.querySelector('.tour-arrow').classList.contains('is-hidden'),
    view: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    scrollWidth: document.documentElement.scrollWidth,
  };
}, target);

function assertPlaced(g, label) {
  const near = 1.5;
  assert.ok(g.target, label + ': target is on the page');
  assert.equal(g.centered, false, label + ': spotlight is on the target');
  // The spotlight is the padded target, limited to 4 px inside the window.
  assert.ok(g.spot.left <= Math.max(g.target.left, 4) + near && g.spot.right >= Math.min(g.target.right, g.view.width - 4) - near,
    label + ': spotlight covers the target width ' + JSON.stringify(g));
  assert.ok(g.spot.top <= Math.max(g.target.top, 4) + near && g.spot.bottom > g.target.top, label + ': spotlight starts at the target');
  assert.ok(g.card.left >= -near && g.card.top >= -near && g.card.right <= g.view.width + near && g.card.bottom <= g.view.height + near,
    label + ': card stays inside the window ' + JSON.stringify(g));
  if (g.side !== 'dock') {
    const overlaps = !(g.card.right <= g.spot.left || g.card.left >= g.spot.right || g.card.bottom <= g.spot.top || g.card.top >= g.spot.bottom);
    assert.equal(overlaps, false, label + ': card leaves the target visible ' + JSON.stringify(g));
    assert.equal(g.arrow, true, label + ': arrow points at the target');
  }
  assert.ok(g.scrollWidth <= g.view.width, label + ': no horizontal overflow');
}

// Waits until the tour has stopped moving (longer than the resize refit delay), then checks it.
async function placed(page, target, label) {
  let last;
  let stable = 0;
  for (let attempt = 0; attempt < 60; attempt++) {
    const next = await geometry(page, target);
    stable = last && JSON.stringify(last) === JSON.stringify(next) ? stable + 1 : 0;
    if (stable >= 5 && next.target) return assertPlaced(next, label);
    last = next;
    await page.waitForTimeout(60);
  }
  assertPlaced(last, label);
}

test('first-run product tour guides across screens, adapts to window size and remembers the choice', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-tour-ui-'));
  const dirs = paths('mock', join(root, 'data'));
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  openStore(dirs).close();
  // Synthetic quota and weather so the corner bubble and the weather chip are on screen for their steps.
  const hour = Math.floor(Date.now() / 1000) + 3600;
  dashboard = await startDashboard(dirs, {
    readQuota: async () => ({ rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: hour },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: hour + 86400 } } }),
    weatherFetch: async () => ({ current: { time: '2026-11-30T10:00', temperature_2m: 25, apparent_temperature: 27, relative_humidity_2m: 80,
      weather_code: 2, wind_speed_10m: 8 }, hourly: { time: [], temperature_2m: [], weather_code: [], precipitation_probability: [] } }),
  });
  browser = await chromium.launch({ channel: 'chrome' });
  // 150 % Windows display scaling; reduced motion makes the geometry checks exact.
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1.5, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  const foreign = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname); });
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    const address = request.url();
    if (!/^(about|data):/u.test(address) && !address.startsWith(new URL(dashboard.url).origin)) foreign.push(address);
  });
  await page.goto(dashboard.url);

  const card = page.locator('dialog.tour-card');
  const step = async (number, title) => {
    await page.locator('dialog.tour-card[data-step="' + number + '"][aria-busy="false"]').waitFor();
    assert.equal(await card.locator('.tour-title').innerText(), title);
    assert.match(await card.locator('.tour-count').innerText(), new RegExp('^Bước ' + number + '/' + tours.main.steps.length + '$', 'u'));
  };
  const activeLabel = () => page.evaluate(() => document.activeElement?.textContent?.trim());

  await step(1, 'Chào mừng đến DIMO Travel');
  assert.equal(await activeLabel(), 'Bắt đầu hướng dẫn');
  assert.equal(await card.getByRole('button', { name: 'Bỏ qua hướng dẫn', exact: true }).isVisible(), true);
  assert.equal(await card.locator('.tour-mascot').count(), 1);
  assert.equal((await geometry(page, null)).centered, true);
  // Clicking the dimmed page neither closes the tour nor reaches the page underneath.
  await page.mouse.click(700, 880);
  assert.equal(await card.isVisible(), true);

  await page.keyboard.press('Enter');
  await step(2, 'Các màn hình chính');
  await placed(page, 'nav', 'navigation');
  assert.equal(await card.getAttribute('data-side'), 'right');
  // Tab stays inside the card.
  for (let index = 0; index < 5; index++) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('dialog.tour-card'))), true);
  }

  await page.keyboard.press('ArrowRight');
  await step(3, 'Thông báo ưu đãi hôm nay');
  await placed(page, 'daily-notice', 'daily notice');
  for (const [number, title, target] of [[4, 'Quét Zalo theo yêu cầu', 'zalo-scan'], [5, 'Phân tích AI', 'ai-analysis'],
    [6, 'Quét Gmail nhà cung cấp', 'gmail-scan'], [7, 'Model phân tích', 'ai-model'],
    [8, 'Đẩy dữ liệu lên DIMO', 'dimo-sync'], [9, 'Chờ xác nhận ghi đè', 'dimo-pending-nav']]) {
    await card.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    await step(number, title);
    await placed(page, target, target);
  }
  await card.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  await step(10, 'Tra cứu ưu đãi phòng');
  assert.equal(await page.locator('#heading').innerText(), 'Ưu đãi phòng');
  await placed(page, 'filters', 'offers filters');
  await card.getByRole('button', { name: 'Quay lại', exact: true }).click();
  await step(9, 'Chờ xác nhận ghi đè');
  await card.getByRole('button', { name: 'Quay lại', exact: true }).click();
  await step(8, 'Đẩy dữ liệu lên DIMO');
  assert.equal(await page.locator('#heading').innerText(), 'Thao tác');
  await page.keyboard.press('ArrowRight');
  await step(9, 'Chờ xác nhận ghi đè');
  await page.keyboard.press('ArrowRight');
  await step(10, 'Tra cứu ưu đãi phòng');

  // The spotlight follows its target through window size changes.
  for (const [width, height] of [[1024, 700], [390, 844], [320, 568], [1366, 900]]) {
    await page.setViewportSize({ width, height });
    await placed(page, 'filters', 'offers filters at ' + width + 'x' + height);
  }
  // And through scrolling.
  await page.mouse.wheel(0, 120);
  await placed(page, 'filters', 'offers filters after scrolling');

  await page.keyboard.press('ArrowRight');
  await step(11, 'Tin đã quét');
  assert.equal(await page.locator('#heading').innerText(), 'Tin đã quét');
  await placed(page, 'source-tabs', 'message sources');
  await page.keyboard.press('ArrowRight');
  await step(12, 'Báo cáo theo kỳ');
  await placed(page, 'report-export', 'report export');
  assert.deepEqual(await card.locator('.tour-art-files span').allInnerTexts(), ['CSV', 'MD', 'JSON']);
  await page.keyboard.press('ArrowRight');
  await step(13, 'Trạng thái hệ thống');
  await placed(page, 'system', 'system status');
  await page.keyboard.press('ArrowRight');
  await step(14, 'Thời tiết và giao diện');
  await placed(page, 'weather', 'weather chip');
  await page.keyboard.press('ArrowRight');
  await step(15, 'Bình quota Codex');
  await placed(page, 'quota-buddy', 'quota bubble');
  assert.equal(await card.locator('.tour-missing').isHidden(), true);
  await page.keyboard.press('ArrowRight');
  await step(16, 'Xem lại bất cứ lúc nào');
  await placed(page, 'help', 'help button');
  // The last step ends only on an explicit choice.
  await page.keyboard.press('ArrowRight');
  await step(16, 'Xem lại bất cứ lúc nào');
  assert.equal(await activeLabel(), 'Hoàn thành');
  await page.keyboard.press('Enter');

  await card.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.tour-spot, .tour-arrow, dialog.tour-card').count(), 0);
  await page.getByText('Đã xong phần hướng dẫn. Bấm Hướng dẫn ở đầu trang để xem lại bất cứ lúc nào.').waitFor();
  assert.equal(await page.locator('#heading').innerText(), 'Thao tác');
  const saved = async () => { const db = openStore(dirs); try { return savedTours(db); } finally { db.close(); } };
  assert.equal((await saved()).main.status, 'completed');

  // No second automatic run after a reload or a dashboard restart on a new port.
  await page.reload();
  await page.locator('#content[aria-busy="false"]').waitFor();
  await page.waitForTimeout(900);
  assert.equal(await card.count(), 0);
  await dashboard.close();
  dashboard = await startDashboard(dirs);
  // The new server can reuse the old port; leave the page first so the new session link is a full load.
  await page.goto('about:blank');
  await page.goto(dashboard.url);
  await page.locator('#content[aria-busy="false"]').waitFor();
  await page.locator('#collector', { hasText: 'Quét nền Zalo' }).waitFor();
  await page.waitForTimeout(900);
  assert.equal(await card.count(), 0);

  // Replay from the Hướng dẫn menu, then skip with Escape.
  const help = page.locator('#help-toggle');
  await help.click();
  assert.equal(await help.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#help-menu').isHidden(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'help-toggle');
  await help.click();
  await page.getByRole('button', { name: /Xem lại hướng dẫn/u }).click();
  await step(1, 'Chào mừng đến DIMO Travel');
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  await page.getByText('Đã ẩn hướng dẫn. Bấm Hướng dẫn ở đầu trang khi cần xem lại.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'help-toggle');
  assert.equal((await saved()).main.status, 'dismissed');

  // The notice tour: a missing target (nothing scanned yet) gets a centred card instead of a stuck overlay.
  await help.click();
  await page.getByRole('button', { name: /Sao chép thông báo ưu đãi/u }).click();
  const noticeStep = async (number, title) => {
    await page.locator('dialog.tour-card[data-step="' + number + '"][aria-busy="false"]').waitFor({ timeout: 8000 });
    assert.equal(await card.locator('.tour-title').innerText(), title);
  };
  await noticeStep(1, 'Thông báo ưu đãi hôm nay');
  assert.equal(await card.getByRole('button', { name: 'Quay lại', exact: true }).isHidden(), true);
  await placed(page, 'daily-notice', 'notice panel');
  await page.keyboard.press('ArrowRight');
  await noticeStep(2, 'Hôm nay đã quét chưa');
  await placed(page, 'notice-status', 'notice status');
  await page.keyboard.press('ArrowRight');
  await noticeStep(3, 'Sửa trước khi gửi');
  assert.equal((await geometry(page, null)).centered, true);
  assert.equal(await card.locator('.tour-missing').isVisible(), true);
  await page.keyboard.press('ArrowRight');
  await noticeStep(4, 'Sao chép rồi dán vào Zalo');
  await placed(page, 'notice-copy', 'copy button');
  const mod = process.platform === 'darwin' ? '⌘' : 'Ctrl';
  assert.deepEqual(await card.locator('.tour-keys kbd').allInnerTexts(), [mod, 'V']);
  assert.match(await card.locator('.tour-text').innerText(), process.platform === 'darwin' ? /Command ⌘ \+ V/u : /Ctrl \+ V/u);
  await card.getByRole('button', { name: 'Hoàn thành', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  assert.equal((await saved()).notice.status, 'completed');

  // Retina-like density with animations on: the tour still lands on its target once transitions finish.
  const retina = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const animated = await retina.newPage();
  animated.on('pageerror', error => errors.push(error.message));
  await animated.goto(dashboard.url);
  await animated.locator('#content[aria-busy="false"]').waitFor();
  await animated.locator('#help-toggle').click();
  await animated.getByRole('button', { name: /Xem lại hướng dẫn/u }).click();
  await animated.locator('dialog.tour-card[data-step="1"][aria-busy="false"]').waitFor();
  await animated.getByRole('button', { name: 'Bắt đầu hướng dẫn', exact: true }).click();
  await animated.locator('dialog.tour-card[data-step="2"][aria-busy="false"]').waitFor();
  await placed(animated, 'nav', 'navigation with animations');
  await animated.getByRole('button', { name: 'Bỏ qua hướng dẫn' }).click();
  await animated.locator('.tour-spot').waitFor({ state: 'detached' });
  await retina.close();

  assert.deepEqual(foreign, [], 'the dashboard loads nothing from outside this machine');
  assert.deepEqual(errors, []);
});
