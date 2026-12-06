import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDimoClient, DimoApiError } from '../src/dimo-client.mjs';
import { countByPriceStatus, fetchAllHotels, hotelPriceLabel, listHotelsNeedingNewPrices, PRICE_STATUSES,
  priceLabelsSupported, priceStatusFilter } from '../src/dimo-price-labels.mjs';
import { openStore } from '../src/database.mjs';
import { ensureProperty, propertyRef } from '../src/properties.mjs';
import { paths } from '../src/runtime.mjs';
import { priceLabelsMarkup } from '../frontend/dimo-ui.mjs';

const apiKey = 'zlk_3f9a1c0d7e2b4a65.secret_test_token_99887766';

const label = (status, extra = {}) => ({
  price_status: status,
  price_label: { CURRENT: 'Còn giá', EXPIRING: 'Sắp hết giá', OPEN: 'Giá mở', OPEN_STALE: 'Giá mở đã cũ', FUTURE_ONLY: 'Chỉ có giá kỳ tới',
    EXPIRED: 'Hết giá', UNKNOWN: 'Chưa rõ hạn giá', NO_DATA: 'Chưa có giá' }[status],
  price_detail: 'Chi tiết do DIMO viết cho ' + status + '.',
  price_valid_until: null, price_open_from: null, price_last_end: null, price_next_from: null,
  next_year_ready: false, pending_new_price: false,
  ...extra,
});

// 7 synthetic hotels; the fake DIMO filters and pages exactly like the documented GET /hotels.
const hotels = [
  { hotel_id: '1', name: 'KS Thử Một', province_city: 'Đà Nẵng', ...label('EXPIRING', { price_valid_until: '2026-12-31', price_detail: 'Giá áp dụng đến 31/12/2026.' }) },
  { hotel_id: '2', name: 'KS Thử Hai', province_city: 'Đà Nẵng', ...label('EXPIRED', { price_last_end: '2026-10-31' }) },
  { hotel_id: '3', name: 'KS Thử Ba', province_city: 'Huế', ...label('CURRENT', { price_valid_until: '2027-12-31', next_year_ready: true }) },
  { hotel_id: '4', name: 'KS Thử Bốn', province_city: 'Huế', ...label('OPEN', { price_open_from: '2027-01-01', next_year_ready: true }) },
  { hotel_id: '5', name: 'KS Thử Năm', province_city: 'Nha Trang', ...label('EXPIRING', { pending_new_price: true }) },
  { hotel_id: '6', name: 'KS Thử Sáu', province_city: 'Nha Trang', ...label('OPEN_STALE', { price_open_from: '2025-06-01', next_year_ready: true }) },
  { hotel_id: '7', name: 'KS Thử Bảy', province_city: 'Nha Trang', ...label('NO_DATA') },
];

async function fakeDimo(t, { items = hotels, legacy = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push(Object.fromEntries(url.searchParams));
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'DimoKey ' + apiKey) return send(401, { detail: { error: 'KEY_INVALID', message: 'x' } });
    if (url.pathname !== '/api/integrations/v1/hotels') return send(404, { detail: { error: 'NOT_FOUND', message: 'x' } });
    let list = items;
    if (legacy) {
      // The DIMO build before labels: no price fields, filters ignored, any price_status accepted.
      const page = Number(url.searchParams.get('page') ?? 1);
      const perPage = Number(url.searchParams.get('per_page') ?? 20);
      const plain = items.map(({ hotel_id, name, province_city }) => ({ hotel_id, name, province_city, address: null, star_rating: 4 }));
      return send(200, { items: plain.slice((page - 1) * perPage, page * perPage), total: plain.length, page, per_page: perPage });
    }
    const status = url.searchParams.get('price_status');
    if (status) {
      const wanted = status.split(',');
      if (wanted.some(item => !PRICE_STATUSES.includes(item))) {
        return send(422, { detail: { error: 'INVALID_PRICE_STATUS', message: 'Trạng thái giá không hợp lệ.' } });
      }
      list = list.filter(item => wanted.includes(item.price_status));
    }
    const ready = url.searchParams.get('next_year_ready');
    if (ready) list = list.filter(item => String(item.next_year_ready) === ready);
    const page = Number(url.searchParams.get('page') ?? 1);
    const perPage = Number(url.searchParams.get('per_page') ?? 20);
    send(200, { items: list.slice((page - 1) * perPage, page * perPage), total: list.length, page, per_page: perPage });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  return { client: createDimoClient({ baseUrl, apiKey, retryDelayMs: 1 }), requests };
}

test('hotelPriceLabel copies every new field as DIMO sent it and is null for an older DIMO', () => {
  const read = hotelPriceLabel(hotels[0]);
  assert.deepEqual(read, {
    price_status: 'EXPIRING', known_status: true, price_label: 'Sắp hết giá', price_detail: 'Giá áp dụng đến 31/12/2026.',
    price_valid_until: '2026-12-31', price_open_from: null, price_last_end: null, price_next_from: null,
    next_year_ready: false, pending_new_price: false,
  });
  assert.equal(hotelPriceLabel({ hotel_id: '9', name: 'Cũ' }), null);
  const odd = hotelPriceLabel({ price_status: 'SOMETHING_NEW', price_label: 'Mới' });
  assert.equal(odd.price_status, 'SOMETHING_NEW');
  assert.equal(odd.known_status, false);
});

test('price_status filter accepts lists and rejects unknown values locally with INVALID_PRICE_STATUS', () => {
  assert.equal(priceStatusFilter(['EXPIRING', 'expired']), 'EXPIRING,EXPIRED');
  assert.equal(priceStatusFilter('EXPIRING, EXPIRED,EXPIRING'), 'EXPIRING,EXPIRED');
  assert.equal(priceStatusFilter(null), null);
  assert.throws(() => priceStatusFilter('EXPIRING,STALE'), error => error instanceof DimoApiError &&
    error.code === 'INVALID_PRICE_STATUS' && error.status === 422);
});

test('client sends price_status and next_year_ready, walks every page and stops on the last one', async t => {
  const { client, requests } = await fakeDimo(t);
  const all = await fetchAllHotels(client, { per_page: 3 });
  assert.equal(all.items.length, 7);
  assert.deepEqual(requests.map(r => r.page), ['1', '2', '3'], 'last page has 1 item and ends the walk');
  assert.equal(all.truncated, false);
  assert.deepEqual(countByPriceStatus(all.items), { CURRENT: 1, EXPIRING: 2, OPEN: 1, OPEN_STALE: 1, FUTURE_ONLY: 0, EXPIRED: 1, UNKNOWN: 0, NO_DATA: 1 });

  requests.length = 0;
  const exact = await fetchAllHotels(client, { per_page: 7 });
  assert.equal(exact.items.length, 7);
  assert.equal(requests.length, 1, 'a full last page that reaches total stops without an extra call');

  requests.length = 0;
  const notReady = await fetchAllHotels(client, { next_year_ready: false, price_status: 'EXPIRING,EXPIRED', per_page: 100 });
  assert.deepEqual(requests[0], { page: '1', per_page: '100', price_status: 'EXPIRING,EXPIRED', next_year_ready: 'false' });
  assert.deepEqual(notReady.items.map(item => item.hotel_id).sort(), ['1', '2', '5']);
});

test('DIMO 422 INVALID_PRICE_STATUS reaches the caller as a final error', async t => {
  const { client, requests } = await fakeDimo(t);
  await assert.rejects(client.searchHotels({ price_status: 'BOGUS' }), error => error instanceof DimoApiError &&
    error.code === 'INVALID_PRICE_STATUS' && error.status === 422);
  assert.equal(requests.length, 1, '422 is not retried');
});

test('needs-new-price list merges both queries, drops pending_new_price and never derives a label', async t => {
  const { client, requests } = await fakeDimo(t);
  const root = mkdtempSync(join(tmpdir(), 'dimo-price-labels-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); });
  const property = ensureProperty(db, { name: 'KS Thử Một', province_city: 'Đà Nẵng' });
  db.prepare(`INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?, 'hotel', 'LINKED', '1', ?)`)
    .run(propertyRef(property.property_key), new Date().toISOString());

  const result = await listHotelsNeedingNewPrices(client, { db, now: () => new Date('2026-12-05T00:00:00Z') });
  assert.deepEqual(result.items.map(item => item.hotel_id), ['2', '1', '6', '7'], 'ordered EXPIRED, EXPIRING, OPEN_STALE, NO_DATA');
  assert.equal(result.awaiting_approval, 1, 'hotel 5 has new prices waiting for DIMO approval');
  assert.ok(!result.items.some(item => item.pending_new_price));
  assert.equal(result.items.find(item => item.hotel_id === '1').price_detail, 'Giá áp dụng đến 31/12/2026.');
  assert.equal(result.items.find(item => item.hotel_id === '1').local.property_id, property.id);
  assert.equal(result.items.find(item => item.hotel_id === '2').local, null);
  assert.equal(result.fetched_at, '2026-12-05T00:00:00.000Z');
  assert.ok(requests.some(r => r.next_year_ready === 'false'));
  assert.ok(requests.some(r => r.price_status === 'EXPIRING,EXPIRED,OPEN_STALE'));

  const html = priceLabelsMarkup(result);
  assert.match(html, /Giá áp dụng đến 31\/12\/2026\./u);
  assert.match(html, /Sắp hết giá/u);
  assert.match(html, /bỏ qua 1 khách sạn có giá mới chờ DIMO duyệt/u);
  assert.doesNotMatch(html, /KS Thử Năm/u);
});

test('an older DIMO without price_status turns the list off with one notice and never treats all hotels as filtered', async t => {
  const { client, requests } = await fakeDimo(t, { legacy: true });
  assert.equal(await priceLabelsSupported(client), false);
  assert.deepEqual(requests.at(-1), { page: '1', per_page: '1' });
  requests.length = 0;
  const result = await listHotelsNeedingNewPrices(client, { now: () => new Date('2026-12-05T00:00:00Z') });
  assert.equal(result.supported, false);
  assert.equal(result.code, 'PRICE_LABELS_UNSUPPORTED');
  assert.equal(result.message, 'DIMO chưa ghi nhãn hạn giá: máy chủ DIMO chưa có bản mới.');
  assert.deepEqual(result.items, []);
  assert.equal(requests.length, 1, 'only the per_page=1 probe; no filtered walk over every hotel');
  const html = priceLabelsMarkup(result);
  // Production DIMO today: no error, just "DIMO chưa ghi nhãn".
  assert.match(html, /DIMO chưa ghi nhãn/u);
  assert.doesNotMatch(html, /role="alert"|notice error|undefined|null|price_status/u);
  assert.doesNotMatch(html, /<table/u);

  const { client: labelled } = await fakeDimo(t);
  assert.equal(await priceLabelsSupported(labelled), true);
  const { client: empty } = await fakeDimo(t, { items: [] });
  assert.equal(await priceLabelsSupported(empty), null, 'no hotel to tell from');
});

test('the list follows price_status only and shows price_label and price_detail exactly as DIMO words them, even after DIMO rewords them', async t => {
  const reworded = [
    // Same status, new wording after DIMO's fix: shown verbatim, still UNKNOWN.
    { hotel_id: '11', name: 'KS Nhãn Mới', province_city: 'Huế', ...label('UNKNOWN', { price_label: 'Chưa rõ hạn giá', price_detail: 'Có giá đã duyệt nhưng thiếu ngày.' }) },
    // Wording that reads like another status never moves a hotel: status wins over text.
    { hotel_id: '12', name: 'KS Chữ Lệch Hết', province_city: 'Huế', ...label('EXPIRED', { price_label: 'Còn giá', price_detail: 'Câu tùy DIMO.' }) },
    { hotel_id: '13', name: 'KS Chữ Lệch Còn', province_city: 'Huế', ...label('CURRENT', { price_label: 'Hết giá', next_year_ready: true }) },
    // Only pending prices, DIMO's new answer: NO_DATA with pending_new_price=true is left out.
    { hotel_id: '14', name: 'KS Chờ Duyệt', province_city: 'Huế', ...label('NO_DATA', { price_label: 'Chưa có giá',
      price_detail: 'Chưa có giá đã duyệt; có giá đang chờ duyệt.', pending_new_price: true }) },
  ];
  const { client } = await fakeDimo(t, { items: reworded });
  const result = await listHotelsNeedingNewPrices(client);
  assert.deepEqual(result.items.map(item => item.hotel_id), ['12', '11'], 'EXPIRED first, then UNKNOWN; CURRENT and pending hotels left out');
  assert.equal(result.awaiting_approval, 1);
  const unknown = result.items.find(item => item.hotel_id === '11');
  assert.equal(unknown.price_label, 'Chưa rõ hạn giá');
  assert.equal(unknown.price_detail, 'Có giá đã duyệt nhưng thiếu ngày.');
  assert.deepEqual(result.counts, { CURRENT: 0, EXPIRING: 0, OPEN: 0, OPEN_STALE: 0, FUTURE_ONLY: 0, EXPIRED: 1, UNKNOWN: 1, NO_DATA: 0 });

  const html = priceLabelsMarkup(result);
  assert.match(html, /Chưa rõ hạn giá/u);
  assert.match(html, /Có giá đã duyệt nhưng thiếu ngày\./u);
  assert.match(html, /data-price-hotel="12"[\s\S]*?badge error">Còn giá</u, 'EXPIRED keeps its colour while showing DIMO\'s own words');
  assert.doesNotMatch(html, /Thiếu ngày hiệu lực|KS Chữ Lệch Còn|KS Chờ Duyệt/u);
});
