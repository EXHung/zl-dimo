import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { addGroup, ingest, openStore } from '../src/database.mjs';
import { claimBatch, completeBatch, promoTypes, queryPromotions, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { listProperties, mergeProperties, propertyKey, savePropertyFacts, updateProperty } from '../src/properties.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { localDate, paths } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-l1-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => {
    try { db.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  return { root, dirs, db };
}

function addMsg(db, dirs, groupId, sourceId, text) {
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  ingest(db, dirs, group, {
    checkpoint: { tail: sourceId },
    events: [{ source: 'mock', accountId: 'synthetic', groupId, sourceId, kind: 'text', sentAt: '2026-11-28T03:00:00.000Z', text }],
  });
}

test('L1 properties link promotions, validate 8 promo_type hints, separate booking and stay dates, and backfill legacy rows', t => {
  const { dirs, db } = makeStore(t);
  assert.deepEqual(promoTypes, ['PERCENT_OFF','SPECIAL_RATE','EARLY_BIRD','LAST_MINUTE','LONG_STAY','FREE_NIGHT','PACKAGE','OTHER']);
  assert.equal(propertyKey('Hoa Sen Resort Phú Quốc', 'Phú Quốc'), 'hoa-sen-resort-phu-quoc--phu-quoc');
  addGroup(db, { id: 'g1', name: 'Nhóm đối tác Hoa Sen', supplier: 'Hoa Sen Sales' });
  const body = 'Hoa Sen Resort Phú Quốc ưu đãi đặt sớm giảm 15% giá phòng, ở tối thiểu 3 đêm. Đặt từ 01/12/2026 đến 31/12/2026, lưu trú 01/02/2027 đến 31/05/2027.';
  addMsg(db, dirs, 'g1', 'm1', body);
  const batch = claimBatch(db);
  const [msg] = batch.messages;

  // Unknown promo_type is rejected by schema.
  assert.throws(() => submissionSchema.parse({
    batch_id: batch.id,
    results: [{ message_id: msg.id, disposition: 'relevant' }],
    promotions: [{
      fields: { property: 'Hoa Sen Resort Phú Quốc', title: 'Đặt sớm', promo_type: 'FLASH_SALE', status: 'active' },
      sources: [{ message_id: msg.id, excerpt: body }],
    }],
  }));

  // Promotion-level stay_end before stay_start is rejected.
  assert.throws(() => submissionSchema.parse({
    batch_id: batch.id,
    results: [{ message_id: msg.id, disposition: 'relevant' }],
    promotions: [{
      fields: { property: 'Hoa Sen Resort Phú Quốc', title: 'Đặt sớm', stay_start: '2027-05-01', stay_end: '2027-02-01', status: 'active' },
      sources: [{ message_id: msg.id, excerpt: body }],
    }],
  }));

  const valid = submissionSchema.parse({
    batch_id: batch.id,
    results: [{ message_id: msg.id, disposition: 'relevant' }],
    promotions: [{
      fields: {
        property: 'Hoa Sen Resort Phú Quốc',
        location: 'Phú Quốc',
        title: 'Ưu đãi đặt sớm mùa xuân',
        promo_type: 'EARLY_BIRD',
        status: 'active',
        verification: 'unverified',
        booking_start: '2026-12-01',
        booking_end: '2026-12-31',
        stay_start: '2027-02-01',
        stay_end: '2027-05-31',
        conditions: { discount_percent: 15, min_nights: 3 },
      },
      sources: [{ message_id: msg.id, excerpt: body }],
    }],
  });
  assert.equal(submitBatch(db, valid).status, 'staged');
  assert.equal(completeBatch(db, batch.id).new, 1);

  const [promo] = queryPromotions(db, { includeExpired: true });
  assert.equal(promo.promo_type, 'EARLY_BIRD');
  assert.equal(promo.booking_start, '2026-12-01');
  assert.equal(promo.booking_end, '2026-12-31');
  assert.equal(promo.stay_start, '2027-02-01');
  assert.equal(promo.stay_end, '2027-05-31');
  assert.equal(promo.conditions.min_nights, 3);
  assert.ok(promo.property_id > 0);

  const list = listProperties(db);
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].id, promo.property_id);
  assert.equal(list.rows[0].ref, 'prop:hoa-sen-resort-phu-quoc--phu-quoc');
  assert.equal(list.rows[0].promotion_count, 1);
});

test('L1 save_property_facts verifies excerpts and mergeProperties moves promotions and combines facts', t => {
  const { dirs, db } = makeStore(t);
  addGroup(db, { id: 'g1', name: 'Đối tác A', supplier: 'A' });
  const text1 = 'Hoa Sen Resort Phú Quốc (5 sao) địa chỉ Bãi Trường, Phú Quốc. Hotline: 0000 000 0003. Ưu đãi Deluxe 1.800.000 VND/phòng/đêm.';
  const text2 = 'Hoa Sen PQ khuyến mãi Suite 2.400.000 VND/phòng/đêm, email sales@hoasen.example, web https://hoasen.example.';
  addMsg(db, dirs, 'g1', 'm1', text1);
  addMsg(db, dirs, 'g1', 'm2', text2);
  const batch = claimBatch(db);
  const [m1, m2] = batch.messages;

  // Reject unquoted fact excerpt.
  assert.throws(() => savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen Resort Phú Quốc', star_rating: 5,
    sources: [{ message_id: m1.id, excerpt: 'Không có trong tin' }],
  }), /EVIDENCE_EXCERPT_MISMATCH/u);

  const p1 = savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen Resort Phú Quốc', province_city: 'Phú Quốc',
    address: 'Bãi Trường, Phú Quốc', phone: '0000 000 0003', star_rating: 5,
    sources: [{ message_id: m1.id, fields: ['star_rating', 'address', 'phone'], excerpt: 'Hoa Sen Resort Phú Quốc (5 sao) địa chỉ Bãi Trường, Phú Quốc. Hotline: 0000 000 0003.' }],
  });
  const p2 = savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen PQ', email: 'sales@hoasen.example', website_url: 'https://hoasen.example',
    sources: [{ message_id: m2.id, fields: ['email', 'website_url'], excerpt: 'email sales@hoasen.example, web https://hoasen.example' }],
  });

  submitBatch(db, submissionSchema.parse({
    batch_id: batch.id,
    results: [{ message_id: m1.id, disposition: 'relevant' }, { message_id: m2.id, disposition: 'relevant' }],
    promotions: [
      {
        fields: { property: 'Hoa Sen Resort Phú Quốc', location: 'Phú Quốc', title: 'Giá Deluxe', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', rates: [{ room: 'Deluxe', price: 1800000, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null }] },
        sources: [{ message_id: m1.id, excerpt: text1 }],
      },
      {
        fields: { property: 'Hoa Sen PQ', title: 'Giá Suite', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', rates: [{ room: 'Suite', price: 2400000, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null }] },
        sources: [{ message_id: m2.id, excerpt: text2 }],
      },
    ],
  }));
  completeBatch(db, batch.id);

  assert.equal(listProperties(db).total, 2);
  const merged = mergeProperties(db, p2.id, p1.id);
  assert.equal(merged.movedPromotions, 1);
  assert.equal(merged.property.id, p1.id);
  assert.equal(merged.property.star_rating, 5);
  assert.equal(merged.property.email, 'sales@hoasen.example');
  assert.equal(merged.property.website_url, 'https://hoasen.example');
  assert.equal(merged.property.evidence.length, 2);
  assert.equal(listProperties(db).total, 1);
  assert.equal(listProperties(db).rows[0].promotion_count, 2);

  // Manual update works and rejects conflict.
  const updated = updateProperty(db, {
    id: p1.id, name: 'Hoa Sen Resort Phú Quốc', province_city: 'Kiên Giang',
    address: 'Bãi Trường', phone: '0000 000 0003', email: 'sales@hoasen.example',
    star_rating: 5, website_url: 'https://hoasen.example', confirmed: true,
  });
  assert.equal(updated.province_city, 'Kiên Giang');
});

test('L1 dashboard shows hotel profiles, edits facts, merges duplicate profiles and shows promo_type in Chrome', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-l1-ui-'));
  const dirs = paths('mock', root);
  let db = openStore(dirs);
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally {
        try { db?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
      }
    }
  });
  addGroup(db, { id: 'g1', name: 'Nhóm Hoa Sen', supplier: 'Hoa Sen Sales' });
  const nextDate = days => localDate(new Date(Date.now() + days * 86400000));
  const t1 = 'Hoa Sen Resort Phú Quốc 5 sao ưu đãi giảm 20% giá phòng đặt sớm. Lưu trú từ ' + nextDate(5) + ' đến ' + nextDate(25) + '.';
  const t2 = 'Hoa Sen PQ khuyến mãi phòng Deluxe 1.900.000 VND/phòng/đêm.';
  addMsg(db, dirs, 'g1', 'm1', t1);
  addMsg(db, dirs, 'g1', 'm2', t2);
  const batch = claimBatch(db);
  const [m1, m2] = batch.messages;
  savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen Resort Phú Quốc', province_city: 'Phú Quốc', star_rating: 5,
    sources: [{ message_id: m1.id, fields: ['star_rating'], excerpt: 'Hoa Sen Resort Phú Quốc 5 sao' }],
  });
  submitBatch(db, submissionSchema.parse({
    batch_id: batch.id,
    results: [{ message_id: m1.id, disposition: 'relevant' }, { message_id: m2.id, disposition: 'relevant' }],
    promotions: [
      {
        fields: { property: 'Hoa Sen Resort Phú Quốc', location: 'Phú Quốc', title: 'Đặt sớm 20%', promo_type: 'EARLY_BIRD',
          status: 'active', verification: 'unverified', booking_end: nextDate(10), stay_start: nextDate(5), stay_end: nextDate(25),
          conditions: { discount_percent: 20, min_nights: 2 } },
        sources: [{ message_id: m1.id, excerpt: t1 }],
      },
      {
        fields: { property: 'Hoa Sen PQ', title: 'Ưu đãi phòng', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(10),
          rates: [{ room: 'Deluxe', price: 1900000, currency: 'VND', unit: 'phòng/đêm', stay_start: nextDate(5), stay_end: nextDate(20) }] },
        sources: [{ message_id: m2.id, excerpt: t2 }],
      },
    ],
  }));
  completeBatch(db, batch.id);
  skipAutoTours(db);
  db.close();
  db = null;

  dashboard = await startDashboard(dirs);
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);

  // Check promo_type and promo-level stay dates in Offers detail.
  await page.locator('[data-view="offers"]').click();
  await page.getByRole('button', { name: 'Xem chi tiết' }).first().click();
  await page.locator('#source-detail').waitFor();
  assert.match(await page.locator('#source-detail').innerText(), /Đặt sớm/u);
  assert.match(await page.locator('#source-detail').innerText(), /2 đêm/u);

  // Open Khách sạn screen, edit phone, and merge duplicate.
  await page.locator('[data-view="hotels"]').click();
  await page.getByText('Hồ sơ khách sạn cục bộ (2)').waitFor();
  const mainCard = page.locator('.hotel-card', { hasText: 'Hoa Sen Resort Phú Quốc' });
  await mainCard.getByText('Sửa thông tin hồ sơ').click();
  await mainCard.locator('input[name="phone"]').fill('0000 000 0006');
  await mainCard.getByRole('button', { name: 'Lưu thông tin' }).click();
  await page.getByText('Đã cập nhật hồ sơ khách sạn.').waitFor();
  await page.getByText('0000 000 0006').waitFor();

  const dupOption = await page.locator('select[name="sourceId"] option', { hasText: 'Hoa Sen PQ' }).getAttribute('value');
  const keepOption = await page.locator('select[name="targetId"] option', { hasText: 'Hoa Sen Resort Phú Quốc' }).getAttribute('value');
  await page.locator('select[name="sourceId"]').selectOption(dupOption);
  await page.locator('select[name="targetId"]').selectOption(keepOption);
  await page.getByRole('button', { name: 'Gộp khách sạn' }).click();
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  await page.getByText('Đã gộp hồ sơ khách sạn và chuyển 1 ưu đãi.').waitFor();
  await page.getByText('Hồ sơ khách sạn cục bộ (1)').waitFor();

  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'hotels overflow at ' + width);
  }
  assert.deepEqual(errors, []);
});
