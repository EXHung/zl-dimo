import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { openStore,setSetting } from '../src/database.mjs';
import { checkPreflightStep } from '../src/preflight.mjs';
import { createBackup, restoreBackup } from '../src/maintenance.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { DatabaseSync } from 'node:sqlite';
import { classifyEmailMessage, createGmailScanManager, extractTravelokaStartingPrices, parseGmailTimestamp,
  resolveMailScanWindow } from '../src/gmail-scan.mjs';
import { createWorkBrowser } from '../src/work-browser.mjs';
import { importSupplierMail, listMailMessages, mailOffersByValidity, mailSourceUrl, mailStats, mailValidity,
  readSupplierMailFile } from '../src/supplier-mail.mjs';
import { buildReport, renderReport } from '../src/reporting.mjs';
import { saveRateSource } from '../src/rate-sources.mjs';
import { localDate, paths, sha256 } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

test('Gmail preflight requires the configured mailbox and distinguishes wrong account from login',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dimo-mail-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  const dirs=paths('live',root);
  const db=openStore(dirs);
  try {
    assert.equal((await checkPreflightStep(db,dirs,'gmail')).code,'MAIL_ACCOUNT_REQUIRED');
    setSetting(db,'mail_expected_account','reservation@example.com');
    const verify=async state=>checkPreflightStep(db,dirs,'gmail',{workBrowser:{checkMail:async expected=>{
      assert.equal(expected,'reservation@example.com');
      return state;
    }}});
    assert.equal((await verify('login')).code,'MAIL_LOGIN_REQUIRED');
    assert.equal((await verify('mismatch')).code,'MAIL_ACCOUNT_MISMATCH');
    assert.equal((await verify('ready')).ok,true);
    const busy=await checkPreflightStep(db,dirs,'gmail',{workBrowser:{checkMail:async()=>{throw new Error('WORK_BROWSER_BUSY');}}});
    assert.equal(busy.ok,false);
    assert.equal(busy.code,'WORK_BROWSER_BUSY');
    assert.equal(busy.canLogin,false);
  } finally {db.close();}
});

test('Gmail timestamp parser, Traveloka extractor, and classifier handle synthetic mail', () => {
  const ref = new Date('2026-11-27T10:15:00.000Z');
  assert.equal(parseGmailTimestamp('14:25 27 thg 11, 2026', ref)?.iso, '2026-11-27T14:25:00+07:00');
  assert.equal(parseGmailTimestamp('17:46 Thứ 6, 20 thg 11, 2026', ref)?.iso, '2026-11-20T17:46:00+07:00');
  assert.equal(parseGmailTimestamp('Fri, Nov 27, 2026 at 2:25 PM', ref)?.iso, '2026-11-27T14:25:00+07:00');

  const tvkBody = `Giá thử cho tuyến máy bay
Huế → Hà Nội
Chỉ từ
654.321 VND
Giá mẫu cho kỳ nghỉ
Khách sạn Mẫu A
Chỉ từ
1.550.000 VND
Xem chi tiết
Resort Mẫu B
Chỉ từ
2.120.000 VND
Vé vui chơi mẫu
Công viên Mẫu Tickets
Chỉ từ
300.000 VND`;
  const extracted = extractTravelokaStartingPrices(tvkBody, {
    senderEmail: 'newsletter@traveloka.example',
    subject: 'Bản tin thử nghiệm về giá cuối tháng',
    receivedAt: '2026-11-25T11:03:00+07:00',
  });
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].property, 'Khách sạn Mẫu A');
  assert.equal(extracted[0].price, 1550000);
  assert.equal(extracted[0].priceBasis, 'starting_price');
  assert.equal(extracted[0].unit, null);

  assert.equal(classifyEmailMessage({ senderEmail: 'no-reply@hosting.example', subject: 'Invoice', bodyText: 'VPS' }).relevant, false);
  assert.equal(classifyEmailMessage({ senderEmail: 'no-reply@accounts.example', subject: 'Cảnh báo bảo mật', bodyText: 'Đăng nhập' }).relevant, false);
  assert.equal(classifyEmailMessage({ senderEmail: 'newsletter@traveloka.example', subject: 'Black Friday', bodyText: 'Giảm giá vé máy bay' }).relevant, false);
  assert.equal(classifyEmailMessage({ senderEmail: 'newsletter@traveloka.example', subject: 'Black Friday', bodyText: tvkBody, receivedAt: '2026-11-25T11:03:00+07:00' }).relevant, true);
  assert.equal(classifyEmailMessage({ senderEmail: 'sales@hotel.example', subject: 'Contract Rate 2027', bodyText: 'Giá TA', attachments: [{ name: 'Rate 2027.docx' }] }).relevant, true);
  assert.equal(classifyEmailMessage({ senderEmail: 'res@hotel.example', subject: 'Pool resume operations', bodyText: 'The Sample Pool reopens after maintenance' }).relevant, false);

  // Window resolution: today, next (watermark + next second), custom (hours/days, max 30 days)
  const wRoot = mkdtempSync(join(tmpdir(), 'dimo-mail-window-'));
  try {
    const wDb = openStore(paths('mock', wRoot));
    try {
      const refNow = new Date('2026-11-27T10:35:40.000Z'); // 17:35:40+07:00
      const todayScope = resolveMailScanWindow(wDb, { mode: 'today' }, refNow);
      assert.equal(todayScope.mode, 'today');
      assert.equal(todayScope.windowStartMs, Date.parse('2026-11-27T00:00:00+07:00'));
      assert.equal(todayScope.windowEndMs, refNow.getTime());

      assert.throws(() => resolveMailScanWindow(wDb, { mode: 'next' }, refNow), /MAIL_SCAN_NO_PREVIOUS_MARK/);
      setSetting(wDb, 'mail_last_scan_mark', { at: '2026-11-27T17:33:23+07:00', seenMessageIds: ['#msg-f:1'] });
      const nextScope = resolveMailScanWindow(wDb, { mode: 'next' }, refNow);
      assert.equal(nextScope.mode, 'next');
      assert.equal(nextScope.windowStartMs, Date.parse('2026-11-27T17:33:24+07:00'));
      assert.equal(nextScope.windowEndMs, Date.parse('2026-11-27T17:35:40+07:00'));
      assert.equal(nextScope.skipMessageIds.has('#msg-f:1'), true);

      const customHours = resolveMailScanWindow(wDb, { mode: 'custom', unit: 'hours', value: 12 }, refNow);
      assert.equal(customHours.hours, 12);
      assert.equal(customHours.highTokenWarning, false);

      const custom30 = resolveMailScanWindow(wDb, { mode: 'custom', unit: 'days', value: 30 }, refNow);
      assert.equal(custom30.hours, 720);
      assert.equal(custom30.highTokenWarning, true);

      assert.throws(() => resolveMailScanWindow(wDb, { mode: 'custom', unit: 'days', value: 31 }, refNow), /MAIL_SCAN_RANGE_LIMIT/);
      assert.throws(() => resolveMailScanWindow(wDb, { mode: 'custom', unit: 'hours', value: 721 }, refNow), /MAIL_SCAN_RANGE_LIMIT/);
    } finally { wDb.close(); }
  } finally { rmSync(wRoot, { recursive: true, force: true, maxRetries: 4 }); }
});

test('background Gmail scan supports today, next, custom (max 30 days with token warning), queues consecutive clicks, and avoids duplicates', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-scan-ui-'));
  const dirs = paths('mock', join(root, 'data'));
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  const db = openStore(dirs);
  setSetting(db, 'mail_expected_account', 'reservation@example.com');
  skipAutoTours(db);
  db.close();

  let runCount = 0;
  let openLoginCalls = 0;
  const recordedSpecs = [];
  const fixedReceivedAt = new Date().toISOString();
  let releaseFirst;
  const firstHold = new Promise(resolve => { releaseFirst = resolve; });
  const fakeWorkBrowser = {
    openGmailLogin: async () => { openLoginCalls++; return { ok: true }; },
    checkMail: async () => 'ready',
    status: () => ({ interactiveOpen: false, activeBackground: 0, queuedBackground: 0 }),
    close: async () => {},
  };
  dashboard = await startDashboard(dirs, {
    workBrowser: fakeWorkBrowser,
    gmailScanRunner: async (store, storeDirs, _wb, opts) => {
      const current = ++runCount;
      recordedSpecs.push({ mode: opts.mode, unit: opts.unit, value: opts.value });
      if (current === 1) await firstHold;
      importSupplierMail(store, storeDirs, {
        mailbox: 'reservation@example.com',
        messageId: 'bg-mail-1',
        sender: 'newsletter@traveloka.example',
        subject: 'Bản tin ưu đãi',
        receivedAt: fixedReceivedAt,
        files: [],
        records: [{
          key: 'tvk-sample-hotel',
          kind: 'promotion',
          property: 'Khách sạn Mẫu Nền',
          evidence: 'Chỉ từ 1.250.000 VND',
          title: 'Traveloka · Bản tin',
          bookingFrom: null, bookingThrough: null, stayFrom: null, stayThrough: null,
          discount: null, price: 1250000, currency: 'VND', unit: null,
          conditions: 'Giá quảng cáo.', priceBasis: 'starting_price',
        }],
      });
      setSetting(store, 'mail_last_scan_mark', { at: '2026-11-27T17:00:00+07:00', seenMessageIds: [] });
      return {
        mailbox: 'reservation@example.com', mode: opts.mode ?? 'today',
        label: opts.mode === 'custom' ? `Quét tùy chỉnh (${opts.value} ngày)` : opts.mode === 'next' ? 'Quét tiếp' : 'Quét trong ngày',
        hours: opts.unit === 'days' ? opts.value * 24 : 24,
        windowStart: '2026-11-27T00:00:00+07:00', windowEnd: '2026-11-27T17:00:00+07:00',
        threadsListed: 2, threadsInWindow: 2, incomingThreadsInWindow: 2,
        messagesInWindow: 2, incomingMessagesInWindow: 2, sentMessagesInWindow: 0,
        messagesRead: 2, relevantMessages: 1, spamTrashCount: 0,
        newMessages: current === 1 ? 1 : 0, existingMessages: current === 1 ? 0 : 1,
        newRecords: current === 1 ? 1 : 0, newFiles: 0, updatedRateSources: 0,
        sheets: [], failedReads: [], failedDownloads: [], items: [],
      };
    },
  });

  const url = new URL(dashboard.url);
  const headers = {
    'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'),
    origin: url.origin,
    'content-type': 'application/json',
  };
  const badWork = await fetch(url.origin + '/api/work-browser', {
    method: 'POST', headers, body: JSON.stringify({ page: 'dashboard' }),
  });
  assert.equal(badWork.status, 400);
  const overLimit = await fetch(url.origin + '/api/mail-scan', {
    method: 'POST', headers, body: JSON.stringify({ confirmed: true, mode: 'custom', unit: 'days', value: 31 }),
  });
  assert.equal(overLimit.status, 400);

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(dashboard.url);
  await page.getByRole('button', { name: 'Thao tác', exact: true }).click();
  await page.getByRole('heading', { name: 'Quét Gmail nhà cung cấp', exact: true }).waitFor();

  // Clicking Quét tiếp before any previous scan shows clear Vietnamese notice
  await page.locator('#mail-scan-next').click();
  await page.getByText(/Chưa có mốc lần quét Gmail trước/).waitFor();

  // Click Quét trong ngày twice consecutively -> queues 2nd run, never opens interactive Chrome login
  await page.locator('#mail-scan-today').click();
  await page.getByText(/Quét trong ngày · Đang chạy/).waitFor();
  await page.locator('#mail-scan-today').click();
  await page.getByText(/Đã xếp hàng thêm 1 lượt tiếp theo/).waitFor();
  assert.equal(openLoginCalls, 0);

  releaseFirst();
  await page.getByText(/Quét trong ngày · Đã xong/).waitFor({ timeout: 10000 });
  for (let i = 0; i < 40 && runCount < 2; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(runCount, 2);

  // Now Quét tiếp works because watermark is saved
  await page.locator('#mail-scan-next').click();
  await page.getByText(/Quét tiếp · Đã xong/).waitFor({ timeout: 10000 });
  assert.equal(recordedSpecs[2].mode, 'next');

  // Open Quét tùy chỉnh -> select 30 days -> verify strong token warning + required checkbox
  await page.locator('#mail-scan-custom').click();
  const customDlg = page.getByRole('dialog', { name: 'Quét Gmail tùy chỉnh' });
  await customDlg.waitFor();
  await customDlg.getByRole('button', { name: '30 ngày (tối đa)' }).click();
  assert.match(await customDlg.locator('#mail-custom-warning').innerText(), /tiêu tốn một lượng token rất lớn/);
  assert.equal(await page.locator('#mail-custom-submit').isDisabled(), true);
  await page.locator('#mail-custom-ack').check();
  assert.equal(await page.locator('#mail-custom-submit').isDisabled(), false);
  await page.locator('#mail-custom-submit').click();
  await page.getByText(/Quét tùy chỉnh \(30 ngày\) · Đã xong/).waitFor({ timeout: 10000 });
  assert.deepEqual(recordedSpecs[3], { mode: 'custom', unit: 'days', value: 30 });
  assert.equal(openLoginCalls, 0);

  // Verify zero duplicate rows after 4 consecutive scans
  const checkDb = openStore(dirs);
  try {
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM supplier_mail').get().c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM supplier_mail_records').get().c, 1);
  } finally { checkDb.close(); }
  assert.deepEqual(errors, []);
});

test('mail rates keep exact original, distinct promotion, source, duplicate protection and backup',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dimo-mail-test-'));
  const dirs=paths('mock',join(root,'data'));
  let db,dashboard,restored;
  t.after(async()=>{
    try { await dashboard?.close(); }
    finally { db?.close(); restored?.close(); rmSync(root,{recursive:true,force:true,maxRetries:4}); }
  });
  db=openStore(dirs);
  const bytes=Buffer.from('\uFEFFHạng phòng,Giá TA\r\nDeluxe,900000\r\n','utf8');
  const original=join(root,'Bảng giá mùa hè.csv');
  writeFileSync(original,bytes);
  const date=localDate();
  const future=localDate(new Date(Date.now()+86400000*7));
  const metadata={mailbox:'reservation@example.com',messageId:'mail-1',sender:'Hotel mẫu',subject:'Bảng giá hợp tác',
    receivedAt:new Date().toISOString(),url:'https://mail.google.com/mail/u/0/#inbox/mail-1'};
  const attachment={key:'attachment-1',name:'Bảng giá mùa hè.csv',mime:'text/csv',path:original,bytes:bytes.length,sha256:sha256(bytes)};
  const rate={key:'rate-1',kind:'rate_sheet',property:'Khách sạn Mẫu',sourceFile:attachment.key,evidence:'CSV dòng 2',
    currency:'VND',unit:'phòng/đêm',seasons:[{name:'Mùa hè',from:date,through:future}],rates:[{room:'Deluxe',prices:{'Mùa hè':900000}}],
    policies:[{category:'inclusions',detail:'Gồm VAT'}]};
  const promotion={key:'promotion-1',kind:'promotion',property:'Khách sạn Mẫu',evidence:'Ưu đãi đặt sớm giảm 10% giá phòng',
    title:'Đặt sớm',bookingFrom:date,bookingThrough:future,stayFrom:null,stayThrough:null,discount:10,price:null,
    currency:null,unit:null,conditions:'Đặt sớm'};
  const reference={...promotion,key:'starting-1',title:'Bản tin',price:950000,currency:'VND',discount:null,unit:null,
    priceBasis:'starting_price',evidence:'Giá chỉ từ 950.000 VND'};
  const manifest={...metadata,files:[attachment],records:[rate,promotion]};
  assert.equal(importSupplierMail(db,dirs,manifest).files,1);
  assert.equal(importSupplierMail(db,dirs,manifest).records,2);
  assert.equal(importSupplierMail(db,dirs,{...manifest,messageId:'mail-2',records:[]}).files,1);
  assert.equal(readdirSync(dirs.attachments).length,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM supplier_mail_files').get().count,2);
  assert.throws(()=>importSupplierMail(db,dirs,{...manifest,messageId:'wrong-checksum',files:[{...attachment,sha256:'f'.repeat(64)}]}),
    /MAIL_FILE_INTEGRITY_ERROR/);
  assert.throws(()=>importSupplierMail(db,dirs,{...manifest,messageId:'links-wrong-file',records:[{...rate,sourceFile:'absent'}]}),
    /MAIL_RECORD_FILE_MISSING/);
  const {priceBasis,...priceWithoutBasis}=reference;
  assert.throws(()=>importSupplierMail(db,dirs,{...manifest,messageId:'missing-unit',records:[priceWithoutBasis]}),
    /MAIL_INVALID_PROMOTION/);
  assert.equal(importSupplierMail(db,dirs,{...manifest,files:[],records:[reference]}).records,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM supplier_mail').get().count,2);
  const backup=await createBackup(db,dirs);
  const restoredDirs=paths('mock',join(root,'restored'));
  restoreBackup(backup,restoredDirs);
  restored=openStore(restoredDirs);
  assert.deepEqual(readSupplierMailFile(restored,restoredDirs,1).data,bytes);
  dashboard=await startDashboard(dirs);
  const url=new URL(dashboard.url);
  const headers={'x-dimo-session':new URLSearchParams(url.hash.slice(1)).get('session')};
  const read=async view=>(await fetch(url.origin+'/api/data?view='+view,{headers})).json();
  const rates=await read('rates');
  assert.equal(rates.mailRates.length,1);
  assert.equal(rates.mailRates[0].rates[0].prices['Mùa hè'],900000);
  const offers=await read('offers');
  assert.equal(offers.mailOffers.length,1);
  assert.equal(offers.mailReferencePrices.length,1);
  assert.equal(offers.mailReferencePrices[0].price,950000);
  assert.equal(offers.mailReferencePrices[0].priceBasis,priceBasis);
  assert.equal(offers.mailReferencePrices[0].unit,null);
  assert.equal((await fetch(url.origin+'/api/mail-file?id=1')).status,403);
  const download=await fetch(url.origin+'/api/mail-file?id=1',{headers});
  assert.equal(download.status,200);
  assert.match(download.headers.get('content-disposition'),/filename\*=UTF-8''/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
});

test('email offers expand by hotel with separate programs and shared terms', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-ui-'));
  const dirs = paths('mock', join(root, 'data'));
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  const today = localDate();
  const through = localDate(new Date(Date.now() + 7 * 86400000));
  const db = openStore(dirs);
  try {
    const source = join(root, 'Bảng giá gốc.csv');
    writeFileSync(source, 'Room,Rate\r\nSuite,1750000\r\n');
    const file = { key:'rate-file', name:'Bảng giá gốc.csv', mime:'text/csv', path:source };
    const metadata = { mailbox:'reservation@example.com', subject:'Ưu đãi giá phòng', receivedAt:new Date().toISOString(),
      url:'https://mail.google.com/mail/u/0/#inbox/mail-1' };
    const deal = { kind:'promotion', bookingFrom:null, bookingThrough:through, stayFrom:today, stayThrough:through };
    const rooms = property => [['Suite một phòng ngủ',1750000,'2 người lớn.'],['Suite hai phòng ngủ',3000000,'4 người lớn.']]
      .map(([room, price, note], index) => ({ ...deal, property, key:'room-'+index, title:'Giá ưu đãi TA · '+room,
        currency:'VND', unit:'phòng/đêm', discount:null, price, sourceFile:file.key, evidence:'Bảng giá dòng '+(index+2),
        conditions:note+' Gồm ăn sáng. Phụ thu 300.000 đồng dịp lễ.' }));
    importSupplierMail(db, dirs, { ...metadata, messageId:'mail-1', sender:'sales@example.com', files:[file],
      records:[...rooms('Khách sạn Mẫu'), ...rooms('Khách sạn Một Nguồn').map(item => ({ ...item, key:'other-'+item.key }))] });
    importSupplierMail(db, dirs, { ...metadata, messageId:'mail-2', sender:'partner@example.com', files:[], records:[{
      ...deal, key:'early', property:'Khách sạn Mẫu', title:'Đặt sớm', price:null, discount:10, currency:null, unit:null,
      conditions:null, evidence:'Ưu đãi đặt sớm',
    }] });
    skipAutoTours(db);
  } finally { db.close(); }
  dashboard = await startDashboard(dirs);
  browser = await chromium.launch({ channel:'chrome' });
  const page = await browser.newPage({ viewport:{width:1366,height:900} });
  await page.goto(dashboard.url);
  await page.locator('[data-view=offers]').click();
  const hotel = page.locator('.mail-hotel').filter({ has:page.locator('summary strong', { hasText:'Khách sạn Mẫu' }) });
  await hotel.locator('summary').first().waitFor();
  assert.equal(await page.locator('.mail-hotel').count(), 2);
  assert.match(await hotel.locator('summary').first().innerText(), /2 chương trình/);
  assert.match(await page.locator('.mail-hotel').filter({ hasText:'Khách sạn Một Nguồn' }).locator('.mail-hotel-price').innerText(), /1\.750\.000.*3\.000\.000/);
  assert.equal(await hotel.getByText('Suite một phòng ngủ', { exact:true }).isVisible(), false);
  const summary = hotel.locator('.mail-hotel-summary');
  const summaryBefore = await summary.boundingBox();
  await summary.press('Enter');
  await hotel.getByText('Suite một phòng ngủ', { exact:true }).waitFor();
  assert.equal(await hotel.locator('.mail-program').count(), 2);
  assert.deepEqual(await hotel.locator('.mail-program-rates').filter({ hasText:'Suite một phòng ngủ' }).locator('tbody tr strong.amount').allTextContents(),
    [1750000, 3000000].map(price => new Intl.NumberFormat('vi-VN', { style:'currency', currency:'VND' }).format(price)));
  assert.equal(await hotel.getByText('Gồm ăn sáng.', { exact:true }).count(), 1);
  assert.equal(await hotel.getByRole('button', { name:'Tải Bảng giá gốc.csv' }).count(), 1);
  const summaryAfter = await summary.boundingBox();
  assert.equal(summaryAfter.width, summaryBefore.width);
  assert.equal(summaryAfter.height, summaryBefore.height);
  assert.equal((await hotel.locator('.mail-hotel-detail').boundingBox()).width, summaryAfter.width);
  await page.setViewportSize({ width:390,height:844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await summary.press('Enter');
  assert.equal(await hotel.getByText('Suite một phòng ngủ', { exact:true }).isVisible(), false);
});

function seedMailDashboard(db, dirs, root) {
  skipAutoTours(db);
  const day = offset => localDate(new Date(Date.now() + offset * 86400000));
  setSetting(db, 'mail_expected_account', 'reservation@example.com');
  const sheet = join(root, 'Bảng giá đối tác.csv');
  writeFileSync(sheet, 'Room,Rate\r\nDeluxe,900000\r\n');
  const base = { mailbox:'reservation@example.com', files:[] };
  const promo = (key, property, extra) => ({ key, kind:'promotion', property, evidence:'Đoạn trích mẫu', title:'Ưu đãi mẫu · Deluxe',
    bookingFrom:null, bookingThrough:null, stayFrom:null, stayThrough:null, discount:10, price:null, currency:null, unit:null,
    conditions:null, ...extra });
  importSupplierMail(db, dirs, { ...base, messageId:'rates-1', sender:'sales@hotel.example', subject:'Bảng giá TA mẫu 2027',
    receivedAt:new Date(Date.now() - 2 * 86400000).toISOString(), url:'https://mail.google.com/mail/u/0/#all/rates-1',
    files:[{ key:'sheet-1', name:'Bảng giá đối tác.csv', mime:'text/csv', path:sheet }],
    records:[
      { key:'rate-1', kind:'rate_sheet', property:'Khách sạn Bảng Giá', sourceFile:'sheet-1', evidence:'Dòng 2', currency:'VND', unit:'phòng/đêm',
        seasons:[{ name:'Thấp điểm', from:day(0), through:day(60) }], rates:[{ room:'Deluxe', prices:{ 'Thấp điểm':900000 } }], policies:[] },
      { key:'policy-1', kind:'policy', property:'Khách sạn Bảng Giá', evidence:'Dòng 5', category:'children', detail:'Trẻ dưới 6 tuổi miễn phí' },
    ] });
  importSupplierMail(db, dirs, { ...base, messageId:'promo-1', sender:'partner@resort.example', subject:'Ưu đãi tháng 12',
    receivedAt:new Date().toISOString(), url:'https://mail.google.com/mail/u/0/#all/promo-1',
    records:[
      promo('active', 'Khách sạn Còn Hạn', { bookingThrough:day(10) }),
      promo('expired', 'Khách sạn Hết Hạn Đặt', { bookingFrom:day(-20), bookingThrough:day(-1), stayThrough:day(40) }),
      promo('upcoming', 'Khách sạn Sắp Mở', { bookingFrom:day(5), bookingThrough:day(20) }),
      promo('undated', 'Khách sạn Chưa Nêu Hạn', {}),
      promo('reference', 'Khách sạn Tham Khảo', { discount:null, price:1250000, currency:'VND', priceBasis:'starting_price' }),
    ] });
  importSupplierMail(db, dirs, { ...base, messageId:'other-link', sender:'news@example.com', subject:'Liênkếtngoài' + 'Gmailkhôngcókhoảngtrắng'.repeat(4),
    receivedAt:new Date(Date.now() - 86400000).toISOString(), url:'https://example.com/mail/1', records:[] });
  setSetting(db, 'mail_last_scan_mark', { at:new Date(Date.now() - 2 * 3600000).toISOString(), seenMessageIds:['boundary-id'] });
  setSetting(db, 'mail_scan_job', { id:'job-1', status:'done', mode:'today', label:'Quét trong ngày', finishedAt:new Date().toISOString(),
    result:{ windowStart:new Date(Date.now() - 6 * 3600000).toISOString(), windowEnd:new Date(Date.now() - 2 * 3600000).toISOString(),
      threadsInWindow:3, incomingMessagesInWindow:3, messagesRead:3, relevantMessages:2, newRecords:7, newFiles:1, updatedRateSources:0,
      sheets:[{ title:'Bảng giá đối tác mẫu', accessible:false, reason:'ACCESS_DENIED' }],
      failedReads:[{ threadId:'t-9', subject:'Thư lỗi mẫu', reason:'READ_FAILED' }], failedDownloads:[],
      items:[{ messageId:'m-1' }, { messageId:'m-2' }] } });
  saveRateSource(dirs, { provider:'Nhà cung cấp mẫu', aliases:[], spreadsheetId:'SampleSheet12345678901234',
    title:'Bảng giá mẫu', tabs:[{ gid:1, name:'Cơ sở A' }, { gid:2, name:'Cơ sở B' }] });
}

test('email data feeds overview, message lookup, expired list, Gmail panel and report exports', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-dashboard-'));
  const dirs = paths('mock', join(root, 'data'));
  const liveDirs = paths('live', join(root, 'live'));
  let dashboard, liveDashboard;
  t.after(async () => {
    try { await dashboard?.close(); await liveDashboard?.close(); }
    finally { rmSync(root, { recursive:true, force:true, maxRetries:4 }); }
  });
  const db = openStore(dirs);
  try {
    seedMailDashboard(db, dirs, root);
    const today = localDate();
    const buckets = mailOffersByValidity(db, '');
    assert.deepEqual(Object.fromEntries(Object.entries(buckets).map(([key, rows]) => [key, rows.map(row => row.key)])),
      { active:['active'], upcoming:['upcoming'], undated:['undated'], expired:['expired'], references:['reference'] });
    assert.equal(mailValidity({ bookingThrough:today, stayThrough:null }, today), 'active');
    const stats = mailStats(db);
    assert.deepEqual(stats.programs, { active:1, upcoming:1, undated:1, expired:1 });
    assert.deepEqual(stats.records, { promotion:5, rate_sheet:1, policy:1 });
    assert.equal(stats.referenceHotels, 1);
    assert.equal(stats.mails, 3);
    assert.equal(stats.files, 1);
    const page1 = listMailMessages(db, { limit:1 });
    assert.equal(page1.rows[0].subject, 'Ưu đãi tháng 12');
    assert.equal(page1.rows[0].references, 1);
    assert.equal(page1.next, 1);
    assert.equal(listMailMessages(db, { offset:2, limit:1 }).next, null);
    assert.deepEqual(listMailMessages(db, { term:'bang gia' }).rows.map(row => row.subject), ['Bảng giá TA mẫu 2027']);
    assert.equal(listMailMessages(db, { term:'bang gia' }).rows[0].files[0].name, 'Bảng giá đối tác.csv');
    assert.equal(mailSourceUrl(db, 2), 'https://mail.google.com/mail/u/0/#all/promo-1');
    assert.throws(() => mailSourceUrl(db, 3), /MAIL_SOURCE_NOT_AVAILABLE/);
    assert.throws(() => mailSourceUrl(db, 999), /MAIL_SOURCE_NOT_AVAILABLE/);

    const report = buildReport(db, { from:localDate(new Date(Date.now() - 3 * 86400000)), through:today });
    assert.equal(report.mail.counts.imported, 3);
    assert.equal(report.mail.counts.files, 1);
    assert.equal(report.mail.counts.promotions, 4);
    assert.equal(report.mail.counts.starting_prices, 1);
    assert.equal(report.mail.counts.rate_sheets, 1);
    assert.equal(report.mail.counts.policies, 1);
    assert.equal(report.mail.counts.expired_in_period, 1);
    assert.equal(report.mail.counts.booking_deadlines, 1);
    assert.equal(report.mail.coverage, 'possible_gaps');
    assert.deepEqual(report.mail.gaps, ['MAIL_NOT_SCANNED_TO_END', 'MAIL_READ_FAILED']);
    assert.equal(buildReport(db, { from:today, location:'Huế' }).mail, null);
    assert.equal(buildReport(db, { from:today, property:'Bảng Giá' }).mail.counts.rate_sheets, 0);
    const md = renderReport(report, 'md');
    assert.match(md, /^# Báo cáo DIMO Travel/);
    assert.match(md, /## Email nhà cung cấp/);
    assert.match(md, /Khách sạn Hết Hạn Đặt/);
    assert.match(md, /Gmail · Gmail chưa được quét tới cuối kỳ/);
    const csv = renderReport(report, 'csv').split('\r\n');
    assert.ok(csv[0].endsWith(',source,kind,detail'));
    assert.equal(csv.filter(line => line.includes('"email"')).length, report.mail.records.length);
    assert.match(csv.find(line => line.includes('Khách sạn Bảng Giá') && line.includes('"rate_sheet"')), /"900000"/);
    assert.equal(JSON.parse(renderReport(report, 'json')).mail.counts.imported, 3);
  } finally { db.close(); }

  const opened = [];
  const fakeWorkBrowser = {
    openGmailLogin: async url => { opened.push(url ?? 'https://mail.google.com/'); return { ok:true }; },
    checkMail: async () => 'ready', status: () => ({ interactiveOpen:false, activeBackground:0, queuedBackground:0 }), close: async () => {},
  };
  dashboard = await startDashboard(dirs, { workBrowser:fakeWorkBrowser });
  const url = new URL(dashboard.url);
  const headers = { 'x-dimo-session':new URLSearchParams(url.hash.slice(1)).get('session') };
  const read = async query => (await fetch(url.origin + '/api/data?' + query, { headers })).json();
  const overview = await read('view=overview');
  assert.deepEqual(overview.mail.programs, { active:1, upcoming:1, undated:1, expired:1 });
  assert.deepEqual(overview.sheets, { sources:1, tabs:2 });
  const offers = await read('view=offers');
  assert.deepEqual(offers.mailOffers.map(item => item.key), ['active']);
  assert.deepEqual(offers.mailPending.map(item => item.key).sort(), ['undated', 'upcoming']);
  assert.deepEqual((await read('view=expired')).mailExpired.map(item => item.key), ['expired']);
  assert.deepEqual((await read('view=expired&archived=1')).mailExpired, []);
  const mailOnly = await read('view=messages&source=mail&term=' + encodeURIComponent('Khách sạn Còn Hạn'));
  assert.deepEqual(mailOnly.mail.rows.map(row => row.subject), ['Ưu đãi tháng 12']);
  assert.deepEqual(mailOnly.rows, []);
  const all = await read('view=messages');
  assert.equal(all.source, 'all');
  assert.equal(all.mail.rows.length, 3);
  assert.equal((await fetch(url.origin + '/api/data?view=messages&source=other', { headers })).status, 400);
  const groupsView = await read('view=groups');
  assert.equal(groupsView.account, 'reservation@example.com');
  assert.equal(groupsView.job.result.itemCount, 2);
  assert.equal(groupsView.job.result.items, undefined);
  assert.equal(JSON.stringify(groupsView).includes('boundary-id'), false);
  assert.equal(groupsView.sources[0].tabCount, 2);
  assert.equal(groupsView.scanBusy, false);
  const json = await fetch(url.origin + '/api/data?view=report&format=json', { headers });
  assert.match(json.headers.get('content-disposition'), /dimo-report\.json/);
  assert.equal((await json.json()).mail.configured, true);
  const post = (target, body) => fetch(target.origin + '/api/work-browser', { method:'POST',
    headers:{ 'x-dimo-session':new URLSearchParams(target.hash.slice(1)).get('session'), origin:target.origin, 'content-type':'application/json' },
    body:JSON.stringify(body) });
  const mockOpen = await post(url, { page:'mail', id:2 });
  assert.equal(mockOpen.status, 400);
  assert.equal((await mockOpen.json()).error, 'LIVE_MODE_REQUIRED');

  // Live mode: the Gmail link always comes from the stored record, never from the request.
  const liveDb = openStore(liveDirs);
  try {
    importSupplierMail(liveDb, liveDirs, { mailbox:'reservation@example.com', messageId:'live-1', sender:'sales@hotel.example',
      subject:'Thư mẫu', receivedAt:new Date().toISOString(), url:'https://mail.google.com/mail/u/0/#all/live-1', files:[], records:[] });
    importSupplierMail(liveDb, liveDirs, { mailbox:'reservation@example.com', messageId:'live-2', sender:'news@example.com',
      subject:'Thư liên kết ngoài', receivedAt:new Date().toISOString(), url:'https://example.com/live-2', files:[], records:[] });
  } finally { liveDb.close(); }
  liveDashboard = await startDashboard(liveDirs, { workBrowser:fakeWorkBrowser });
  const liveUrl = new URL(liveDashboard.url);
  assert.equal((await post(liveUrl, { page:'mail', id:1 })).status, 200);
  assert.equal((await post(liveUrl, { page:'gmail' })).status, 200);
  assert.deepEqual(opened, ['https://mail.google.com/mail/u/0/#all/live-1', 'https://mail.google.com/']);
  assert.equal((await post(liveUrl, { page:'mail', id:2 })).status, 400);
  assert.equal((await post(liveUrl, { page:'mail', id:1, url:'https://evil.example/' })).status, 400);
  assert.equal(opened.length, 2);
});

test('Gmail data screens stay readable on desktop and mobile without machine codes', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-screens-'));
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
  try { seedMailDashboard(db, dirs, root); } finally { db.close(); }
  dashboard = await startDashboard(dirs, {
    workBrowser:{ openGmailLogin:async () => ({ ok:true }), checkMail:async () => 'ready',
      status:() => ({ interactiveOpen:false, activeBackground:0, queuedBackground:0 }), close:async () => {} },
    preflightCheck:async (_db, _dirs, step) => step === 'gemini'
      ? { ok:false, step, code:'GEMINI_MODEL_SCAN_FAILED', message:'Không kết nối được Gemini hoặc chưa đăng nhập.' }
      : { ok:true, step, detail:'Đã kết nối.' },
  });
  browser = await chromium.launch({ channel:'chrome' });
  const page = await browser.newPage({ viewport:{ width:1366, height:900 }, acceptDownloads:true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Staff never see codes, field names, true/false/null, internal "#123" ids or bare HTTP status numbers.
  const machineText = new RegExp([/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/u, /\b[a-z]+(?:_[a-z]+)+\b/u, /antigravity/u,
    /\b(?:true|false|null|undefined|NaN)\b/u, /(?:Tin Zalo|Tệp|DIMO|Mã) #\d/u, /\b(?:HTTP|lỗi)\s*[45]\d\d\b/u]
    .map(pattern => pattern.source).join('|'), 'iu');
  const visibleText = () => page.evaluate(() => document.body.innerText);
  const ready = () => page.locator('#content[aria-busy=false]').waitFor();
  await page.goto(dashboard.url);
  await ready();
  await page.locator('[data-view=offers]').click();
  await ready();
  const stats = await page.locator('.overview').innerText();
  assert.match(stats, /Ưu đãi còn hiệu lực/);
  assert.match(stats, /Email 1/);
  assert.match(stats, /Giá tham khảo email/);
  assert.match(stats, /1 bảng giá · 1 chính sách/);
  assert.match(stats, /2 tab đã lập chỉ mục/);
  await page.getByText('Chưa mở đặt hoặc chưa nêu hạn (2)').click();
  await page.getByText('Khách sạn Chưa Nêu Hạn').waitFor();

  await page.locator('[data-view=groups]').click();
  await ready();
  const gmail = page.locator('.panel').filter({ has:page.getByRole('heading', { name:'Gmail nhà cung cấp' }) });
  await gmail.waitFor();
  assert.match(await gmail.innerText(), /reservation@example\.com/);
  assert.match(await gmail.innerText(), /3 thư đã đọc/);
  assert.match(await gmail.innerText(), /3 email đã lưu/);
  assert.match(await gmail.innerText(), /Lỗi đọc hoặc tải \(1\)/);
  await gmail.getByText('Google Sheets đã kiểm tra (1)').click();
  assert.match(await gmail.innerText(), /Chưa có quyền xem bảng Google Sheets này/);
  await gmail.getByText('Nguồn Google Sheets đã lập chỉ mục (1)').click();
  await gmail.getByText('Nhà cung cấp mẫu').waitFor();
  await page.getByText('Nhóm Zalo theo dõi định kỳ (0)').waitFor();

  await page.locator('[data-view=messages]').click();
  await ready();
  await page.getByRole('heading', { name:'Email nhà cung cấp' }).waitFor();
  await page.getByRole('button', { name:'Email', exact:true }).click();
  await ready();
  assert.equal(await page.getByRole('heading', { name:'Tin Zalo' }).count(), 0);
  assert.equal(await page.locator('select[name=group]').count(), 0);
  const mailEntry = page.locator('.entry').filter({ hasText:'Bảng giá TA mẫu 2027' });
  assert.match(await mailEntry.innerText(), /1 bảng giá/);
  await mailEntry.getByText('Chi tiết').click();
  const download = page.waitForEvent('download');
  await mailEntry.getByRole('button', { name:'Tải Bảng giá đối tác.csv' }).click();
  assert.equal((await download).suggestedFilename(), 'Bảng giá đối tác.csv');
  await mailEntry.getByRole('button', { name:'Mở email nguồn' }).click();
  await page.getByText('Thao tác này chỉ dùng được với dữ liệu thật.').waitFor();
  await page.locator('input[name=term]').fill('khong co');
  await page.getByRole('button', { name:'Áp dụng' }).click();
  await page.getByText('Không tìm thấy email theo bộ lọc.').waitFor();
  assert.equal(await page.getByRole('button', { name:'Email', exact:true }).getAttribute('aria-pressed'), 'true');

  await page.locator('[data-view=expired]').click();
  await ready();
  const expired = page.locator('.panel').filter({ has:page.getByRole('heading', { name:'Ưu đãi email hết hạn (1)' }) });
  assert.match(await expired.locator('.mail-hotel-summary').innerText(), /Khách sạn Hết Hạn Đặt[\s\S]*Hết hạn đặt/);

  await page.locator('[data-view=report]').click();
  await ready();
  await page.getByText('Gmail: kỳ này có thể thiếu dữ liệu.').waitFor();
  await page.getByRole('columnheader', { name:'Email' }).waitFor();
  const json = page.waitForEvent('download');
  await page.getByRole('button', { name:'Tải JSON' }).click();
  assert.equal((await json).suggestedFilename(), 'dimo-report.json');

  for (const width of [1366, 1024, 390, 320]) {
    await page.setViewportSize({ width, height:820 });
    for (const view of ['offers','rates','messages','expired','operations','groups','report']) {
      await page.locator('[data-view=' + view + ']').click();
      await ready();
      if (view === 'messages') {
        await page.getByRole('button', { name:'Email', exact:true }).click();
        await ready();
      }
      for (let index = 0; index < 80; index++) {
        const fold = page.locator('#content details:not([open]) > summary').filter({ visible:true }).first();
        if (!await fold.count()) break;
        await fold.click();
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), view + ' at ' + width);
      assert.doesNotMatch(await visibleText(), machineText, view + ' at ' + width);
    }
    await page.locator('#open-preflight').click();
    await page.locator('#preflight-retry').waitFor({ state:'visible' });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'preflight at ' + width);
    assert.doesNotMatch(await visibleText(), machineText, 'preflight at ' + width);
    await page.locator('#preflight-skip').click();
    await page.locator('#preflight-screen').waitFor({ state:'hidden' });
  }
  assert.deepEqual(errors, []);
});

test('Gmail scan queue never drops a click and the Gmail check reports busy instead of waiting behind a scan', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-queue-'));
  const dirs = paths('mock', join(root, 'data'));
  const db = openStore(dirs);
  const lock = { db:null };
  t.after(() => {
    try { lock.db?.exec('ROLLBACK'); } catch {}
    try { lock.db?.close(); } catch {}
    db.close();
    rmSync(root, { recursive:true, force:true, maxRetries:4 });
  });
  const runs = [];
  let release;
  const manager = createGmailScanManager(db, dirs, { status:() => ({ interactiveOpen:false }) }, {
    runner: async (_db, _dirs, _browser, options) => {
      runs.push(options.mode);
      if (runs.length === 1) await new Promise(resolve => { release = resolve; });
      return { mode:options.mode, label:'Quét trong ngày' };
    },
  });
  manager.start({ mode:'today' });
  assert.equal(manager.start({ mode:'today' }).queuedNext, true);
  assert.equal(manager.status().busy, true);
  release();
  await manager.waitIdle();
  assert.deepEqual(runs, ['today', 'today']);
  assert.equal(manager.status().busy, false);
  manager.start({ mode:'today' });
  await manager.waitIdle();
  assert.equal(runs.length, 3);
  await manager.close();

  // Hold the cross-process work-browser lock so a background task waits before launching Chrome.
  const workBrowser = createWorkBrowser(dirs);
  lock.db = new DatabaseSync(join(dirs.root, 'work-browser.sqlite'));
  lock.db.exec('BEGIN EXCLUSIVE');
  const controller = new AbortController();
  const background = workBrowser.withHeadless(async () => 'never', { signal:controller.signal, waitMs:10000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workBrowser.status().activeBackground, 1);
  const started = Date.now();
  await assert.rejects(workBrowser.checkMail('reservation@example.com'), /WORK_BROWSER_BUSY/);
  assert.ok(Date.now() - started < 1000);
  controller.abort();
  await assert.rejects(background, /PREFLIGHT_ABORTED/);
  assert.equal(workBrowser.status().activeBackground, 0);
  await workBrowser.close();
});
