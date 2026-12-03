import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { offerBlockText, offerPostsPageMarkup } from '../frontend/offer-posts-ui.mjs';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { createDimoClient } from '../src/dimo-client.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { listOfferPosts, offerPost, offerPostAction, offerPublishSetting, publishOfferPosts, refreshOfferPosts, refreshOfferPostStatuses,
  setOfferPublish, setOfferPublishingPaused, taSignal } from '../src/offer-posts.mjs';
import { paths, sha256 } from '../src/runtime.mjs';
import { startDashboard } from '../src/dashboard.mjs';

// Everything here is synthetic: invented group names, texts and "images" made of a few bytes.
const minute = 60_000;
const later = ms => new Date(Date.now() + ms).toISOString();
const image = n => Buffer.from('synthetic-image-' + n);

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-offers-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { root, dirs, db };
}

function group(db, id = 'grp-offers', { approved = true, enable = true, label = null } = {}) {
  addGroup(db, { id, name: 'Nhóm ưu đãi mẫu', openApproved: approved });
  if (enable) setOfferPublish(db, { groupId: id, enabled: true, ...(label ? { label } : {}) });
  return id;
}

function send(db, dirs, groupId, items) {
  const row = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  ingest(db, dirs, row, { checkpoint: { tail: items.at(-1).sourceId }, events: items.map(item => ({
    kind: item.attachments?.length ? 'image' : 'text', attachments: [], source: 'mock', accountId: 'synthetic', groupId,
    sender: 'Chị Lan (mẫu)', ...item })) });
  return items.map(item => db.prepare('SELECT id FROM messages WHERE source_key=?').get('id:' + item.sourceId).id);
}

// One analysis pass: every message in the batch is "relevant" when it belongs to an offer post, else irrelevant.
function analyse(db, posts) {
  const batch = claimBatch(db);
  const chosen = posts(batch);
  const used = new Set(chosen.flatMap(post => post.message_ids));
  submitBatch(db, submissionSchema.parse({ batch_id: batch.id, promotions: [], offer_posts: chosen,
    results: batch.messages.map(message => ({ message_id: message.id, disposition: used.has(message.id) ? 'relevant' : 'irrelevant' })) }));
  return completeBatch(db, batch.id);
}
const offer = (ids, extra = {}) => ({ message_ids: ids, label: 'offer_post', confidence: 0.93, reason: 'Ưu đãi phòng gửi cho khách lẻ', ...extra });

function fakeDimo({ failPut = null } = {}) {
  const calls = [];
  let media = 0;
  return {
    calls,
    uploadOfferMedia: async ({ bytes, mime, filename, sha256: sum }) => {
      calls.push({ op: 'media', sha256: sum, mime, filename, size: bytes.length });
      return { media_id: 'med_' + (++media), sha256: sum };
    },
    putOfferPost: async (externalId, body) => {
      calls.push({ op: 'put', externalId, body });
      if (failPut) throw failPut;
      return { post_id: 'op_' + externalId.slice(-6), result: body.version > 1 ? 'UPDATED' : 'CREATED', state: 'VISIBLE' };
    },
    deleteOfferPost: async (externalId, reason) => { calls.push({ op: 'delete', externalId, reason }); return { state: 'RETRACTED' }; },
    listOfferPosts: async () => ({ items: [], server_time: '2026-12-03T00:00:00Z' }),
  };
}
const connect = (db, scopes = ['offers:publish']) => setSetting(db, 'dimo_connection', { base_url: 'http://127.0.0.1:9', scopes });

test('an offer post keeps the partner text and images exactly, waits 15 minutes, then goes up once', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db, 'grp-offers', { label: 'Đối tác mẫu A' });
  const text = 'ƯU ĐÃI THÁNG 12 🎄\r\nPhòng Deluxe giảm 20%  khi đặt trước 31/12.\n\n  Liên hệ đặt phòng: (mẫu)';
  const ids = send(db, dirs, groupId, [
    { sourceId: 'p1', text, sentAt: later(1000) },
    { sourceId: 'p2', text: null, sentAt: later(2000), attachments: [
      { kind: 'image', name: 'a.jpg', mime: 'image/jpeg', bytes: image(1) },
      { kind: 'image', name: 'b.png', mime: 'image/png', bytes: image(2) },
      { kind: 'image', name: 'c.png', mime: 'image/png', bytes: image(1) }] },
    { sourceId: 'p3', text: 'Tin khác không liên quan', sentAt: later(3000) },
  ]);
  const summary = analyse(db, () => [offer(ids.slice(0, 2), { exclude_attachment_ids: [] })]);
  assert.equal(summary.offer_posts, 1);

  const [post] = listOfferPosts(db).posts;
  assert.equal(post.state, 'ready');
  assert.equal(post.text_verbatim, text.replace('\r\n', '\n'), 'only line endings are normalised; spaces, emoji and blank lines stay');
  assert.deepEqual(post.parts.map(part => [part.kind, part.status]), [['text', 'ok'], ['image', 'ok'], ['image', 'ok'], ['image', 'ok']]);
  assert.match(post.external_id, /^zlpost:[0-9a-f]{24}$/u);
  assert.ok(Date.parse(post.publish_after) - Date.now() > 14 * minute, 'held for 15 minutes');

  const client = fakeDimo();
  connect(db);
  const early = await publishOfferPosts(db, dirs, { client });
  assert.equal(early.published.length, 0, 'nothing goes up during the hold');

  const done = await publishOfferPosts(db, dirs, { client, time: later(16 * minute) });
  assert.equal(done.published.length, 1);
  const uploads = client.calls.filter(call => call.op === 'media');
  assert.equal(uploads.length, 2, 'the same picture sent twice is uploaded once');
  const put = client.calls.find(call => call.op === 'put');
  assert.equal(put.externalId, post.external_id);
  assert.equal(put.body.text, post.text_verbatim);
  assert.equal(put.body.version, 1);
  assert.equal(put.body.content_sha256, post.content_sha256);
  assert.deepEqual(put.body.source, { channel: 'zalo', conversation: 'group', label: 'Đối tác mẫu A', sender_name: 'Chị Lan (mẫu)',
    message_keys: ['id:p1', 'id:p2'] });
  assert.deepEqual(put.body.media.map(item => [item.kind, item.order]), [['image', 1], ['image', 2], ['image', 3]]);
  assert.equal(put.body.media[0].media_id, put.body.media[2].media_id);
  assert.match(put.body.expires_on, /^\d{4}-\d{2}-\d{2}$/u);
  assert.equal(offerPost(db, post.id).state, 'published');

  const again = await publishOfferPosts(db, dirs, { client, time: later(30 * minute) });
  assert.equal(again.published.length, 0, 'an unchanged post is not sent again');
});

test('gates hold TA rates, rate sheets, low confidence, conversations not switched on and expired offers', t => {
  const { dirs, db } = store(t);
  const on = group(db, 'grp-on');
  const off = group(db, 'grp-off', { enable: false });
  const posts = [];
  const add = (groupId, sourceId, body, extra = {}, attachments = []) => {
    const [id] = send(db, dirs, groupId, [{ sourceId, text: body, sentAt: later(1000), attachments }]);
    posts.push([id, extra]);
  };
  add(on, 'ta', 'Giá net cho đại lý tháng 12: Deluxe 1.200.000');
  add(on, 'low', 'Ưu đãi cuối tuần', { confidence: 0.6 });
  add(on, 'label', 'Bảng giá hợp đồng 2027', { label: 'contract_rate' });
  add(on, 'sheet', 'Ưu đãi kèm bảng', {}, [{ kind: 'document', name: 'bang.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: image(9) }]);
  add(off, 'off', 'Ưu đãi nhóm chưa bật');
  add(on, 'old', 'Ưu đãi đặt trước', { booking_to: '2020-01-31' });
  for (const groupId of [on, off]) {
    analyse(db, batch => posts.filter(([id]) => batch.messages.some(message => message.id === id)).map(([id, extra]) => offer([id], extra)));
  }
  const reasons = Object.fromEntries(listOfferPosts(db).posts.map(post => [post.text_verbatim.slice(0, 12), post.block_reason]));
  assert.equal(reasons['Giá net cho '], 'TA_SIGNAL:giá net');
  assert.equal(reasons['Ưu đãi cuối '], 'LOW_CONFIDENCE');
  assert.equal(reasons['Bảng giá hợp'], 'NOT_OFFER:contract_rate');
  assert.equal(reasons['Ưu đãi kèm b'], 'RATE_SHEET_FILE');
  assert.equal(reasons['Ưu đãi nhóm '], 'NOT_ENABLED');
  assert.equal(reasons['Ưu đãi đặt t'], 'EXPIRED');
  assert.ok(listOfferPosts(db).posts.every(post => post.state === 'blocked'));
  assert.equal(taSignal('Mở đăng ký ưu đãi ngay'), null, '"đăng ký" is not "không đăng"');
  assert.equal(taSignal('Giá này không đăng lên mạng'), 'không công khai');
  assert.match(offerBlockText('TA_SIGNAL:giá net'), /giá net/u);
});

test('a post sent before the switch was on stays local until the operator publishes it', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db, 'grp-late', { enable: false });
  const [id] = send(db, dirs, groupId, [{ sourceId: 'early', text: 'Ưu đãi gửi sớm', sentAt: new Date(Date.now() - 5 * minute).toISOString() }]);
  setOfferPublish(db, { groupId, enabled: true });
  analyse(db, () => [offer([id])]);
  const [post] = listOfferPosts(db).posts;
  assert.equal(post.block_reason, 'NOT_ENABLED');
  const forced = offerPostAction(db, { id: post.id, action: 'publish' });
  assert.equal(forced.state, 'ready');
  assert.ok(Date.parse(forced.publish_after) <= Date.now(), 'a manual publish skips the hold');
  const client = fakeDimo();
  connect(db);
  assert.equal((await publishOfferPosts(db, dirs, { client })).published.length, 1);
  assert.throws(() => setOfferPublish(db, { groupId: group(db, 'grp-unapproved', { approved: false, enable: false }), enabled: true }),
    /GROUP_READ_APPROVAL_REQUIRED/u);
});

test('missing images wait up to 6 hours; a late download completes the post', t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [textId, imageId] = send(db, dirs, groupId, [
    { sourceId: 't', text: 'Combo nghỉ dưỡng 3N2Đ (mẫu)', sentAt: later(1000) },
    { sourceId: 'i', text: null, sentAt: later(2000), attachments: [{ kind: 'image', name: 'x.jpg', mime: 'image/jpeg' }] },
  ]);
  analyse(db, () => [offer([textId, imageId])]);
  let post = listOfferPosts(db).posts[0];
  assert.equal(post.state, 'incomplete');
  assert.equal(post.parts.find(part => part.kind === 'image').status, 'missing');
  refreshOfferPosts(db, { time: later(7 * 60 * minute) });
  post = offerPost(db, post.id);
  assert.equal(post.state, 'ready', 'after 6 hours what exists goes up');
  assert.equal(post.missing_parts, 1);
  send(db, dirs, groupId, [{ sourceId: 'i', text: null, sentAt: later(2000), attachments: [{ kind: 'image', name: 'x.jpg', mime: 'image/jpeg', bytes: image(3) }] }]);
  refreshOfferPosts(db);
  post = offerPost(db, post.id);
  assert.equal(post.parts.find(part => part.kind === 'image').status, 'ok');
  assert.equal(post.missing_parts, 0);
});

test('photos arriving in the next batch join the same post; an edit bumps the version; a recall retracts', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [first] = send(db, dirs, groupId, [{ sourceId: 'a', text: 'Ưu đãi Tết (mẫu): giảm 15%', sentAt: later(1000) }]);
  analyse(db, () => [offer([first])]);
  const [second] = send(db, dirs, groupId, [{ sourceId: 'b', text: null, sentAt: later(60_000),
    attachments: [{ kind: 'image', name: 'tet.jpg', mime: 'image/jpeg', bytes: image(4) }] }]);
  analyse(db, () => [offer([first, second])]);
  const posts = listOfferPosts(db).posts;
  assert.equal(posts.length, 1, 'merged into the first post');
  assert.equal(posts[0].parts.length, 2);

  const client = fakeDimo();
  connect(db);
  await publishOfferPosts(db, dirs, { client, time: later(20 * minute) });
  assert.equal(offerPost(db, posts[0].id).published_version, 1);

  send(db, dirs, groupId, [{ sourceId: 'a', text: 'Ưu đãi Tết (mẫu): giảm 20%', sentAt: later(1000), edited: true }]);
  refreshOfferPosts(db);
  let post = offerPost(db, posts[0].id);
  assert.equal(post.version, 2);
  assert.equal(post.state, 'ready');
  await publishOfferPosts(db, dirs, { client, time: later(40 * minute) });
  const puts = client.calls.filter(call => call.op === 'put');
  assert.equal(puts.at(-1).body.version, 2);
  assert.match(puts.at(-1).body.text, /20%/u);
  assert.equal(client.calls.filter(call => call.op === 'media').length, 1, 'the unchanged photo keeps its media id');

  send(db, dirs, groupId, [{ sourceId: 'a', text: null, sentAt: later(1000), recalled: true }]);
  refreshOfferPosts(db);
  assert.equal(offerPost(db, post.id).state, 'retracting');
  await publishOfferPosts(db, dirs, { client, time: later(41 * minute) });
  post = offerPost(db, post.id);
  assert.equal(post.state, 'retracted');
  assert.equal(post.retract_reason, 'RECALLED');
  assert.deepEqual(client.calls.at(-1), { op: 'delete', externalId: post.external_id, reason: 'RECALLED' });
});

test('an edit that turns a published post into an agent rate takes it down', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [id] = send(db, dirs, groupId, [{ sourceId: 'e', text: 'Ưu đãi gia đình (mẫu)', sentAt: later(1000) }]);
  analyse(db, () => [offer([id])]);
  const client = fakeDimo();
  connect(db);
  await publishOfferPosts(db, dirs, { client, time: later(20 * minute) });
  send(db, dirs, groupId, [{ sourceId: 'e', text: 'Giá TA nội bộ, không đăng (mẫu)', sentAt: later(1000), edited: true }]);
  await publishOfferPosts(db, dirs, { client, time: later(21 * minute) });
  const post = listOfferPosts(db).posts[0];
  assert.equal(post.state, 'retracted');
  assert.equal(post.retract_reason, 'BLOCKED_AFTER_EDIT');
  assert.equal(client.calls.filter(call => call.op === 'put').length, 1, 'the new text never reaches DIMO');
});

test('operator controls, pause, scope, DIMO refusals and hidden posts', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const ids = send(db, dirs, groupId, [
    { sourceId: 'o1', text: 'Ưu đãi một (mẫu)', sentAt: later(1000) },
    { sourceId: 'o2', text: 'Ưu đãi hai (mẫu)', sentAt: later(20 * minute) },
    { sourceId: 'o3', text: 'Ưu đãi ba (mẫu)', sentAt: later(40 * minute) },
  ]);
  analyse(db, () => ids.map(id => offer([id])));
  const [one, two, three] = ids.map(id => listOfferPosts(db).posts.find(post => post.first_message_id === id));
  assert.equal(offerPostAction(db, { id: one.id, action: 'stop' }).state, 'stopped');
  assert.throws(() => offerPostAction(db, { id: one.id, action: 'stop' }), /OFFER_POST_NOT_STOPPABLE/u);
  refreshOfferPosts(db, { time: later(60 * minute) });
  assert.equal(offerPost(db, one.id).state, 'stopped', 'a refresh does not undo a stop');

  const time = later(80 * minute);
  connect(db, ['sync:push']);
  assert.equal((await publishOfferPosts(db, dirs, { client: fakeDimo(), time })).stopped, 'SCOPE_MISSING');
  connect(db);
  setOfferPublishingPaused(db, true);
  assert.equal((await publishOfferPosts(db, dirs, { client: fakeDimo(), time })).stopped, 'PAUSED');
  setOfferPublishingPaused(db, false);

  const refusal = Object.assign(new Error('TEXT_TOO_LONG'), { code: 'TEXT_TOO_LONG', status: 422 });
  const refusing = fakeDimo({ failPut: refusal });
  const outcome = await publishOfferPosts(db, dirs, { client: refusing, time });
  assert.equal(outcome.stopped, null, 'a refusal about one post does not stop the others');
  assert.equal(outcome.failed.length, 2);
  assert.equal(offerPost(db, two.id).block_reason, 'DIMO:TEXT_TOO_LONG');
  refreshOfferPosts(db, { time: later(90 * minute) });
  assert.equal(offerPost(db, two.id).state, 'blocked', 'a refused post is not retried blindly');

  const hidden = Object.assign(new Error('HIDDEN_BY_DIMO'), { code: 'HIDDEN_BY_DIMO', status: 409 });
  offerPostAction(db, { id: three.id, action: 'publish' });
  await publishOfferPosts(db, dirs, { client: fakeDimo({ failPut: hidden }), time: later(91 * minute) });
  const hiddenPost = offerPost(db, three.id);
  assert.equal(hiddenPost.state, 'ready', 'a hidden post stays queued but is not sent while DIMO hides it');
  assert.equal(hiddenPost.dimo_state, 'HIDDEN_BY_DIMO');

  const network = Object.assign(new Error('DIMO_NETWORK_ERROR'), { code: 'DIMO_NETWORK_ERROR' });
  offerPostAction(db, { id: two.id, action: 'publish' });
  offerPostAction(db, { id: one.id, action: 'publish' });
  const failing = fakeDimo({ failPut: network });
  const stopped = await publishOfferPosts(db, dirs, { client: failing, time: later(92 * minute) });
  assert.equal(stopped.stopped, 'DIMO_NETWORK_ERROR');
  assert.equal(failing.calls.filter(call => call.op === 'put').length, 1, 'a connection error stops the run at once');
  assert.deepEqual([offerPost(db, one.id).state, offerPost(db, two.id).state], ['ready', 'ready'], 'both stay queued for the next run');

  const statusClient = { listOfferPosts: async ({ updated_since }) => ({ server_time: '2026-12-03T10:00:00Z', items: [
    { external_id: hiddenPost.external_id, state: 'HIDDEN_BY_DIMO', hidden_reason: 'Trùng bài (mẫu)' }], since: updated_since }) };
  await refreshOfferPostStatuses(db, { client: statusClient });
  assert.equal(offerPost(db, three.id).hidden_reason, 'Trùng bài (mẫu)');
  assert.equal(offerPostAction(db, { id: three.id, action: 'retract' }).state, 'retracted', 'never published: retracted locally');
});

test('the client sends offer posts with photo retry rules: 429 waits Retry-After, other answers are final', async () => {
  const waits = [];
  const seen = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    seen.push([init.method, new URL(url).pathname + new URL(url).search]);
    if (calls === 1) return new Response('{"detail":{"error":"RATE_LIMITED"}}', { status: 429, headers: { 'retry-after': '7' } });
    if (calls === 2) return new Response('{"post_id":"op_1","result":"CREATED"}', { status: 200 });
    return new Response('{"detail":{"error":"VERSION_CONFLICT"}}', { status: 409 });
  };
  const client = createDimoClient({ baseUrl: 'http://127.0.0.1:9', apiKey: 'zlk_0123456789abcdef.synthetic', fetchImpl,
    sleep: async ms => { waits.push(ms); } });
  assert.equal((await client.putOfferPost('zlpost:abc', { version: 1 })).post_id, 'op_1');
  assert.deepEqual(waits, [7000]);
  await assert.rejects(client.deleteOfferPost('zlpost:abc', 'RECALLED'), error => error.code === 'VERSION_CONFLICT' && error.status === 409);
  assert.deepEqual(seen.at(-1), ['DELETE', '/api/integrations/v1/offer-posts/zlpost%3Aabc?reason=RECALLED']);
  assert.equal(calls, 3, 'a 409 is not retried');
});

test('dashboard lists offer posts, toggles a conversation and runs actions without sending anything unasked', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db, 'grp-dash', { enable: false });
  const [id] = send(db, dirs, groupId, [{ sourceId: 'd1', text: 'Ưu đãi <b>mẫu</b> & quà', sentAt: later(1000),
    attachments: [{ kind: 'image', name: 'd.png', mime: 'image/png', bytes: image(5) }] }]);
  analyse(db, () => [offer([id])]);
  db.close();
  const dashboard = await startDashboard(dirs, { dimoSecretStore: { read: async () => null, has: async () => false } });
  try {
  const url = new URL(dashboard.url);
  const headers = { origin: url.origin, 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session'), 'content-type': 'application/json' };
  const view = await (await fetch(url.origin + '/api/data?view=offer-posts', { headers })).json();
  assert.equal(view.available, true);
  assert.equal(view.connected, false);
  assert.equal(view.posts[0].block_reason, 'NOT_ENABLED');
  const html = offerPostsPageMarkup(view, { nowMs: Date.now() });
  assert.match(html, /Ưu đãi &lt;b&gt;mẫu&lt;\/b&gt; &amp; quà/u, 'the verbatim text is escaped, never rendered as HTML');
  assert.match(html, /data-offer-part="\d+:2"/u);
  const picture = await (await fetch(url.origin + '/api/offer-posts/part?post=' + view.posts[0].id + '&seq=2', { headers })).json();
  assert.equal(picture.src, 'data:image/png;base64,' + image(5).toString('base64'));

  const saved = await fetch(url.origin + '/api/offer-posts/settings', { method: 'POST', headers,
    body: JSON.stringify({ groupId, enabled: true, show_sender: false, label: 'Đối tác mẫu', confirmed: true }) });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).show_sender, false);
  const foreign = await fetch(url.origin + '/api/offer-posts/settings', { method: 'POST', headers: { ...headers, origin: 'http://evil.test' },
    body: JSON.stringify({ groupId, enabled: false, confirmed: true }) });
  assert.equal(foreign.status, 403);
  const action = await fetch(url.origin + '/api/offer-posts/action', { method: 'POST', headers,
    body: JSON.stringify({ id: view.posts[0].id, action: 'stop', confirmed: true }) });
  assert.equal((await action.json()).state, 'stopped');
  const sync = await fetch(url.origin + '/api/offer-posts/sync', { method: 'POST', headers, body: JSON.stringify({ confirmed: true }) });
  assert.equal((await sync.json()).error, 'DIMO_NOT_CONNECTED');
  } finally {
    await dashboard.close();
  }
});

test('re-enrolling a group keeps its offer switch', t => {
  const { db } = store(t);
  const groupId = group(db, 'grp-keep', { label: 'Nguồn giữ nguyên' });
  addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu (đổi tên)', metadata: { kind: 'group' }, openApproved: true });
  const row = db.prepare('SELECT metadata FROM groups WHERE id=?').get(groupId);
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.kind, 'group');
  assert.equal(metadata.offer_publish.enabled, true);
  assert.equal(metadata.offer_publish.label, 'Nguồn giữ nguyên');
  addGroup(db, { id: groupId, name: 'Nhóm ưu đãi mẫu', openApproved: false });
  assert.equal(offerPublishSetting(db, groupId).enabled, false, 'withdrawing read approval switches publishing off');
});

// ---------- DIMO contract v4 ----------

const dimoError = (code, status, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });

test('v4 (1): the key is checked on GET /me, and SCOPE_DENIED stops the run', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [id] = send(db, dirs, groupId, [{ sourceId: 's1', text: 'Ưu đãi quyền (mẫu)', sentAt: later(1000) }]);
  analyse(db, () => [offer([id])]);
  connect(db, ['sync:push']);
  const client = { ...fakeDimo(), getMe: async () => ({ scopes: ['sync:push', 'offers:publish'] }) };
  const done = await publishOfferPosts(db, dirs, { client, time: later(16 * minute) });
  assert.equal(done.published.length, 1, 'the scopes DIMO reports now win over the stored ones');
  assert.ok(listOfferPosts(db).posts.length);
  const withoutScope = { ...fakeDimo(), getMe: async () => ({ scopes: ['sync:push'] }) };
  assert.equal((await publishOfferPosts(db, dirs, { client: withoutScope })).stopped, 'SCOPE_MISSING');
  assert.equal(withoutScope.calls.length, 0);

  const [other] = send(db, dirs, groupId, [{ sourceId: 's2', text: 'Ưu đãi quyền hai (mẫu)', sentAt: later(30 * minute) }]);
  analyse(db, () => [offer([other])]);
  connect(db);
  const denied = fakeDimo({ failPut: dimoError('SCOPE_DENIED', 403) });
  const outcome = await publishOfferPosts(db, dirs, { client: denied, time: later(60 * minute) });
  assert.equal(outcome.stopped, 'SCOPE_DENIED');
  assert.equal(listOfferPosts(db, { state: 'ready' }).posts.length, 1, 'the post waits, it is not blocked');
});

test('v4 (3): media uploads wait at least 200 seconds for the virus scan', async () => {
  const timeouts = [];
  const client = createDimoClient({ baseUrl: 'http://127.0.0.1:9', apiKey: 'zlk_0123456789abcdef.synthetic',
    makeTimeout: ms => { timeouts.push(ms); return new AbortController().signal; },
    fetchImpl: async () => new Response('{"media_id":"med_1","sha256":"x","result":"STORED","kind":"file"}', { status: 201 }) });
  const answer = await client.uploadOfferMedia({ bytes: Buffer.from('%PDF-1.4 synthetic'), mime: 'application/pdf', filename: 'a.pdf', sha256: 'x' });
  assert.equal(answer.kind, 'file');
  assert.ok(timeouts[0] >= 200_000, 'media timeout ' + timeouts[0]);
  await client.putOfferPost('zlpost:abc', { version: 1 }).catch(() => {});
  assert.ok(timeouts[1] < 200_000, 'other calls keep their shorter timeout');
});

test('v4 (4): infected or refused files leave the post, scan and storage errors stop, retracted posts close', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [id] = send(db, dirs, groupId, [{ sourceId: 'v1', text: 'Ưu đãi kèm tệp (mẫu)', sentAt: later(1000), attachments: [
    { kind: 'image', name: 'ok.png', mime: 'image/png', bytes: image(20) },
    { kind: 'document', name: 'tai-lieu.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-1.4 synthetic infected') }] }]);
  analyse(db, () => [offer([id])]);
  connect(db);
  const scanDown = { ...fakeDimo(), uploadOfferMedia: async ({ mime }) => {
    if (mime === 'application/pdf') throw dimoError('SCAN_UNAVAILABLE', 503);
    return { media_id: 'med_ok', kind: 'image' };
  } };
  const stopped = await publishOfferPosts(db, dirs, { client: scanDown, time: later(16 * minute) });
  assert.equal(stopped.stopped, 'SCAN_UNAVAILABLE');
  assert.equal(listOfferPosts(db).posts[0].state, 'ready', 'waits for the next run');

  const infected = fakeDimo();
  infected.uploadOfferMedia = async ({ mime, sha256: sum }) => {
    infected.calls.push({ op: 'media', mime });
    if (mime === 'application/pdf') throw dimoError('MEDIA_INFECTED', 422);
    return { media_id: 'med_ok', sha256: sum, kind: 'image' };
  };
  const done = await publishOfferPosts(db, dirs, { client: infected, time: later(17 * minute) });
  assert.equal(done.published.length, 1);
  const put = infected.calls.find(call => call.op === 'put');
  assert.equal(put.body.missing_parts, 1, 'the refused file counts as a missing part');
  assert.deepEqual(put.body.media.map(item => item.kind), ['image']);
  let post = listOfferPosts(db).posts[0];
  assert.equal(post.parts.find(part => part.kind === 'file').status, 'rejected');
  refreshOfferPosts(db, { time: later(18 * minute) });
  post = offerPost(db, post.id);
  assert.equal(post.state, 'published', 'the refusal does not change the content or the version');
  assert.equal(post.version, 1);

  const [second] = send(db, dirs, groupId, [{ sourceId: 'v2', text: 'Ưu đãi kho đầy (mẫu)', sentAt: later(30 * minute) }]);
  analyse(db, () => [offer([second])]);
  const full = await publishOfferPosts(db, dirs, { client: fakeDimo({ failPut: dimoError('STORAGE_FULL', 507) }), time: later(60 * minute) });
  assert.equal(full.stopped, 'STORAGE_FULL');
  const closed = await publishOfferPosts(db, dirs, { client: fakeDimo({ failPut: dimoError('POST_RETRACTED', 409) }), time: later(61 * minute) });
  assert.equal(closed.stopped, null);
  assert.equal(listOfferPosts(db).posts.find(item => item.first_message_id === second).state, 'retracted');

  offerPostAction(db, { id: post.id, action: 'retract' });
  const gone = { ...fakeDimo(), deleteOfferPost: async () => { throw dimoError('POST_NOT_FOUND', 404); } };
  assert.deepEqual((await publishOfferPosts(db, dirs, { client: gone, time: later(62 * minute) })).retracted, [post.id]);
  assert.equal(offerPost(db, post.id).state, 'retracted');
});

test('v4 (5): PUT uses the kind DIMO stored; HEIC goes up as JPEG, the original only when converting fails', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const heic = Buffer.from('synthetic-heic');
  const [id] = send(db, dirs, groupId, [{ sourceId: 'h1', text: 'Ưu đãi ảnh HEIC (mẫu)', sentAt: later(1000), attachments: [
    { kind: 'image', name: 'anh.HEIC', mime: 'image/heic', bytes: heic }] }]);
  analyse(db, () => [offer([id])]);
  connect(db);
  const converted = fakeDimo();
  const jpeg = Buffer.from('synthetic-jpeg-from-heic');
  await publishOfferPosts(db, dirs, { client: converted, time: later(16 * minute), convertHeic: async bytes => {
    assert.deepEqual(bytes, heic);
    return jpeg;
  } });
  const upload = converted.calls.find(call => call.op === 'media');
  assert.deepEqual([upload.mime, upload.filename, upload.sha256, upload.size], ['image/jpeg', 'anh.jpg', sha256(jpeg), jpeg.length]);

  const [other] = send(db, dirs, groupId, [{ sourceId: 'h2', text: 'Ưu đãi HEIC hai (mẫu)', sentAt: later(30 * minute), attachments: [
    { kind: 'image', name: 'b.heic', mime: 'image/heic', bytes: Buffer.from('synthetic-heic-2') }] }]);
  analyse(db, () => [offer([other])]);
  const raw = fakeDimo();
  raw.uploadOfferMedia = async ({ mime, sha256: sum }) => { raw.calls.push({ op: 'media', mime, sha256: sum }); return { media_id: 'med_h', kind: 'file' }; };
  await publishOfferPosts(db, dirs, { client: raw, time: later(60 * minute), convertHeic: async () => { throw new Error('HEIC_CONVERTER_MISSING'); } });
  assert.equal(raw.calls[0].mime, 'image/heic', 'the original goes up when it cannot be converted');
  const put = raw.calls.find(call => call.op === 'put');
  assert.deepEqual(put.body.media, [{ media_id: 'med_h', kind: 'file', order: 1, filename: 'b.heic' }].map(({ filename, ...item }) => item),
    'DIMO keeps an unconverted HEIC as a file, and the PUT says so');
});

test('v4 (7): statuses are read page by page with the same updated_since, post_id is kept', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const ids = send(db, dirs, groupId, [
    { sourceId: 'g1', text: 'Ưu đãi trang một (mẫu)', sentAt: later(1000) },
    { sourceId: 'g2', text: 'Ưu đãi trang hai (mẫu)', sentAt: later(30 * minute) }]);
  analyse(db, () => ids.map(item => offer([item])));
  const [one, two] = ids.map(item => listOfferPosts(db).posts.find(post => post.first_message_id === item));
  setSetting(db, 'dimo_offer_posts_cursor', '2026-12-01T00:00:00Z');
  const asked = [];
  const client = { listOfferPosts: async query => {
    asked.push(query);
    if (!query.cursor) return { server_time: '2026-12-03T05:00:00Z', next_cursor: 'c2',
      items: [{ external_id: one.external_id, post_id: 'post_aaaa1111', version: 1, state: 'VISIBLE', hidden_reason: null }] };
    return { server_time: '2026-12-03T05:00:09Z', next_cursor: null,
      items: [{ external_id: two.external_id, post_id: 'post_bbbb2222', version: 1, state: 'EXPIRED', hidden_reason: null },
        { external_id: 'zlpost:not-ours', state: 'VISIBLE' }] };
  } };
  assert.equal((await refreshOfferPostStatuses(db, { client })).updated, 2);
  assert.deepEqual(asked.map(query => [query.updated_since, query.cursor, query.limit]),
    [['2026-12-01T00:00:00Z', null, 500], ['2026-12-01T00:00:00Z', 'c2', 500]]);
  assert.equal(offerPost(db, one.id).dimo_post_id, 'post_aaaa1111');
  assert.equal(offerPost(db, two.id).dimo_state, 'EXPIRED');
  const real = createDimoClient({ baseUrl: 'http://127.0.0.1:9', apiKey: 'zlk_0123456789abcdef.synthetic',
    fetchImpl: async url => { asked.push(new URL(url).search); return new Response('{"items":[]}', { status: 200 }); } });
  await real.listOfferPosts({ updated_since: '2026-12-03T05:00:00Z', cursor: 'c3', limit: 500 });
  assert.equal(asked.at(-1), '?updated_since=2026-12-03T05%3A00%3A00Z&cursor=c3&limit=500');
});

test('v4 (10): a hidden post is not sent; once DIMO shows it again, the new version goes up', async t => {
  const { dirs, db } = store(t);
  const groupId = group(db);
  const [id] = send(db, dirs, groupId, [{ sourceId: 'x1', text: 'Ưu đãi ẩn hiện (mẫu)', sentAt: later(1000) }]);
  analyse(db, () => [offer([id])]);
  connect(db);
  const client = fakeDimo();
  await publishOfferPosts(db, dirs, { client, time: later(16 * minute) });
  const post = listOfferPosts(db).posts[0];
  const status = state => ({ listOfferPosts: async () => ({ server_time: '2026-12-03T06:00:00Z',
    items: [{ external_id: post.external_id, post_id: 'post_x', state, hidden_reason: state === 'HIDDEN_BY_DIMO' ? 'Thử ẩn (mẫu)' : null }] }) });
  await refreshOfferPostStatuses(db, { client: status('HIDDEN_BY_DIMO') });
  assert.equal(offerPost(db, post.id).hidden_reason, 'Thử ẩn (mẫu)');

  send(db, dirs, groupId, [{ sourceId: 'x1', text: 'Ưu đãi ẩn hiện (mẫu) — bản sửa', sentAt: later(1000), edited: true }]);
  const hiddenRun = await publishOfferPosts(db, dirs, { client, time: later(40 * minute) });
  assert.equal(hiddenRun.published.length, 0);
  assert.equal(client.calls.filter(call => call.op === 'put').length, 1, 'nothing is sent while DIMO hides the post');
  assert.equal(offerPost(db, post.id).version, 2);

  await refreshOfferPostStatuses(db, { client: status('VISIBLE') });
  assert.equal(offerPost(db, post.id).hidden_reason, null);
  const shown = await publishOfferPosts(db, dirs, { client, time: later(60 * minute) });
  assert.deepEqual(shown.published.map(item => item.version), [2], 'shown again: the newer version goes up');

  send(db, dirs, groupId, [{ sourceId: 'x1', text: 'Ưu đãi ẩn hiện (mẫu) — bản ba', sentAt: later(1000), edited: true }]);
  refreshOfferPosts(db);
  const refusing = fakeDimo({ failPut: dimoError('HIDDEN_BY_DIMO', 409) });
  const outcome = await publishOfferPosts(db, dirs, { client: refusing, time: later(80 * minute) });
  assert.deepEqual(outcome.hidden, [post.id]);
  assert.equal(outcome.failed.length, 0);
  const again = await publishOfferPosts(db, dirs, { client: refusing, time: later(90 * minute) });
  assert.equal(refusing.calls.filter(call => call.op === 'put').length, 1, 'after a 409 HIDDEN_BY_DIMO the tool does not offer it again');
  assert.equal(again.published.length, 0);
  assert.match(offerPostsPageMarkup(listOfferPosts(db), { nowMs: Date.now() }), /DIMO đã ẩn/u);
});
