import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.mjs';
import { openStore } from '../src/database.mjs';
import { ensureProperty } from '../src/properties.mjs';
import { paths } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

// Three synthetic hotels: a room rate sheet to confirm, a Maps link to check, and one with only a combo sheet.
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-hotel-filters-'));
  const dirs = paths('mock', root);
  let db = openStore(dirs);
  let dashboard;
  t.after(async () => {
    try { await dashboard?.close(); db?.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  const song = ensureProperty(db, { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' });
  const doi = ensureProperty(db, { name: 'Khách sạn Đồi Gió', province_city: 'Lâm Đồng' });
  const bien = ensureProperty(db, { name: 'Khách sạn Biển Êm', province_city: 'Đà Nẵng' });
  db.prepare("UPDATE properties SET maps_status='needs_review' WHERE id=?").run(doi.id);
  const sheet = (key, propertyId, room) => {
    const id = Number(db.prepare(`INSERT INTO rate_sheets(sheet_key,property_id,property,rate_type,title,file_sha256,file_name,file_bytes,evidence,verification,issues,created_at,updated_at)
      VALUES(?,?,'Khách sạn mẫu','TA','Bảng giá mẫu',?,'mau.docx',1,'[]','needs_review','[]','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`)
      .run(key, propertyId, key).lastInsertRowid);
    db.prepare(`INSERT INTO rate_sheet_lines(sheet_id,position,room,price,currency,unit,excerpt,status,issues) VALUES(?,0,?,1000000,'VND','phòng/đêm','mẫu','ok','[]')`).run(id, room);
  };
  sheet('a'.repeat(64), song.id, 'Deluxe');
  sheet('b'.repeat(64), bien.id, 'Combo 2N1Đ');
  skipAutoTours(db);
  db.close();
  db = null;
  dashboard = await startDashboard(dirs);
  return dashboard.url;
}

test('the hotel list is filtered by what waits for review, province and stored data, with counts per option', async t => {
  const url = new URL(await fixture(t));
  const headers = { 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session') };
  const get = params => fetch(url.origin + '/api/data?' + new URLSearchParams({ view: 'hotels', ...params }), { headers });
  const list = async params => (await get(params)).json();
  const names = result => result.rows.map(row => row.name.replace('Khách sạn ', '')).sort();

  const everything = await list({});
  assert.equal(everything.total, 3);
  // The combo sheet of Biển Êm has no confirm button, so it is not counted as waiting.
  assert.deepEqual(everything.facets.review, { any: 2, done: 1, rates: 1, contracts: 0, maps: 1 });
  assert.deepEqual(everything.facets.provinces, [{ value: 'Đà Nẵng', count: 2 }, { value: 'Lâm Đồng', count: 1 }]);
  assert.deepEqual(everything.facets.has, { 'has-rates': 2, 'no-rates': 1, 'no-contract': 3, 'no-album': 3 });

  assert.deepEqual(names(await list({ review: 'any' })), ['Sông Xanh', 'Đồi Gió'].sort());
  assert.deepEqual(names(await list({ review: 'rates' })), ['Sông Xanh']);
  assert.deepEqual(names(await list({ review: 'maps' })), ['Đồi Gió']);
  assert.deepEqual(names(await list({ review: 'done' })), ['Biển Êm']);
  assert.deepEqual(names(await list({ has: 'no-rates' })), ['Đồi Gió']);
  assert.deepEqual(names(await list({ term: 'song xanh' })), ['Sông Xanh']);

  const both = await list({ review: 'any', province: 'Đà Nẵng' });
  assert.deepEqual([names(both), both.total, both.all.length], [['Sông Xanh'], 1, 3]);
  // Each count shows what choosing that option would give while the other filter stays on.
  assert.deepEqual(both.facets.provinces.map(item => item.count), [1, 1]);
  assert.equal(both.facets.review.maps, 0);
  assert.equal((await get({ review: 'x' })).status, 400);
});

test('choosing a hotel filter applies at once, can be cleared, and stays inside small screens', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const url = await fixture(t);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.locator('[data-view="hotels"]').click();
  await page.getByText('Hồ sơ khách sạn cục bộ (3)').waitFor();
  assert.equal(await page.getByText('Cần duyệt: 1 bảng giá').count(), 1);

  await page.getByLabel('Việc cần duyệt').selectOption('any');
  await page.getByText('Hồ sơ khách sạn cục bộ (2/3)').waitFor();
  await page.locator('select[name="province"]').selectOption('Lâm Đồng');
  await page.getByText('Hồ sơ khách sạn cục bộ (1/3)').waitFor();
  assert.equal(await page.locator('.hotel-card h3').first().innerText().then(text => text.startsWith('Khách sạn Đồi Gió')), true);
  assert.equal(await page.getByLabel('Việc cần duyệt').inputValue(), 'any');
  await page.getByLabel('Việc cần duyệt').selectOption('rates');
  await page.getByText('Không có khách sạn nào khớp bộ lọc.').waitFor();
  await page.getByRole('button', { name: 'Bỏ lọc' }).click();
  await page.getByText('Hồ sơ khách sạn cục bộ (3)').waitFor();

  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'hotels overflow at ' + width);
  }
  assert.deepEqual(errors, []);
});
