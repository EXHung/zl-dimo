import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard.mjs';
import { openStore, setSetting } from '../src/database.mjs';
import { decideDimoPending, decideDimoPendingBatch, dimoNamespace, fetchDimoPending } from '../src/dimo-sync.mjs';
import { looksLikeCode } from '../frontend/friendly-text.mjs';
import { ensureProperty } from '../src/properties.mjs';
import { paths } from '../src/runtime.mjs';

// DIMO hid hotel h_an (a duplicate): it is gone from GET /hotels, but an older suggestion still names it.
// 150 hotels, so the kept one (h_giu) is only on the second page.
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-listed-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  const open = { dashboard: null };
  t.after(async () => {
    try { await open.dashboard?.close(); } catch {}
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  setSetting(db, 'dimo_connection', { base_url: 'http://127.0.0.1:9', scopes: [] });
  const namespace = dimoNamespace(db);
  const listed = [...Array.from({ length: 149 }, (_, i) => ({ hotel_id: 'h_' + i, name: 'KS Thử ' + i })), { hotel_id: 'h_giu', name: 'KS Giữ' }];
  const hotel = (pending_id, extra) => ({ pending_id, namespace, kind: 'hotel', ref: 'prop:' + pending_id, seen_rowversion: 1,
    incoming: { name: 'KS Thử' }, ...extra });
  const pending = [
    hotel('pd-chon', { reason: 'AMBIGUOUS', actions: ['SELECT_HOTEL', 'CREATE', 'SKIP'],
      candidates: [{ hotel_id: 'h_an', name: 'KS Đã Ẩn' }, { hotel_id: 'h_giu', name: 'KS Giữ' }] }),
    hotel('pd-trung', { reason: 'DUPLICATE', actions: ['OVERWRITE', 'LINK', 'SKIP'], dimo: { hotel_id: 'h_an', name: 'KS Đã Ẩn' } }),
  ];
  const calls = { decide: [], list: 0 };
  const client = {
    searchHotels: async ({ page, per_page }) => {
      calls.list++;
      return { items: listed.slice((page - 1) * per_page, page * per_page), total: listed.length, page, per_page };
    },
    getPending: async () => ({ items: pending }),
    listPromotions: async () => ({ items: [] }),
    decidePending: async (id, body) => {
      calls.decide.push([id, body]);
      return { results: [{ ref: 'prop:' + id, kind: 'hotel', result: body.action === 'SKIP' ? 'SKIPPED' : 'LINKED', dimo_id: body.dimo_hotel_id }] };
    },
    decidePendingBatch: async decisions => { calls.decide.push(['batch', decisions]); return { items: [] }; },
  };
  const secretStore = { read: async () => 'zlk_test.secret', has: async () => true };
  return { dirs, db, calls, open, secretStore, options: { clientFactory: () => client } };
}

const notListed = error => error.code === 'DIMO_HOTEL_NOT_LISTED' && /"KS Đã Ẩn" không có trong danh sách/u.test(error.dimoMessage) &&
  !looksLikeCode(error.dimoMessage) && !error.dimoMessage.includes('h_an');

test('a hotel missing from GET /hotels cannot be linked, picked by hand or from a suggestion, alone or in a batch', async t => {
  const { dirs, db, calls, secretStore, options } = setup(t);
  await fetchDimoPending(db, secretStore, options);
  const decide = (id, payload) => decideDimoPending(db, dirs, secretStore, id, payload, options);
  await assert.rejects(decide('pd-chon', { action: 'SELECT_HOTEL', dimo_hotel_id: 'h_an' }), notListed);
  await assert.rejects(decide('pd-trung', { action: 'LINK', seen_rowversion: 1 }), notListed);
  await assert.rejects(decide('pd-trung', { action: 'OVERWRITE', seen_rowversion: 1 }), notListed);
  await assert.rejects(decideDimoPendingBatch(db, dirs, secretStore, [{ pending_id: 'pd-trung', action: 'OVERWRITE' }], options), notListed);
  assert.deepEqual(calls.decide, [], 'nothing was sent to DIMO');

  // The kept hotel, on the second page, links as before; skipping needs no hotel list.
  assert.equal((await decide('pd-chon', { action: 'SELECT_HOTEL', dimo_hotel_id: 'h_giu' })).ok, true);
  const before = calls.list;
  assert.equal((await decide('pd-trung', { action: 'SKIP' })).ok, true);
  assert.equal(calls.list, before);
  assert.deepEqual(calls.decide.map(([id]) => id), ['pd-chon', 'pd-trung']);
});

test('CSV v3 refuses a typed hotel id that GET /hotels does not list and calls DIMO only when an id is typed', async t => {
  const { dirs, db, calls, open, secretStore, options } = setup(t);
  const property = ensureProperty(db, { name: 'Khách sạn Thử Mã', province_city: 'Đà Nẵng' });
  const propertyId = db.prepare('SELECT id FROM properties').get().id;
  assert.ok(property);
  const dashboard = open.dashboard = await startDashboard(dirs, { port: 0, dimoSecretStore: secretStore, dimoClientFactory: options.clientFactory });
  const url = new URL(dashboard.url);
  const post = async targetOverrides => {
    const response = await fetch(url.origin + '/api/dimo/v3-export', { method: 'POST',
      headers: { 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'), origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ propertyIds: [propertyId], ...(targetOverrides ? { targetOverrides } : {}) }) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await post()).status, 200);
  assert.equal(calls.list, 0);
  const refused = await post({ [propertyId]: { targetHotelId: 'h_an' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'DIMO_HOTEL_NOT_LISTED');
  assert.match(refused.body.message, /không có trong danh sách khách sạn của DIMO/u);
  assert.equal(refused.body.csv, undefined);
  assert.equal((await post({ [propertyId]: { targetHotelId: 'h_giu' } })).status, 200);
  assert.deepEqual(calls.decide, []);
});
