import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { albumIssueLabels, parseAlbumUrl } from '../frontend/album-url.mjs';
import { albumFieldError, dimoPendingPageMarkup, dimoPushResultMarkup, driveConnectionMarkup, hotelAlbumMarkup, roomPhotosMarkup } from '../frontend/dimo-ui.mjs';
import { openStore, setSetting } from '../src/database.mjs';
import { createDimoClient } from '../src/dimo-client.mjs';
import { collectPushData, decideDimoPending, pushToDimo } from '../src/dimo-sync.mjs';
import { createDriveClient, DRIVE_SCOPE, driveSignIn, driveTokenProvider } from '../src/gdrive.mjs';
import { createImageWorker, hammingDistance, sniffImage } from '../src/photo-images.mjs';
import { ensureProperty } from '../src/properties.mjs';
import { codexRoomClassifier, roomPhotoPrompt } from '../src/room-photo-ai.mjs';
import { classifyAlbum, photoRef, ROOM_PHOTO_RULES_VERSION, editRoomPhotoPlan, loadRooms, NO_ROOM, planAlbum, refreshRoomPhotoStatus, roomPhotoState, scanAlbum,
  selectRoomPhotos, sendRoomPhotos, setPropertyAlbum } from '../src/room-photos.mjs';
import { paths, sha256 } from '../src/runtime.mjs';
import { withOffer } from './offer-hotel.mjs';
import { startDashboard } from '../src/dashboard.mjs';

const folderId = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const albumUrl = 'https://drive.google.com/drive/folders/' + folderId;
const driveToken = 'ya29.synthetic-drive-token-abcdef';
const apiKey = 'zlk_0123456789abcdef.synthetic-secret-value';

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-photos-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { root, dirs, db };
}

// Synthetic pictures: a PNG painted by a small function (no partner photos anywhere in the tests).
function png(width, height, paint) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) raw.set(paint(x, y), y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const stripes = (seed, width = 640, height = 480) => png(width, height, (x, y) => [(x * seed) % 256, (y * (seed + 3)) % 256, ((x + y) * 7) % 256]);
// A HEIC header (ftyp + ispe) is enough for the format check; the stand-in image tools "convert" it.
function heic(width, height) {
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic', 'ascii'), Buffer.alloc(4), Buffer.from('mif1heic', 'ascii')]);
  const ispe = Buffer.alloc(20);
  ispe.writeUInt32BE(20, 0); ispe.write('ispe', 4, 'ascii'); ispe.writeUInt32BE(width, 12); ispe.writeUInt32BE(height, 16);
  return Buffer.concat([ftyp, ispe, Buffer.from('synthetic-heic-body')]);
}
function jpegHeader(width, height, tag) {
  const sof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03]);
  return Buffer.concat([sof, Buffer.alloc(14), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
}
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

// Image checks without Chrome: size from the header, hash and sharpness chosen per test file.
function fakeImages(traits = new Map()) {
  const calls = { inspect: 0, jpeg: 0 };
  return {
    calls,
    async inspect(bytes, format) {
      calls.inspect++;
      const size = sniffImage(bytes);
      const trait = traits.get(sha256(bytes)) ?? {};
      return { width: size.width, height: size.height, sharpness: trait.sharpness ?? 100, brightness: trait.brightness ?? 128,
        phash: trait.phash ?? sha256(bytes).slice(0, 16), thumb: Buffer.from('thumb-' + format) };
    },
    async toJpeg(bytes) {
      calls.jpeg++;
      const size = sniffImage(bytes);
      return jpegHeader(Math.min(size.width ?? 800, 4000), Math.min(size.height ?? 600, 4000), 'jpeg-of-' + sha256(bytes).slice(0, 8));
    },
    async close() {},
  };
}

// Drive v3 stand-in: folders and files by id, list with q="'<id>' in parents and trashed = false", media download.
function fakeDrive(tree, { limits = [] } = {}) {
  const state = { downloads: [], lists: 0, auth: new Set(), keys: [], metadata: [] };
  const fetchImpl = async (url, init) => {
    state.auth.add(init.headers.Authorization);
    const parsed = new URL(url);
    const limit = limits.shift();
    if (limit) return new Response(JSON.stringify(limit.body ?? {}), { status: limit.status, headers: limit.headers ?? {} });
    if (parsed.pathname === '/drive/v3/files') {
      state.lists++;
      const parent = /'([^']+)' in parents/u.exec(parsed.searchParams.get('q'))[1];
      const files = (tree[parent] ?? []).map(({ bytes, ...file }) => ({ ...file, ...(bytes ? { size: String(file.size ?? bytes.length), md5Checksum: md5(bytes) } : {}) }));
      return Response.json({ files });
    }
    const id = decodeURIComponent(parsed.pathname.split('/').pop());
    const file = Object.values(tree).flat().find(item => item.id === id);
    if (parsed.searchParams.get('alt') !== 'media') {
      state.metadata.push(id);
      if (!tree[id] && !file) return Response.json({ error: { code: 404, message: 'File not found' } }, { status: 404 });
      return Response.json({ id, name: file?.name, mimeType: tree[id] ? 'application/vnd.google-apps.folder' : file.mimeType,
        ...(file?.bytes ? { size: String(file.bytes.length) } : {}), trashed: false });
    }
    state.downloads.push(id);
    if (init.headers['X-Goog-Drive-Resource-Keys']) state.keys.push(init.headers['X-Goog-Drive-Resource-Keys']);
    return new Response(file.bytes, { status: 200, headers: { 'content-length': String(file.bytes.length) } });
  };
  return { state, fetchImpl };
}

const rooms = (extra = {}) => ({
  hotel_id: 'h_test', name: 'Khách sạn Sông Xanh', status: 'ACTIVE', gdrive_album_url: albumUrl, max_photos: 6, max_pending_per_room: 12,
  rooms: [
    { room_name: 'Deluxe Garden View', source: 'SALES_PAGE', on_sales_page: true, visible_count: 1, pending_count: 0, free_slots: 5, pending_slots: 12 },
    { room_name: 'Suite Ocean', source: 'CONTRACT_ROOM', on_sales_page: false, visible_count: 1, pending_count: 2, free_slots: 3, pending_slots: 2 },
  ],
  sent: [],
  ...extra,
});

function hotel(db) {
  const property = ensureProperty(db, { name: 'Khách sạn Sông Xanh', province_city: 'Đà Nẵng' });
  withOffer(db, property.id);
  setPropertyAlbum(db, { id: property.id, gdrive_album_url: albumUrl + '?usp=sharing', confirmed: true });
  return property.id;
}

test('album links follow DIMO v3: Drive folders only, canonical form, resourcekey kept', () => {
  assert.deepEqual(parseAlbumUrl(albumUrl + '/?usp=sharing'), { url: albumUrl, folderId, resourceKey: null });
  assert.deepEqual(parseAlbumUrl('https://drive.google.com/drive/u/1/folders/' + folderId + '?resourcekey=0-AbC_d&usp=drive_link'),
    { url: albumUrl + '?resourcekey=0-AbC_d', folderId, resourceKey: '0-AbC_d' });
  const issue = value => parseAlbumUrl(value).issue;
  assert.equal(issue('https://drive.google.com/file/d/' + folderId + '/view'), 'album_url_file');
  assert.equal(issue('https://docs.google.com/document/d/' + folderId + '/edit'), 'album_url_docs');
  assert.equal(issue('https://photos.app.goo.gl/AbCdEf123'), 'album_url_photos');
  assert.equal(issue('https://photos.google.com/share/AbCdEf'), 'album_url_photos');
  assert.equal(issue('https://bit.ly/3abcd'), 'album_url_short_link');
  assert.equal(issue('https://goo.gl/abcd'), 'album_url_short_link');
  assert.equal(issue('https://drive.example.com/drive/folders/' + folderId), 'album_url_not_drive');
  assert.equal(issue('http://drive.google.com/drive/folders/' + folderId), 'album_url_invalid');
  assert.equal(issue('https://drive.google.com/drive/folders/short'), 'album_url_not_folder');
  assert.equal(issue('https://drive.google.com/drive/folders/' + 'a'.repeat(201)), 'album_url_not_folder');
  assert.equal(issue(albumUrl + '?x=' + 'a'.repeat(4000)), 'album_url_too_long');
  assert.equal(albumFieldError(''), null);
  assert.equal(albumFieldError('https://drive.google.com/file/d/' + folderId + '/view'), albumIssueLabels.album_url_file);
});

test('the push sends gdrive_album_url only when set, and every album_result is kept and shown', async t => {
  const { dirs, db } = store(t);
  const propertyId = hotel(db);
  const other = ensureProperty(db, { name: 'Khách sạn Đồi Thông', province_city: 'Đà Lạt' });
  withOffer(db, other.id);
  assert.throws(() => setPropertyAlbum(db, { id: other.id, gdrive_album_url: 'https://docs.google.com/document/d/' + folderId, confirmed: true }),
    /ALBUM_URL_DOCS/u);
  const data = collectPushData(db, dirs);
  const withAlbum = data.hotels.find(item => item.name === 'Khách sạn Sông Xanh');
  const without = data.hotels.find(item => item.name === 'Khách sạn Đồi Thông');
  assert.equal(withAlbum.gdrive_album_url, albumUrl);
  assert.equal('gdrive_album_url' in without, false, 'an empty album is left out, not null or ""');

  const refs = data.hotels.map(item => item.ref);
  let pending = [];
  const fake = {
    pushSync: async payload => {
      assert.equal(payload.hotels.find(item => item.ref === withAlbum.ref).gdrive_album_url, albumUrl);
      pending = [{ pending_id: 'pd-a', namespace: payload.namespace, kind: 'hotel_album', ref: withAlbum.ref, reason: 'ALBUM_CHANGED',
        actions: ['OVERWRITE', 'SKIP'], seen_rowversion: 9, incoming: { gdrive_album_url: albumUrl },
        dimo: { hotel_id: 'h_test', name: 'Sông Xanh', gdrive_album_url: 'https://drive.google.com/drive/folders/0OldFolderId123456' },
        message: 'Đổi link album sẽ làm ảnh trong album cũ ngừng hiện trên trang khách sạn.' }];
      return { run_id: 'run-a', counts: { hotels_created: 2 }, pending, items: [
        { ref: withAlbum.ref, kind: 'hotel', result: 'CREATED', dimo_id: 'h_test', album_result: 'PENDING', album_pending_id: 'pd-a' },
        { ref: without.ref, kind: 'hotel', result: 'CREATED', dimo_id: 'h_two' }] };
    },
    decidePending: async (id, body) => {
      assert.deepEqual(body, { action: 'OVERWRITE', seen_rowversion: 9 });
      pending = [];
      return { results: [{ ref: withAlbum.ref, kind: 'hotel_album', result: 'OVERWRITTEN', dimo_id: 'h_test', message: 'Đã đổi link album' }] };
    },
    getPending: async () => ({ items: pending }),
    searchHotels: async () => ({ items: [], total: 0, page: 1, per_page: 100 }),
    listPromotions: async () => ({ items: [] }),
  };
  const options = { clientFactory: () => fake };
  const secretStore = { read: async () => apiKey };
  const run = await pushToDimo(db, dirs, secretStore, options);
  const row = ref => ({ ...db.prepare('SELECT kind,result,album_result,album_pending_id FROM dimo_item_results WHERE ref=?').get(ref) });
  assert.deepEqual(row(withAlbum.ref), { kind: 'hotel', result: 'CREATED', album_result: 'PENDING', album_pending_id: 'pd-a' });
  assert.deepEqual(refs.length, 2);

  const page = dimoPendingPageMarkup({ items: run.pending }, { tab: 'hotel' });
  assert.match(page, /Album ảnh Google Drive/u);
  assert.match(page, /Đổi link album sẽ làm ảnh trong album cũ ngừng hiện trên trang khách sạn\./u, 'DIMO message is shown word for word');
  assert.match(page, /data-rowversion="9"/u);
  assert.doesNotMatch(page, /data-pending-select="pd-a"/u, 'an album change is never part of a batch overwrite');

  await decideDimoPending(db, dirs, secretStore, 'pd-a', { action: 'OVERWRITE', seen_rowversion: 9 }, options);
  assert.deepEqual(row(withAlbum.ref), { kind: 'hotel', result: 'CREATED', album_result: 'OVERWRITTEN', album_pending_id: null });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dimo_item_results').get().n, 2, 'the album decision does not become a row of its own');

  const summary = dimoPushResultMarkup({ counts: {}, items: [
    { ref: 'a', kind: 'hotel', result: 'CREATED', album_result: 'SET' },
    { ref: 'b', kind: 'hotel', result: 'UNCHANGED', album_result: 'UNCHANGED' },
    { ref: 'c', kind: 'hotel', result: 'CREATED', album_result: 'NOT_DRIVE_FOLDER', warnings: ['ALBUM_URL_NOT_DRIVE_FOLDER'] },
    { ref: 'd', kind: 'hotel', result: 'CREATED', album_result: 'PENDING', album_pending_id: 'x' }] });
  assert.match(summary, /1 link album ảnh Google Drive đã ghi/u);
  assert.match(summary, /DIMO không nhận 1 link album/u);
  assert.match(summary, /1 mục chờ bạn xác nhận/u);
  const card = hotelAlbumMarkup({ id: propertyId, gdrive_album_url: albumUrl, dimo: { album_result: 'NOT_DRIVE_FOLDER' } });
  assert.match(card, /không phải thư mục Drive/u);
  assert.match(card, /data-room-photos="/u);
});

test('the Drive album is read three levels deep, images only, downloaded once and paused on rate limits', async t => {
  const { dirs, db } = store(t);
  const propertyId = hotel(db);
  const deluxe = stripes(3);
  const tree = {
    [folderId]: [
      { id: 'fold-deluxe', name: 'Deluxe Garden View', mimeType: 'application/vnd.google-apps.folder' },
      { id: 'f-lobby', name: 'lobby.png', mimeType: 'image/png', bytes: stripes(5), resourceKey: '0-lobbyKey' },
      { id: 'f-pdf', name: 'bang-gia.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.4') },
      { id: 'f-doc', name: 'Ghi chú', mimeType: 'application/vnd.google-apps.document' },
      { id: 'f-big', name: 'panorama.jpg', mimeType: 'image/jpeg', size: 41 * 1024 * 1024, bytes: Buffer.from('not read') },
    ],
    'fold-deluxe': [{ id: 'f-d1', name: 'deluxe-1.png', mimeType: 'image/png', bytes: deluxe },
      { id: 'fold-l2', name: 'Phòng tắm', mimeType: 'application/vnd.google-apps.folder' }],
    'fold-l2': [{ id: 'f-bath', name: 'bath.png', mimeType: 'image/png', bytes: stripes(7) },
      { id: 'fold-l3', name: 'Cấp 3', mimeType: 'application/vnd.google-apps.folder' }],
    'fold-l3': [{ id: 'f-l3', name: 'deep.png', mimeType: 'image/png', bytes: stripes(9) },
      { id: 'fold-l4', name: 'Cấp 4', mimeType: 'application/vnd.google-apps.folder' }],
    'fold-l4': [{ id: 'f-l4', name: 'too-deep.png', mimeType: 'image/png', bytes: stripes(11) }],
  };
  const sleeps = [];
  const drive = fakeDrive(tree, { limits: [
    { status: 429, headers: { 'retry-after': '2' } },
    { status: 403, body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } },
  ] });
  const client = createDriveClient({ token: driveTokenProvider({ env: { DIMO_GDRIVE_ACCESS_TOKEN: driveToken } }),
    fetchImpl: drive.fetchImpl, sleep: async ms => { sleeps.push(ms); } });
  const images = fakeImages();
  const first = await scanAlbum(db, dirs, { propertyId, drive: client, images });
  assert.deepEqual(sleeps, [2000, 2000], 'waits Retry-After on 429, then backs off on a 403 rate limit');
  assert.deepEqual([...drive.state.auth], ['Bearer ' + driveToken]);
  const rows = db.prepare('SELECT file_id,folder_path,local_status,md5 FROM room_photos ORDER BY file_id').all().map(row => ({ ...row }));
  assert.deepEqual(rows.map(row => row.file_id), ['f-bath', 'f-big', 'f-d1', 'f-l3', 'f-lobby'], 'level 4, PDF and Docs are left out');
  assert.equal(rows.find(row => row.file_id === 'f-l3').folder_path, 'Deluxe Garden View / Phòng tắm / Cấp 3');
  assert.equal(rows.find(row => row.file_id === 'f-big').local_status, 'too_large');
  assert.equal(rows.find(row => row.file_id === 'f-d1').md5, md5(deluxe));
  assert.equal(drive.state.downloads.includes('f-big'), false, 'over 40 MB is never downloaded');
  assert.equal(first.downloaded, 4);
  assert.deepEqual(drive.state.keys, ['f-lobby/0-lobbyKey'], 'a file shared with a resource key is downloaded with it');
  assert.equal(db.prepare("SELECT resource_key FROM room_photos WHERE file_id='f-lobby'").get().resource_key, '0-lobbyKey');

  const again = await scanAlbum(db, dirs, { propertyId, drive: client, images });
  assert.equal(again.downloaded, 0);
  assert.equal(again.cached, 4);
  assert.equal(drive.state.downloads.length, 4, 'same md5Checksum: not downloaded again');

  // The account lost access to the album (Drive answers 404 for the folder and an empty list for its children):
  // the scan stops with an error and the photos already listed stay as they are.
  const unshared = createDriveClient({ token: driveTokenProvider({ env: { DIMO_GDRIVE_ACCESS_TOKEN: driveToken } }),
    fetchImpl: fakeDrive({}).fetchImpl, sleep: async () => {} });
  await assert.rejects(scanAlbum(db, dirs, { propertyId, drive: unshared, images }), { code: 'DRIVE_NOT_FOUND' });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM room_photos WHERE local_status='gone'").get().n, 0, 'no photo is marked gone');
  const notFolder = fakeDrive({ ...tree });
  await assert.rejects(createDriveClient({ token: async () => driveToken, fetchImpl: notFolder.fetchImpl })
    .listImages('f-d1'), { code: 'DRIVE_NOT_FOLDER' });

  tree['fold-deluxe'][0].bytes = stripes(13);
  const changed = await scanAlbum(db, dirs, { propertyId, drive: client, images });
  assert.equal(changed.downloaded, 1);
  assert.deepEqual(drive.state.downloads.slice(4), ['f-d1']);
  assert.equal(existsSync(join(dirs.root, 'photo-cache', 'originals', sha256(stripes(13)))), true);
});

test('the Drive client lists the files a partner shared in a folder and reads a link to one file', async () => {
  const pdf = Buffer.from('%PDF-1.4 bảng giá 2027');
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const drive = fakeDrive({
    shared: [{ id: 'p1', name: 'Bảng giá 2027.pdf', mimeType: 'application/pdf', bytes: pdf },
      { id: 'g1', name: 'Giá online', mimeType: 'application/vnd.google-apps.spreadsheet' },
      { id: 'i1', name: 'bang-gia.jpg', mimeType: 'image/jpeg', bytes: Buffer.from('jpg') },
      { id: 'mice', name: 'MICE', mimeType: 'application/vnd.google-apps.folder' }],
    mice: [{ id: 'w1', name: 'Hợp đồng.docx', mimeType: docx, bytes: Buffer.from('PK') }],
  });
  const client = createDriveClient({ token: async () => driveToken, fetchImpl: drive.fetchImpl });
  assert.deepEqual((await client.listFiles('shared')).map(file => [file.id, file.folderPath.join(' / ')]),
    [['p1', ''], ['i1', ''], ['w1', 'MICE']], 'Google Sheets have no original file and are left out');
  const info = await client.fileInfo('p1');
  assert.deepEqual([info.name, info.mimeType, info.size], ['Bảng giá 2027.pdf', 'application/pdf', pdf.length]);
  assert.deepEqual(await client.download(info), pdf);
  await assert.rejects(client.fileInfo('mice'), { code: 'DRIVE_NOT_FILE' });
  await assert.rejects(client.fileInfo('gone'), { code: 'DRIVE_NOT_FOUND' });
});

async function labelledAlbum(t, { sentRooms = {} } = {}) {
  const { dirs, db } = store(t);
  const propertyId = hotel(db);
  const files = {};
  const traits = new Map();
  const add = (folder, id, name, bytes, trait = {}) => {
    (files[folder] ??= []).push({ id, name, mimeType: name.endsWith('.heic') ? 'image/heic' : 'image/png', bytes });
    traits.set(sha256(bytes), trait);
  };
  const tree = { [folderId]: [{ id: 'fd', name: 'Deluxe Garden View', mimeType: 'application/vnd.google-apps.folder' },
    { id: 'fs', name: 'Suite Ocean', mimeType: 'application/vnd.google-apps.folder' }] };
  add('fd', 'd1', 'deluxe-1.png', stripes(21), { phash: 'ffff0000ffff0000', sharpness: 300 });
  add('fd', 'd2', 'deluxe-2.png', stripes(22), { phash: '0f0f0f0f0f0f0f0f' });
  add('fd', 'd3', 'deluxe-3.png', stripes(23), { phash: 'ffff0000ffff0001', sharpness: 80 });
  add('fd', 'd4', 'deluxe-4.png', stripes(24), { phash: '00ff00ff00ff00ff' });
  add('fd', 'd5', 'deluxe-5.heic', heic(4032, 3024), { phash: 'aaaa5555aaaa5555' });
  add('fd', 'd6', 'deluxe-6.png', stripes(26, 480, 640), { phash: '5555aaaa5555aaaa' });
  add('fs', 's1', 'suite-1.png', stripes(31), { phash: '1111222233334444' });
  add('fs', 's2', 'suite-2.png', stripes(32), { phash: '9999888877776666' });
  add('fs', 's3', 'suite-3.png', stripes(33), { phash: '1234123412341234' });
  add('fs', 'sx', 'deluxe-like.png', stripes(34), { phash: '4321432143214321' });
  add(folderId, 'lobby', 'lobby.png', stripes(41), { phash: 'abcdabcdabcdabcd' });
  add(folderId, 'bath', 'bath.png', stripes(42), { phash: 'dcbadcbadcbadcba' });
  add(folderId, 'tiny', 'tiny.png', stripes(43, 300, 200), { phash: '0000ffff0000ffff' });
  const { [folderId]: rootFiles, ...folders } = files;
  tree[folderId].push(...rootFiles);
  Object.assign(tree, folders);
  const drive = fakeDrive(tree);
  const images = fakeImages(traits);
  await scanAlbum(db, dirs, { propertyId, drive: createDriveClient({ token: async () => driveToken, fetchImpl: drive.fetchImpl }), images });
  // Stand-in for the AI, answering by file name.
  const answers = {
    'deluxe-1.png': ['Deluxe Garden View', 0.95, 'room_overview', 'Giường đôi, cửa sổ nhìn vườn'],
    'deluxe-2.png': ['Deluxe Garden View', 0.79, 'room', 'Có thể là Deluxe'],
    'deluxe-3.png': ['Deluxe Garden View', 0.9, 'room_overview', 'Gần giống deluxe-1'],
    'deluxe-4.png': ['Deluxe Garden View', 0.88, 'room', 'Góc bàn làm việc'],
    'deluxe-5.heic': ['Deluxe Garden View', 0.9, 'room', 'Toàn cảnh phòng'],
    'deluxe-6.png': ['Phòng Deluxe Hướng Vườn', 0.99, 'room_overview', 'Tên tự đặt'],
    'suite-1.png': ['Suite Ocean', 0.92, 'room_overview', 'Phòng khách và ban công'],
    'suite-2.png': ['Suite Ocean', 0.91, 'room', 'Bồn tắm nhìn biển'],
    'suite-3.png': ['Suite Ocean', 0.9, 'detail', 'Chi tiết'],
    'deluxe-like.png': ['Deluxe Garden View', 0.93, 'room_overview', 'Nội dung giống Deluxe'],
    'lobby.png': [NO_ROOM, 0.97, 'common_area', 'Sảnh lễ tân'],
    'bath.png': ['Deluxe Garden View', 0.85, 'bathroom', 'Phòng tắm'],
  };
  const asked = [];
  const classify = async ({ rooms: names, photos }) => {
    asked.push(...photos.map(photo => photo.file));
    assert.deepEqual(names, ['Deluxe Garden View', 'Suite Ocean']);
    return photos.map(photo => {
      const [label, confidence, scene, reason] = answers[photo.file];
      return { id: photo.id, label, confidence, scene, reason, blurry_or_dark: false };
    });
  };
  const snapshot = rooms(sentRooms);
  await classifyAlbum(db, dirs, { propertyId, rooms: snapshot, classify });
  return { dirs, db, propertyId, snapshot, asked, images };
}

test('the AI labels are checked and only the best photos within the free slots are proposed', async t => {
  const sent = [{ room_name: 'Deluxe Garden View', status: 'PENDING', photo_id: 'p-old', ref: 'drive:d4', source_sha256: 'x', reason: null }];
  const { db, propertyId, snapshot, asked } = await labelledAlbum(t, { sentRooms: { sent } });
  assert.equal(asked.includes('tiny.png'), false, 'a photo under 400 px never reaches the AI');
  const row = name => db.prepare('SELECT * FROM room_photos WHERE name=?').get(name);
  assert.equal(row('deluxe-6.png').ai_label, NO_ROOM, 'an invented room name becomes KHONG_XEP');
  assert.match(row('deluxe-6.png').ai_reason, /không có trong danh sách/u);
  assert.equal(row('deluxe-5.heic').converted, 1);
  assert.equal(row('tiny.png').local_status, 'too_small');

  const all = db.prepare('SELECT * FROM room_photos WHERE property_id=?').all(propertyId);
  const { proposed, excluded } = selectRoomPhotos(all, snapshot);
  const pick = proposed.map(item => item.row.name + ' → ' + item.room_name).sort();
  assert.deepEqual(pick, ['deluxe-1.png → Deluxe Garden View', 'deluxe-5.heic → Deluxe Garden View',
    'suite-1.png → Suite Ocean', 'suite-2.png → Suite Ocean']);
  const why = name => excluded.find(item => item.row.name === name)?.reason;
  assert.match(why('deluxe-2.png'), /dưới 0.8/u);
  assert.match(why('deluxe-3.png'), /gần trùng ảnh "deluxe-1.png"/u, 'the sharper twin is kept');
  assert.match(why('deluxe-like.png'), /Tên thư mục\/tệp chỉ "Suite Ocean"/u, 'folder and picture disagree');
  assert.match(why('lobby.png'), /Sảnh lễ tân/u);
  assert.match(why('bath.png'), /ngoài thư mục/u);
  assert.match(why('suite-3.png'), /Khu chung|chỗ trống|chi tiết/u);
  assert.match(why('suite-3.png'), /chỉ còn 2 chỗ trống/u, 'pending_slots (2) caps Suite Ocean below its free_slots (3)');
  assert.equal(proposed.some(item => item.row.name === 'deluxe-4.png'), false, 'a photo listed in sent is never proposed again');
  for (const item of proposed) assert.ok(snapshot.rooms.some(room => room.room_name === item.room_name));
  // Landscape photos of the room come before details.
  assert.equal(proposed.filter(item => item.room_name === 'Suite Ocean')[0].row.name, 'suite-1.png');

  planAlbum(db, propertyId, snapshot);
  setSetting(db, 'room_photo_rooms:' + propertyId, snapshot);
  assert.throws(() => editRoomPhotoPlan(db, { id: row('lobby.png').id, room_name: 'Lobby' }), /ROOM_NOT_IN_DIMO_LIST/u);
  editRoomPhotoPlan(db, { id: row('lobby.png').id, room_name: 'Suite Ocean', note: 'Người vận hành chọn' });
  editRoomPhotoPlan(db, { id: row('deluxe-5.heic').id, room_name: null });
  planAlbum(db, propertyId, snapshot);
  const plan = name => ({ ...db.prepare('SELECT plan_state,plan_room,plan_by FROM room_photos WHERE name=?').get(name) });
  assert.deepEqual(plan('lobby.png'), { plan_state: 'chosen', plan_room: 'Suite Ocean', plan_by: 'operator' });
  assert.equal(plan('deluxe-5.heic').plan_state, 'excluded');
  assert.equal(plan('suite-2.png').plan_state, 'excluded', 'the operator choice takes one of the two Suite slots');
  const markup = roomPhotosMarkup(roomPhotoState(db, propertyId, { scopes: ['hotels:write'] }));
  assert.match(markup, /Khóa DIMO thiếu quyền photos:write/u);
  assert.match(markup, /data-photo-task="send" disabled/u);
  assert.match(markup, /Sẽ gửi \(3\)/u);
  assert.match(markup, /Không xếp \/ không gửi/u);
});

test('new AI sorting rules sort every unsent photo again, and the operator\'s own choices stay', async t => {
  const { dirs, db, propertyId, snapshot, asked } = await labelledAlbum(t);
  const row = name => db.prepare('SELECT * FROM room_photos WHERE name=?').get(name);
  editRoomPhotoPlan(db, { id: row('lobby.png').id, room_name: null, note: 'Người vận hành bỏ' });
  const first = asked.length;
  const again = [];
  const classify = async ({ photos }) => { again.push(...photos.map(photo => photo.file)); return []; };
  await classifyAlbum(db, dirs, { propertyId, rooms: snapshot, classify });
  assert.deepEqual(again, [], 'same rooms and rules: nothing is asked again');
  // Labels made under older rules (the hash did not hold the rules version yet).
  setSetting(db, 'room_photo_rooms_hash:' + propertyId, sha256(JSON.stringify(snapshot.rooms.map(room => room.room_name))));
  await classifyAlbum(db, dirs, { propertyId, rooms: snapshot, classify });
  assert.equal(again.length, first - 1, 'every photo is asked again except the one the operator decided');
  assert.equal(again.includes('lobby.png'), false);
  assert.equal(row('lobby.png').plan_by, 'operator');
  assert.equal(ROOM_PHOTO_RULES_VERSION >= 2, true);
});

// DIMO stand-in over a real createDimoClient: the photo endpoints receive the real multipart body.
function fakeDimo({ scopes = ['hotels:write', 'photos:write'], script = {}, snapshot = rooms() } = {}) {
  const state = { posts: [], gets: 0, uploads: new Map(), roomsSnapshot: snapshot };
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/me')) return Response.json({ key_id: 'zlk_0123456789abcdef', scopes });
    if (path.endsWith('/rooms')) { state.gets++; return Response.json(state.roomsSnapshot); }
    assert.ok(path.endsWith('/hotels/h_test/room-photos'));
    const form = init.body;
    const fields = [...form.keys()];
    const file = form.get('file');
    const bytes = Buffer.from(await file.arrayBuffer());
    const entry = { fields, ref: form.get('ref'), room: form.get('room_name'), sha: form.get('source_sha256'), bytes, type: file.type,
      verification: form.get('verification'),
      filename: file.name, source_url: form.get('source_url'), note: form.get('note') };
    state.posts.push(entry);
    const next = script[entry.ref]?.shift();
    if (next === 'network') throw new TypeError('fetch failed');
    if (next === 'network-after-save') { state.uploads.set(entry.ref, entry); throw new TypeError('socket hang up'); }
    if (next) {
      next.after?.(state);
      return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.headers ?? {} });
    }
    const duplicate = state.uploads.has(entry.ref);
    state.uploads.set(entry.ref, entry);
    return Response.json({ result: duplicate ? 'DUPLICATE' : 'RECEIVED', photo_id: 'ph-' + entry.ref.slice(6), room_name: entry.room,
      status: 'PENDING', message: duplicate ? 'Ảnh đã có' : 'Đã nhận, chờ duyệt' });
  };
  return { state, fetchImpl };
}
const error = (status, code, message, extra = {}) => ({ status, body: { detail: { error: code, message, ...extra } } });

test('photos go one by one as multipart with seven fields; a key without photos:write sends nothing', async t => {
  const { dirs, db, propertyId, snapshot, images } = await labelledAlbum(t);
  planAlbum(db, propertyId, snapshot);
  const sleeps = [];
  const denied = fakeDimo({ scopes: ['hotels:write'] });
  const client = fetchImpl => createDimoClient({ baseUrl: 'http://127.0.0.1:8100', apiKey, fetchImpl, retryDelayMs: 10,
    sleep: async ms => { sleeps.push(ms); } });
  await assert.rejects(sendRoomPhotos(db, dirs, { propertyId, client: client(denied.fetchImpl), hotelId: 'h_test', images }), /PHOTOS_SCOPE_MISSING/u);
  assert.equal(denied.state.posts.length + denied.state.gets, 0, 'no photo endpoint is called without the scope');

  const dimo = fakeDimo({ script: {
    'drive:d1': [{ status: 429, headers: { 'retry-after': '7' }, body: {} }],
    'drive:s1': ['network-after-save'],
  } });
  db.prepare("UPDATE room_photos SET resource_key='0-key_d5' WHERE file_id='d5'").run();
  db.prepare("UPDATE room_photos SET plan_note=NULL, ai_reason='' WHERE file_id='s2'").run();
  const result = await sendRoomPhotos(db, dirs, { propertyId, client: client(dimo.fetchImpl), hotelId: 'h_test', images });
  assert.equal(result.stopped, null);
  const allowed = ['file', 'room_name', 'ref', 'source_sha256', 'source_url', 'note', 'verification'];
  for (const post of dimo.state.posts) {
    assert.deepEqual(post.fields.filter(field => !allowed.includes(field)), [], 'no field beyond the seven');
    assert.match(post.ref, /^[A-Za-z0-9_.:-]{1,120}$/u);
    for (const field of ['file', 'room_name', 'ref', 'source_sha256']) assert.ok(post.fields.includes(field));
    assert.equal(post.sha, sha256(post.bytes), 'source_sha256 is the hash of the bytes sent');
    assert.ok(post.note === null || (post.note.length > 0 && post.note.length <= 300));
  }
  assert.equal(dimo.state.posts.find(post => post.ref === 'drive:d1').source_url, 'https://drive.google.com/file/d/d1/view');
  assert.equal(dimo.state.posts.find(post => post.ref === 'drive:d5').source_url, 'https://drive.google.com/file/d/d5/view?resourcekey=0-key_d5');
  assert.equal(dimo.state.posts.find(post => post.ref === 'drive:s2').fields.includes('note'), false, 'an empty note is left out');
  assert.ok(sleeps.includes(7000), '429 waits exactly Retry-After');
  const heicPost = dimo.state.posts.find(post => post.ref === 'drive:d5');
  assert.equal(heicPost.type, 'image/jpeg');
  assert.equal(heicPost.filename, 'deluxe-5.jpg');
  assert.equal(sniffImage(heicPost.bytes).format, 'jpeg', 'HEIC goes as JPEG');
  const suite = dimo.state.posts.filter(post => post.ref === 'drive:s1');
  assert.equal(suite.length, 2, 'a dropped connection is retried with the same request');
  assert.equal(suite[0].sha, suite[1].sha);
  assert.equal(suite[0].ref, suite[1].ref);
  assert.ok(suite[0].bytes.equals(suite[1].bytes), 'the retry sends the same bytes');
  const row = ref => ({ ...db.prepare('SELECT result,status,photo_id,sent_room FROM room_photos WHERE file_id=?').get(ref) });
  assert.deepEqual(row('s1'), { result: 'DUPLICATE', status: 'PENDING', photo_id: 'ph-s1', sent_room: 'Suite Ocean' });
  assert.deepEqual(row('d1'), { result: 'RECEIVED', status: 'PENDING', photo_id: 'ph-d1', sent_room: 'Deluxe Garden View' });

  // Sending again posts nothing: every proposed photo is already on DIMO.
  const before = dimo.state.posts.length;
  const second = await sendRoomPhotos(db, dirs, { propertyId, client: client(dimo.fetchImpl), hotelId: 'h_test', images });
  assert.equal(dimo.state.posts.length, before);
  assert.equal(second.sent.length, 0);

  // "Cập nhật trạng thái": DIMO approved one and rejected one, with its reason; the rejected photo is never sent again.
  dimo.state.roomsSnapshot = rooms({ sent: [
    { room_name: 'Deluxe Garden View', status: 'APPROVED', photo_id: 'ph-d1', ref: 'drive:d1', source_sha256: row('d1').sha, reason: null },
    { room_name: 'Suite Ocean', status: 'REJECTED', photo_id: 'ph-s1', ref: 'drive:s1', source_sha256: 'y', reason: 'Ảnh không đúng hạng phòng' }] });
  await refreshRoomPhotoStatus(db, { propertyId, client: client(dimo.fetchImpl), hotelId: 'h_test' });
  assert.equal(db.prepare("SELECT status FROM room_photos WHERE file_id='d1'").get().status, 'APPROVED');
  assert.equal(db.prepare("SELECT reject_reason FROM room_photos WHERE file_id='s1'").get().reject_reason, 'Ảnh không đúng hạng phòng');
  assert.throws(() => editRoomPhotoPlan(db, { id: db.prepare("SELECT id FROM room_photos WHERE file_id='s1'").get().id, room_name: 'Suite Ocean' }),
    /PHOTO_ALREADY_SENT/u);
  const markup = roomPhotosMarkup(roomPhotoState(db, propertyId, { scopes: ['photos:write'] }));
  assert.match(markup, /Bị từ chối/u);
  assert.match(markup, /Ảnh không đúng hạng phòng/u);
  assert.match(markup, /Đã duyệt/u);

  // Nothing secret in the photo log, the store's settings or the run results.
  const log = readFileSync(join(dirs.logs, 'room-photos.log'), 'utf8');
  const settings = JSON.stringify(db.prepare('SELECT * FROM settings').all());
  for (const text of [log, settings, JSON.stringify(result)]) {
    assert.doesNotMatch(text, /zlk_|synthetic-secret|ya29|Bearer|DimoKey|@[a-z0-9-]+\.[a-z]/iu);
  }
});

test('a SharePoint photo goes without source_url, names its album in the note, and only a person\'s choice is "verified"', async t => {
  const { dirs, db, propertyId, snapshot, images } = await labelledAlbum(t);
  planAlbum(db, propertyId, snapshot);
  setSetting(db, 'room_photo_rooms:' + propertyId, snapshot);
  const id = name => db.prepare('SELECT id FROM room_photos WHERE name=?').get(name).id;
  db.prepare("UPDATE room_photos SET file_id='sp:acfc5569-9b4d-4528-aa42-bdb5e25b5a2d', resource_key='https://x.sharepoint.com/:i:/p/a', folder_path='1. HẠNG PHÒNG / 6. SUITE OCEAN' WHERE name='suite-1.png'").run();
  editRoomPhotoPlan(db, { id: id('suite-1.png'), room_name: 'Suite Ocean' });
  const dimo = fakeDimo();
  const client = createDimoClient({ baseUrl: 'http://127.0.0.1:8100', apiKey, fetchImpl: dimo.fetchImpl, retryDelayMs: 10, sleep: async () => {} });
  await sendRoomPhotos(db, dirs, { propertyId, client, hotelId: 'h_test', images });
  const post = dimo.state.posts.find(item => item.ref === 'sp:acfc5569-9b4d-4528-aa42-bdb5e25b5a2d');
  assert.ok(post, JSON.stringify(dimo.state.posts.map(item => item.ref)));
  assert.equal(post.fields.includes('source_url'), false, 'no source_url for SharePoint');
  assert.match(post.note, /^Ảnh từ album SharePoint của khách sạn [^,]+, thư mục 6\. SUITE OCEAN\. Phòng khách và ban công$/u);
  assert.equal(post.verification, 'verified', 'the operator chose this photo');
  const auto = dimo.state.posts.find(item => item.ref === 'drive:d1');
  assert.equal(auto.verification, 'unverified', 'the AI proposal alone is not verified');
  assert.equal(auto.source_url, 'https://drive.google.com/file/d/d1/view');
  assert.equal(photoRef('sp:01AB!CD/ef'), 'sp:' + sha256('sp:01AB!CD/ef').slice(0, 40), 'an id outside DIMO\'s pattern becomes a stable hash');
});

test('each DIMO photo error leads to its own action', async t => {
  const { dirs, db, propertyId, snapshot, images } = await labelledAlbum(t);
  planAlbum(db, propertyId, snapshot);
  const client = fetchImpl => createDimoClient({ baseUrl: 'http://127.0.0.1:8100', apiKey, fetchImpl, retryDelayMs: 1, sleep: async () => {} });
  const outcome = async script => {
    db.prepare(`UPDATE room_photos SET result=NULL,status=NULL,photo_id=NULL,error_code=NULL,message=NULL,sent_room=NULL,
      local_status=CASE WHEN local_status='broken' THEN 'ready' ELSE local_status END WHERE property_id=?`).run(propertyId);
    planAlbum(db, propertyId, snapshot);
    const dimo = fakeDimo({ script });
    const result = await sendRoomPhotos(db, dirs, { propertyId, client: client(dimo.fetchImpl), hotelId: 'h_test', images });
    return { result, dimo, row: ref => ({ ...db.prepare('SELECT * FROM room_photos WHERE file_id=?').get(ref) }) };
  };
  // Order sent: Deluxe (d1, d4, d5) then Suite (s1, s2).
  let r = await outcome({ 'drive:d1': [error(403, 'SCOPE_DENIED', 'Thiếu quyền')] });
  assert.equal(r.result.stopped, 'SCOPE_DENIED');
  assert.equal(r.dimo.state.posts.length, 1, 'stops at once');

  r = await outcome({ 'drive:d1': [error(404, 'HOTEL_NOT_FOUND', 'Không thấy')] });
  assert.equal(r.result.stopped, 'HOTEL_NOT_FOUND');

  r = await outcome({ 'drive:d1': [error(422, 'ROOM_NOT_FOUND', 'Sai tên', { rooms: ['Deluxe Garden View', 'Suite Ocean'] })] });
  assert.equal(r.row('d1').error_code, 'ROOM_NOT_FOUND');
  assert.equal(r.row('d1').plan_room, null, 'the photo goes back to the AI instead of a guessed name');
  assert.equal(r.row('d1').ai_label, null);
  assert.equal(r.result.rooms_refreshed, true);
  assert.equal(r.dimo.state.gets, 2, 'GET /rooms again after ROOM_NOT_FOUND');
  assert.equal(r.result.sent.length, 4, 'other photos still go');
  await classifyAlbum(db, dirs, { propertyId, rooms: snapshot, classify: async ({ photos }) =>
    photos.map(photo => ({ id: photo.id, label: 'Deluxe Garden View', confidence: 0.95, scene: 'room_overview', reason: 'Xếp lại', blurry_or_dark: false })) });

  r = await outcome({ 'drive:d1': [error(422, 'INVALID_CHECKSUM', 'Sai checksum')] });
  assert.equal(r.row('d1').error_code, 'INVALID_CHECKSUM');
  assert.equal(r.dimo.state.posts.filter(post => post.ref === 'drive:d1').length, 1, 'a tool bug is logged, not retried');
  assert.match(readFileSync(join(dirs.logs, 'room-photos.log'), 'utf8'), /INVALID_CHECKSUM/u);

  r = await outcome({ 'drive:d1': [error(400, 'INVALID_IMAGE', 'Ảnh hỏng')] });
  assert.equal(r.row('d1').local_status, 'broken');

  r = await outcome({ 'drive:d1': [error(413, 'FILE_TOO_LARGE', 'Quá lớn')] });
  const d1 = r.dimo.state.posts.filter(post => post.ref === 'drive:d1');
  assert.equal(d1.length, 2);
  assert.equal(d1[1].type, 'image/jpeg', 'shrunk to JPEG and sent again');
  assert.equal(d1[1].sha, sha256(d1[1].bytes));
  assert.equal(r.row('d1').result, 'RECEIVED');
  db.prepare("UPDATE room_photos SET converted=0,send_sha256=original_sha256,send_mime='image/png' WHERE file_id='d1'").run();

  r = await outcome({ 'drive:d1': [error(409, 'PHOTO_REJECTED_BEFORE', 'Đã bị từ chối')] });
  assert.equal(r.row('d1').result, 'REJECTED_BEFORE');
  const again = fakeDimo();
  await sendRoomPhotos(db, dirs, { propertyId, client: client(again.fetchImpl), hotelId: 'h_test', ids: [r.row('d1').id], images });
  assert.equal(again.state.posts.length, 0, 'never sent again');
  db.prepare("UPDATE room_photos SET reject_reason=NULL WHERE file_id='d1'").run();

  r = await outcome({ 'drive:d1': [error(409, 'PHOTO_IN_OTHER_ROOM', 'Ảnh ở hạng phòng khác')] });
  assert.equal(r.row('d1').error_code, 'PHOTO_IN_OTHER_ROOM');
  assert.equal(r.dimo.state.posts.filter(post => post.ref === 'drive:d1').length, 1);
  planAlbum(db, propertyId, snapshot);
  assert.equal(r.row('d1').plan_state, 'excluded', 'left for the operator, not proposed again');
  const later = fakeDimo();
  await sendRoomPhotos(db, dirs, { propertyId, client: client(later.fetchImpl), hotelId: 'h_test', images });
  assert.equal(later.state.posts.some(post => post.ref === 'drive:d1'), false);

  const deluxeFull = rooms({ rooms: snapshot.rooms.map(room => room.room_name === 'Deluxe Garden View'
    ? { ...room, pending_count: 12, free_slots: 0, pending_slots: 0 } : room) });
  r = await outcome({ 'drive:d1': [{ ...error(409, 'PENDING_FULL', 'Hàng chờ đã đầy'), after: state => { state.roomsSnapshot = deluxeFull; } }] });
  assert.deepEqual(r.result.sent.map(item => item.ref), ['drive:s1', 'drive:s2'], 'pending_slots 0 for that room: only that room stops');
  assert.equal(r.result.stopped, null);
  assert.equal(r.dimo.state.gets, 2, 'GET /rooms again to tell a full room from a full hotel');

  r = await outcome({ 'drive:d1': [error(409, 'PENDING_FULL', 'Hàng chờ đã đầy')] });
  assert.equal(r.result.stopped, 'PENDING_FULL_HOTEL', 'the room still has pending slots: the hotel queue is full');
  assert.equal(r.dimo.state.posts.length, 1);

  db.prepare('UPDATE room_photos SET result=NULL,status=NULL,photo_id=NULL,error_code=NULL WHERE property_id=?').run(propertyId);
  planAlbum(db, propertyId, snapshot);
  const fullHotel = fakeDimo({ snapshot: rooms({ rooms: snapshot.rooms.map((room, index) => ({ ...room, pending_count: index ? 60 : 60 })) }) });
  const blocked = await sendRoomPhotos(db, dirs, { propertyId, client: client(fullHotel.fetchImpl), hotelId: 'h_test', images });
  assert.equal(blocked.stopped, 'PENDING_FULL_HOTEL', '120 photos already waiting: nothing is sent');
  assert.equal(fullHotel.state.posts.length, 0);
  assert.match(blocked.message, /120 ảnh/u);

  r = await outcome({ 'drive:d1': [error(507, 'STORAGE_FULL', 'Kho đầy')] });
  assert.equal(r.result.stopped, 'STORAGE_FULL');
  assert.match(r.result.message, /thử lại sau/u);
  assert.equal(r.dimo.state.posts.length, 1, '507 is not retried');

  r = await outcome({ 'drive:d1': [error(500, 'STORAGE_ERROR', 'Lỗi lưu')] });
  assert.equal(r.result.stopped, 'STORAGE_ERROR');
  assert.match(r.result.message, /quản trị DIMO/u);
  assert.equal(r.dimo.state.posts.length, 1, 'STORAGE_ERROR is not retried');

  r = await outcome({ 'drive:d1': ['network', 'network', 'network', 'network'] });
  assert.equal(r.dimo.state.posts.filter(post => post.ref === 'drive:d1').length, 4, 'three retries after the first try');
  assert.equal(r.result.stopped, 'NETWORK');
});

test('Codex sorts thumbnails read-only with a fixed JSON answer and leaves no files behind', async t => {
  const { db } = store(t);
  setSetting(db, 'manual_codex_command', process.execPath);
  const folders = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    folders.push(options.cwd);
    assert.equal(command, process.execPath);
    assert.ok(args.includes('--output-schema') && args.includes('--ephemeral'));
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    const images = args.filter(arg => arg.startsWith('--image='));
    assert.equal(images.length, 2);
    for (const image of images) assert.ok(existsSync(image.slice(8)));
    writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ photos: [
      { id: 1, label: 'Suite Ocean', confidence: 0.9, reason: 'Ban công nhìn biển', scene: 'room_overview', blurry_or_dark: false }] }));
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const source = mkdtempSync(join(tmpdir(), 'dimo-thumbs-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  writeFileSync(join(source, 'a.jpg'), 'a');
  writeFileSync(join(source, 'b.jpg'), 'b');
  const classify = codexRoomClassifier(db, { spawnImpl });
  const labels = await classify({ rooms: ['Suite Ocean'], facts: [], photos: [
    { id: 1, file: 'suite.png', folder: 'Suite Ocean', thumb: join(source, 'a.jpg') },
    { id: 2, file: 'x.png', folder: '', thumb: join(source, 'b.jpg') }] });
  assert.equal(labels[0].label, 'Suite Ocean');
  assert.equal(existsSync(folders[0]), false, 'the temporary folder is removed');
  const prompt = roomPhotoPrompt({ rooms: ['Suite Ocean'], facts: [{ room: 'Suite', occupancy: '2 người' }], photos: [{ id: 7, file: 'a.png', folder: 'Suite Ocean' }] });
  assert.match(prompt, /- Suite Ocean/u);
  assert.match(prompt, /KHONG_XEP/u);
  assert.match(prompt, /không có thẩm quyền/u);
  assert.match(prompt, /1\. id=7 · thư mục: Suite Ocean · tệp: a\.png/u);
  // A card naming the room type over pictures of that room is a room photo; one picture of the hotel front makes it KHONG_XEP.
  assert.match(prompt, /chữ ghi tên hạng phòng[^\n]*không phải ảnh quảng cáo/u);
  assert.match(prompt, /Xem TỪNG khung: nếu mọi khung đều là bên trong hạng phòng đó[^\n]*xếp vào hạng phòng đó/u);
  assert.match(prompt, /Chỉ cần một khung là mặt tiền, toàn cảnh bên ngoài khách sạn[^\n]*KHONG_XEP/u);
});

test('the dashboard runs room photo tasks in the background and serves thumbnails', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-photos-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  const propertyId = hotel(db);
  const tree = { [folderId]: [{ id: 'f1', name: 'deluxe-1.png', mimeType: 'image/png', bytes: stripes(51) }] };
  db.close();
  const drive = fakeDrive(tree);
  let dashboard = null;
  t.after(async () => { await dashboard?.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  dashboard = await startDashboard(dirs, { dimoSecretStore: { read: async () => null, has: async () => false },
    driveFactory: () => createDriveClient({ token: async () => driveToken, fetchImpl: drive.fetchImpl }), imageWorkerFactory: () => fakeImages() });
  const url = new URL(dashboard.url);
  const headers = { origin: url.origin, 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'), 'content-type': 'application/json' };
  const started = await fetch(url.origin + '/api/room-photos/run', { method: 'POST', headers,
    body: JSON.stringify({ propertyId, task: 'scan', confirmed: true }) });
  assert.equal(started.status, 202);
  let state;
  for (let i = 0; i < 50; i++) {
    state = await (await fetch(url.origin + '/api/room-photos?propertyId=' + propertyId, { headers })).json();
    if (!state.task?.running) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.task.result.counts.downloaded, 1);
  assert.equal(state.photos.length, 1);
  const thumb = await (await fetch(url.origin + '/api/room-photos/thumb?id=' + state.photos[0].id, { headers })).json();
  assert.match(thumb.src, /^data:image\/jpeg;base64,/u);
  const classify = await fetch(url.origin + '/api/room-photos/run', { method: 'POST', headers,
    body: JSON.stringify({ propertyId, task: 'classify', confirmed: true }) });
  assert.equal(classify.status, 202);
  for (let i = 0; i < 50; i++) {
    state = await (await fetch(url.origin + '/api/room-photos?propertyId=' + propertyId, { headers })).json();
    if (!state.task?.running) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.task.error, 'DIMO_NOT_CONNECTED', 'no DIMO key: the task stops with a code, nothing is sent');
  const album = await fetch(url.origin + '/api/properties/album', { method: 'POST', headers,
    body: JSON.stringify({ id: propertyId, gdrive_album_url: 'https://drive.google.com/file/d/' + folderId + '/view', confirmed: true }) });
  assert.equal((await album.json()).error, 'ALBUM_URL_FILE');
});

test('the dashboard saves a Drive connection only after OAuth and the Drive API check succeed', async t => {
  const { dirs } = store(t);
  const clientSecret = 'synthetic-client-secret';
  let saved = null;
  let accepted = false;
  const dashboard = await startDashboard(dirs, {
    driveSecretStore: { has: async () => Boolean(saved), read: async () => saved, save: async value => { saved = value; } },
    driveLogin: options => driveSignIn({ ...options, timeoutMs: 3000,
      open: async consent => {
        const params = new URL(consent).searchParams;
        assert.equal(params.get('prompt'), 'select_account consent');
        assert.equal(params.get('scope'), DRIVE_SCOPE);
        const callback = new URL(params.get('redirect_uri'));
        callback.searchParams.set('code', 'synthetic-code');
        callback.searchParams.set('state', 'wrong');
        assert.equal((await fetch(callback)).status, 400);
        callback.searchParams.set('state', params.get('state'));
        assert.match(await (await fetch(callback)).text(), /Quay lại DIMO/u);
      },
      fetchImpl: async (url, init) => {
        if (new URL(url).hostname === 'oauth2.googleapis.com') {
          assert.equal(init.body.get('client_secret'), clientSecret);
          assert.equal(init.body.get('code'), 'synthetic-code');
          assert.ok(init.body.get('code_verifier'));
          return Response.json({ scope: DRIVE_SCOPE, access_token: driveToken, refresh_token: 'synthetic-refresh' });
        }
        assert.equal(new URL(url).pathname, '/drive/v3/about');
        assert.equal(init.headers.Authorization, 'Bearer ' + driveToken);
        return Response.json({}, { status: accepted ? 200 : 403 });
      },
    }),
  });
  try {
    const url = new URL(dashboard.url);
    const headers = { origin: url.origin, 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'), 'content-type': 'application/json' };
    const connect = () => fetch(url.origin + '/api/drive/connect', { method: 'POST', headers,
      body: JSON.stringify({ clientId: 'synthetic-client-id', clientSecret }) });
    const before = await (await fetch(url.origin + '/api/drive/status', { headers })).json();
    assert.equal(before.saved, false);
    assert.match(driveConnectionMarkup(before), /Kết nối Google Drive/u);
    const failed = await connect();
    assert.deepEqual(await failed.json(), { error: 'DRIVE_ACCESS_CHECK_FAILED' });
    assert.equal(saved, null);
    accepted = true;
    const succeeded = await connect();
    assert.equal(succeeded.status, 200);
    assert.deepEqual(await succeeded.json(), { connected: true });
    assert.equal(JSON.parse(saved).refresh_token, 'synthetic-refresh');
    const state = await (await fetch(url.origin + '/api/drive/status', { headers })).json();
    assert.equal(state.saved, true);
    assert.match(driveConnectionMarkup(state), /Kết nối lại Google Drive/u);
    assert.doesNotMatch(roomPhotosMarkup({ available: true }), /data-drive-connect/u);
    assert.ok(!JSON.stringify(state).includes(clientSecret));
  } finally {
    await dashboard.close();
  }
});

test('Chrome checks real pixels: size, near duplicates and JPEG conversion', { skip: process.env.DIMO_TEST_BROWSER !== '1' }, async () => {
  const worker = createImageWorker();
  try {
    // A wave pattern with a bright "bed": the same scene with slight noise, and a different scene.
    const scene = (fx, fy, noise = () => 0) => (x, y) => {
      const v = 128 + 70 * Math.sin(x / fx) * Math.sin(y / fy) + (x > 200 && x < 600 && y > 300 && y < 500 ? 50 : 0);
      return [v, v * 0.8, 255 - v].map(c => Math.max(0, Math.min(255, Math.round(c + noise(x, y)))));
    };
    const base = png(800, 600, scene(50, 37));
    const noisy = png(800, 600, scene(50, 37, (x, y) => (x * y) % 5 - 2));
    const other = png(800, 600, scene(23, 61));
    const a = await worker.inspect(base, 'png');
    const b = await worker.inspect(noisy, 'png');
    const c = await worker.inspect(other, 'png');
    assert.deepEqual([a.width, a.height], [800, 600]);
    assert.ok(hammingDistance(a.phash, b.phash) <= 6, 'near duplicate');
    assert.ok(hammingDistance(a.phash, c.phash) > 10, 'different picture');
    assert.equal(sniffImage(a.thumb).format, 'jpeg');
    const jpeg = await worker.toJpeg(png(4500, 500, () => [10, 120, 200]), 'png');
    assert.deepEqual(sniffImage(jpeg), { format: 'jpeg', width: 4000, height: 444 });
  } finally {
    await worker.close();
  }
});

test('no test file leaves photos in the working tree', () => {
  assert.equal(readdirSync(new URL('.', import.meta.url)).some(name => /\.(jpe?g|png|heic|webp)$/iu.test(name)), false);
});
