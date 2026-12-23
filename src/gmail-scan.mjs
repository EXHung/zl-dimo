import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { setting, setSetting } from './database.mjs';
export { readLastMailScanMark };
import { rateSources, saveRateSource } from './rate-sources.mjs';
import { fold, now, sha256 } from './runtime.mjs';
import { importSupplierMail, mailFileTypes, mailImageTypes, mailLastMarkKey, mailScanKey, readLastMailScanMark } from './supplier-mail.mjs';
import { verifyGmailIdentity } from './work-browser.mjs';

const vnOffsetMs = 7 * 60 * 60 * 1000;
export const maxMailScanDays = 30;
export const maxMailScanHours = maxMailScanDays * 24;
export const mailScanMode = z.enum(['today', 'next', 'custom']);
export const mailScanUnit = z.enum(['hours', 'days']);
export const mailScanRequestSchema = z.strictObject({
  confirmed: z.literal(true),
  mode: mailScanMode.optional(),
  unit: mailScanUnit.optional(),
  value: z.number().int().min(1).max(maxMailScanHours).optional(),
  hours: z.number().int().min(1).max(maxMailScanHours).optional(),
  days: z.number().int().min(1).max(maxMailScanDays).optional(),
});

function customRange(spec) {
  const unit = spec.unit ?? (spec.days !== undefined ? 'days' : 'hours');
  return { unit, value: spec.value ?? (unit === 'days' ? spec.days : spec.hours) ?? 24 };
}

export function mailScanLabel(spec = {}) {
  const mode = spec.mode ?? (spec.hours || spec.days || spec.value ? 'custom' : 'today');
  if (mode === 'today') return 'Quét trong ngày';
  if (mode === 'next') return 'Quét tiếp';
  const { unit, value } = customRange(spec);
  return `Quét tùy chỉnh (${value} ${unit === 'days' ? 'ngày' : 'giờ'})`;
}
const extMime = mailFileTypes;
// Documents are kept from any relevant mail; images only inside DIMO price-request threads, where they are rate tables.
const supportedDocExt = new Set(Object.keys(extMime).filter(ext => !mailImageTypes.has(ext)));
const keptExt = (name, priceRequest) => {
  const ext = extname(name ?? '').toLowerCase();
  return supportedDocExt.has(ext) || (priceRequest && mailImageTypes.has(ext));
};
const englishMonths = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatVnIso(ms) {
  const vn = new Date(ms + vnOffsetMs);
  return `${vn.getUTCFullYear()}-${pad2(vn.getUTCMonth() + 1)}-${pad2(vn.getUTCDate())}` +
    `T${pad2(vn.getUTCHours())}:${pad2(vn.getUTCMinutes())}:${pad2(vn.getUTCSeconds())}+07:00`;
}

function buildVnTimestamp(year, month, day, hour = 0, minute = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const iso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00+07:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? { ms, iso } : null;
}

function to24Hour(hour, meridiem) {
  let h = Number(hour);
  if (!meridiem) return h;
  const tag = meridiem.toUpperCase();
  if (tag === 'PM' && h < 12) h += 12;
  if (tag === 'AM' && h === 12) h = 0;
  return h;
}

export function parseGmailTimestamp(raw, referenceNow = new Date()) {
  const text = String(raw ?? '').replace(/\u00a0/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text) return null;

  // Vietnamese full date + time: "14:25 27 thg 11, 2026" or "14:25 Thứ 6, 27 thg 11, 2026"
  let m = /(\d{1,2}):(\d{2})(?:\s*(AM|PM))?.*?(\d{1,2})\s+thg\s+(\d{1,2}),?\s+(\d{4})/iu.exec(text);
  if (m) return buildVnTimestamp(Number(m[6]), Number(m[5]), Number(m[4]), to24Hour(m[1], m[3]), Number(m[2]));

  // Vietnamese date before time: "27 thg 11, 2026, 14:25" or "27 thg 11, 2026 lúc 14:25"
  m = /(\d{1,2})\s+thg\s+(\d{1,2}),?\s+(\d{4}).*?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/iu.exec(text);
  if (m) return buildVnTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), to24Hour(m[4], m[6]), Number(m[5]));

  // Slash date: "14:25 27/11/2026" or "27/11/2026 14:25"
  m = /(\d{1,2}):(\d{2})(?:\s*(AM|PM))?.*?(\d{1,2})\/(\d{1,2})\/(\d{4})/iu.exec(text);
  if (m) return buildVnTimestamp(Number(m[6]), Number(m[5]), Number(m[4]), to24Hour(m[1], m[3]), Number(m[2]));
  m = /(\d{1,2})\/(\d{1,2})\/(\d{4}).*?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/iu.exec(text);
  if (m) return buildVnTimestamp(Number(m[3]), Number(m[2]), Number(m[1]), to24Hour(m[4], m[6]), Number(m[5]));

  // English Month Day, Year, Time: "Nov 27, 2026, 2:25 PM" or "Fri, Nov 27, 2026 at 2:25 PM"
  m = /([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})[,\s]*(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/iu.exec(text);
  if (m && englishMonths[m[1].toLowerCase()]) {
    return buildVnTimestamp(Number(m[3]), englishMonths[m[1].toLowerCase()], Number(m[2]), to24Hour(m[4], m[6]), Number(m[5]));
  }

  // English Day Month Year, Time: "27 Nov 2026, 14:25"
  m = /(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})[,\s]*(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/iu.exec(text);
  if (m && englishMonths[m[2].toLowerCase()]) {
    return buildVnTimestamp(Number(m[3]), englishMonths[m[2].toLowerCase()], Number(m[1]), to24Hour(m[4], m[6]), Number(m[5]));
  }

  // Time-only (today in VN)
  const vnRef = new Date(referenceNow.getTime() + vnOffsetMs);
  m = /^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/iu.exec(text);
  if (m) {
    return buildVnTimestamp(vnRef.getUTCFullYear(), vnRef.getUTCMonth() + 1, vnRef.getUTCDate(), to24Hour(m[1], m[3]), Number(m[2]));
  }

  // Vietnamese day + month without year: "27 thg 11"
  m = /^(\d{1,2})\s+thg\s+(\d{1,2})$/iu.exec(text);
  if (m) {
    return buildVnTimestamp(vnRef.getUTCFullYear(), Number(m[2]), Number(m[1]), 12, 0);
  }

  return null;
}

const slugify = value => fold(String(value ?? '')).replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64) || 'item';

export function extractTravelokaStartingPrices(bodyText, meta) {
  const email = String(meta.senderEmail ?? '').toLowerCase();
  if (!email.includes('traveloka')) return [];
  const text = String(bodyText ?? '');
  const hotelStart = text.search(/Ở xịn mỗi ngày|Khách sạn/iu);
  if (hotelStart < 0) return [];
  const rest = text.slice(hotelStart);
  const stopIdx = rest.search(/Vui chơi thả ga|Ưu Đãi Cực Hời|Liên Hệ Chúng Tôi|Vé vui chơi/iu);
  const section = stopIdx > 0 ? rest.slice(0, stopIdx) : rest;
  const lines = section.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const results = [];
  const subjectFold = fold(meta.subject ?? '');
  const receivedVn = formatVnIso(Date.parse(meta.receivedAt));
  const dayLabel = `${receivedVn.slice(8, 10)}/${receivedVn.slice(5, 7)}`;
  const isPayday = subjectFold.includes('luong ve vi') || subjectFold.includes('payday');
  const isBlackFriday = subjectFold.includes('black friday');
  const campaignSlug = isPayday ? 'payday' : isBlackFriday ? 'black-friday' : `newsletter-${receivedVn.slice(0, 10)}`;
  const campaignTitle = isPayday
    ? `Traveloka · Payday Sale · ${dayLabel}`
    : isBlackFriday
      ? `Traveloka · Black Friday · ${dayLabel}`
      : `Traveloka · Bản tin · ${dayLabel}`;
  const campaignNote = isPayday
    ? 'Giá quảng cáo. Email không nêu hạng phòng, số khách, đơn vị tính, ngày lưu trú hoặc thời hạn của giá này. Bản tin Payday Sale nêu mức giảm chung đến 30%, chưa xác nhận phần trăm giảm riêng cho khách sạn này.'
    : isBlackFriday
      ? 'Giá quảng cáo. Email không nêu hạng phòng, số khách, đơn vị tính, ngày lưu trú hoặc thời hạn của giá này. Email nêu chiến dịch Black Friday; bản tin không chỉ rõ các giá phòng này có áp dụng coupon hay cùng thời hạn với chiến dịch.'
      : 'Giá quảng cáo. Email không nêu hạng phòng, số khách, đơn vị tính, ngày lưu trú hoặc thời hạn của giá này.';

  for (let i = 0; i < lines.length; i++) {
    if (!/^Chỉ từ$/iu.test(lines[i])) continue;
    const property = lines[i - 1];
    const priceLine = lines[i + 1] ?? '';
    const pm = /([\d.,]+)\s*(VND|USD)/iu.exec(priceLine);
    if (!property || !pm || /→|->|Tickets|Airways|Airlines|Ở xịn mỗi ngày/iu.test(property)) continue;
    const numeric = Number(pm[1].replace(/[.,]/gu, ''));
    if (!Number.isSafeInteger(numeric) || numeric <= 0) continue;
    const currency = pm[2].toUpperCase();
    const key = `traveloka-${campaignSlug}-${slugify(property)}`;
    if (results.some(item => item.key === key)) continue;
    results.push({
      key,
      kind: 'promotion',
      property: property.slice(0, 250),
      evidence: `Mục “Ở xịn mỗi ngày, ưu đãi mê say!” trong bản tin. Dòng “${property}” và “Chỉ từ ${pm[1]} ${currency}”.`,
      title: campaignTitle,
      bookingFrom: null,
      bookingThrough: null,
      stayFrom: null,
      stayThrough: null,
      discount: null,
      price: numeric,
      currency,
      unit: null,
      conditions: campaignNote,
      priceBasis: 'starting_price',
    });
  }
  return results;
}

const ignoredDomains = [
  'contabo.com', 'accounts.google.com', 'topcv.vn', 'ses.topcv.vn',
  'googlemail.com', 'mailer-daemon', 'noreply.github.com',
];

// Price requests DIMO sends to partners, usually "Dimo travel - <tên> - Xin giá lữ hành" or "... - Xin giá đoàn".
// The partner's answer arrives in the same thread, so replies in these threads are read as quotes.
export function isPriceRequestSubject(subject) {
  const text = fold(String(subject ?? '')).replace(/^(?:(?:re|fw|fwd|tl|tr|aw)\s*:\s*)+/u, '');
  return /\bdimo\b/u.test(text) && /\bxin (?:bao )?gia\b/u.test(text);
}

const driveFileLink = /^https:\/\/(?:drive\.google\.com\/(?:file|open|drive)|docs\.google\.com\/(?:document|presentation|spreadsheets))/u;
const rateSheetWords = /\b(bang gia|chinh sach gia|gia ta|gia lu hanh|gia hop dong|bao gia|rate sheet|contract rate|price list)\b/u;
// English promotion wording in hotel newsletters, whose offers are often pictures with almost no text.
const promotionWords = /\b(promotions?|special offers?|exclusive offers?|early bird|last minute)\b/u;
const priceFigure = /\d{1,3}(?:[.,]\d{3})+|\b\d+(?:[.,]\d+)?\s*(?:k|tr|trieu|vnd|vnđ|usd|đ|d)\b|\b(?:vnd|usd|net|gia|rate)\b[^\n]{0,24}\d{3,}/u;

export function classifyEmailMessage(msg) {
  const sender = String(msg.senderEmail ?? '').toLowerCase();
  const domain = sender.includes('@') ? sender.split('@').at(-1) : '';
  const combined = fold([
    msg.subject,
    msg.senderName,
    msg.senderEmail,
    (msg.bodyText ?? '').slice(0, 4000),
    ...(msg.attachments ?? []).map(a => a.name),
  ].join(' '));

  if (ignoredDomains.some(d => domain === d || domain.endsWith('.' + d))) {
    return { relevant: false, category: 'non_travel', reason: 'Thư hệ thống / dịch vụ ngoài mảng khách sạn' };
  }
  if (isPriceRequestSubject(msg.subject)) {
    const body = fold(String(msg.bodyText ?? '').slice(0, 8000));
    if ((msg.attachments ?? []).some(a => keptExt(a.name, true))) {
      return { relevant: true, category: 'rate_sheet_or_promo', reason: 'Thư trong chuỗi xin giá kèm tệp hoặc ảnh bảng giá' };
    }
    if (priceFigure.test(body) || (msg.links ?? []).some(l => /docs\.google\.com\/spreadsheets/iu.test(l.href ?? ''))) {
      return { relevant: true, category: 'quote_reply', reason: 'Thư trong chuỗi xin giá có số liệu giá' };
    }
    // A reply that sends its rate sheet as a Google Drive folder or file link instead of an attachment.
    if ((msg.links ?? []).some(l => driveFileLink.test(l.href ?? '')) && rateSheetWords.test(body)) {
      return { relevant: true, category: 'rate_sheet_or_promo', reason: 'Thư trong chuỗi xin giá gửi bảng giá qua link Google Drive' };
    }
    return { relevant: false, category: 'price_request_reply_no_price', reason: 'Thư trả lời xin giá chưa có số liệu giá' };
  }
  const hasHotelRateSignal = promotionWords.test(combined) || /\b(hotel|resort|villa|suites?|khach san|khu nghi duong|du thuyen|cruise|contract rate|rate sheet|bang gia|gia ta|gia lu hanh|gia doan|xin gia|khuyen mai|uu dai|ctkm|hang phong|luu tru|check-in|check-out|booking period|stay period|danh muc san pham|vinpearl|altara|hyatt|fusion|traveloka|trani|ihg|voco|anamandara)\b/u.test(combined);
  if (!hasHotelRateSignal) {
    return { relevant: false, category: 'non_travel', reason: 'Không có tín hiệu giá phòng, ưu đãi hoặc chính sách lưu trú' };
  }
  if (sender.includes('traveloka')) {
    const prices = extractTravelokaStartingPrices(msg.bodyText, msg);
    return prices.length
      ? { relevant: true, category: 'starting_price', reason: `Bản tin Traveloka có ${prices.length} giá tham khảo khách sạn` }
      : { relevant: false, category: 'travel_newsletter_no_hotel_price', reason: 'Bản tin Traveloka chỉ có vé máy bay / vé vui chơi, không có giá khách sạn' };
  }
  const hasSheetCatalog = (msg.links ?? []).some(l => /docs\.google\.com\/spreadsheets|byvn\.net/iu.test(l.href ?? ''));
  if (hasSheetCatalog && /danh muc|bang gia|san pham|commit|rate/u.test(combined)) {
    return { relevant: true, category: 'catalog_sheet', reason: 'Thư danh mục / link Google Sheets bảng giá đối tác' };
  }
  if (/pool|maintenance|resumes operations|bao tri|ho boi/u.test(combined) && !/\b(vnd|usd|gia phong|contract rate|rate sheet|khuyen mai|uu dai|ctkm|gia han|booking period)\b/u.test(combined)) {
    return { relevant: false, category: 'operational_notice', reason: 'Thông báo vận hành cơ sở, không nêu giá hay chính sách đặt phòng' };
  }
  if ((msg.attachments ?? []).some(a => supportedDocExt.has(extname(a.name ?? '').toLowerCase()))) {
    return { relevant: true, category: 'rate_sheet_or_promo', reason: 'Thư nhà cung cấp có tệp bảng giá / khuyến mãi đính kèm' };
  }
  if (promotionWords.test(combined) || /\b(vnd|usd|net\/night|rate per night|gia phong|contract rate|gia ta|uu dai|khuyen mai|ctkm|gia han|thoi gian dat phong|cancellation|payment schedule)\b/u.test(combined)) {
    return { relevant: true, category: 'quote_or_policy', reason: 'Thư đối tác chứa báo giá, ưu đãi hoặc chính sách lưu trú' };
  }
  return { relevant: false, category: 'travel_other', reason: 'Thư trao đổi du lịch không có số liệu giá hoặc chính sách lưu trú' };
}

function sheetIdFromUrl(href) {
  try {
    const u = new URL(href);
    if (u.origin !== 'https://docs.google.com') return null;
    const m = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})/u.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export async function inspectAndIndexGoogleSheet(context, url, { signal, forceIndex = false, existingSources = null } = {}) {
  const page = await context.newPage();
  const cancel = () => { void page.close().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);
    const finalUrl = page.url();
    const spreadsheetId = sheetIdFromUrl(finalUrl);
    if (!spreadsheetId) {
      return { url, finalUrl, isSheet: false, accessible: false, reason: 'NOT_A_GOOGLE_SHEET' };
    }
    const denied = await page.evaluate(() => {
      const text = (document.body?.innerText ?? '').toLowerCase();
      return location.origin === 'https://accounts.google.com' ||
        text.includes('bạn cần quyền truy cập') ||
        text.includes('you need access') ||
        text.includes('yêu cầu quyền truy cập') ||
        text.includes('request access');
    });
    if (denied) {
      return {
        url, finalUrl, isSheet: true, spreadsheetId, accessible: false,
        title: null, tabCount: 0, tabs: [], reason: 'ACCESS_DENIED',
      };
    }
    await page.waitForSelector('.docs-sheet-tab', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(800);
    const meta = await page.evaluate(() => {
      const rawTitle = document.title ?? '';
      const title = rawTitle.replace(/\s*-\s*Google (?:Trang tính|Sheets|Drive)\s*$/iu, '').trim();
      const tabNames = [...document.querySelectorAll('.docs-sheet-tab .docs-sheet-tab-name')]
        .map(el => el.textContent?.trim() ?? '').filter(Boolean);
      const gidMatch = /gid=(\d+)/u.exec(location.href);
      return { title, tabNames, startTab: gidMatch ? Number(gidMatch[1]) : 0 };
    });
    const existing = existingSources?.get(spreadsheetId);
    const shouldIndexTabs = forceIndex || !existing?.tabs?.length || existing.tabs.length !== meta.tabNames.length;
    const tabs = [];
    if (shouldIndexTabs) {
      const tabEls = page.locator('.docs-sheet-tab');
      const count = Math.min(await tabEls.count(), 250);
      const seenGids = new Set();
      for (let i = 0; i < count; i++) {
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        const el = tabEls.nth(i);
        const name = (await el.locator('.docs-sheet-tab-name').textContent().catch(() => ''))?.trim();
        if (!name) continue;
        const beforeHash = page.url();
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ force: true }).catch(() => {});
        if (i > 0) {
          await page.waitForFunction(prev => location.href !== prev, beforeHash, { timeout: 1500 }).catch(() => {});
        }
        await delay(60);
        const m = /gid=(\d+)/u.exec(page.url());
        const gid = m ? Number(m[1]) : null;
        if (gid !== null && !seenGids.has(gid)) {
          seenGids.add(gid);
          tabs.push({ gid, name: name.slice(0, 180) });
        }
      }
    }
    return {
      url, finalUrl, isSheet: true, spreadsheetId, accessible: true,
      title: meta.title || spreadsheetId,
      startTab: meta.startTab,
      tabCount: tabs.length || existing?.tabs?.length || meta.tabNames.length,
      tabs,
      tabNames: meta.tabNames,
      reason: null,
    };
  } finally {
    signal?.removeEventListener('abort', cancel);
    await page.close().catch(() => {});
  }
}

// Waits until the visible result list has stopped changing. Gmail keeps the previous view's rows on screen for a
// moment and fills long result lists in steps, so the first rows seen are not necessarily the search results.
export async function waitForListing(page, { timeoutMs = 25000, stableMs = 1200, stepMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stableSince = 0;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const shown = node => node.getClientRects().length > 0;
      const rows = [...document.querySelectorAll('div[role="main"] tr.zA')].filter(shown);
      const empty = [...document.querySelectorAll('div[role="main"] td.TC')].some(shown);
      return JSON.stringify([rows.length, rows[0]?.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ?? '',
        rows.at(-1)?.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ?? '', empty]);
    }).catch(() => null);
    const [count, , , empty] = state ? JSON.parse(state) : [0, '', '', false];
    if (state && state === last && (count > 0 || empty)) {
      if (Date.now() - stableSince >= stableMs) return;
    } else {
      last = state;
      stableSince = Date.now();
    }
    await delay(stepMs);
  }
  throw new Error('READ_FAILED');
}

export async function listThreadsInSearch(page, query, minTimestampMs, { signal, referenceNow,
  baseUrl = 'https://mail.google.com/mail/u/0/' } = {}) {
  const searchUrl = `${baseUrl}#search/${encodeURIComponent(query)}`;
  // A fresh page load: navigating inside Gmail would briefly show the previous view's rows as if they were results.
  await page.goto('about:blank');
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await waitForListing(page);

  const threads = [];
  const seen = new Set();
  let finished = false;
  for (let pageNum = 1; pageNum <= 40; pageNum++) {
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    const snapshot = await page.evaluate(() => {
      const main = document.querySelector('div[role="main"]');
      const rows = [...(main?.querySelectorAll('tr.zA') ?? [])].filter(tr => tr.getClientRects().length > 0);
      const olderBtn = document.querySelector(
        'div[role="button"][aria-label*="Cũ hơn"], div[role="button"][aria-label*="Older"], div[data-tooltip*="Cũ hơn"], div[data-tooltip*="Older"]',
      );
      const olderDisabled = !olderBtn || olderBtn.getAttribute('aria-disabled') === 'true';
      const items = rows.map((tr, idx) => {
        const spanId = tr.querySelector('[data-legacy-thread-id]');
        const threadId = spanId?.getAttribute('data-legacy-thread-id') || tr.getAttribute('data-legacy-thread-id') || '';
        const dateEl = tr.querySelector('td.xW span[title], td.xW span[aria-label], td.xW');
        const dateText = dateEl?.getAttribute('title') || dateEl?.getAttribute('aria-label') || dateEl?.textContent?.trim() || '';
        const subject = tr.querySelector('span.bog, span.bqe')?.textContent?.trim() ?? '';
        const senders = [...new Set([...tr.querySelectorAll('span.yP, span.zF')]
          .map(el => el.getAttribute('email') || el.textContent?.trim()).filter(Boolean))];
        return { threadId, dateText, subject, senders, rowIndex: idx };
      }).filter(item => item.threadId);
      return { olderDisabled, items };
    });

    let allOlderThanFloor = snapshot.items.length > 0;
    for (const item of snapshot.items) {
      if (seen.has(item.threadId)) continue;
      seen.add(item.threadId);
      const parsed = parseGmailTimestamp(item.dateText, referenceNow);
      if (!parsed || parsed.ms >= minTimestampMs) allOlderThanFloor = false;
      threads.push({ ...item, parsedMs: parsed?.ms ?? null });
    }
    if (snapshot.olderDisabled || !snapshot.items.length || allOlderThanFloor) { finished = true; break; }
    const firstId = snapshot.items[0]?.threadId;
    const olderBtn = page.locator(
      'div[role="button"][aria-label*="Cũ hơn"], div[role="button"][aria-label*="Older"], div[data-tooltip*="Cũ hơn"], div[data-tooltip*="Older"]',
    ).first();
    await olderBtn.click();
    await page.waitForFunction(prev => {
      const nextFirst = [...document.querySelectorAll('div[role="main"] tr.zA')].find(tr => tr.getClientRects().length)
        ?.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id');
      return nextFirst && nextFirst !== prev;
    }, firstId, { timeout: 12000 }).catch(() => {});
    await waitForListing(page, { timeoutMs: 15000 });
  }
  // Stopped at the page limit with older results left: the caller must not treat the list as complete.
  if (!finished) threads.truncated = true;
  return threads;
}

export async function readThreadMessages(page, threadId, { signal, referenceNow } = {}) {
  if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
  // Navigate via about:blank to avoid Gmail SPA stale DOM leakage between consecutive threads
  await page.goto('about:blank');
  await page.goto(`https://mail.google.com/mail/u/0/#all/${threadId}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await page.waitForFunction(() => {
    const main = document.querySelector('div[role="main"]');
    return /[?&]compose=/u.test(location.hash)
      || Boolean(main?.querySelector('h2.hP') && main?.querySelector('[data-legacy-message-id], .adn[data-message-id], .kv, .kQ'));
  }, null, { timeout: 20000 });
  // A thread holding only the user's own unsent draft opens as a compose window: there is no message to read.
  if (/[?&]compose=/u.test(await page.evaluate(() => location.hash))) throw new Error('DRAFT_ONLY');
  await delay(600);

  const expandAll = page.locator(
    'button[aria-label*="Mở rộng tất cả"], div[role="button"][aria-label*="Mở rộng tất cả"], button[aria-label*="Expand all"], div[role="button"][aria-label*="Expand all"]',
  ).first();
  if (await expandAll.count()) {
    await expandAll.click().catch(() => {});
    await delay(500);
  }
  for (let pass = 0; pass < 3; pass++) {
    const collapsed = page.locator('div[role="main"] .kQ, div[role="main"] .kv');
    const c = await collapsed.count();
    if (!c) break;
    for (let i = 0; i < c; i++) await collapsed.nth(i).click().catch(() => {});
    await delay(400);
  }
  const trimmed = page.locator(
    'div[role="main"] .ajR[role="button"], div[role="main"] [aria-label*="nội dung bị rút gọn"], div[role="main"] [aria-label*="Show trimmed"]',
  );
  const tc = await trimmed.count();
  for (let i = 0; i < tc; i++) await trimmed.nth(i).click().catch(() => {});
  if (tc) await delay(400);

  const raw = await page.evaluate(() => {
    const main = document.querySelector('div[role="main"]');
    const subject = main?.querySelector('h2.hP')?.textContent?.trim() ?? '';
    const domThreadId = main?.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ?? '';
    const nodes = [...(main?.querySelectorAll('[data-legacy-message-id], .adn[data-message-id]') ?? [])];
    const seen = new Set();
    const messages = [];
    for (const node of nodes) {
      const legacyId = node.getAttribute('data-legacy-message-id') || node.getAttribute('data-message-id') || '';
      const container = node.closest('.h7, .adn, div[role="listitem"]') || node;
      const dataMessageId = container.querySelector('[data-message-id]')?.getAttribute('data-message-id')
        || node.getAttribute('data-message-id')
        || legacyId;
      if (!dataMessageId || seen.has(dataMessageId)) continue;
      seen.add(dataMessageId);
      const senderEl = container.querySelector('span.gD[email], [email]');
      const dateEl = container.querySelector('span.g3[title], span.g3[alt], span.g3');
      const bodyEl = container.querySelector('.a3s');
      const links = [...(bodyEl?.querySelectorAll('a[href]') ?? [])].map(a => ({
        text: a.innerText?.trim().replace(/\s+/gu, ' ').slice(0, 120) ?? '',
        href: a.getAttribute('href') ?? '',
      })).filter(l => /^https?:\/\//iu.test(l.href));
      const images = [...(bodyEl?.querySelectorAll('img') ?? [])].map(img => ({
        alt: img.getAttribute('alt') ?? '',
        w: img.naturalWidth || img.width || 0,
        h: img.naturalHeight || img.height || 0,
        src: img.currentSrc || img.getAttribute('src') || '',
      })).filter(i => i.w >= 120 || i.h >= 80);
      // Pictures pasted into the body that can hold a rate table: large, and not a flat banner, logo or icon.
      const inlineImages = images.filter(i => /^https:\/\//u.test(i.src) && i.w >= 500 && i.h >= 300 && i.h / i.w >= 0.25)
        .slice(0, 6).map(({ src, w, h }) => ({ src, w, h }));
      const attachEls = [...container.querySelectorAll('.aQH .aZo')];
      const attachments = [];
      const seenAtt = new Set();
      for (const [idx, el] of attachEls.entries()) {
        const dl = el.getAttribute('download_url') ?? '';
        const name = el.querySelector('.aV3')?.textContent?.trim() || dl.split(':')[1] || '';
        const key = dl || name;
        if (!key || seenAtt.has(key)) continue;
        seenAtt.add(key);
        attachments.push({ idx, name, downloadUrl: dl });
      }
      messages.push({
        legacyId,
        messageId: dataMessageId,
        senderEmail: senderEl?.getAttribute('email') ?? '',
        senderName: senderEl?.getAttribute('name') || senderEl?.textContent?.trim() || '',
        dateText: dateEl?.getAttribute('title') || dateEl?.getAttribute('alt') || dateEl?.textContent?.trim() || '',
        bodyText: bodyEl?.innerText?.trim() ?? '',
        links,
        imagesCount: images.length,
        inlineImages,
        attachments,
      });
    }
    return { subject, domThreadId, messages };
  });

  return {
    threadId,
    subject: raw.subject,
    url: `https://mail.google.com/mail/u/0/#all/${threadId}`,
    messages: raw.messages.map(msg => {
      const parsed = parseGmailTimestamp(msg.dateText, referenceNow);
      return { ...msg, subject: raw.subject, parsedMs: parsed?.ms ?? null, receivedAt: parsed?.iso ?? null };
    }),
  };
}

async function downloadAttachmentFromOpenThread(page, messageId, attachmentName, tempDir) {
  const safeMsg = page.locator(`[data-message-id="${messageId}"], [data-legacy-message-id="${messageId}"]`).first();
  const scope = (await safeMsg.count()) ? safeMsg.locator('xpath=ancestor::div[contains(@class,"h7") or contains(@class,"adn")][1]') : page.locator('div[role="main"]');
  const card = scope.locator('.aQH .aZo').filter({ hasText: attachmentName }).first();
  if (!(await card.count())) throw new Error('ATTACHMENT_CARD_NOT_FOUND');
  await card.hover();
  await delay(300);
  const dlBtn = card.locator('[aria-label*="Tải xuống"], [data-tooltip*="Tải xuống"], [aria-label*="Download"], [data-tooltip*="Download"]').first();
  if (!(await dlBtn.count())) throw new Error('ATTACHMENT_DOWNLOAD_BUTTON_NOT_FOUND');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 25000 }),
    dlBtn.click(),
  ]);
  const filename = download.suggestedFilename() || attachmentName;
  const target = join(tempDir, `${randomUUID().slice(0, 8)}-${filename.replace(/[\\/:*?"<>|]/gu, '_')}`);
  await download.saveAs(target);
  const bytes = readFileSync(target);
  return { path: target, name: filename, bytes: bytes.length, sha256: sha256(bytes) };
}

export function resolveMailScanWindow(db, spec = {}, nowDate = new Date()) {
  const mode = spec.mode ?? (spec.hours || spec.days || spec.value ? 'custom' : 'today');
  const nowMs = nowDate.getTime();
  if (mode === 'today') {
    const vn = new Date(nowMs + vnOffsetMs);
    const startIso = `${vn.getUTCFullYear()}-${pad2(vn.getUTCMonth() + 1)}-${pad2(vn.getUTCDate())}T00:00:00+07:00`;
    const windowStartMs = Date.parse(startIso);
    return {
      mode: 'today',
      label: 'Quét trong ngày',
      unit: 'days',
      value: 1,
      hours: Math.max(1, Math.ceil((nowMs - windowStartMs) / 3600000)),
      windowStartMs,
      windowEndMs: nowMs,
      filterFloorMs: windowStartMs,
      skipMessageIds: new Set(),
      highTokenWarning: false,
      emptyWindow: false,
    };
  }
  if (mode === 'next') {
    const mark = readLastMailScanMark(db);
    if (!mark) throw new Error('MAIL_SCAN_NO_PREVIOUS_MARK');
    const prevMs = Date.parse(mark.at);
    const sinceMs = Math.floor(prevMs / 1000) * 1000 + 1000;
    const untilMs = Math.floor(nowMs / 1000) * 1000;
    const emptyWindow = sinceMs > untilMs;
    const effectiveEndMs = Math.max(sinceMs, untilMs);
    // Gmail UI timestamps have minute granularity; start matching at the boundary minute
    // and skip messages already seen in that boundary minute to avoid missing or duplicating mail.
    const filterFloorMs = Math.floor(prevMs / 60000) * 60000;
    return {
      mode: 'next',
      label: 'Quét tiếp',
      unit: 'hours',
      value: Math.max(1, Math.ceil((effectiveEndMs - sinceMs) / 3600000)),
      hours: Math.max(1, Math.ceil((effectiveEndMs - sinceMs) / 3600000)),
      windowStartMs: sinceMs,
      windowEndMs: effectiveEndMs,
      filterFloorMs,
      skipMessageIds: new Set(mark.seenMessageIds),
      previousMarkAt: mark.at,
      highTokenWarning: false,
      emptyWindow,
    };
  }
  if (mode === 'custom') {
    const { unit, value: rawValue } = customRange(spec);
    if (!Number.isInteger(rawValue) || rawValue < 1) throw new Error('INVALID_ARGUMENTS');
    if ((unit === 'days' && rawValue > maxMailScanDays) || (unit === 'hours' && rawValue > maxMailScanHours)) {
      throw new Error('MAIL_SCAN_RANGE_LIMIT');
    }
    const totalHours = unit === 'days' ? rawValue * 24 : rawValue;
    const windowStartMs = nowMs - totalHours * 3600 * 1000;
    return {
      mode: 'custom',
      label: mailScanLabel(spec),
      unit,
      value: rawValue,
      hours: totalHours,
      windowStartMs,
      windowEndMs: nowMs,
      filterFloorMs: windowStartMs,
      skipMessageIds: new Set(),
      highTokenWarning: totalHours > 168,
      emptyWindow: false,
    };
  }
  throw new Error('INVALID_ARGUMENTS');
}

export async function runGmailScan(db, dirs, workBrowser, options = {}) {
  const { signal, onProgress, indexSheets = true } = options;
  const expected = setting(db, 'mail_expected_account');
  if (!expected) throw new Error('MAIL_ACCOUNT_REQUIRED');
  const startedAt = new Date();
  const scope = resolveMailScanWindow(db, options, startedAt);
  const { windowStartMs, windowEndMs, filterFloorMs, skipMessageIds } = scope;
  const progress = patch => { onProgress?.(patch); };

  if (dirs.mode === 'mock' || scope.emptyWindow) {
    const result = {
      mailbox: expected,
      mode: scope.mode,
      label: scope.label,
      unit: scope.unit,
      value: scope.value,
      hours: scope.hours,
      highTokenWarning: scope.highTokenWarning,
      windowStart: formatVnIso(windowStartMs),
      windowEnd: formatVnIso(windowEndMs),
      threadsListed: 0,
      threadsInWindow: 0,
      incomingThreadsInWindow: 0,
      messagesInWindow: 0,
      incomingMessagesInWindow: 0,
      sentMessagesInWindow: 0,
      messagesRead: 0,
      relevantMessages: 0,
      spamTrashCount: 0,
      newMessages: 0,
      existingMessages: 0,
      newRecords: 0,
      newFiles: 0,
      updatedRateSources: 0,
      sheets: [],
      failedReads: [],
      failedDownloads: [],
      items: [],
    };
    if (dirs.mode !== 'mock') {
      setSetting(db, mailLastMarkKey, { at: result.windowEnd, seenMessageIds: [...skipMessageIds] });
    }
    return result;
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'dimo-gmail-scan-'));
  try {
    return await workBrowser.withHeadless(async context => {
      const page = context.pages()[0] ?? await context.newPage();
      progress({ phase: 'verifying', detail: `Đang xác minh tài khoản ${expected} dưới nền…` });
      await page.goto('https://mail.google.com/mail/u/0/#inbox', { waitUntil: 'domcontentloaded', timeout: 25000 });
      const identity = await verifyGmailIdentity(page, expected);
      if (identity === 'login') throw new Error('MAIL_LOGIN_REQUIRED');
      if (identity === 'mismatch') throw new Error('MAIL_ACCOUNT_MISMATCH');

      // Search with 48h safety padding across All Mail
      const padStart = new Date(filterFloorMs - 48 * 3600 * 1000);
      const afterToken = `${padStart.getUTCFullYear()}/${pad2(padStart.getUTCMonth() + 1)}/${pad2(padStart.getUTCDate())}`;
      progress({ phase: 'listing', detail: `Đang lập danh sách toàn bộ thư (${scope.label})…` });
      const candidates = await listThreadsInSearch(page, `after:${afterToken}`, filterFloorMs - 24 * 3600 * 1000, {
        signal, referenceNow: startedAt,
      });
      const spamTrash = await listThreadsInSearch(page, `(in:spam OR in:trash) after:${afterToken}`, filterFloorMs - 24 * 3600 * 1000, {
        signal, referenceNow: startedAt,
      }).catch(() => []);

      const candidateThreads = candidates.filter(t => t.parsedMs === null || t.parsedMs >= filterFloorMs - 24 * 3600 * 1000);
      const listingIssues = [candidates, spamTrash].some(list => list.truncated)
        ? [{ threadId: null, subject: null, reason: 'LISTING_TRUNCATED' }] : [];
      let threadsInWindow = 0;
      let incomingThreadsInWindow = 0;
      let messagesInWindow = 0;
      let incomingMessagesInWindow = 0;
      let sentMessagesInWindow = 0;
      let priceRequestsSent = 0;
      let undatedMessages = 0;
      let driveLinks = 0;
      const priceRequestThreads = new Set();
      const repliedPriceRequests = new Set();
      let messagesRead = 0;
      let relevantMessages = 0;
      let newMessages = 0;
      let existingMessages = 0;
      let newRecords = 0;
      let newFiles = 0;
      let updatedRateSources = 0;
      const failedReads = [];
      const failedDownloads = [];
      let draftThreads = 0;
      const sheets = [];
      const items = [];
      const seenSheetUrls = new Set();
      const seenSheetIds = new Set();
      const boundaryMinuteFloor = Math.floor(windowEndMs / 60000) * 60000;
      const boundaryMessageIds = new Set();

      const lookupMail = db.prepare('SELECT id FROM supplier_mail WHERE mailbox=? AND message_key=?');
      const countMailFiles = db.prepare('SELECT COUNT(*) AS c FROM supplier_mail_files WHERE mail_id=?');
      const countMailRecords = db.prepare('SELECT COUNT(*) AS c FROM supplier_mail_records WHERE mail_id=?');
      const existingRateSources = new Map(rateSources(dirs).map(s => [s.spreadsheetId, s]));

      for (const [idx, thread] of candidateThreads.entries()) {
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        progress({
          phase: 'reading',
          detail: `Đang đọc cuộc hội thoại ${idx + 1}/${candidateThreads.length} dưới nền…`,
          threadsRead: idx,
          threadsTotal: candidateThreads.length,
        });
        let detail;
        try {
          detail = await readThreadMessages(page, thread.threadId, { signal, referenceNow: startedAt });
        } catch (error) {
          if (error.message === 'PREFLIGHT_ABORTED') throw error;
          if (error.message === 'DRAFT_ONLY') { draftThreads++; continue; }
          failedReads.push({ threadId: thread.threadId, subject: thread.subject, reason: error.message || 'READ_FAILED' });
          continue;
        }
        // A message whose date cannot be read is kept (and reported) when its thread is in range, never dropped silently.
        const threadInRange = thread.parsedMs === null || thread.parsedMs >= filterFloorMs;
        const inWindow = detail.messages.filter(m => !skipMessageIds.has(m.messageId) &&
          (m.parsedMs === null ? threadInRange : m.parsedMs >= filterFloorMs && m.parsedMs <= windowEndMs));
        undatedMessages += inWindow.filter(m => m.parsedMs === null).length;
        if (!inWindow.length) continue;
        threadsInWindow++;
        const hasIncoming = inWindow.some(m => m.senderEmail.toLowerCase() !== expected.toLowerCase());
        if (hasIncoming) incomingThreadsInWindow++;

        for (const msg of inWindow) {
          if (msg.parsedMs >= boundaryMinuteFloor) boundaryMessageIds.add(msg.messageId);
          messagesInWindow++;
          messagesRead++;
          const isSent = msg.senderEmail.toLowerCase() === expected.toLowerCase();
          const priceRequest = isPriceRequestSubject(msg.subject);
          if (priceRequest) priceRequestThreads.add(thread.threadId);
          if (isSent) {
            sentMessagesInWindow++;
            // Other sent mail is skipped. DIMO's own price requests are read like incoming mail: they often carry
            // rates already received (quoted text, photos of rate tables, files) as well as the request itself.
            if (!priceRequest) continue;
            priceRequestsSent++;
          } else {
            if (priceRequest) repliedPriceRequests.add(thread.threadId);
            incomingMessagesInWindow++;
          }
          const checked = classifyEmailMessage(msg);
          const classification = isSent && !checked.relevant
            ? { relevant: false, category: 'price_request', reason: 'Thư xin giá DIMO đã gửi, chưa có số liệu giá' } : checked;
          const existingRow = lookupMail.get(expected.toLowerCase(), msg.messageId);
          const beforeRecords = existingRow ? countMailRecords.get(existingRow.id).c : 0;
          const beforeFiles = existingRow ? countMailFiles.get(existingRow.id).c : 0;

          if (classification.relevant) {
            relevantMessages++;
            if (existingRow) existingMessages++;

            // 1. Deterministic import for Traveloka hotel starting prices (only if message has no records yet)
            if (classification.category === 'starting_price' && (!existingRow || beforeRecords === 0)) {
              const records = extractTravelokaStartingPrices(msg.bodyText, msg);
              if (records.length) {
                try {
                  importSupplierMail(db, dirs, {
                    mailbox: expected,
                    messageId: msg.messageId,
                    sender: msg.senderEmail || msg.senderName || 'Traveloka',
                    subject: msg.subject,
                    receivedAt: msg.receivedAt, body: msg.bodyText?.slice(0, 20000) || undefined,
                    url: detail.url,
                    files: [],
                    records,
                  });
                  const afterRow = lookupMail.get(expected.toLowerCase(), msg.messageId);
                  if (!existingRow && afterRow) newMessages++;
                  newRecords += Math.max(0, countMailRecords.get(afterRow.id).c - beforeRecords);
                } catch (error) {
                  failedReads.push({ threadId: thread.threadId, messageId: msg.messageId, subject: msg.subject, reason: error.message });
                }
              }
            }

            driveLinks += msg.links.filter(l => /^https:\/\/(?:drive\.google\.com\/(?:file|open|drive)|docs\.google\.com\/(?:document|presentation))/u
              .test(l.href ?? '')).length;
            // 2. Download relevant document attachments (and large pictures pasted in the body) if not yet stored in DIMO
            if (!existingRow && (msg.attachments.length || msg.inlineImages?.length)) {
              const docAttachments = msg.attachments.filter(att =>
                keptExt(att.name, priceRequest) && !/factsheet|brochure|logo|signature/iu.test(att.name ?? ''));
              const downloadedFiles = [];
              for (const att of docAttachments) {
                try {
                  const dl = await downloadAttachmentFromOpenThread(page, msg.messageId, att.name, tempDir);
                  const ext = extname(dl.name).toLowerCase();
                  if (!keptExt(dl.name, priceRequest)) continue;
                  downloadedFiles.push({
                    key: slugify(dl.name.replace(/\.[^.]+$/u, '')) || `att-${att.idx}`,
                    name: dl.name,
                    mime: extMime[ext] || 'application/octet-stream',
                    path: dl.path,
                    bytes: dl.bytes,
                    sha256: dl.sha256,
                  });
                } catch (error) {
                  failedDownloads.push({
                    threadId: thread.threadId, messageId: msg.messageId, file: att.name, reason: error.message || 'DOWNLOAD_FAILED',
                  });
                }
              }
              for (const [index, image] of (msg.inlineImages ?? []).entries()) {
                try {
                  // Pasted pictures are served by mail.google.com itself: read them inside the signed-in page first.
                  const inPage = await page.evaluate(async src => {
                    try {
                      const response = await fetch(src, { credentials: 'include' });
                      if (!response.ok) return null;
                      const bytes = new Uint8Array(await response.arrayBuffer());
                      if (bytes.length > 15 * 1024 * 1024) return null;
                      let text = '';
                      for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
                      return btoa(text);
                    } catch { return null; }
                  }, image.src);
                  const data = inPage ? Buffer.from(inPage, 'base64')
                    : await context.request.get(image.src, { timeout: 20000 }).then(async response => response.ok() ? Buffer.from(await response.body()) : null);
                  const ext = !data ? null : data.subarray(0, 3).toString('hex') === 'ffd8ff' ? '.jpg'
                    : data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? '.png' : null;
                  if (!ext) continue;
                  const name = 'Ảnh trong thư ' + (index + 1) + ext;
                  const path = join(tempDir, slugify(msg.messageId) + '-inline-' + (index + 1) + ext);
                  writeFileSync(path, data);
                  downloadedFiles.push({ key: 'inline-' + (index + 1), name, mime: extMime[ext], path, bytes: data.length, sha256: sha256(data) });
                } catch (error) {
                  failedDownloads.push({ threadId: thread.threadId, messageId: msg.messageId, file: 'Ảnh trong thư ' + (index + 1),
                    reason: error.message?.startsWith('PREFLIGHT') ? error.message : 'DOWNLOAD_FAILED' });
                }
              }
              if (downloadedFiles.length) {
                try {
                  importSupplierMail(db, dirs, {
                    mailbox: expected,
                    messageId: msg.messageId,
                    sender: msg.senderEmail || msg.senderName,
                    subject: msg.subject,
                    receivedAt: msg.receivedAt, body: msg.bodyText?.slice(0, 20000) || undefined,
                    url: detail.url,
                    files: downloadedFiles,
                    records: [],
                  });
                  const afterRow = lookupMail.get(expected.toLowerCase(), msg.messageId);
                  if (!existingRow && afterRow) newMessages++;
                  newFiles += Math.max(0, countMailFiles.get(afterRow.id).c - beforeFiles);
                } catch (error) {
                  failedDownloads.push({
                    threadId: thread.threadId, messageId: msg.messageId, file: downloadedFiles.map(f => f.name).join(', '),
                    reason: error.message || 'IMPORT_FAILED',
                  });
                }
              }
            }

            // 2b. Every relevant email is kept, even when its data is only in the body (a quote, a policy, a sheet link):
            // it is listed under Tin đã quét with its Gmail link, ready to be normalised into rate records.
            if (!lookupMail.get(expected.toLowerCase(), msg.messageId)) {
              try {
                importSupplierMail(db, dirs, {
                  mailbox: expected, messageId: msg.messageId, sender: msg.senderEmail || msg.senderName,
                  subject: msg.subject, receivedAt: msg.receivedAt, body: msg.bodyText?.slice(0, 20000) || undefined, url: detail.url, files: [], records: [],
                });
                if (!existingRow && lookupMail.get(expected.toLowerCase(), msg.messageId)) newMessages++;
              } catch (error) {
                failedReads.push({ threadId: thread.threadId, messageId: msg.messageId, subject: msg.subject,
                  reason: msg.receivedAt ? error.message || 'IMPORT_FAILED' : 'MAIL_DATE_UNREADABLE' });
              }
            }

            // 3. Check & index Google Sheets catalog links (e.g. Trani Travel shortlinks or direct Sheets links)
            if (indexSheets && classification.category === 'catalog_sheet') {
              const sheetLinks = [...new Set(msg.links
                .map(l => l.href)
                .filter(href => /^https:\/\/(?:docs\.google\.com\/spreadsheets\/d\/|byvn\.net\/)/iu.test(href)))].slice(0, 6);
              for (const href of sheetLinks) {
                const knownId = sheetIdFromUrl(href);
                if (seenSheetUrls.has(href) || (knownId && seenSheetIds.has(knownId))) continue;
                seenSheetUrls.add(href);
                try {
                  const info = await inspectAndIndexGoogleSheet(context, href, {
                    signal,
                    existingSources: existingRateSources,
                  });
                  if (!info.isSheet) continue;
                  if (seenSheetIds.has(info.spreadsheetId)) continue;
                  seenSheetIds.add(info.spreadsheetId);
                  const existingSource = existingRateSources.get(info.spreadsheetId);
                  const needsSave = info.accessible && (!existingSource || (info.tabs.length > 0 && existingSource.tabs.length !== info.tabs.length));
                  if (needsSave) {
                    const provider = existingSource?.provider
                      || (/trani/iu.test(msg.senderEmail + ' ' + msg.subject) ? 'Trani Travel' : (msg.senderName || msg.senderEmail).slice(0, 120));
                    const aliases = existingSource?.aliases?.length
                      ? existingSource.aliases
                      : (/trani/iu.test(provider) ? ['Trani', 'Trani Vietnam'] : []);
                    const saved = saveRateSource(dirs, {
                      provider,
                      aliases,
                      spreadsheetId: info.spreadsheetId,
                      title: info.title,
                      startTab: info.startTab ?? 0,
                      tabs: info.tabs.length ? info.tabs : (existingSource?.tabs ?? []),
                    });
                    existingRateSources.set(info.spreadsheetId, saved);
                    updatedRateSources++;
                  }
                  const stored = existingRateSources.get(info.spreadsheetId);
                  sheets.push({
                    sourceUrl: href,
                    spreadsheetId: info.spreadsheetId,
                    title: stored?.title ?? info.title,
                    accessible: info.accessible,
                    tabCount: stored?.tabs?.length || info.tabCount,
                    reason: info.reason,
                  });
                } catch (error) {
                  if (error.message === 'PREFLIGHT_ABORTED') throw error;
                  sheets.push({ sourceUrl: href, accessible: false, reason: error.message || 'SHEET_CHECK_FAILED' });
                }
              }
            }
          }

          items.push({
            threadId: thread.threadId,
            messageId: msg.messageId,
            receivedAt: msg.receivedAt,
            sender: msg.senderEmail || msg.senderName,
            subject: msg.subject,
            ...(isSent ? { sent: true } : {}),
            relevant: classification.relevant,
            category: classification.category,
            storedInDimo: Boolean(lookupMail.get(expected.toLowerCase(), msg.messageId)),
            attachmentsCount: msg.attachments.length,
          });
        }
      }

      const result = {
        mailbox: expected,
        mode: scope.mode,
        label: scope.label,
        unit: scope.unit,
        value: scope.value,
        hours: scope.hours,
        highTokenWarning: scope.highTokenWarning,
        windowStart: formatVnIso(windowStartMs),
        windowEnd: formatVnIso(windowEndMs),
        threadsListed: candidateThreads.length,
        threadsInWindow,
        incomingThreadsInWindow,
        messagesInWindow,
        incomingMessagesInWindow,
        sentMessagesInWindow,
        priceRequestsSent,
        undatedMessages,
        driveLinks,
        priceRequestThreads: priceRequestThreads.size,
        priceRequestsAnswered: repliedPriceRequests.size,
        messagesRead,
        relevantMessages,
        spamTrashCount: spamTrash.length,
        newMessages,
        existingMessages,
        newRecords,
        newFiles,
        updatedRateSources,
        sheets,
        failedReads: [...listingIssues, ...failedReads],
        draftThreads,
        failedDownloads,
        items,
      };
      if (!result.failedReads.length) {
        setSetting(db, mailLastMarkKey, { at: result.windowEnd, seenMessageIds: [...boundaryMessageIds] });
      }
      return result;
    }, { signal, acceptDownloads: true });
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 4 });
  }
}

export function createGmailScanManager(db, dirs, workBrowser, { runner = runGmailScan } = {}) {
  let active = null;
  let running = false;
  let queuedSpec = null;
  let currentJob = setting(db, mailScanKey, null);
  const shutdown = new AbortController();

  if (currentJob && ['queued', 'running'].includes(currentJob.status)) {
    currentJob = { ...currentJob, status: 'failed', error: 'SCAN_INTERRUPTED', updatedAt: now() };
    try { setSetting(db, mailScanKey, currentJob); } catch {}
  }

  function persist(patch) {
    currentJob = { ...(currentJob ?? {}), ...patch, updatedAt: now() };
    try { setSetting(db, mailScanKey, currentJob); } catch {}
    return currentJob;
  }

  // `running` is set before the loop starts and cleared when it ends, so a click that arrives while the
  // last run is finishing either joins the queue or starts a new run - never neither.
  async function execute(initialSpec) {
    let spec = initialSpec;
    try {
      while (spec && !shutdown.signal.aborted) {
        queuedSpec = null;
        const runId = randomUUID();
        const label = mailScanLabel(spec);
        persist({
          id: runId,
          status: 'running',
          mode: spec.mode ?? (spec.hours || spec.days || spec.value ? 'custom' : 'today'),
          label,
          hours: spec.hours ?? null,
          unit: spec.unit ?? null,
          value: spec.value ?? null,
          queuedNext: false,
          phase: 'starting',
          detail: `Đang khởi chạy ${label.toLowerCase()} ẩn dưới nền…`,
          error: null,
          startedAt: now(),
        });
        try {
          const result = await runner(db, dirs, workBrowser, {
            ...spec,
            signal: shutdown.signal,
            onProgress: patch => { persist({ ...patch, queuedNext: Boolean(queuedSpec) }); },
          });
          persist({
            id: runId,
            status: 'done',
            mode: result?.mode ?? spec.mode ?? 'custom',
            label: result?.label ?? label,
            queuedNext: Boolean(queuedSpec),
            phase: 'done',
            detail: `Đã hoàn tất ${label.toLowerCase()} dưới nền.`,
            error: null,
            finishedAt: now(),
            result,
          });
        } catch (error) {
          const code = /^[A-Z][A-Z0-9_]{2,70}$/u.test(error?.message ?? '') ? error.message : 'MAIL_SCAN_FAILED';
          persist({
            id: runId,
            status: 'failed',
            queuedNext: false,
            phase: 'failed',
            detail: null,
            error: code,
            finishedAt: now(),
          });
          queuedSpec = null;
        }
        spec = queuedSpec;
      }
    } finally {
      running = false;
    }
  }

  function start(spec = {}) {
    if (dirs.mode !== 'mock' && !setting(db, 'mail_expected_account')) {
      throw new Error('MAIL_ACCOUNT_REQUIRED');
    }
    if (workBrowser?.status?.().interactiveOpen) {
      throw new Error('WORK_BROWSER_BUSY');
    }
    // Validate window immediately (e.g., MAIL_SCAN_NO_PREVIOUS_MARK or MAIL_SCAN_RANGE_LIMIT)
    resolveMailScanWindow(db, spec);
    if (running) {
      queuedSpec = spec;
      return persist({ queuedNext: true, detail: 'Đang quét Gmail dưới nền · đã xếp hàng thêm 1 lượt quét tiếp theo.' });
    }
    running = true;
    active = execute(spec);
    return currentJob;
  }

  return {
    start,
    lastMark: () => readLastMailScanMark(db),
    status: () => {
      const job = currentJob ?? setting(db, mailScanKey, null) ?? {};
      const busy = running && (['queued', 'running'].includes(job.status) || Boolean(queuedSpec));
      return { ...job, busy, queuedNext: Boolean(queuedSpec) };
    },
    waitIdle: async () => { if (active) await active; },
    close: async () => {
      queuedSpec = null;
      shutdown.abort();
      if (active) await active.catch(() => {});
    },
  };
}
