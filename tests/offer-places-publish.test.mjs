import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addGroup, ingest, openStore, setSetting, setting } from '../src/database.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { listOfferPosts, offerPost, publishOfferPosts, resendOfferPostsWithPlaces, setOfferPublish } from '../src/offer-posts.mjs';
import { paths } from '../src/runtime.mjs';

// Synthetic only: invented group, texts and "images" of a few bytes.
const minute = 60_000;
const day = 86_400_000;
const later = ms => new Date(Date.now() + ms).toISOString();

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-offer-places-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { dirs, db };
}

function posted(db, dirs, text, source = 'p1') {
  const groupId = 'grp-places';
  if (!db.prepare('SELECT 1 FROM groups WHERE id=?').get(groupId)) {
    addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: true });
    setOfferPublish(db, { groupId, enabled: true });
  }
  const row = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  ingest(db, dirs, row, { checkpoint: { tail: source + 'b' }, events: [
    { kind: 'text', attachments: [], source: 'mock', accountId: 'synthetic', groupId, sender: 'Mẫu', sourceId: source, text, sentAt: later(1000) },
    { kind: 'image', source: 'mock', accountId: 'synthetic', groupId, sender: 'Mẫu', sourceId: source + 'b', text: null, sentAt: later(2000),
      attachments: [{ kind: 'image', name: 'a.jpg', mime: 'image/jpeg', bytes: Buffer.from('synthetic-image-' + source) }] }] });
  const ids = [source, source + 'b'].map(key => db.prepare('SELECT id FROM messages WHERE source_key=?').get('id:' + key).id);
  const batch = claimBatch(db);
  submitBatch(db, submissionSchema.parse({ batch_id: batch.id, promotions: [],
    offer_posts: [{ message_ids: ids, label: 'offer_post', confidence: 0.93, reason: 'Ưu đãi mẫu', exclude_attachment_ids: [] }],
    results: batch.messages.map(message => ({ message_id: message.id, disposition: 'relevant' })) }));
  completeBatch(db, batch.id);
  return listOfferPosts(db).posts.find(post => post.text_verbatim === text);
}

function fakeDimo({ failPut = null } = {}) {
  const calls = [];
  let media = 0;
  return {
    calls,
    getMe: async () => ({ scopes: ['offers:publish'] }),
    uploadOfferMedia: async ({ sha256 }) => { calls.push({ op: 'media' }); return { media_id: 'med_' + (++media), sha256 }; },
    putOfferPost: async (externalId, body) => {
      calls.push({ op: 'put', externalId, body });
      if (failPut) throw failPut;
      return { post_id: 'op_1', result: body.version > 1 ? 'UPDATED' : 'CREATED', state: 'VISIBLE' };
    },
    deleteOfferPost: async () => ({ state: 'RETRACTED' }),
    listOfferPosts: async () => ({ items: [] }),
  };
}
const connect = db => setSetting(db, 'dimo_connection', { base_url: 'http://127.0.0.1:9', scopes: ['offers:publish'] });

test('a new post goes up with its places; an old post goes again once with version+1 and the same content', async t => {
  const { dirs, db } = store(t);
  connect(db);
  const post = posted(db, dirs, 'Ưu đãi Tết tại Mũi Né, giảm 20% (mẫu)');
  const client = fakeDimo();
  await publishOfferPosts(db, dirs, { client, time: later(16 * minute) });
  const first = client.calls.find(call => call.op === 'put');
  assert.deepEqual(first.body.places, ['Mũi Né']);
  assert.equal(first.body.version, 1);
  const none = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(17 * minute) });
  assert.equal(none.sent.length, 0, 'a post already sent with places is not sent again');

  // A post published before places existed: DIMO has version 1 without them.
  setSetting(db, 'offer_places_sent', {});
  const plan = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(18 * minute), dryRun: true });
  assert.deepEqual(plan.planned.map(item => [item.id, item.version, item.places]), [[post.id, 2, ['Mũi Né']]]);
  assert.equal(client.calls.filter(call => call.op === 'put').length, 1, 'a dry run sends nothing');

  const done = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(19 * minute) });
  assert.deepEqual(done.sent.map(item => [item.version, item.result]), [[2, 'UPDATED']]);
  const second = client.calls.filter(call => call.op === 'put')[1].body;
  assert.equal(second.version, 2);
  assert.equal(second.text, first.body.text);
  assert.equal(second.content_sha256, first.body.content_sha256);
  assert.deepEqual(second.media, first.body.media, 'the files DIMO already has, no new upload');
  assert.equal(client.calls.filter(call => call.op === 'media').length, 1);
  const saved = offerPost(db, post.id);
  assert.equal(saved.version, 2);
  assert.equal(saved.published_version, 2);
  assert.equal(saved.state, 'published');

  assert.equal((await resendOfferPostsWithPlaces(db, dirs, { client, time: later(20 * minute) })).sent.length, 0);
  assert.equal((await publishOfferPosts(db, dirs, { client, time: later(40 * minute) })).published.length, 0, 'the queue has nothing new');
});

test('expired posts and posts hidden by DIMO are not sent again', async t => {
  const { dirs, db } = store(t);
  connect(db);
  const kept = posted(db, dirs, 'Combo Đà Lạt cuối tuần (mẫu)', 'k1');
  const hidden = posted(db, dirs, 'Voucher Nha Trang (mẫu)', 'h1');
  const client = fakeDimo();
  await publishOfferPosts(db, dirs, { client, time: later(16 * minute) });
  setSetting(db, 'offer_places_sent', {});
  db.prepare("UPDATE offer_posts SET dimo_state='HIDDEN_BY_DIMO' WHERE id=?").run(hidden.id);
  const expired = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(45 * day), dryRun: true });
  assert.equal(expired.planned.length, 0, 'past the 30 days without a booking date');
  const plan = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(17 * minute), dryRun: true });
  assert.deepEqual(plan.planned.map(item => item.id), [kept.id]);
});

test('a 422 about places stops the run and keeps DIMO\'s answer word for word', async t => {
  const { dirs, db } = store(t);
  connect(db);
  posted(db, dirs, 'Ưu đãi Hội An (mẫu)', 'a1');
  posted(db, dirs, 'Ưu đãi Huế (mẫu)', 'b1');
  await publishOfferPosts(db, dirs, { client: fakeDimo(), time: later(16 * minute) });
  setSetting(db, 'offer_places_sent', {});
  const detail = [{ loc: ['body', 'places', 0], msg: 'Địa điểm không hợp lệ (mẫu)', type: 'value_error' }];
  const refusal = Object.assign(new Error('INVALID_REQUEST'), { code: 'INVALID_REQUEST', status: 422,
    dimoMessage: 'Dữ liệu gửi lên DIMO chưa đúng định dạng kỹ thuật.', detail });
  const client = fakeDimo({ failPut: refusal });
  const run = await resendOfferPostsWithPlaces(db, dirs, { client, time: later(17 * minute) });
  assert.equal(run.stopped, 'PLACES_REFUSED');
  assert.equal(client.calls.filter(call => call.op === 'put').length, 1, 'nothing after the first refusal');
  assert.deepEqual(run.places_error.detail, detail);
  assert.equal(run.places_error.status, 422);
  assert.ok(listOfferPosts(db).posts.every(post => post.version === 1 && post.published_version === 1), 'versions stay as DIMO has them');
  assert.deepEqual(setting(db, 'offer_places_sent', {}), {});

  // The same answer on a new post: the run stops, the post stays ready for the next run.
  const fresh = posted(db, dirs, 'Ưu đãi Sa Pa (mẫu)', 'c1');
  const queue = await publishOfferPosts(db, dirs, { client, time: later(40 * minute) });
  assert.equal(queue.stopped, 'PLACES_REFUSED');
  assert.deepEqual(queue.places_error.detail, detail);
  assert.equal(offerPost(db, fresh.id).state, 'ready');
});
