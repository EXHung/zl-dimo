// Room photos for DIMO (contract v3): read the hotel's Google Drive album, check each image, let the AI put each photo
// in exactly one room type DIMO lists (or KHONG_XEP), propose the best photos within the free slots, and send only
// what the operator confirmed. Every photo waits for a DIMO manager's approval before it shows on the hotel page.
// A photo DIMO rejected, or reported as rejected before, is never sent again.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { setSetting, setting, transaction } from './database.mjs';
import { DimoApiError } from './dimo-client.mjs';
import { idSchema } from './extraction.mjs';
import { hasColumn, hasTable, propertyRef } from './properties.mjs';
import { dimoHotelHold } from './hotel-names.mjs';
import { formatMime, MIN_SHORT_SIDE, SEND_MAX_BYTES, sendableFormats, sniffImage, hammingDistance } from './photo-images.mjs';
import { fold, json, now, privateDirectory, sha256 } from './runtime.mjs';
import { parsePhotoAlbumUrl } from '../frontend/album-url.mjs';
import { createSharePointClient } from './sharepoint.mjs';

export const NO_ROOM = 'KHONG_XEP';
// Version of the AI sorting rules (roomPhotoPrompt). A new version sorts every unsent photo again, as new DIMO rooms do;
// the operator's own choices stay. 2: cards naming the room type are room photos unless a picture shows another area.
export const ROOM_PHOTO_RULES_VERSION = 2;
export const CONFIDENCE_MIN = 0.8;
export const NEAR_DUPLICATE_BITS = 6;
export const PHOTOS_SCOPE = 'photos:write';
// DIMO holds at most 120 photos waiting for approval per hotel (and 12 per room type).
export const HOTEL_PENDING_MAX = 120;
export const photoScenes = ['room_overview', 'room', 'bathroom', 'detail', 'common_area', 'exterior', 'text_or_logo', 'person', 'other'];
const sceneRank = { room_overview: 0, room: 1, bathroom: 2, detail: 3 };
const sceneReasons = {
  common_area: 'Khu chung (sảnh, hồ bơi, nhà hàng, spa, bãi biển)', exterior: 'Mặt tiền hoặc cảnh bên ngoài',
  text_or_logo: 'Sơ đồ, logo, ảnh có chữ hoặc bảng giá', person: 'Người là chủ thể ảnh', other: 'Không phải ảnh phòng',
};
// DIMO error codes on a photo upload and what the tool does with them (contract v3, section C).
const programmingErrors = new Set(['INVALID', 'INVALID_REF', 'INVALID_CHECKSUM', 'INVALID_SOURCE_URL', 'CHECKSUM_MISMATCH', 'INVALID_REQUEST']);
export const stopMessages = {
  SCOPE_DENIED: 'Khóa DIMO thiếu quyền photos:write. Tạo khóa mới có quyền "Đẩy ảnh hạng phòng (chờ duyệt)" rồi kết nối lại.',
  PHOTOS_SCOPE_MISSING: 'Khóa DIMO thiếu quyền photos:write. Tạo khóa mới có quyền "Đẩy ảnh hạng phòng (chờ duyệt)" rồi kết nối lại.',
  HOTEL_NOT_FOUND: 'DIMO không tìm thấy khách sạn này; đã dừng gửi ảnh cho khách sạn.',
  HOTEL_NOT_PUSHED: 'Khách sạn chưa có mã trên DIMO. Đẩy hồ sơ khách sạn lên DIMO trước.',
  STORAGE_FULL: 'Kho ảnh của DIMO đã đầy; đã dừng gửi, hãy thử lại sau.',
  STORAGE_ERROR: 'DIMO lỗi lưu ảnh; đã dừng gửi. Báo quản trị DIMO kiểm tra.',
  PENDING_FULL_HOTEL: 'Hàng chờ duyệt ảnh của khách sạn đã đầy (120 ảnh); đã dừng gửi cho khách sạn.',
  NETWORK: 'Mất kết nối tới DIMO sau 3 lần thử lại; đã dừng gửi.',
  RATE_LIMITED: 'DIMO báo gửi quá nhanh nhiều lần liên tiếp; đã dừng gửi, hãy thử lại sau.',
};

const hasPhotos = db => hasTable(db, 'room_photos');
export const photoCache = dirs => join(dirs.root, 'photo-cache');
const cacheFile = (dirs, folder, name) => join(photoCache(dirs), folder, name);
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const words = value => fold(String(value ?? '')).replace(/[^a-z0-9]+/gu, ' ').trim();
// DIMO's ref pattern is ^[A-Za-z0-9_.:-]{1,120}$; an id outside it gets a stable hash instead.
const REF_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/u;
export const photoRef = fileId => {
  const ref = String(fileId).startsWith('sp:') ? String(fileId) : 'drive:' + fileId;
  return REF_PATTERN.test(ref) ? ref : (String(fileId).startsWith('sp:') ? 'sp:' : 'drive:') + sha256(String(fileId)).slice(0, 40);
};
// Only for the DIMO reviewer to open the original; a file shared with a resource key needs it in the link.
// DIMO (17/12/2026) takes Google Drive links only: a SharePoint photo goes without source_url and names its album in the note.
export const photoSourceUrl = (fileId, resourceKey = null) => {
  if (String(fileId).startsWith('sp:')) return null;
  return 'https://drive.google.com/file/d/' + fileId + '/view' +
    (resourceKey ? '?resourcekey=' + encodeURIComponent(resourceKey) : '');
};

function writeCache(dirs, folder, name, bytes) {
  const target = cacheFile(dirs, folder, name);
  if (existsSync(target)) return target;
  privateDirectory(join(photoCache(dirs), folder));
  const temp = target + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return target;
}

// One line per send attempt and outcome: codes, row ids, Drive refs and room names. Never a key, token or e-mail.
function photoLog(dirs, entry) {
  try {
    privateDirectory(dirs.logs);
    appendFileSync(join(dirs.logs, 'room-photos.log'), json({ at: now(), ...entry }) + '\n', { mode: 0o600 });
  } catch {}
}

// ---------- Album link ----------

export const albumInput = z.strictObject({ id: idSchema, gdrive_album_url: z.string().trim().max(4000).nullable(), confirmed: z.literal(true) });

export function setPropertyAlbum(db, input) {
  if (!hasColumn(db, 'properties', 'gdrive_album_url')) throw new Error('ALBUM_NOT_AVAILABLE');
  const value = albumInput.parse(input);
  const property = db.prepare('SELECT id FROM properties WHERE id=?').get(value.id);
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  let url = null;
  if (value.gdrive_album_url) {
    const parsed = parsePhotoAlbumUrl(value.gdrive_album_url);
    if (parsed.issue) throw new Error(parsed.issue.toUpperCase());
    url = parsed.url;
  }
  db.prepare('UPDATE properties SET gdrive_album_url=?,updated_at=? WHERE id=?').run(url, now(), value.id);
  return { id: value.id, gdrive_album_url: url };
}

function propertyWithAlbum(db, propertyId) {
  const property = db.prepare('SELECT * FROM properties WHERE id=?').get(propertyId);
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  const album = property.gdrive_album_url ? parsePhotoAlbumUrl(property.gdrive_album_url) : null;
  if (!album?.folderId) throw new Error('ALBUM_URL_MISSING');
  return { property, album };
}

// The DIMO hotel id of a profile: from the push results, unless the caller names it.
export function dimoHotelId(db, propertyId) {
  const property = db.prepare('SELECT property_key FROM properties WHERE id=?').get(propertyId);
  if (!property || !hasTable(db, 'dimo_item_results')) return null;
  // Nothing more goes to a hotel that may be a duplicate until the operator answers.
  if (dimoHotelHold(db, propertyRef(property.property_key))) return null;
  return db.prepare("SELECT dimo_id FROM dimo_item_results WHERE kind='hotel' AND ref=?").get(propertyRef(property.property_key))?.dimo_id ?? null;
}

// ---------- Drive: list, download once, check ----------

const needsJpeg = (format, size) => !sendableFormats.has(format) || size > SEND_MAX_BYTES;

// Reads the album folder (and subfolders, three levels), downloads new or changed images (by md5Checksum) into the
// store's photo cache and checks them. Files over 40 MB are listed but not downloaded.
export async function scanAlbum(db, dirs, { propertyId, drive, images, signal, onProgress = null }) {
  if (!hasPhotos(db)) throw new Error('ROOM_PHOTOS_NOT_AVAILABLE');
  const { album } = propertyWithAlbum(db, propertyId);
  const files = await drive.listImages(album.provider === 'sharepoint' ? album.url : album.folderId, { resourceKey: album.resourceKey, signal });
  const time = now();
  const listed = new Set();
  transaction(db, () => {
    const select = db.prepare('SELECT * FROM room_photos WHERE property_id=? AND file_id=?');
    const insert = db.prepare(`INSERT INTO room_photos(property_id,folder_id,file_id,resource_key,name,folder_path,mime_type,size_bytes,md5,modified_at,
      local_status,listed_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'listed',?,?)`);
    const update = db.prepare(`UPDATE room_photos SET folder_id=?,resource_key=?,name=?,folder_path=?,mime_type=?,size_bytes=?,md5=?,modified_at=?,
      local_status=CASE WHEN ? THEN 'listed' ELSE local_status END,
      ai_label=CASE WHEN ? THEN NULL ELSE ai_label END, plan_state=CASE WHEN ? THEN NULL ELSE plan_state END, updated_at=? WHERE id=?`);
    for (const file of files) {
      listed.add(file.id);
      const path = file.folderPath.join(' / ');
      const row = select.get(propertyId, file.id);
      if (!row) insert.run(propertyId, album.folderId, file.id, file.resourceKey ?? null, file.name, path, file.mimeType, file.size, file.md5Checksum,
        file.modifiedTime, time, time);
      else {
        const changed = (file.md5Checksum != null
          ? (row.md5 ?? null) !== file.md5Checksum
          : ((row.modified_at ?? null) !== (file.modifiedTime ?? null) || (row.size_bytes ?? null) !== (file.size ?? null)))
          || row.local_status === 'gone';
        update.run(album.folderId, file.resourceKey ?? null, file.name, path, file.mimeType, file.size, file.md5Checksum, file.modifiedTime,
          changed ? 1 : 0, changed && !row.photo_id ? 1 : 0, changed && !row.photo_id ? 1 : 0, time, row.id);
      }
    }
    for (const row of db.prepare('SELECT id,file_id FROM room_photos WHERE property_id=?').all(propertyId)) {
      if (!listed.has(row.file_id)) db.prepare("UPDATE room_photos SET local_status='gone',updated_at=? WHERE id=?").run(time, row.id);
    }
  });

  const counts = { listed: files.length, downloaded: 0, cached: 0, too_large: 0, too_small: 0, failed: 0, broken: 0, cannot_convert: 0 };
  const work = db.prepare("SELECT * FROM room_photos WHERE property_id=? AND local_status<>'gone' ORDER BY folder_path,name").all(propertyId);
  const set = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare('UPDATE room_photos SET ' + keys.map(key => key + '=?').join(',') + ',updated_at=? WHERE id=?')
      .run(...keys.map(key => fields[key]), now(), id);
  };
  let done = 0;
  for (const row of work) {
    if (signal?.aborted) throw new Error('ROOM_PHOTOS_ABORTED');
    onProgress?.({ stage: 'download', done: done++, total: work.length, name: row.name });
    const original = row.original_sha256 ? cacheFile(dirs, 'originals', row.original_sha256) : null;
    if (row.local_status === 'ready' && original && existsSync(original)) { counts.cached++; continue; }
    if (['too_large', 'too_small', 'broken', 'cannot_convert'].includes(row.local_status) && row.original_sha256 !== null) {
      counts[row.local_status === 'too_large' ? 'too_large' : row.local_status]++;
      continue;
    }
    if (Number(row.size_bytes) > 40 * 1024 * 1024) { set(row.id, { local_status: 'too_large' }); counts.too_large++; continue; }
    let bytes;
    try {
      bytes = await drive.download({ id: row.file_id, size: row.size_bytes, resourceKey: row.resource_key }, { signal });
    } catch (error) {
      if (error.code === 'DRIVE_FILE_TOO_LARGE' || error.code === 'SHAREPOINT_FILE_TOO_LARGE') {
        set(row.id, { local_status: 'too_large' }); counts.too_large++; continue;
      }
      if (['DRIVE_AUTH_FAILED', 'DRIVE_NOT_CONNECTED', 'DRIVE_SIGNIN_EXPIRED', 'SHAREPOINT_ACCESS_DENIED', 'SHAREPOINT_NOT_FOUND'].includes(error.code)) throw error;
      set(row.id, { local_status: 'download_failed', error_code: error.code ?? 'DRIVE_DOWNLOAD_FAILED' });
      counts.failed++;
      continue;
    }
    if (row.md5 && md5(bytes) !== row.md5) {
      set(row.id, { local_status: 'download_failed', error_code: 'DRIVE_MD5_MISMATCH' });
      counts.failed++;
      continue;
    }
    counts.downloaded++;
    const originalSha = sha256(bytes);
    writeCache(dirs, 'originals', originalSha, bytes);
    const sniff = sniffImage(bytes);
    if (!sniff.format) { set(row.id, { local_status: 'broken', original_sha256: originalSha, error_code: 'IMAGE_UNKNOWN_FORMAT' }); counts.broken++; continue; }
    let info;
    try { info = await images.inspect(bytes, sniff.format); }
    catch (error) {
      const status = error.message === 'HEIC_CONVERTER_MISSING' ? 'cannot_convert' : 'broken';
      set(row.id, { local_status: status, original_sha256: originalSha, format: sniff.format, error_code: error.message });
      counts[status]++;
      continue;
    }
    writeCache(dirs, 'thumbs', originalSha + '.jpg', info.thumb);
    const base = { original_sha256: originalSha, format: sniff.format, width: info.width, height: info.height, phash: info.phash,
      sharpness: info.sharpness, brightness: info.brightness, error_code: null };
    if (Math.min(info.width, info.height) < MIN_SHORT_SIDE) { set(row.id, { ...base, local_status: 'too_small' }); counts.too_small++; continue; }
    let send = { sha: originalSha, mime: formatMime[sniff.format], size: bytes.length, converted: 0 };
    if (needsJpeg(sniff.format, bytes.length)) {
      try {
        const jpeg = await images.toJpeg(bytes, sniff.format);
        const sha = sha256(jpeg);
        writeCache(dirs, 'send', sha, jpeg);
        send = { sha, mime: 'image/jpeg', size: jpeg.length, converted: 1 };
      } catch (error) {
        set(row.id, { ...base, local_status: 'cannot_convert', error_code: error.message });
        counts.cannot_convert++;
        continue;
      }
    }
    set(row.id, { ...base, local_status: 'ready', send_sha256: send.sha, send_mime: send.mime, send_size: send.size, converted: send.converted });
  }
  onProgress?.({ stage: 'download', done: work.length, total: work.length });
  return counts;
}

// The bytes sent for a photo: the original, or the JPEG made from it.
function sendBytes(dirs, row) {
  const file = row.converted ? cacheFile(dirs, 'send', row.send_sha256) : cacheFile(dirs, 'originals', row.original_sha256);
  if (!existsSync(file)) throw new Error('PHOTO_CACHE_MISSING');
  return readFileSync(file);
}

export function photoThumb(dirs, db, id) {
  const row = db.prepare('SELECT original_sha256 FROM room_photos WHERE id=?').get(id);
  const file = row?.original_sha256 ? cacheFile(dirs, 'thumbs', row.original_sha256 + '.jpg') : null;
  return file && existsSync(file) ? readFileSync(file) : null;
}

// ---------- Rooms from DIMO ----------

const roomsKey = propertyId => 'room_photo_rooms:' + propertyId;
export const cachedRooms = (db, propertyId) => setting(db, roomsKey(propertyId), null);

// Calls GET /hotels/{id}/rooms, keeps the answer and copies the status of every photo this key sent onto its row.
export async function loadRooms(db, client, { propertyId, hotelId, signal } = {}) {
  const response = await client.getHotelRooms(hotelId, { signal });
  const rooms = Array.isArray(response?.rooms) ? response.rooms.filter(room => typeof room?.room_name === 'string' && room.room_name) : [];
  const snapshot = { hotel_id: hotelId, fetched_at: now(), name: response?.name ?? null, status: response?.status ?? null,
    gdrive_album_url: response?.gdrive_album_url ?? null, max_photos: response?.max_photos ?? null,
    max_pending_per_room: response?.max_pending_per_room ?? null, rooms, sent: Array.isArray(response?.sent) ? response.sent : [] };
  setSetting(db, roomsKey(propertyId), snapshot);
  applySent(db, propertyId, snapshot.sent);
  return snapshot;
}

function applySent(db, propertyId, sent) {
  if (!hasPhotos(db)) return;
  const rows = db.prepare('SELECT * FROM room_photos WHERE property_id=?').all(propertyId);
  const byRef = new Map(rows.map(row => [photoRef(row.file_id), row]));
  const time = now();
  for (const item of sent) {
    const row = (item.ref && byRef.get(item.ref)) ||
      rows.find(candidate => item.photo_id && candidate.photo_id === item.photo_id) ||
      rows.find(candidate => item.source_sha256 && (candidate.sent_sha256 === item.source_sha256 || candidate.send_sha256 === item.source_sha256));
    if (!row) continue;
    db.prepare(`UPDATE room_photos SET status=?,photo_id=COALESCE(?,photo_id),sent_room=COALESCE(?,sent_room),
      sent_sha256=COALESCE(sent_sha256,?),reject_reason=?,result=COALESCE(result,'RECEIVED'),checked_at=?,updated_at=? WHERE id=?`)
      .run(item.status ?? null, item.photo_id ?? null, item.room_name ?? null, item.source_sha256 ?? null,
        item.status === 'REJECTED' ? item.reason ?? null : null, time, time, row.id);
  }
}

// ---------- AI labels ----------

// Room facts zl-dimo already has for this hotel (rate sheet rows): names and occupancy, as hints for the AI.
export function roomFacts(db, propertyId) {
  if (!hasTable(db, 'rate_sheet_lines')) return [];
  return db.prepare(`SELECT l.room, GROUP_CONCAT(DISTINCT l.occupancy) AS occupancy, GROUP_CONCAT(DISTINCT l.meal_plan) AS meal_plan
    FROM rate_sheet_lines l JOIN rate_sheets s ON s.id=l.sheet_id WHERE s.property_id=? GROUP BY l.room ORDER BY l.room LIMIT 60`).all(propertyId)
    .map(row => ({ room: row.room, occupancy: row.occupancy ?? null }));
}

const labelSchema = z.object({
  id: z.coerce.number().int().positive(),
  label: z.string().trim().min(1).max(250),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().max(600).default(''),
  scene: z.string().trim().max(40).default('other'),
  blurry_or_dark: z.boolean().default(false),
});

// Asks the classifier (Codex, or a stand-in in tests) for one label per photo. The answer is checked here: a name that
// is not exactly one of DIMO's rooms becomes KHONG_XEP. New rooms on DIMO send every unsent photo back to the AI.
export async function classifyAlbum(db, dirs, { propertyId, rooms, classify, signal, batchSize = 8, onProgress = null, engine = 'codex' }) {
  const names = rooms.rooms.map(room => room.room_name);
  const roomsHash = sha256(json(names) + '|rules:' + ROOM_PHOTO_RULES_VERSION);
  const hashKey = 'room_photo_rooms_hash:' + propertyId;
  if (setting(db, hashKey, null) !== roomsHash) {
    db.prepare(`UPDATE room_photos SET ai_label=NULL,plan_state=NULL,plan_by=NULL WHERE property_id=? AND photo_id IS NULL
      AND (plan_by IS NULL OR plan_by<>'operator')`).run(propertyId);
    setSetting(db, hashKey, roomsHash);
  }
  const rows = db.prepare(`SELECT * FROM room_photos WHERE property_id=? AND local_status='ready' AND ai_label IS NULL AND photo_id IS NULL
    ORDER BY folder_path,name`).all(propertyId);
  const facts = roomFacts(db, propertyId);
  let labelled = 0;
  for (let at = 0; at < rows.length; at += batchSize) {
    if (signal?.aborted) throw new Error('ROOM_PHOTOS_ABORTED');
    const batch = rows.slice(at, at + batchSize);
    onProgress?.({ stage: 'classify', done: at, total: rows.length });
    const photos = batch.map(row => ({ id: row.id, file: row.name, folder: row.folder_path, width: row.width, height: row.height,
      thumb: cacheFile(dirs, 'thumbs', row.original_sha256 + '.jpg') }));
    const answer = await classify({ rooms: names, facts, photos, signal });
    const time = now();
    for (const raw of Array.isArray(answer) ? answer : []) {
      const parsed = labelSchema.safeParse(raw);
      if (!parsed.success || !batch.some(row => row.id === parsed.data.id)) continue;
      const item = parsed.data;
      const known = item.label === NO_ROOM || names.includes(item.label);
      db.prepare(`UPDATE room_photos SET ai_label=?,ai_confidence=?,ai_reason=?,ai_scene=?,ai_poor=?,ai_engine=?,ai_at=?,updated_at=? WHERE id=?`)
        .run(known ? item.label : NO_ROOM, known ? item.confidence : 0,
          (known ? item.reason : 'AI chọn tên "' + item.label + '" không có trong danh sách hạng phòng của DIMO').slice(0, 300),
          photoScenes.includes(item.scene) ? item.scene : 'other', item.blurry_or_dark ? 1 : 0, engine, time, time, item.id);
      labelled++;
    }
  }
  onProgress?.({ stage: 'classify', done: rows.length, total: rows.length });
  return { labelled, asked: rows.length };
}

// ---------- Choosing the photos to send ----------

// The room a folder or file name points to: the longest DIMO room name found in it (accents and case ignored).
export function nameSignal(row, names) {
  const text = ' ' + words(row.folder_path + ' ' + String(row.name ?? '').replace(/\.[a-z0-9]+$/iu, '')) + ' ';
  return names.filter(name => words(name) && text.includes(' ' + words(name) + ' '))
    .sort((a, b) => words(b).length - words(a).length)[0] ?? null;
}

// The note DIMO shows its reviewer (first 300 characters). A SharePoint photo has no source link, so the note says where it
// comes from: "Ảnh từ album SharePoint của khách sạn A'dor, thư mục Deluxe. <why this room>".
export function photoNote(row, hotelName = null) {
  const why = String(row.plan_note || row.ai_reason || '').trim();
  if (!String(row.file_id).startsWith('sp:')) return why.slice(0, 300);
  const folder = String(row.folder_path ?? '').split('/').map(part => part.trim()).filter(Boolean).at(-1);
  const source = 'Ảnh từ album SharePoint' + (hotelName ? ' của khách sạn ' + hotelName : '') + (folder ? ', thư mục ' + folder : '') + '.';
  return (why ? source + ' ' + why : source).slice(0, 300);
}

const alreadySent = row => Boolean(row.photo_id || ['RECEIVED', 'DUPLICATE', 'REJECTED_BEFORE'].includes(row.result) || row.status);

// Pure choice over the album rows and the latest GET /rooms: which photos go to which room, and why the others do not.
export function selectRoomPhotos(rows, rooms, { minConfidence = CONFIDENCE_MIN } = {}) {
  const names = rooms.rooms.map(room => room.room_name);
  const sent = Array.isArray(rooms.sent) ? rooms.sent : [];
  const sentRefs = new Set(sent.map(item => item.ref).filter(Boolean));
  const sentShas = new Set(sent.map(item => item.source_sha256).filter(Boolean));
  const localSent = rows.filter(alreadySent);
  const sentMd5 = new Set(localSent.map(row => row.md5).filter(Boolean));
  for (const row of localSent) for (const sha of [row.sent_sha256, row.send_sha256]) if (sha) sentShas.add(sha);
  const proposed = [];
  const excluded = [];
  const candidates = [];
  for (const row of rows) {
    if (row.local_status !== 'ready') continue;
    if (alreadySent(row) || sentRefs.has(photoRef(row.file_id)) || sentShas.has(row.send_sha256) || sentShas.has(row.original_sha256) ||
      (row.md5 && sentMd5.has(row.md5))) continue;
    const no = reason => excluded.push({ row, reason });
    if (row.plan_by === 'operator') {
      if (row.plan_state === 'excluded') { no('Người vận hành đã bỏ ảnh này'); continue; }
      if (row.plan_state === 'chosen' && names.includes(row.plan_room)) {
        candidates.push({ row, room: row.plan_room, note: row.plan_note || row.ai_reason || '', operator: true });
        continue;
      }
    }
    // DIMO already holds this photo in another room: the operator looks at it and decides; it is not sent again by itself.
    if (row.error_code === 'PHOTO_IN_OTHER_ROOM') { no('DIMO báo ảnh đã nằm ở hạng phòng khác; xem lại rồi tự chọn nếu vẫn muốn gửi'); continue; }
    if (!row.ai_label) { no('Chưa được AI xếp'); continue; }
    if (row.ai_label === NO_ROOM) { no(row.ai_reason || 'AI không xếp được vào hạng phòng nào'); continue; }
    if (!names.includes(row.ai_label)) { no('Hạng phòng "' + row.ai_label + '" không còn trên DIMO'); continue; }
    if (row.ai_poor || (row.brightness != null && row.brightness < 35)) { no('Ảnh mờ hoặc tối'); continue; }
    if (sceneReasons[row.ai_scene]) { no(sceneReasons[row.ai_scene]); continue; }
    const signal = nameSignal(row, names);
    if (signal && signal !== row.ai_label) { no('Tên thư mục/tệp chỉ "' + signal + '" nhưng nội dung ảnh giống "' + row.ai_label + '"'); continue; }
    if ((row.ai_scene === 'bathroom' || row.ai_scene === 'detail') && signal !== row.ai_label) {
      no('Ảnh phòng tắm hoặc chi tiết nhỏ nằm ngoài thư mục của hạng phòng'); continue;
    }
    if (!(row.ai_confidence >= minConfidence)) { no('Độ tin cậy ' + Number(row.ai_confidence ?? 0).toFixed(2) + ' dưới ' + minConfidence); continue; }
    candidates.push({ row, room: row.ai_label, note: row.ai_reason || '', operator: false });
  }
  // Near duplicates (perceptual hash): keep the sharper photo, also against photos already sent.
  const kept = [];
  const byQuality = [...candidates].sort((a, b) => Number(b.operator) - Number(a.operator) || (b.row.sharpness ?? 0) - (a.row.sharpness ?? 0));
  for (const item of byQuality) {
    const twin = [...kept.map(other => other.row), ...localSent].find(other => other.phash && hammingDistance(other.phash, item.row.phash) <= NEAR_DUPLICATE_BITS);
    if (twin && !item.operator) excluded.push({ row: item.row, reason: 'Trùng hoặc gần trùng ảnh "' + twin.name + '"' });
    else kept.push(item);
  }
  for (const name of names) {
    const room = rooms.rooms.find(item => item.room_name === name);
    const cap = Math.max(0, Math.min(Number(room.free_slots ?? 0), Number(room.pending_slots ?? room.free_slots ?? 0)));
    const ranked = kept.filter(item => item.room === name).sort((a, b) =>
      Number(b.operator) - Number(a.operator) ||
      Number((b.row.width ?? 0) > (b.row.height ?? 0)) - Number((a.row.width ?? 0) > (a.row.height ?? 0)) ||
      (sceneRank[a.row.ai_scene] ?? 4) - (sceneRank[b.row.ai_scene] ?? 4) ||
      (b.row.ai_confidence ?? 0) - (a.row.ai_confidence ?? 0) || (b.row.sharpness ?? 0) - (a.row.sharpness ?? 0));
    ranked.forEach((item, index) => {
      if (index < cap) proposed.push({ row: item.row, room_name: name, note: item.note.slice(0, 300), operator: item.operator });
      else excluded.push({ row: item.row, reason: 'Hạng phòng chỉ còn ' + cap + ' chỗ trống' });
    });
  }
  return { proposed, excluded };
}

// Stores the proposal on the rows; the operator's own choices stay as they are.
export function planAlbum(db, propertyId, rooms) {
  const rows = db.prepare("SELECT * FROM room_photos WHERE property_id=? AND local_status<>'gone'").all(propertyId);
  const { proposed, excluded } = selectRoomPhotos(rows, rooms);
  transaction(db, () => {
    const time = now();
    const save = db.prepare(`UPDATE room_photos SET plan_state=?,plan_room=?,plan_note=?,plan_reason=?,
      plan_by=CASE WHEN plan_by='operator' THEN plan_by ELSE 'auto' END,updated_at=? WHERE id=?`);
    for (const item of proposed) save.run(item.operator ? 'chosen' : 'proposed', item.room_name, item.note, null, time, item.row.id);
    for (const item of excluded) save.run('excluded', item.row.plan_by === 'operator' ? item.row.plan_room : null,
      item.row.plan_note, item.reason, time, item.row.id);
  });
  return { proposed: proposed.length, excluded: excluded.length };
}

export const planEditInput = z.strictObject({
  id: idSchema,
  room_name: z.string().trim().min(1).max(250).nullable(),
  note: z.string().trim().max(300).optional(),
});

// The operator moves a photo to another DIMO room (only names from the latest GET /rooms), drops it, or adds a
// KHONG_XEP photo.
export function editRoomPhotoPlan(db, input) {
  const value = planEditInput.parse(input);
  const row = db.prepare('SELECT * FROM room_photos WHERE id=?').get(value.id);
  if (!row) throw new Error('PHOTO_NOT_FOUND');
  if (alreadySent(row)) throw new Error('PHOTO_ALREADY_SENT');
  if (value.room_name !== null) {
    const rooms = cachedRooms(db, row.property_id);
    if (!rooms?.rooms?.some(room => room.room_name === value.room_name)) throw new Error('ROOM_NOT_IN_DIMO_LIST');
    if (row.local_status !== 'ready') throw new Error('PHOTO_NOT_READY');
  }
  db.prepare(`UPDATE room_photos SET plan_state=?,plan_room=?,plan_note=?,plan_by='operator',plan_reason=?,error_code=NULL,message=NULL,
    updated_at=? WHERE id=?`).run(
    value.room_name ? 'chosen' : 'excluded', value.room_name, (value.note ?? row.plan_note ?? row.ai_reason ?? '').slice(0, 300) || null,
    value.room_name ? null : 'Người vận hành đã bỏ ảnh này', now(), row.id);
  return db.prepare('SELECT id,plan_state,plan_room,plan_note FROM room_photos WHERE id=?').get(row.id);
}

// ---------- Sending ----------

// Sends the confirmed photos one by one and applies the contract's error table. Checks photos:write on GET /me first
// and calls no photo endpoint without it.
export async function sendRoomPhotos(db, dirs, { propertyId, client, hotelId = null, ids = null, images = null, signal, onProgress = null }) {
  const me = await client.getMe({ signal });
  if (!Array.isArray(me?.scopes) || !me.scopes.includes(PHOTOS_SCOPE)) throw new Error('PHOTOS_SCOPE_MISSING');
  const hotel = hotelId ?? dimoHotelId(db, propertyId);
  if (!hotel) throw new Error('HOTEL_NOT_PUSHED');
  let rooms = await loadRooms(db, client, { propertyId, hotelId: hotel, signal });
  const wanted = ids ? new Set(ids.map(Number)) : null;
  const rows = db.prepare(`SELECT * FROM room_photos WHERE property_id=? AND local_status='ready' AND plan_state IN ('proposed','chosen')
    AND plan_room IS NOT NULL ORDER BY plan_room,id`).all(propertyId).filter(row => !wanted || wanted.has(row.id));
  const names = new Set(rooms.rooms.map(room => room.room_name));
  const left = new Map(rooms.rooms.map(room => [room.room_name,
    Math.max(0, Math.min(Number(room.free_slots ?? 0), Number(room.pending_slots ?? room.free_slots ?? 0)))]));
  const sentRefs = new Set(rooms.sent.map(item => item.ref));
  const stoppedRooms = new Set();
  const outcome = { sent: [], failed: [], skipped: [], stopped: null, message: null, rooms_refreshed: false };
  // The hotel's whole waiting queue: once it holds 120 photos nothing more is sent.
  let hotelPending = rooms.rooms.reduce((sum, room) => sum + (Number(room.pending_count) || 0), 0);
  if (hotelPending >= HOTEL_PENDING_MAX) outcome.stopped = 'PENDING_FULL_HOTEL';
  let roomsStale = false;
  const save = (row, fields) => {
    const keys = Object.keys(fields);
    db.prepare('UPDATE room_photos SET ' + keys.map(key => key + '=?').join(',') + ',updated_at=? WHERE id=?')
      .run(...keys.map(key => fields[key]), now(), row.id);
  };
  const hotelName = db.prepare('SELECT name FROM properties WHERE id=?').get(propertyId)?.name ?? null;
  let index = 0;
  for (const row of rows) {
    onProgress?.({ stage: 'send', done: index++, total: rows.length, name: row.name });
    if (!outcome.stopped && hotelPending >= HOTEL_PENDING_MAX) outcome.stopped = 'PENDING_FULL_HOTEL';
    if (outcome.stopped) { outcome.skipped.push({ id: row.id, reason: outcome.stopped }); continue; }
    if (alreadySent(row) || sentRefs.has(photoRef(row.file_id))) { outcome.skipped.push({ id: row.id, reason: 'ALREADY_SENT' }); continue; }
    if (!names.has(row.plan_room)) {
      save(row, { plan_state: null, plan_room: null, plan_by: null, ai_label: null, error_code: 'ROOM_NOT_FOUND',
        message: 'Hạng phòng không còn trong danh sách của DIMO; cần xếp lại.' });
      outcome.skipped.push({ id: row.id, reason: 'ROOM_NOT_FOUND' });
      continue;
    }
    if (stoppedRooms.has(row.plan_room) || (left.get(row.plan_room) ?? 0) <= 0) { outcome.skipped.push({ id: row.id, reason: 'NO_FREE_SLOT' }); continue; }
    let bytes;
    try { bytes = sendBytes(dirs, row); }
    catch { save(row, { error_code: 'PHOTO_CACHE_MISSING', message: 'Tệp đã tải không còn; đọc lại thư mục Drive.' }); outcome.failed.push({ id: row.id, code: 'PHOTO_CACHE_MISSING' }); continue; }
    let converted = Boolean(row.converted);
    for (let shrink = 0; ; shrink++) {
      const fields = {
        bytes, mime: converted ? 'image/jpeg' : row.send_mime,
        filename: converted ? String(row.name).replace(/\.[A-Za-z0-9]+$/u, '') + '.jpg' : row.name,
        room_name: row.plan_room, ref: photoRef(row.file_id), source_sha256: sha256(bytes),
        source_url: photoSourceUrl(row.file_id, row.resource_key), note: photoNote(row, hotelName),
        // "verified" only when a person looked at this photo and chose its room; the AI's own proposal goes "unverified".
        verification: row.plan_by === 'operator' ? 'verified' : 'unverified',
      };
      try {
        const answer = await client.uploadRoomPhoto(hotel, fields, { signal });
        save(row, { result: answer?.result ?? 'RECEIVED', status: answer?.status ?? 'PENDING', photo_id: answer?.photo_id ?? null,
          sent_room: answer?.room_name ?? row.plan_room, sent_sha256: fields.source_sha256, error_code: null,
          message: answer?.message ?? null, reject_reason: null, sent_at: now() });
        left.set(row.plan_room, (left.get(row.plan_room) ?? 1) - 1);
        if (answer?.result !== 'DUPLICATE') hotelPending++;
        outcome.sent.push({ id: row.id, ref: fields.ref, room_name: row.plan_room, result: answer?.result, status: answer?.status, photo_id: answer?.photo_id });
        photoLog(dirs, { event: 'sent', id: row.id, ref: fields.ref, room: row.plan_room, result: answer?.result, status: answer?.status, photo_id: answer?.photo_id });
        break;
      } catch (error) {
        const code = error instanceof DimoApiError ? error.code : 'PHOTO_SEND_FAILED';
        const message = error?.dimoMessage ?? null;
        photoLog(dirs, { event: 'error', id: row.id, ref: fields.ref, room: row.plan_room, code, status: error?.status ?? null });
        if (code === 'FILE_TOO_LARGE' && !converted && images && shrink === 0) {
          try {
            bytes = await images.toJpeg(bytes, sniffImage(bytes).format);
            const sha = sha256(bytes);
            writeCache(dirs, 'send', sha, bytes);
            save(row, { converted: 1, send_sha256: sha, send_mime: 'image/jpeg', send_size: bytes.length });
            converted = true;
            continue;
          } catch {}
        }
        const fail = (extra = {}) => {
          save(row, { error_code: code, message, ...extra });
          outcome.failed.push({ id: row.id, code, message });
        };
        if (code === 'SCOPE_DENIED') { fail(); outcome.stopped = code; }
        else if (code === 'HOTEL_NOT_FOUND') { fail(); outcome.stopped = code; }
        else if (code === 'ROOM_NOT_FOUND') {
          fail({ plan_state: null, plan_room: null, plan_by: null, ai_label: null,
            message: (message ?? 'Hạng phòng không có trên DIMO.') + (Array.isArray(error.detail?.rooms) ? ' Tên hợp lệ: ' + error.detail.rooms.join(', ') : '') });
          roomsStale = true;
        } else if (programmingErrors.has(code)) fail();
        else if (code === 'INVALID_IMAGE') fail({ local_status: 'broken' });
        else if (code === 'PHOTO_REJECTED_BEFORE') fail({ result: 'REJECTED_BEFORE', status: 'REJECTED', reject_reason: message });
        else if (code === 'PHOTO_IN_OTHER_ROOM') fail();
        else if (code === 'PENDING_FULL') {
          fail();
          // The same code for a full room (12) and a full hotel (120): the room's pending_slots on DIMO tell which.
          let room = null;
          try {
            rooms = await loadRooms(db, client, { propertyId, hotelId: hotel, signal });
            outcome.rooms_refreshed = true;
            room = rooms.rooms.find(item => item.room_name === row.plan_room);
          } catch {}
          if (room && Number(room.pending_slots) === 0) stoppedRooms.add(row.plan_room);
          else outcome.stopped = 'PENDING_FULL_HOTEL';
        } else if (code === 'STORAGE_FULL' || code === 'STORAGE_ERROR') { fail(); outcome.stopped = code; }
        else if (code === 'DIMO_NETWORK_ERROR' || code === 'DIMO_TIMEOUT') { fail(); outcome.stopped = 'NETWORK'; }
        else if (error?.status === 429) { fail(); outcome.stopped = 'RATE_LIMITED'; }
        else fail();
        break;
      }
    }
  }
  onProgress?.({ stage: 'send', done: rows.length, total: rows.length });
  if (roomsStale && !outcome.stopped) {
    rooms = await loadRooms(db, client, { propertyId, hotelId: hotel, signal });
    outcome.rooms_refreshed = true;
  }
  if (outcome.stopped) outcome.message = stopMessages[outcome.stopped] ?? null;
  return outcome;
}

// "Cập nhật trạng thái": PENDING / APPROVED / REJECTED (with DIMO's reason) for every photo this key sent.
export async function refreshRoomPhotoStatus(db, { propertyId, client, hotelId = null, signal } = {}) {
  const hotel = hotelId ?? dimoHotelId(db, propertyId);
  if (!hotel) throw new Error('HOTEL_NOT_PUSHED');
  const rooms = await loadRooms(db, client, { propertyId, hotelId: hotel, signal });
  return { rooms: rooms.rooms.length, sent: rooms.sent.length, photos: roomPhotoState(db, propertyId).photos.filter(alreadySent) };
}

// ---------- What the dashboard shows ----------

export function roomPhotoState(db, propertyId, { scopes = null } = {}) {
  if (!hasPhotos(db)) return { available: false, photos: [] };
  const property = db.prepare('SELECT id,name,gdrive_album_url FROM properties WHERE id=?').get(propertyId);
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  const rooms = cachedRooms(db, propertyId);
  const photos = db.prepare("SELECT * FROM room_photos WHERE property_id=? AND local_status<>'gone' ORDER BY folder_path,name").all(propertyId)
    .map(row => ({
      id: row.id, file_id: row.file_id, name: row.name, folder_path: row.folder_path, local_status: row.local_status,
      width: row.width, height: row.height, converted: Boolean(row.converted), has_thumb: Boolean(row.original_sha256),
      ai_label: row.ai_label, ai_confidence: row.ai_confidence, ai_reason: row.ai_reason, ai_scene: row.ai_scene,
      plan_state: row.plan_state, plan_by: row.plan_by, plan_room: row.plan_room, plan_note: row.plan_note, plan_reason: row.plan_reason,
      result: row.result, status: row.status, photo_id: row.photo_id, sent_room: row.sent_room, sent_at: row.sent_at,
      error_code: row.error_code, message: row.message, reject_reason: row.reject_reason,
    }));
  return {
    available: true, property_id: property.id, name: property.name, gdrive_album_url: property.gdrive_album_url,
    hotel_id: dimoHotelId(db, propertyId), rooms, can_send: scopes ? scopes.includes(PHOTOS_SCOPE) : null, photos,
  };
}


// ---------- One task at a time, shared by the dashboard and the CLI ----------

// scan: read the Drive album; classify: GET /rooms then the AI and the proposal; send: the confirmed photos;
// refresh: statuses from GET /rooms. Factories make the Drive client, the image worker, the DIMO client and the AI.
export async function runRoomPhotoTask(db, dirs, { task, propertyId, ids = null, hotelId = null, makeDrive, makeSharePoint = null, makeImages, makeClient,
  makeClassifier, signal, onProgress = null }) {
  if (task === 'scan') {
    const { album } = propertyWithAlbum(db, propertyId);
    const drive = album.provider === 'sharepoint'
      ? (makeSharePoint ? await makeSharePoint() : createSharePointClient())
      : await makeDrive();
    const images = makeImages();
    try { return { task, counts: await scanAlbum(db, dirs, { propertyId, drive, images, signal, onProgress }) }; }
    finally { await images.close(); }
  }
  const client = await makeClient();
  const hotel = hotelId ?? dimoHotelId(db, propertyId);
  if (!hotel) throw new Error('HOTEL_NOT_PUSHED');
  if (task === 'classify') {
    const rooms = await loadRooms(db, client, { propertyId, hotelId: hotel, signal });
    if (!rooms.rooms.length) throw new Error('DIMO_ROOMS_EMPTY');
    const labels = await classifyAlbum(db, dirs, { propertyId, rooms, classify: makeClassifier(), signal, onProgress });
    return { task, ...labels, plan: planAlbum(db, propertyId, rooms) };
  }
  if (task === 'send') {
    const images = makeImages();
    try {
      const outcome = await sendRoomPhotos(db, dirs, { propertyId, client, hotelId: hotel, ids, images, signal, onProgress });
      const rooms = cachedRooms(db, propertyId);
      if (rooms) planAlbum(db, propertyId, rooms);
      return { task, ...outcome };
    } finally { await images.close(); }
  }
  if (task === 'refresh') return { task, ...await refreshRoomPhotoStatus(db, { propertyId, client, hotelId: hotel, signal }) };
  throw new Error('ROOM_PHOTO_TASK_INVALID');
}
