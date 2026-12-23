import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { openStore, setSetting } from '../src/database.mjs';
import { classifyEmailMessage, isPriceRequestSubject, listThreadsInSearch, runGmailScan } from '../src/gmail-scan.mjs';
import { paths } from '../src/runtime.mjs';
import { importSupplierMail } from '../src/supplier-mail.mjs';

const mailbox = 'reservation@example.com';

test('price-request threads are recognised and partner replies with prices count as quotes', () => {
  for (const subject of ['Dimo travel - Khách sạn Mẫu - Xin giá lữ hành', 'RE: Dimo travel - Du thuyền Mẫu - Xin giá đoàn',
    'Fwd: DIMO TRAVEL - Đối tác mẫu - xin giá đoàn', 'Dimo travel - Xin giá lữ hành']) assert.equal(isPriceRequestSubject(subject), true, subject);
  for (const subject of ['Giá phòng tháng 12', 'Xin giá vé máy bay', 'Dimo travel - Xác nhận đặt phòng']) {
    assert.equal(isPriceRequestSubject(subject), false, subject);
  }
  const reply = (bodyText, extra = {}) => classifyEmailMessage({ senderEmail: 'sales@partner.example', senderName: 'Đối tác mẫu',
    subject: 'RE: Dimo travel - Du thuyền Mẫu - Xin giá đoàn', bodyText, attachments: [], links: [], ...extra });
  assert.equal(reply('Gửi DIMO giá đoàn: cabin Deluxe 1.850.000/khách, gồm ăn trưa.').category, 'quote_reply');
  assert.equal(reply('Giá 2tr/khách cho đoàn trên 20 khách.').category, 'quote_reply');
  assert.equal(reply('Dạ em gửi giá trong hôm nay ạ.').category, 'price_request_reply_no_price');
  assert.equal(reply('Em gửi bảng giá', { attachments: [{ name: 'Bảng giá đoàn.pdf' }] }).category, 'rate_sheet_or_promo');
  // A rate sheet sent as a Google Drive folder link, with no attachment and no figure in the text.
  const drive = [{ href: 'https://drive.google.com/drive/u/0/folders/sample-folder' }];
  assert.equal(reply('Kính gửi Quý Công ty, chúng tôi xin gửi chính sách giá dành cho đại lý.\nBảng giá:', { links: drive }).category,
    'rate_sheet_or_promo');
  assert.equal(reply('Hình ảnh phòng nghỉ của khách sạn.', { links: drive }).category, 'price_request_reply_no_price');
  // Hotel newsletters whose offers are pictures: the English promotion wording in the subject is enough.
  const newsletter = classifyEmailMessage({ senderEmail: 'news@mailer.example', senderName: 'Khách sạn Mẫu',
    subject: 'Greetings from Sample Hotel | December Special Promotions', bodyText: 'View email in browser', attachments: [], links: [] });
  assert.equal(newsletter.relevant, true);
  assert.equal(newsletter.category, 'quote_or_policy');
  // Cruise and group-rate wording is now a travel signal outside price-request threads too.
  assert.equal(classifyEmailMessage({ senderEmail: 'sales@cruise.example', subject: 'Giá đoàn du thuyền 2027',
    bodyText: 'Giá đoàn 1.200.000 VND/khách', attachments: [], links: [] }).relevant, true);
});

// Minimal Gmail stand-in served for https://mail.google.com, driven by the URL hash like the real web app.
function fakeGmail({ threads, slowRows = true }) {
  const rows = threads.map(thread => '<tr class="zA"><td><span data-legacy-thread-id="' + thread.id + '"></span></td>' +
    '<td><span class="yP" email="' + thread.from + '">x</span></td><td><span class="bog">' + thread.subject + '</span></td>' +
    '<td class="xW"><span title="' + thread.messages.at(-1).date + '">x</span></td></tr>');
  const views = Object.fromEntries(threads.map(thread => [thread.id, '<h2 class="hP">' + thread.subject + '</h2>' +
    '<span data-legacy-thread-id="' + thread.id + '"></span>' + thread.messages.map(message =>
      '<div class="adn" data-message-id="' + message.id + '"><span class="gD" email="' + message.from + '" name="Người gửi">x</span>' +
      '<span class="g3" title="' + message.date + '">x</span><div class="a3s">' + message.body + '</div></div>').join('')]));
  return `<!doctype html><html><body>
<div id="gb"><a aria-label="Tài khoản Google: DIMO (${mailbox})" href="#">DIMO</a></div><input name="q">
<div role="main"><table style="display:none"><tbody><tr class="zA"><td><span data-legacy-thread-id="stale-inbox"></span></td>
<td class="xW"><span title="09:00 1 thg 1, 2026">x</span></td></tr></tbody></table><div id="view"></div></div>
<div role="button" aria-label="Cũ hơn" aria-disabled="true"></div>
<script>
const rows = ${JSON.stringify(rows)}; const views = ${JSON.stringify(views)};
const drafts = ${JSON.stringify(threads.filter(thread => thread.draft).map(thread => thread.id))};
const view = document.getElementById('view');
const render = () => {
  const hash = decodeURIComponent(location.hash);
  // Like Gmail, a thread with only an unsent draft opens the compose window instead of the thread.
  if (drafts.includes(hash.slice(5))) { location.replace('#all?compose=draft1'); return; }
  if (hash.startsWith('#all/')) { view.innerHTML = views[hash.slice(5)] ?? ''; return; }
  if (!hash.startsWith('#search/')) { view.innerHTML = ''; return; }
  if (hash.includes('in:spam')) { setTimeout(() => { view.innerHTML = '<table><tr><td class="TC">Không có thư</td></tr></table>'; }, 200); return; }
  // Long result lists arrive in two steps, like Gmail filling a page.
  setTimeout(() => { view.innerHTML = '<table><tbody>' + rows.slice(0, 1).join('') + '</tbody></table>'; }, ${slowRows ? 300 : 0});
  setTimeout(() => { view.innerHTML = '<table><tbody>' + rows.join('') + '</tbody></table>'; }, ${slowRows ? 1300 : 0});
};
addEventListener('hashchange', render); render();
</script></body></html>`;
}

// A real (blank) PNG of the given size, so the page measures it like a pasted picture.
function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const check = Buffer.alloc(4); check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Gmail's date label for a moment `hoursAgo` hours before now, in Vietnam time ("14:25 27 thg 11, 2026").
const gmailDate = hoursAgo => {
  const local = new Date(Date.now() - hoursAgo * 3600000 + 7 * 3600000);
  const pad = value => String(value).padStart(2, '0');
  return pad(local.getUTCHours()) + ':' + pad(local.getUTCMinutes()) + ' ' + local.getUTCDate() + ' thg ' + (local.getUTCMonth() + 1) +
    ', ' + local.getUTCFullYear();
};

test('Gmail listing waits for the real results and a scan reads DIMO price requests and their replies', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-gmail-listing-'));
  const dirs = paths('live', join(root, 'data'));
  const db = openStore(dirs);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(async () => {
    try { await browser.close(); } finally { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  setSetting(db, 'mail_expected_account', mailbox);
  const threads = [
    { id: 'request-only', subject: 'Dimo travel - Khách sạn Mẫu - Xin giá lữ hành', from: mailbox, messages: [
      { id: 'm-request-1', from: mailbox, date: gmailDate(30), body: 'Nhờ anh chị gửi giá lữ hành tháng 12.' }] },
    { id: 'request-answered', subject: 'Dimo travel - Du thuyền Mẫu - Xin giá đoàn', from: 'sales@cruise.example', messages: [
      { id: 'm-request-2', from: mailbox, date: gmailDate(20), body: 'Nhờ anh chị gửi giá đoàn 25 khách.' },
      { id: 'm-reply-2', from: 'sales@cruise.example', date: gmailDate(10), body: 'Giá đoàn: cabin Deluxe 1.850.000/khách, gồm ăn trưa.' }] },
    { id: 'request-with-rates', subject: 'Dimo travel - Đối tác Mẫu - Xin giá lữ hành', from: mailbox, messages: [
      { id: 'm-request-3', from: mailbox, date: gmailDate(15), body: 'Năm trước bên mình nhận giá TA 1.500.000/đêm, nhờ cập nhật giá mới.' }] },
    { id: 'promo', subject: 'Ưu đãi phòng tháng 12 cho đại lý', from: 'sales@hotel.example', messages: [
      { id: 'm-promo', from: 'sales@hotel.example', date: gmailDate(8), body: 'Khách sạn Mẫu gửi giá phòng Deluxe 1.500.000 VND/đêm.' +
        '<img src="https://mail.google.com/fake-image/rate.png" width="600" height="400">' +
        '<img src="https://mail.google.com/fake-image/banner.png" width="1297" height="160">' }] },
    { id: 'chat', subject: 'Hẹn gặp tuần sau', from: 'friend@example.com', messages: [
      { id: 'm-chat', from: 'friend@example.com', date: gmailDate(5), body: 'Hẹn cà phê nhé.' },
      { id: 'm-chat-undated', from: 'friend@example.com', date: 'không rõ', body: 'Hẹn lúc khác.' }] },
    { id: 'draft-only', subject: 'Dimo Travel _ Xin giá lữ hành', from: mailbox, draft: true, messages: [
      { id: 'm-draft', from: mailbox, date: gmailDate(2), body: '' }] },
  ];
  const context = await browser.newContext();
  const images = { 'rate.png': png(600, 400), 'banner.png': png(1297, 160) };
  await context.route('https://mail.google.com/**', route => {
    const picture = /\/fake-image\/([a-z]+\.png)$/u.exec(new URL(route.request().url()).pathname)?.[1];
    return picture ? route.fulfill({ contentType: 'image/png', body: images[picture] })
      : route.fulfill({ contentType: 'text/html; charset=utf-8', body: fakeGmail({ threads }) });
  });
  const page = await context.newPage();

  // Listing returns every visible result once the list has settled, never the hidden rows of another view.
  const listed = await listThreadsInSearch(page, 'after:2026/11/01', 0, { referenceNow: new Date() });
  assert.deepEqual(listed.map(thread => thread.threadId), ['request-only', 'request-answered', 'request-with-rates', 'promo', 'chat', 'draft-only']);

  const workBrowser = { withHeadless: async task => task(context) };
  const result = await runGmailScan(db, dirs, workBrowser, { mode: 'custom', unit: 'days', value: 3, indexSheets: false });
  assert.equal(result.threadsInWindow, 5);
  // A message whose date cannot be read is counted and still checked, not dropped.
  assert.equal(result.undatedMessages, 1);
  assert.equal(result.items.find(item => item.messageId === 'm-chat-undated')?.relevant, false);
  assert.equal(result.sentMessagesInWindow, 3);
  assert.equal(result.priceRequestsSent, 3);
  assert.equal(result.priceRequestThreads, 3);
  assert.equal(result.priceRequestsAnswered, 1);
  const byId = Object.fromEntries(result.items.map(item => [item.messageId, item]));
  assert.equal(byId['m-request-1'].category, 'price_request');
  assert.equal(byId['m-request-1'].sent, true);
  // DIMO's own request that already quotes a rate is kept like a partner quote.
  assert.equal(byId['m-request-3'].category, 'quote_reply');
  assert.equal(byId['m-reply-2'].category, 'quote_reply');
  assert.equal(byId['m-reply-2'].storedInDimo, true);
  assert.equal(byId['m-chat'].relevant, false);
  // The quote in the reply body is kept as an email with its Gmail link, without inventing rate records.
  const stored = db.prepare('SELECT message_key, sender, source_url FROM supplier_mail ORDER BY message_key').all().map(row => ({ ...row }));
  assert.deepEqual(stored, [
    { message_key: 'm-promo', sender: 'sales@hotel.example', source_url: 'https://mail.google.com/mail/u/0/#all/promo' },
    { message_key: 'm-reply-2', sender: 'sales@cruise.example', source_url: 'https://mail.google.com/mail/u/0/#all/request-answered' },
    { message_key: 'm-request-3', sender: mailbox, source_url: 'https://mail.google.com/mail/u/0/#all/request-with-rates' },
  ]);
  // Any relevant email is kept (not only price-request threads), with the large pasted picture but not the flat banner.
  assert.equal(byId['m-promo'].category, 'quote_or_policy');
  const files = db.prepare('SELECT f.name, f.mime, f.bytes FROM supplier_mail_files f JOIN supplier_mail m ON m.id=f.mail_id WHERE m.message_key=?')
    .all('m-promo').map(row => ({ ...row }));
  assert.deepEqual(files, [{ name: 'Ảnh trong thư 1.png', mime: 'image/png', bytes: images['rate.png'].length }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM supplier_mail_records').get().count, 0);
  // The user's own unsent draft is skipped, not reported as a thread that failed to open.
  assert.deepEqual(result.failedReads, []);
  assert.equal(result.draftThreads, 1);
});

test('photos of rate tables are accepted only when the bytes are really JPEG or PNG', t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mail-image-'));
  const dirs = paths('mock', join(root, 'data'));
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const png = join(root, 'Bảng giá.png');
  const fake = join(root, 'Giả.png');
  writeFileSync(png, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 1)]));
  writeFileSync(fake, 'not an image');
  const mail = file => ({ mailbox, messageId: 'image-' + file.key, sender: 'sales@partner.example', subject: 'Dimo travel - Mẫu - Xin giá đoàn',
    receivedAt: new Date().toISOString(), files: [file], records: [] });
  importSupplierMail(db, dirs, mail({ key: 'rate-photo', name: 'Bảng giá.png', mime: 'image/png', path: png }));
  assert.equal(db.prepare('SELECT mime FROM supplier_mail_files').get().mime, 'image/png');
  assert.throws(() => importSupplierMail(db, dirs, mail({ key: 'fake-photo', name: 'Giả.png', mime: 'image/png', path: fake })),
    /MAIL_FILE_TYPE_MISMATCH/u);
});
