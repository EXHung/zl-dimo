import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { albumIssueLabels, parseAlbumUrl, parsePhotoAlbumUrl, photoAlbumUrlIssue } from '../frontend/album-url.mjs';
import { albumFieldError, hotelAlbumMarkup, roomPhotosMarkup } from '../frontend/dimo-ui.mjs';
import { openStore } from '../src/database.mjs';
import { collectPushData } from '../src/dimo-sync.mjs';
import { ensureProperty } from '../src/properties.mjs';
import { sniffImage } from '../src/photo-images.mjs';
import { photoRef, photoSourceUrl, runRoomPhotoTask, scanAlbum, setPropertyAlbum } from '../src/room-photos.mjs';
import { createSharePointClient, SHAREPOINT_MAX_DOWNLOAD } from '../src/sharepoint.mjs';
import { withOffer } from './offer-hotel.mjs';
import { paths, sha256 } from '../src/runtime.mjs';

const spShareUrl = 'https://contoso-my.sharepoint.com/:f:/p/sales/IgTestFolderToken123?e=AbCdEf';
const spFolderLanding = 'https://contoso-my.sharepoint.com/personal/sales_contoso_com/_layouts/15/onedrive.aspx?id=%2Fpersonal%2Fsales_contoso_com%2FDocuments%2FALBUM%20TEST&ga=1';

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-sp-photos-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { root, dirs, db };
}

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

function fakeImages() {
  return {
    async inspect(bytes, format) {
      const size = sniffImage(bytes);
      return { width: size.width, height: size.height, sharpness: 95, brightness: 120, phash: sha256(bytes).slice(0, 16), thumb: Buffer.from('thumb-' + format) };
    },
    async toJpeg(bytes) { return bytes; },
    async close() {},
  };
}

function fakeSharePointFetch(pages, fileBytes, { rateLimitOnce = false, deny = false, forceLoginRedirect = false } = {}) {
  const calls = { render: [], downloads: [], cookies: [] };
  let limited = rateLimitOnce;
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith('/:f:/')) {
      if (deny) return new Response('Forbidden', { status: 403 });
      const loc = forceLoginRedirect ? 'https://login.microsoftonline.com/common/oauth2/authorize' : spFolderLanding;
      return new Response('', {
        status: 302,
        headers: { location: loc, 'set-cookie': 'FedAuth=synthetic_fedauth_cookie; Path=/; HttpOnly' },
      });
    }
    if (parsed.pathname.endsWith('/_layouts/15/onedrive.aspx')) {
      if (init.headers?.Cookie) calls.cookies.push(init.headers.Cookie);
      // Match real SharePoint: 403 on raw HTML view while FedAuth cookie remains valid for REST & download.
      return new Response('Access denied', { status: 403 });
    }
    if (parsed.pathname.includes('/RenderListDataAsStream')) {
      calls.cookies.push(init.headers?.Cookie ?? '');
      if (limited) {
        limited = false;
        return new Response('Too many requests', { status: 429, headers: { 'retry-after': '0' } });
      }
      const rootFolder = parsed.searchParams.get('RootFolder');
      const paged = parsed.searchParams.get('Paged') === 'TRUE' ? 'page2' : 'page1';
      calls.render.push(`${rootFolder}#${paged}`);
      const payload = pages[`${rootFolder}#${paged}`] ?? { ListData: { Row: [] } };
      return Response.json(payload);
    }
    if (parsed.pathname.endsWith('/_layouts/15/download.aspx')) {
      calls.cookies.push(init.headers?.Cookie ?? '');
      const uid = parsed.searchParams.get('UniqueId').replace(/[{}]/gu, '').toLowerCase();
      calls.downloads.push(uid);
      const item = fileBytes[uid];
      if (!item) return new Response('Not found', { status: 404 });
      return new Response(item.bytes, { status: 200, headers: { 'content-length': String(item.size ?? item.bytes.length) } });
    }
    return new Response('Unhandled ' + url, { status: 404 });
  };
  return { calls, fetchImpl };
}

test('parsePhotoAlbumUrl accepts SharePoint folders while keeping parseAlbumUrl Drive-only for DIMO push', t => {
  const driveId = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const driveUrl = 'https://drive.google.com/drive/folders/' + driveId;
  assert.deepEqual(parsePhotoAlbumUrl(driveUrl + '?usp=sharing'), { provider: 'gdrive', url: driveUrl, folderId: driveId, resourceKey: null });

  const sp = parsePhotoAlbumUrl(spShareUrl + '&csf=1&web=1&junk=ignored');
  assert.equal(sp.provider, 'sharepoint');
  assert.equal(sp.url, spShareUrl + '&csf=1&web=1');
  assert.ok(sp.folderId.startsWith('sp:contoso-my.sharepoint.com:'));
  assert.equal(parseAlbumUrl(sp.url).issue, 'album_url_not_drive');

  assert.equal(photoAlbumUrlIssue('https://contoso-my.sharepoint.com/:i:/p/sales/File123'), 'album_url_file');
  assert.equal(photoAlbumUrlIssue('https://example.com/photos/hotel'), 'album_url_not_supported');
  assert.equal(albumFieldError(spShareUrl), null);
  assert.equal(albumFieldError('https://example.com/photos/hotel'), albumIssueLabels.album_url_not_supported);

  const { dirs, db } = store(t);
  const prop = ensureProperty(db, { name: "A'dor Hotel & Spa Quy Nhơn", province_city: 'Gia Lai' });
  setPropertyAlbum(db, { id: prop.id, gdrive_album_url: spShareUrl, confirmed: true });
  withOffer(db, prop.id);
  const push = collectPushData(db, dirs);
  const pushedHotel = push.hotels.find(h => h.name === prop.name);
  assert.equal('gdrive_album_url' in pushedHotel, false, 'SharePoint URL must not leak into gdrive_album_url on DIMO push');

  assert.match(hotelAlbumMarkup({ id: prop.id, gdrive_album_url: spShareUrl }), /Mở thư mục SharePoint/u);
  assert.match(roomPhotosMarkup({ available: true, property_id: prop.id, gdrive_album_url: spShareUrl, photos: [], can_send: false }, null), /Đọc thư mục SharePoint/u);
});

test('createSharePointClient traverses subfolders, paginates, retries 429, downloads images and skips oversized files', async () => {
  const root = '/personal/sales_contoso_com/Documents/ALBUM TEST';
  const sub = root + '/1. SUPERIOR';
  const uid1 = '11111111-1111-1111-1111-111111111111';
  const uid2 = '22222222-2222-2222-2222-222222222222';
  const uidBig = '33333333-3333-3333-3333-333333333333';
  const img1 = stripes(1);
  const img2 = stripes(2);
  const { calls, fetchImpl } = fakeSharePointFetch({
    [`${root}#page1`]: {
      ListData: {
        Row: [
          { FSObjType: '1', FileLeafRef: '1. SUPERIOR', FileRef: sub },
          { FSObjType: '0', UniqueId: `{${uidBig}}`, FileLeafRef: 'huge.jpg', FileRef: root + '/huge.jpg', File_x0020_Type: 'jpg', File_x0020_Size: String(SHAREPOINT_MAX_DOWNLOAD + 1), Modified: '9/24/2026 11:00 PM' },
          { FSObjType: '0', UniqueId: '{44444444-4444-4444-4444-444444444444}', FileLeafRef: 'clip.mp4', FileRef: root + '/clip.mp4', File_x0020_Type: 'mp4', File_x0020_Size: '1234', Modified: '9/24/2026 11:00 PM' },
        ],
      },
    },
    [`${sub}#page1`]: {
      ListData: {
        NextHref: `?Paged=TRUE&p_ID=1&RootFolder=${encodeURIComponent(sub)}`,
        Row: [
          { FSObjType: '0', UniqueId: `{${uid1}}`, FileLeafRef: 'sup1.png', FileRef: sub + '/sup1.png', File_x0020_Type: 'png', File_x0020_Size: String(img1.length), Modified: '9/25/2026 12:00 AM' },
        ],
      },
    },
    [`${sub}#page2`]: {
      ListData: {
        Row: [
          { FSObjType: '0', UniqueId: `{${uid2}}`, FileLeafRef: 'sup2.png', FileRef: sub + '/sup2.png', File_x0020_Type: 'png', File_x0020_Size: String(img2.length), Modified: '9/25/2026 12:05 AM' },
        ],
      },
    },
  }, {
    [uid1]: { bytes: img1 },
    [uid2]: { bytes: img2 },
  }, { rateLimitOnce: true });

  const client = createSharePointClient({ fetchImpl, sleep: async () => {} });
  const list = await client.listImages(spShareUrl);
  assert.equal(list.length, 3);
  assert.deepEqual(list.map(x => [x.id, x.folderPath]), [
    ['sp:' + uidBig, []],
    ['sp:' + uid1, ['1. SUPERIOR']],
    ['sp:' + uid2, ['1. SUPERIOR']],
  ]);
  assert.ok(calls.cookies.every(c => c.includes('FedAuth=synthetic_fedauth_cookie')));

  const dl1 = await client.download(list[1]);
  assert.equal(Buffer.compare(dl1, img1), 0);
  await assert.rejects(() => client.download(list[0]), { code: 'SHAREPOINT_FILE_TOO_LARGE' });
});

test('createSharePointClient rejects private links requiring Microsoft sign-in', async () => {
  const { fetchImpl } = fakeSharePointFetch({}, {}, { forceLoginRedirect: true });
  const client = createSharePointClient({ fetchImpl, sleep: async () => {} });
  await assert.rejects(() => client.listImages(spShareUrl), { code: 'SHAREPOINT_ACCESS_DENIED' });
});

test('runRoomPhotoTask and scanAlbum download, cache by modified time/size, and re-download SharePoint images on change', async t => {
  const { dirs, db } = store(t);
  const prop = ensureProperty(db, { name: "A'dor Hotel & Spa Quy Nhơn", province_city: 'Gia Lai' });
  setPropertyAlbum(db, { id: prop.id, gdrive_album_url: spShareUrl, confirmed: true });

  const root = '/personal/sales_contoso_com/Documents/ALBUM TEST';
  const uid1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  let modified = '9/25/2026 12:00 AM';
  let currentBytes = stripes(3);
  const clientFactory = () => createSharePointClient({
    sleep: async () => {},
    fetchImpl: fakeSharePointFetch({
      [`${root}#page1`]: {
        ListData: {
          Row: [
            { FSObjType: '0', UniqueId: `{${uid1}}`, FileLeafRef: 'room.png', FileRef: root + '/room.png', File_x0020_Type: 'png', File_x0020_Size: String(currentBytes.length), Modified: modified },
          ],
        },
      },
    }, { [uid1]: { bytes: currentBytes } }).fetchImpl,
  });

  const first = await runRoomPhotoTask(db, dirs, {
    task: 'scan',
    propertyId: prop.id,
    makeDrive: async () => { throw new Error('SHOULD_NOT_CALL_GDRIVE'); },
    makeSharePoint: clientFactory,
    makeImages: fakeImages,
  });
  assert.equal(first.counts.downloaded, 1);
  assert.equal(first.counts.cached, 0);

  const saved = db.prepare('SELECT file_id, resource_key, local_status FROM room_photos WHERE property_id=?').get(prop.id);
  assert.equal(photoRef(saved.file_id), 'sp:' + uid1);
  // DIMO takes Google Drive links only (17/12/2026): a SharePoint photo is sent without source_url.
  assert.equal(photoSourceUrl(saved.file_id, saved.resource_key), null);

  const second = await scanAlbum(db, dirs, { propertyId: prop.id, drive: clientFactory(), images: fakeImages() });
  assert.equal(second.cached, 1);
  assert.equal(second.downloaded, 0);

  modified = '9/26/2026 09:00 AM';
  currentBytes = stripes(4, 800, 600);
  const third = await scanAlbum(db, dirs, { propertyId: prop.id, drive: clientFactory(), images: fakeImages() });
  assert.equal(third.downloaded, 1);
  assert.equal(third.cached, 0);
});
