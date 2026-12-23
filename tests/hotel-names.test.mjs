import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dimoHotelHoldsMarkup } from '../frontend/dimo-ui.mjs';
import { openStore, setSetting } from '../src/database.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { collectPushData, pushToDimo } from '../src/dimo-sync.mjs';
import { exportHotelV3Csv } from '../src/dimo-v3-export.mjs';
import { answerHotelHold, dimoHotelHold, dimoHotelHolds, moveToKeptHotel, nameDistance, similarHotels } from '../src/hotel-names.mjs';
import { ensureProperty as ensureLocal } from '../src/properties.mjs';
import { withOffer } from './offer-hotel.mjs';
import { paths } from '../src/runtime.mjs';

// Every hotel here has an offer tied to it, so the push treats it as a hotel with something to show.
const ensureProperty = (db, input) => { const row = ensureLocal(db, input); withOffer(db, row.id); return row; };

test('hotel names are compared without accents, and different hotels of one chain stay apart', () => {
  for (const [left, right] of [['Sóng Xanh Tam Coc Resort', 'Sonng Xanh Tam Cốc Resort Ninh Bình'], ['Lá Phong Hạ Long Hotel', 'Lá Phong Hạ Long Bay Hotel'],
    ['Pulá Retreat', 'Pu Lá Retreat'], ['Khách sạn Hoa Mai Huế', 'Hoa Mai Hue Hotel']]) assert.notEqual(nameDistance(left, right), null, left);
  for (const [left, right] of [['Sóng Xanh Ninh Bình', 'Sóng Xanh Hạ Long'], ['Nam Hotel', 'Nama Hotel'], ['B15 Phố Thử', 'B16 Phố Thử'],
    ['Hoa Sen Luxury Ninh Bình', 'Hoa Sen Luxury Đà Nẵng'], ['Sóng Xanh Tam Cốc Ninh Bình', 'Sóng Xanh Hạ Long Quảng Ninh'],
    ['Hotel & Spa', 'Resort']]) assert.equal(nameDistance(left, right), null, left);
  // A name that only adds a place is the same name.
  for (const [left, right] of [['Cỏ May Hotel', 'Cỏ May Hotel Đà Lạt'], ['Nam Hotel', 'Nam Hotel Da Lat'], ['Breeze Tam Coc Resort', 'Breze Tam Cốc']])
    assert.equal(nameDistance(left, right), 0, left);
  const listed = [{ hotel_id: '1', name: 'Song Xanh Tam Cốc Resort Ninh Bình' }, { hotel_id: '2', name: 'Sóng Xanh Tam Cốc' }, { hotel_id: '3', name: 'Khác' }];
  assert.deepEqual(similarHotels('Sóng Xanh Tam Coc Resort', listed).map(item => item.id), ['2', '1']);
  assert.deepEqual(similarHotels('Sóng Xanh Tam Coc Resort', listed, { skip: [2] }).map(item => item.id), ['1']);
});

function setup(t, names) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-names-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  const open = { dashboard: null };
  t.after(async () => {
    try { await open.dashboard?.close(); } catch {}
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  setSetting(db, 'dimo_connection', { base_url: 'http://127.0.0.1:9', scopes: [] });
  const refs = names.map(name => 'prop:' + ensureProperty(db, { name, province_city: 'Ninh Bình' }).property_key);
  const dimo = { listed: [{ hotel_id: '901', name: 'Sóng Xanh Tam Cốc Resort Ninh Bình', province_city: 'Ninh Bình' }], sent: [], lists: 0 };
  const client = {
    searchHotels: async () => { dimo.lists++; return { items: dimo.listed, total: dimo.listed.length, page: 1, per_page: 100 }; },
    pushSync: async body => {
      dimo.sent.push(...body.hotels);
      return { run_id: 'run_1', counts: {}, pending: [], items: body.hotels.map(hotel => ({ ref: hotel.ref, kind: 'hotel',
        result: hotel.dimo_hotel_id ? 'LINKED' : 'CREATED', dimo_id: hotel.dimo_hotel_id ?? 'h_moi', message: 'Đã ghi' })) };
    },
    getPending: async () => ({ items: [] }),
    listPromotions: async () => ({ items: [] }),
  };
  const secretStore = { read: async () => 'zlk_test.secret', has: async () => true };
  const options = { clientFactory: () => client };
  t.db = db;
  return { dirs, db, refs, dimo, open, secretStore, options, push: (extra = {}) => pushToDimo(db, dirs, secretStore, { ...options, ...extra }) };
}

test('a new hotel named like one DIMO lists is not created until the operator picks, then links to the chosen one', async t => {
  const { db, dirs, refs: [near, fresh], dimo, push } = setup(t, ['Sóng Xanh Tam Coc Resort', 'Đồi Thông Mộc Châu']);
  const dry = await push({ dryRun: true });
  assert.deepEqual(dry.held.map(hold => [hold.ref, hold.dimo_id, hold.similar.map(item => item.id)]), [[near, null, ['901']]]);
  await push();
  assert.deepEqual([...new Set(dimo.sent.map(hotel => hotel.ref))], [fresh]);
  const exported = exportHotelV3Csv(db, db.prepare("SELECT id FROM properties WHERE name LIKE 'Sóng%'").get().id, {});
  assert.equal(exported.ok, false);
  assert.match(JSON.stringify(exported), /gần giống khách sạn đã có trên DIMO/u);

  const html = dimoHotelHoldsMarkup(dimoHotelHolds(db));
  assert.match(html, /data-hotel-id="901">Là mã 901/u);
  assert.match(html, /Là khách sạn khác/u);
  assert.doesNotMatch(html, /style=/u);
  assert.throws(() => answerHotelHold(db, { ref: near, hotelId: '999' }), /HOTEL_HOLD_NOT_FOUND/u);
  answerHotelHold(db, { ref: near, hotelId: '901' });
  assert.equal(collectPushData(db, dirs).hotels.find(hotel => hotel.ref === near).dimo_hotel_id, '901');
  dimo.sent.length = 0;
  assert.deepEqual((await push()).held, []);
  assert.equal(dimo.sent.find(hotel => hotel.ref === near).dimo_hotel_id, '901');
});

test('the operator can say that a similar name is another hotel; only a new similar name asks again', async t => {
  const { db, refs: [near], dimo, push } = setup(t, ['Sóng Xanh Tam Coc Resort']);
  await push();
  assert.equal(dimo.sent.length, 0);
  answerHotelHold(db, { ref: near });
  await push();
  assert.deepEqual(dimo.sent.map(hotel => [hotel.ref, hotel.dimo_hotel_id]), [[near, undefined]]);
  dimo.listed.push({ hotel_id: 'h_moi', name: 'Sóng Xanh Tam Coc Resort' });
  assert.deepEqual((await push()).held, []);
  const before = dimo.lists;
  await push();
  assert.equal(dimo.lists, before, 'a checked hotel needs no hotel list');
});

test('a hotel this tool already created next to a similar one gets nothing more until DIMO merges them', async t => {
  const { db, refs: [near], dimo, push } = setup(t, ['Sóng Xanh Tam Coc Resort']);
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','CREATED','h_moi','2026-12-11T00:00:00.000Z')").run(near);
  dimo.listed.push({ hotel_id: 'h_moi', name: 'Sóng Xanh Tam Coc Resort' });
  await push();
  assert.equal(dimo.sent.length, 0);
  assert.equal(dimoHotelHold(db, near).dimo_listed, true);
  assert.match(dimoHotelHoldsMarkup(dimoHotelHolds(db)), /báo DIMO mã đúng để gộp/u);
  assert.throws(() => answerHotelHold(db, { ref: near, hotelId: '901' }), /HOTEL_NEEDS_DIMO_MERGE/u);
  // DIMO hides the duplicate: the kept hotel can be picked and replaces the old link.
  dimo.listed.pop();
  await push();
  answerHotelHold(db, { ref: near, hotelId: '901' });
  await push();
  assert.deepEqual(dimo.sent.map(hotel => hotel.dimo_hotel_id), ['901']);
});

test('the three hotels DIMO created twice on 12/12 are held: another province, a place in the name, the same address', async t => {
  const { refs, dimo, push } = setup(t, []);
  dimo.listed.splice(0, dimo.listed.length,
    { hotel_id: '902', name: 'Coral Styles Vũng Tàu', province_city: 'Hồ Chí Minh', address: '17 Thùy Dương, Phường Vũng Tàu, TP Hồ Chí Minh' },
    { hotel_id: '903', name: 'Nam Hotel Da Lat', province_city: 'Lâm Đồng', address: '21 Hoa Đào, Phường Xuân Hương - Đà Lạt, Lâm Đồng' },
    { hotel_id: '900', name: 'Breze Tam Cốc', province_city: 'Ninh Bình' },
    { hotel_id: '901', name: 'Breeze Tam Cốc Ninh Bình', province_city: 'Ninh Bình' },
    { hotel_id: '50', name: 'Hoa Mai Tràng An', province_city: 'Ninh Bình', address: '5 Tràng An, Ninh Bình' });
  const add = hotel => refs.push('prop:' + ensureProperty(t.db, hotel).property_key);
  add({ name: 'coral Styles Vũng Tàu', province_city: 'Vũng Tàu', address: '17 Thuỳ Dương, Phường 2, Vũng Tàu' });
  add({ name: 'Nam Hotel', province_city: 'Đà Lạt', address: '21 Hoa Dao, Đà Lạt' });
  add({ name: 'Breeze Tam Coc Resort', province_city: 'Ninh Bình' });
  add({ name: 'Khách sạn Đồi Mây', province_city: 'Lâm Đồng', address: '21 Hoa Đào, Đà Lạt' });
  add({ name: 'Sóng Xanh Hạ Long', province_city: 'Quảng Ninh', address: '9 Hạ Long, Quảng Ninh' });
  const held = (await push()).held;
  assert.deepEqual(held.map(hold => [hold.name, hold.similar.map(item => item.id + (item.same_address ? '@' : ''))]), [
    ['coral Styles Vũng Tàu', ['902@']], ['Nam Hotel', ['903@']], ['Breeze Tam Coc Resort', ['901', '900']], ['Khách sạn Đồi Mây', ['903@']]]);
  assert.deepEqual(dimo.sent.map(hotel => hotel.name), ['Sóng Xanh Hạ Long']);
});

test('a hotel created before the rule change is looked at once more', async t => {
  const { db, refs: [len], dimo, push } = setup(t, ['Nam Hotel']);
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','CREATED','h_nam_hotel','2026-12-11T00:00:00.000Z')").run(len);
  setSetting(db, 'dimo_hotel_names_checked', { [len]: 'Nam Hotel' });
  dimo.listed.push({ hotel_id: 'h_nam_hotel', name: 'Nam Hotel' }, { hotel_id: '903', name: 'Nam Hotel Da Lat' });
  assert.deepEqual((await push()).held.map(hold => [hold.dimo_id, hold.dimo_listed, hold.similar.map(item => item.id)]), [['h_nam_hotel', true, ['903']]]);
});

test('moving to the kept id after DIMO hides a duplicate: sent under DIMO name and province; asks again if the kept id goes', async t => {
  const { db, refs: [len], dimo, push } = setup(t, ['Nam Hotel']);
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','LINKED','h_nam_hotel','2026-12-12T00:00:00.000Z')").run(len);
  dimo.listed.splice(0, dimo.listed.length, { hotel_id: '903', name: 'Nam Hotel Da Lat', province_city: 'Lâm Đồng' });
  assert.throws(() => moveToKeptHotel(db, { ref: len, hotelId: 'h_nam_hotel', listed: dimo.listed }), /DIMO_HOTEL_NOT_LISTED/u);
  moveToKeptHotel(db, { ref: len, hotelId: '903', listed: dimo.listed });
  await push();
  assert.deepEqual(dimo.sent.map(hotel => [hotel.dimo_hotel_id, hotel.name, hotel.province_city]), [['903', 'Nam Hotel Da Lat', 'Lâm Đồng']]);
  dimo.sent.length = 0;
  dimo.listed[0].name = 'Nam Hotel Đà Lạt';
  await push();
  assert.equal(dimo.sent[0].name, 'Nam Hotel Đà Lạt', 'the latest DIMO name');
  dimo.sent.length = 0;
  dimo.listed.splice(0, 1, { hotel_id: '904', name: 'Nam Hotel Da Lat', province_city: 'Lâm Đồng' });
  assert.deepEqual((await push()).held.map(hold => hold.similar.map(item => item.id)), [['904']]);
  assert.equal(dimo.sent.length, 0);
});

test('an agent answers a held hotel from the command line', async t => {
  const { dirs, db, refs: [near], push } = setup(t, ['Sóng Xanh Tam Coc Resort']);
  await push({ dryRun: true });
  db.close();
  const cli = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'dimo', ...args, '--data-dir', dirs.root]);
  const [held] = JSON.parse((await cli('holds')).stdout);
  assert.deepEqual([held.ref, held.similar.map(item => item.id)], [near, ['901']]);
  await assert.rejects(cli('hold', '--ref', near, '--hotel', '901'), /CONFIRMATION_REQUIRED|confirmed/u);
  await assert.rejects(cli('hold', '--ref', near, '--confirmed'), /HOLD_ANSWER_REQUIRED/u);
  await assert.rejects(cli('hold', '--ref', near, '--hotel', '999', '--confirmed'), /HOTEL_HOLD_NOT_FOUND/u);
  assert.deepEqual(JSON.parse((await cli('hold', '--ref', near, '--hotel', '901', '--confirmed')).stdout), { ref: near, same: '901' });
  assert.deepEqual(JSON.parse((await cli('holds')).stdout), []);
});

test('the dashboard saves the answer only for a hotel DIMO still lists', async t => {
  const { dirs, db, refs: [near], dimo, open, secretStore, options, push } = setup(t, ['Sóng Xanh Tam Coc Resort']);
  await push({ dryRun: true });
  const dashboard = open.dashboard = await startDashboard(dirs, { port: 0, dimoSecretStore: secretStore, dimoClientFactory: options.clientFactory });
  const url = new URL(dashboard.url);
  const headers = { 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'), origin: url.origin, 'content-type': 'application/json' };
  const answer = hotelId => fetch(url.origin + '/api/dimo/hotel-hold', { method: 'POST', headers, body: JSON.stringify({ ref: near, hotelId, confirmed: true }) });
  assert.equal((await (await fetch(url.origin + '/api/dimo/status', { headers })).json()).hotelHolds.length, 1);
  const [only] = dimo.listed.splice(0, 1, { hotel_id: '1', name: 'Khác' });
  assert.equal((await answer('901')).status, 409);
  dimo.listed.push(only);
  assert.equal((await answer('901')).status, 200);
  assert.equal(dimoHotelHold(db, near), null);
});
