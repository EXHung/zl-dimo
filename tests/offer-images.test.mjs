import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addGroup, ingest, openStore, replaceStoredImage, restoreFullSizeImages, setSetting, setting } from '../src/database.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { listOfferPosts, offerPost, publishOfferPosts, refreshOfferPosts, setOfferPublish, sharpenOfferImages } from '../src/offer-posts.mjs';
import { paths, sha256 } from '../src/runtime.mjs';

// Synthetic only: an invented group and "photos" that are PNG headers of a given size followed by a few bytes.
const minute = 60_000;
const later = ms => new Date(Date.now() + ms).toISOString();
function png(width, height, tag) {
  const header = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.from('synthetic-' + tag)]);
}

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-offer-images-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { dirs, db };
}

const groupId = 'grp-images';
function event(sourceId, extra) {
  return { kind: 'text', attachments: [], source: 'mock', accountId: 'synthetic', groupId, sender: 'Mẫu', sourceId, sentAt: later(1000), ...extra };
}
function send(db, dirs, events) {
  ingest(db, dirs, db.prepare('SELECT * FROM groups WHERE id=?').get(groupId), { checkpoint: { tail: events.at(-1).sourceId }, events });
}

// One post: a text and an album of two photos, published once.
async function published(db, dirs, text, photos, source = 's') {
  if (!db.prepare('SELECT 1 FROM groups WHERE id=?').get(groupId)) {
    addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: true });
    setOfferPublish(db, { groupId, enabled: true });
    setSetting(db, 'dimo_connection', { base_url: 'http://127.0.0.1:9', scopes: ['offers:publish'] });
  }
  send(db, dirs, [event(source + '1', { text, sentAt: later(1000) }),
    event(source + '2', { kind: 'image', text: null, sentAt: later(2000), metadata: { attachment_version: 'v-' + source },
      attachments: photos.map((bytes, index) => ({ kind: 'image', name: null, mime: 'image/png', bytes, ...(index ? {} : { imageSource: 'preview', imageNote: 'VIEWER_NOT_OPENED' }) })) })]);
  const ids = [source + '1', source + '2'].map(key => db.prepare('SELECT id FROM messages WHERE source_key=?').get('id:' + key).id);
  const batch = claimBatch(db);
  submitBatch(db, submissionSchema.parse({ batch_id: batch.id, promotions: [],
    offer_posts: [{ message_ids: ids, label: 'offer_post', confidence: 0.93, reason: 'Ưu đãi mẫu', exclude_attachment_ids: [] }],
    results: batch.messages.map(message => ({ message_id: message.id, disposition: 'relevant' })) }));
  completeBatch(db, batch.id);
  await publishOfferPosts(db, dirs, { client: fakeDimo(), time: later(16 * minute) });
  return listOfferPosts(db).posts.find(post => post.text_verbatim === text);
}

function fakeDimo({ failPut = null } = {}) {
  const calls = [];
  let media = 0;
  return {
    calls,
    getMe: async () => ({ scopes: ['offers:publish'] }),
    uploadOfferMedia: async ({ sha256: sum, filename }) => { calls.push({ op: 'media', sum, filename }); return { media_id: 'med_' + (++media) + '_' + sum.slice(0, 6), kind: 'image' }; },
    putOfferPost: async (externalId, body) => {
      calls.push({ op: 'put', externalId, body });
      if (failPut) throw failPut;
      return { post_id: 'op_1', result: body.version > 1 ? 'UPDATED' : 'CREATED', state: 'VISIBLE' };
    },
    deleteOfferPost: async () => ({ state: 'RETRACTED' }),
    listOfferPosts: async () => ({ items: [] }),
  };
}

test('a photo replaced by its full-size copy keeps the message content hash, so the next scan makes no new revision', t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: true });
  const sentAt = later(1000);
  send(db, dirs, [event('m1', { kind: 'image', text: null, sentAt, metadata: { attachment_version: 'v1' },
    attachments: [{ kind: 'image', name: null, mime: 'image/png', bytes: png(300, 200, 'a'), imageSource: 'preview', imageNote: 'VIEWER_NOT_OPENED' }] })]);
  const message = db.prepare("SELECT id,revision,content_hash FROM messages WHERE source_key='id:m1'").get();
  const photo = db.prepare('SELECT * FROM attachments WHERE message_id=?').get(message.id);
  assert.equal(photo.image_source, 'preview');
  assert.equal(photo.image_note, 'VIEWER_NOT_OPENED');

  const big = png(1500, 1000, 'a');
  replaceStoredImage(db, dirs, photo.id, big, 'image/png');
  const after = db.prepare('SELECT * FROM attachments WHERE id=?').get(photo.id);
  assert.equal(after.sha256, sha256(big));
  assert.equal(after.image_source, 'viewer');
  assert.notEqual(db.prepare('SELECT content_hash FROM messages WHERE id=?').get(message.id).content_hash, message.content_hash);

  // The scan reads the cached file back (no bytes, stored): same message, no new revision.
  send(db, dirs, [event('m1', { kind: 'image', text: null, sentAt, metadata: { attachment_version: 'v1' },
    attachments: [{ kind: 'image', name: null, mime: 'image/png', downloadStatus: 'stored' }] })]);
  assert.equal(db.prepare('SELECT revision FROM messages WHERE id=?').get(message.id).revision, message.revision);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM attachments WHERE message_id=?').get(message.id).n, 1);
});

test('full-size photos go up once: larger copies replace the old ones, the rest and the places stay, a second run sends nothing', async t => {
  const { dirs, db } = store(t);
  const post = await published(db, dirs, 'Ưu đãi Mũi Né (mẫu)', [png(300, 193, 'a'), png(1024, 683, 'b')]);
  const first = offerPost(db, post.id);
  setSetting(db, 'offer_places_sent', { [post.id]: { version: 1, places: ['Mũi Né'] } });
  const copies = { 0: { bytes: png(506, 326, 'a'), mime: 'image/png' }, 1: { bytes: png(1024, 683, 'b2'), mime: 'image/png' } };
  const fetchImage = async ({ attachment }) => copies[attachment.slot];

  const plan = await sharpenOfferImages(db, dirs, { client: fakeDimo(), fetchImage, dryRun: true, time: later(20 * minute) });
  assert.deepEqual(plan.replaced.map(item => [item.file, item.before, item.after]), [['media-2.png', [300, 193], [506, 326]]]);
  assert.equal(offerPost(db, post.id).version, 1, 'a dry run changes nothing');

  const client = fakeDimo();
  const run = await sharpenOfferImages(db, dirs, { client, fetchImage, time: later(21 * minute) });
  assert.deepEqual(run.sent.map(item => [item.version, item.result, item.photos]), [[2, 'UPDATED', 1]]);
  assert.equal(client.calls.filter(call => call.op === 'media').length, 1, 'only the larger photo is uploaded');
  const put = client.calls.find(call => call.op === 'put').body;
  assert.equal(put.version, 2);
  assert.equal(put.text, first.text_verbatim);
  assert.deepEqual(put.places, ['Mũi Né']);
  assert.equal(put.media.length, 2);
  assert.match(put.media[0].media_id, /^med_1_/u, 'the first photo is the new upload');
  assert.equal(put.media[1].media_id, first.parts.find(part => part.seq === 3).dimo_media_id, 'the second photo stays as DIMO has it');
  assert.deepEqual(run.small.map(item => [item.file, item.width]), [['media-2.png', 506]], 'still under 1000 px after the full-size copy');

  const saved = offerPost(db, post.id);
  assert.equal(saved.version, 2);
  assert.equal(saved.published_version, 2);
  assert.equal(saved.parts.find(part => part.seq === 2).sha256, sha256(copies[0].bytes));
  // The next rebuild from the messages finds the same content: nothing new goes to DIMO.
  refreshOfferPosts(db, { time: later(30 * minute) });
  assert.equal(offerPost(db, post.id).state, 'published');
  assert.equal(offerPost(db, post.id).version, 2);
  assert.equal((await publishOfferPosts(db, dirs, { client, time: later(60 * minute) })).published.length, 0);
  assert.equal((await sharpenOfferImages(db, dirs, { client, fetchImage, time: later(61 * minute) })).sent.length, 0, 'done posts are not sent again');
});

test('no larger copy: nothing is sent; a failed fetch is listed as a preview; a DIMO error stops with its answer and changes nothing', async t => {
  const { dirs, db } = store(t);
  const same = await published(db, dirs, 'Ưu đãi Đà Lạt (mẫu)', [png(1024, 683, 'c'), png(800, 600, 'd')], 'x');
  const client = fakeDimo();
  const quiet = await sharpenOfferImages(db, dirs, { client, time: later(20 * minute),
    fetchImage: async ({ attachment }) => attachment.slot === 0 ? { bytes: png(1024, 683, 'c'), mime: 'image/png' } : { reason: 'NOT_SAVED_IN_30_SECONDS' } });
  assert.deepEqual(quiet.not_needed.map(item => item.id), [same.id]);
  assert.deepEqual(quiet.preview.map(item => [item.file, item.reason]), [['media-3.png', 'NOT_SAVED_IN_30_SECONDS']]);
  assert.equal(client.calls.length, 0);

  const other = await published(db, dirs, 'Ưu đãi Huế (mẫu)', [png(300, 300, 'e')], 'y');
  const refusal = Object.assign(new Error('MEDIA_TOO_LARGE'), { code: 'MEDIA_TOO_LARGE', status: 413, dimoMessage: 'Tệp quá lớn (mẫu).', detail: { error: 'MEDIA_TOO_LARGE' } });
  const failing = fakeDimo({ failPut: refusal });
  const stopped = await sharpenOfferImages(db, dirs, { client: failing, time: later(21 * minute),
    fetchImage: async () => ({ bytes: png(1200, 1200, 'e2'), mime: 'image/png' }) });
  assert.equal(stopped.stopped, 'DIMO_ERROR');
  assert.deepEqual(stopped.dimo_error, { id: other.id, external_id: other.external_id, status: 413, code: 'MEDIA_TOO_LARGE', message: 'Tệp quá lớn (mẫu).', detail: { error: 'MEDIA_TOO_LARGE' } });
  assert.equal(offerPost(db, other.id).version, 1);
  assert.equal(offerPost(db, other.id).parts.find(part => part.kind === 'image').sha256, sha256(png(300, 300, 'e')));
  assert.equal((setting(db, 'offer_hd_resend', {}) ?? {})[other.id], undefined, 'tried again next time');
});

test('posts tied to a hotel DIMO no longer lists, expired posts and posts hidden by DIMO are left alone', async t => {
  const { dirs, db } = store(t);
  const hidden = await published(db, dirs, 'Ưu đãi khách sạn mẫu (mẫu)', [png(300, 300, 'h')], 'h');
  const shown = await published(db, dirs, 'Ưu đãi Sa Pa (mẫu)', [png(300, 300, 'k')], 'k');
  const dimoHidden = await published(db, dirs, 'Ưu đãi Hạ Long (mẫu)', [png(300, 300, 'q')], 'q');
  const time = new Date().toISOString();
  db.prepare('INSERT INTO properties(property_key,name,province_city,created_at,updated_at) VALUES (?,?,?,?,?)').run('khach-san-mau--mau', 'Khách sạn mẫu', 'Mẫu', time, time);
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES ('prop:khach-san-mau--mau','hotel','LINKED','h_mau',?)").run(time);
  setSetting(db, 'dimo_hotel_names', { other: 'Khách sạn khác' });
  db.prepare('UPDATE offer_posts SET hotel_hints=? WHERE id=?').run(JSON.stringify([{ name: 'Khách sạn mẫu', confidence: 0.9 }]), hidden.id);
  db.prepare("UPDATE offer_posts SET dimo_state='HIDDEN_BY_DIMO' WHERE id=?").run(dimoHidden.id);
  const fetched = [];
  const fetchImage = async ({ post }) => { fetched.push(post.id); return { bytes: png(1200, 1200, 'z' + post.id), mime: 'image/png' }; };
  const run = await sharpenOfferImages(db, dirs, { client: fakeDimo(), fetchImage, dryRun: true, time: later(20 * minute) });
  assert.deepEqual(run.skipped.map(item => [item.id, item.reason]), [[hidden.id, 'HIDDEN_HOTEL']]);
  assert.deepEqual(fetched, [shown.id]);
  const expired = await sharpenOfferImages(db, dirs, { client: fakeDimo(), fetchImage, dryRun: true, time: later(45 * 86_400_000) });
  assert.equal(expired.checked, 0);
});

test('a full-size photo on an older revision goes to the latest one; a later re-read with only a preview keeps it', async t => {
  const { dirs, db } = store(t);
  const { collectGroup } = await import('../src/collector.mjs');
  const post = await published(db, dirs, 'Ưu đãi Phú Quốc (mẫu)', [png(300, 200, 'r')], 'r');
  const sentAt = db.prepare("SELECT sent_at FROM messages WHERE source_key='id:r2'").get().sent_at;
  const message = () => db.prepare("SELECT id,revision FROM messages WHERE source_key='id:r2'").get();
  const latest = () => db.prepare('SELECT sha256,image_source FROM attachments WHERE message_id=? AND revision=?').get(message().id, message().revision);
  // Zalo serves the same preview under another address: a new revision, while the post still points at the first one.
  send(db, dirs, [event('r2', { kind: 'image', text: null, sentAt, metadata: { attachment_version: 'v-r-other' },
    attachments: [{ kind: 'image', name: null, mime: 'image/png', bytes: png(300, 200, 'r') }] })]);
  assert.equal(message().revision, 2);
  const big = png(1500, 1000, 'r');
  let fetched = 0;
  const run = await sharpenOfferImages(db, dirs, { client: fakeDimo(), time: later(20 * minute),
    fetchImage: async () => { fetched++; return { bytes: big, mime: 'image/png' }; } });
  assert.deepEqual(run.sent.map(item => item.version), [2]);
  assert.equal(latest().sha256, sha256(big), 'the latest revision holds the full-size photo');
  refreshOfferPosts(db, { time: later(30 * minute) });
  assert.equal(offerPost(db, post.id).version, 2, 'the rebuild finds the same content');

  // The collector reads the message again under yet another address and gets only the preview: nothing changes.
  let downloads = 0;
  const row = { sourceId: 'r2', sentAt, sender: 'Mẫu', text: null, edited: null, recalled: null, replyId: null, kind: 'image',
    attachments: [{ kind: 'image' }], attachmentVersion: 'v-r-third', attachmentCount: 1,
    loadAttachments: async () => [(downloads++, { kind: 'image', mime: 'image/png', bytes: png(300, 200, 'r'), imageSource: 'preview' })] };
  const adapter = { async snapshot() { return { rows: [row] }; }, async close() {} };
  const group = () => db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  await collectGroup(db, dirs, adapter, group(), 'synthetic');
  await collectGroup(db, dirs, adapter, group(), 'synthetic');
  assert.equal(downloads, 0, 'photos kept at full size are not read again');
  assert.equal(message().revision, 2);
  assert.equal(latest().sha256, sha256(big));
  refreshOfferPosts(db, { time: later(40 * minute) });
  assert.equal(offerPost(db, post.id).version, 2);

  // An older build of the collector put the preview back (new revision): the next run takes the saved copy, no Zalo.
  send(db, dirs, [event('r2', { kind: 'image', text: null, sentAt, metadata: { attachment_version: 'v-r-fourth' },
    attachments: [{ kind: 'image', name: null, mime: 'image/png', bytes: png(300, 200, 'r') }] })]);
  refreshOfferPosts(db, { time: later(50 * minute) });
  await publishOfferPosts(db, dirs, { client: fakeDimo(), time: later(70 * minute) });
  assert.equal(offerPost(db, post.id).published_version, 3);
  const again = await sharpenOfferImages(db, dirs, { client: fakeDimo(), time: later(80 * minute),
    fetchImage: async () => { fetched++; return { reason: 'SHOULD_NOT_OPEN_ZALO' }; } });
  assert.deepEqual(again.sent.map(item => item.version), [4]);
  assert.equal(fetched, 1, 'Zalo was opened only the first time');
  assert.equal(latest().sha256, sha256(big));
});

test('a message with a full-size and a preview photo keeps the full-size one when read again', async t => {
  const { dirs, db } = store(t);
  const { collectGroup } = await import('../src/collector.mjs');
  addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: true });
  const sentAt = later(1000);
  const group = () => db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  const row = version => ({ sourceId: 'two', sentAt, text: null, edited: null, recalled: null, replyId: null, kind: 'image',
    attachments: [{ kind: 'image' }, { kind: 'image' }], attachmentVersion: version, attachmentCount: 2,
    loadAttachments: async () => [{ kind: 'image', mime: 'image/png', bytes: png(300, 200, 'p0') }, { kind: 'image', mime: 'image/png', bytes: png(300, 200, 'p1') }] });
  let rows = [row('a1')];
  const adapter = { async snapshot() { return { rows }; }, async close() {} };
  // The first read only anchors the group; the row is saved on the next one.
  rows = [{ ...row('a1'), sourceId: 'anchor', attachments: [], attachmentCount: 0, attachmentVersion: undefined, kind: 'text', text: 'mẫu' }];
  await collectGroup(db, dirs, adapter, group(), 'synthetic');
  rows = [rows[0], row('a1')];
  await collectGroup(db, dirs, adapter, group(), 'synthetic');
  const id = db.prepare("SELECT id FROM messages WHERE source_key='id:two'").get().id;
  const first = db.prepare('SELECT id FROM attachments WHERE message_id=? AND slot=0').get(id).id;
  const big = png(1500, 1000, 'p0');
  replaceStoredImage(db, dirs, first, big, 'image/png');
  rows = [rows[0], row('a2')];
  await collectGroup(db, dirs, adapter, group(), 'synthetic');
  const now = db.prepare('SELECT a.slot,a.sha256,a.image_source FROM attachments a JOIN messages m ON m.id=a.message_id AND a.revision=m.revision WHERE m.id=? ORDER BY slot').all(id);
  assert.deepEqual(now.map(item => [item.sha256, item.image_source]), [[sha256(big), 'viewer'], [sha256(png(300, 200, 'p1')), null]]);
});

test('a preview read back by an older collector is replaced again by the full-size copy kept in an earlier revision', async t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: true });
  const sentAt = later(1000);
  const read = (version, tag) => send(db, dirs, [event('o1', { kind: 'image', text: null, sentAt, metadata: { attachment_version: version },
    attachments: [{ kind: 'image', name: null, mime: 'image/png', bytes: png(300, 200, tag) }] })]);
  read('v1', 'o');
  const id = db.prepare("SELECT id FROM messages WHERE source_key='id:o1'").get().id;
  const big = png(1500, 1000, 'o');
  replaceStoredImage(db, dirs, db.prepare('SELECT id FROM attachments WHERE message_id=?').get(id).id, big, 'image/png');
  read('v2', 'o');
  const latest = () => db.prepare('SELECT a.sha256 FROM attachments a JOIN messages m ON m.id=a.message_id AND a.revision=m.revision WHERE m.id=?').get(id).sha256;
  assert.equal(latest(), sha256(png(300, 200, 'o')));
  assert.equal(restoreFullSizeImages(db, dirs), 1);
  assert.equal(latest(), sha256(big));
  assert.equal(restoreFullSizeImages(db, dirs), 0);
});
