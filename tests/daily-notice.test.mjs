import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { buildDailyNotice } from '../src/daily-notice.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { hasColumn, importSupplierMail } from '../src/supplier-mail.mjs';
import { localDate, paths } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

const dayOffset = days => localDate(new Date(Date.now() + days * 86400000));
const shown = date => date.split('-').reverse().join('/');
const mailBase = { mailbox:'reservation@example.com', files:[] };
const mailPromotion = (key, property, extra = {}) => ({ key, kind:'promotion', property, evidence:'Đoạn trích mẫu',
  title:'Giá ưu đãi TA · Deluxe', bookingFrom:null, bookingThrough:dayOffset(10), stayFrom:null, stayThrough:null,
  discount:null, price:1750000, currency:'VND', unit:'phòng/đêm', conditions:null, ...extra });

// Two messages the analysis kept word for word: an offer, and one whose text reads as an agent-only price.
function zaloPosts(db, dirs) {
  addGroup(db, { id:'grp-1', name:'An Travel', supplier:'An Travel' });
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get('grp-1');
  const bodies = ['Khách sạn Mẫu Bờ Sông ưu đãi Deluxe 930000 VND/phòng/đêm.\nĐặt sớm kẻo hết.', 'Resort Giá Đại Lý: giá net Suite 700000 VND/phòng/đêm.'];
  ingest(db, dirs, group, { checkpoint:{ tail:'t2' }, events:bodies.map((text, index) => ({ source:'mock', accountId:'synthetic', groupId:'grp-1',
    sourceId:'t' + (index + 1), kind:'text', sentAt:new Date().toISOString(), text })) });
  const batch = claimBatch(db);
  const post = (message, name) => ({ message_ids:[message.id], label:'offer_post', confidence:0.95, reason:'Ưu đãi phòng',
    hotel_hints:[{ name, confidence:0.9 }], booking_to:dayOffset(10), stay_to:dayOffset(14) });
  submitBatch(db, submissionSchema.parse({ batch_id:batch.id, promotions:[],
    results:batch.messages.map(message => ({ message_id:message.id, disposition:'relevant' })),
    offer_posts:batch.messages.map(message => post(message, message.body.startsWith('Resort') ? 'Resort Giá Đại Lý' : 'Khách sạn Mẫu Bờ Sông')) }));
  completeBatch(db, batch.id);
}

test('daily notice reminds to scan, reports no news, lists only offers first stored today and survives the record migration', t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-daily-notice-'));
  const dirs = paths('mock', join(root, 'data'));
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive:true, force:true, maxRetries:4 }); });
  const today = localDate();
  const tomorrow = dayOffset(1);
  assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 5, 'migration 5 (record created_at) applied');
  assert.equal(hasColumn(db, 'supplier_mail_records', 'created_at'), true);
  setSetting(db, 'mail_expected_account', 'reservation@example.com');

  let notice = buildDailyNotice(db);
  assert.equal(notice.state, 'not_scanned');
  assert.equal(notice.text, null);
  assert.match(notice.reminder, /Hôm nay chưa quét Zalo và Gmail/);
  setSetting(db, 'manual_scan_job', { kind:'catalog', status:'done', updatedAt:new Date().toISOString() });
  assert.equal(buildDailyNotice(db).state, 'not_scanned');
  setSetting(db, 'manual_scan_job', { kind:'next', status:'done', updatedAt:new Date(Date.now() - 2 * 86400000).toISOString() });
  assert.equal(buildDailyNotice(db).state, 'not_scanned');

  setSetting(db, 'manual_scan_job', { kind:'next', status:'done', updatedAt:new Date().toISOString() });
  notice = buildDailyNotice(db);
  assert.equal(notice.state, 'no_new');
  assert.deepEqual(notice.pending, ['Gmail']);
  // Only the message is copied; scan times and pending sources are read-only context.
  assert.equal(notice.text, '🔔 DIMO TRAVEL · NGÀY ' + shown(today) + '\n📭 Hôm nay không có ưu đãi mới.');
  assert.match(notice.info.scanned, /^Đã quét hôm nay: Zalo \d{2}:\d{2}$/);
  assert.equal(notice.info.pending, 'Chưa quét Gmail hôm nay.');

  zaloPosts(db, dirs);
  const lateReceivedAt = new Date(Date.now() - 3 * 86400000).toISOString();
  importSupplierMail(db, dirs, { ...mailBase, messageId:'late-mail', sender:'sales@example.com', subject:'Giá ưu đãi',
    receivedAt:lateReceivedAt, records:[
      mailPromotion('suite-1', 'Khách sạn Email Mẫu'),
      mailPromotion('suite-2', 'Khách sạn Email Mẫu', { title:'Giá ưu đãi TA · Suite', price:3000000 }),
      mailPromotion('old', 'Khách sạn Đã Hết Hạn', { bookingFrom:dayOffset(-20), bookingThrough:dayOffset(-1) }),
      mailPromotion('ref', 'Khách sạn Tham Khảo', { price:990000, unit:null, priceBasis:'starting_price', bookingThrough:null }),
    ] });
  setSetting(db, 'mail_scan_job', { status:'done', finishedAt:new Date().toISOString(), result:{} });
  notice = buildDailyNotice(db);
  assert.equal(notice.state, 'new');
  assert.deepEqual(notice.counts, { zalo:1, email:1 });
  assert.deepEqual(notice.pending, []);
  // Icons and capitals carry the emphasis because Zalo keeps only plain text when pasting.
  assert.match(notice.text, new RegExp('^🔔 DIMO TRAVEL · ƯU ĐÃI MỚI ' + shown(today) + '\\n\\n🏨 1\\. '));
  // The opening line is the partner's own; no price is read out of it.
  assert.match(notice.text, /🏨 1\. Khách sạn Mẫu Bờ Sông — Khách sạn Mẫu Bờ Sông ưu đãi Deluxe 930000 VND\/phòng\/đêm\.\n📅 Đặt đến \d{2}\/\d{2}\/\d{4} · Ở đến /);
  assert.match(notice.text, /\n\n🏨 2\. Khách sạn Email Mẫu — Giá ưu đãi TA\n💰 1\.750\.000\s₫ – 3\.000\.000\s₫ \/ phòng\/đêm\n📅 Đặt đến /);
  assert.doesNotMatch(notice.text, /Đã Hết Hạn|Tham Khảo|Giá Đại Lý|Chưa quét|Đã quét|Nguồn|Tổng cộng/);
  assert.match(notice.info.scanned, /^Đã quét hôm nay: Zalo \d{2}:\d{2} · Gmail \d{2}:\d{2}$/);
  assert.equal(notice.info.pending, null);
  assert.equal(notice.info.total, 'Tổng cộng 2 ưu đãi mới (Zalo 1 · Email 1).');
  assert.deepEqual(notice.offers.map(item => item.sourceLine), ['Nguồn: Zalo · An Travel', 'Nguồn: Email · sales@example.com']);

  const stamp = () => db.prepare("SELECT created_at FROM supplier_mail_records WHERE record_key='suite-1'").get().created_at;
  const firstStored = stamp();
  db.prepare("UPDATE supplier_mail_records SET created_at=? WHERE record_key='suite-1'").run('2026-01-01T00:00:00.000Z');
  importSupplierMail(db, dirs, { ...mailBase, messageId:'late-mail', sender:'sales@example.com', subject:'Giá ưu đãi',
    receivedAt:lateReceivedAt, records:[mailPromotion('suite-1', 'Khách sạn Email Mẫu')] });
  assert.equal(stamp(), '2026-01-01T00:00:00.000Z');
  db.prepare("UPDATE supplier_mail_records SET created_at=? WHERE record_key='suite-1'").run(firstStored);

  // The next day: offers from yesterday never carry over. Before scanning remind; after scanning say nothing new.
  assert.equal(buildDailyNotice(db, { date:tomorrow }).state, 'not_scanned');
  const tomorrowNoon = new Date(tomorrow + 'T12:00:00+07:00').toISOString();
  setSetting(db, 'manual_scan_job', { kind:'next', status:'done', updatedAt:tomorrowNoon });
  setSetting(db, 'mail_scan_job', { status:'done', finishedAt:tomorrowNoon, result:{} });
  notice = buildDailyNotice(db, { date:tomorrow });
  assert.equal(notice.state, 'no_new');
  assert.match(notice.text, new RegExp('NGÀY ' + shown(tomorrow) + '\\n📭 Hôm nay không có ưu đãi mới\\.'));

  // A store the dashboard has not migrated yet falls back to the email received time.
  db.exec('ALTER TABLE supplier_mail_records DROP COLUMN created_at');
  importSupplierMail(db, dirs, { ...mailBase, messageId:'old-mail', sender:'old@example.com', subject:'Thư cũ',
    receivedAt:new Date(Date.now() - 3 * 86400000).toISOString(), records:[mailPromotion('o', 'Khách sạn Thư Cũ')] });
  importSupplierMail(db, dirs, { ...mailBase, messageId:'new-mail', sender:'new@example.com', subject:'Thư mới',
    receivedAt:new Date().toISOString(), records:[mailPromotion('n', 'Khách sạn Thư Mới')] });
  notice = buildDailyNotice(db);
  assert.match(notice.text, /Khách sạn Thư Mới/);
  assert.doesNotMatch(notice.text, /Khách sạn Thư Cũ|Khách sạn Email Mẫu/);
});

test('Thao tác opens first and copies the daily notice', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-daily-notice-ui-'));
  const dirs = paths('mock', join(root, 'data'));
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive:true, force:true, maxRetries:4 }); }
    }
  });
  const db = openStore(dirs);
  try { setSetting(db, 'mail_expected_account', 'reservation@example.com'); skipAutoTours(db); } finally { db.close(); }
  dashboard = await startDashboard(dirs, { workBrowser:{ openGmailLogin:async () => ({ ok:true }), checkMail:async () => 'ready',
    status:() => ({ interactiveOpen:false, activeBackground:0, queuedBackground:0 }), close:async () => {} } });
  browser = await chromium.launch({ channel:'chrome' });
  const context = await browser.newContext({ viewport:{ width:1366, height:900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin:new URL(dashboard.url).origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);
  await page.getByRole('heading', { name:'Thao tác', exact:true }).waitFor();
  assert.deepEqual((await page.locator('#navigation button').allTextContents()).map(text => text.replace(/^\S+\s/u, '').trim()).slice(0, 2),
    ['Thao tác', 'Ưu đãi phòng']);
  const panel = page.locator('.panel').filter({ has:page.getByRole('heading', { name:'Thông báo ưu đãi hôm nay · ' + shown(localDate()) }) });
  await panel.getByText('Hôm nay chưa quét Zalo và Gmail. Hãy quét trước rồi quay lại sao chép thông báo.').waitFor();
  assert.equal(await page.locator('#copy-notice').isDisabled(), true);
  assert.equal(await page.locator('#daily-notice-message').count(), 0);
  const firstPanel = await page.locator('#content .panel-head h2').first().innerText();
  assert.match(firstPanel, /^Thông báo ưu đãi hôm nay/);

  const store = openStore(dirs);
  try {
    setSetting(store, 'manual_scan_job', { id:'job-ui', kind:'next', status:'done', updatedAt:new Date().toISOString(),
      groups:1, done:1, saved:0, partial:0, errors:[], analysis:'no_pending' });
    importSupplierMail(store, dirs, { ...mailBase, messageId:'ui-mail', sender:'sales@example.com', subject:'Ưu đãi',
      receivedAt:new Date().toISOString(), records:[mailPromotion('ui-1', 'Khách sạn Giao Diện'),
        mailPromotion('ui-2', 'Resort Giao Diện', { title:'Đặt sớm', discount:15, price:null, currency:null, unit:null })] });
  } finally { store.close(); }
  await page.locator('#refresh').click();
  const box = page.locator('#daily-notice-message');
  await box.waitFor();
  const url = new URL(dashboard.url);
  const notice = (await (await fetch(url.origin + '/api/data?view=scan', {
    headers:{ 'x-dimo-session':new URLSearchParams(url.hash.slice(1)).get('session') } })).json()).notice;
  assert.match(await box.innerText(), /Khách sạn Giao Diện[\s\S]*Nguồn: Email · sales@example\.com/);
  assert.equal(await box.locator('b.nm-title').innerText(), notice.heading);
  assert.equal(await box.locator('.nm-price').count(), 2);
  assert.deepEqual(await box.locator('.nm-info').evaluateAll(nodes => nodes.map(node => node.getAttribute('contenteditable'))), ['false', 'false']);
  await panel.getByText('Tổng cộng 2 ưu đãi mới (Zalo 0 · Email 2).').waitFor();
  await panel.getByText('Chưa quét Gmail hôm nay. Thông báo chỉ gồm nguồn đã quét.').waitFor();
  await page.getByRole('button', { name:'Sao chép thông báo' }).click();
  await page.getByText(/^Đã sao chép thông báo ưu đãi hôm nay/).waitFor();
  // The OS clipboard may use CRLF line endings (Windows); compare the text itself.
  const clipboard = async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/gu, '\n');
  const clipboardHtml = () => page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return item.types.includes('text/html') ? (await item.getType('text/html')).text() : '';
  });
  assert.equal(await clipboard(), notice.text);
  const html = await clipboardHtml();
  // Zalo rich-text markup: one rtf-block per line, rtf-text spans with Zalo's inline styles.
  const span = (style, text) => '<span data-text="true" data-z-element-type="rtf-text" style="white-space: pre-wrap;' +
    style + '">' + text;
  assert.match(html, /^<div class="editor-input" data-component="rtf-container"><div data-component="rtf-block" style="white-space: pre-wrap;">/);
  assert.ok(html.includes(span(' font-size: 18px; font-weight: 500; color: rgb(219, 52, 46);', '🔔 DIMO TRAVEL · ƯU ĐÃI MỚI')));
  assert.ok(html.includes(span('', '🏨 </span>') + span(' font-weight: 500;', '2. Resort Giao Diện</span>') +
    span(' font-style: italic;', ' — Đặt sớm</span>')));
  assert.ok(html.includes(span('', '💰 </span>') + span(' font-weight: 500; color: rgb(21, 168, 95);', 'Giảm 15%</span>')));
  assert.ok(html.includes(span(' font-style: italic;', 'Đặt đến ')));
  assert.equal(html.match(/data-component="rtf-block"/gu).length, notice.text.split('\n').length);
  assert.equal(html.match(/<div data-component="rtf-block" style="white-space: pre-wrap;"><br><\/div>/gu).length,
    notice.text.split('\n').filter(line => !line).length);
  assert.doesNotMatch(html, /Nguồn|Tổng cộng|Đã quét|contenteditable|nm-|<b>|<i>/);
  await box.locator('.nm-line').nth(2).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (đã kiểm tra)');
  assert.match(await box.innerText(), /\(đã kiểm tra\)/);
  await page.getByRole('button', { name:'Sao chép thông báo' }).click();
  for (let attempt = 0; attempt < 30 && !(await clipboard()).includes('(đã kiểm tra)'); attempt++) await page.waitForTimeout(100);
  assert.match(await clipboard(), /Khách sạn Giao Diện — Giá ưu đãi TA \(đã kiểm tra\)/);
  assert.doesNotMatch(await clipboard(), /Nguồn/);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height:820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'operations at ' + width);
  }
  assert.deepEqual(errors, []);
});
