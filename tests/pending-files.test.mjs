import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../src/database.mjs';
import { pendingReplyWithFiles, storedFileBySha256, withPendingFiles } from '../src/property-contracts.mjs';
import { paths } from '../src/runtime.mjs';
import { dimoPendingPageMarkup } from '../frontend/dimo-ui.mjs';

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const hashC = 'c'.repeat(64);
const hashD = 'd'.repeat(64);
const at = '2026-12-15T00:00:00.000Z';

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-pending-files-'));
  const db = openStore(paths('mock', root));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return db;
}

function zaloFile(db, { group, state = 'active', id, name, hash, status = 'stored' }) {
  db.prepare("INSERT OR IGNORE INTO groups(id,name,state,created_at,updated_at) VALUES(?,?,?,?,?)").run(group, 'Nhóm ' + group, state, at, at);
  db.prepare(`INSERT INTO messages(id,group_id,source,account_id,source_key,sent_at,collected_at,updated_at,kind,body,body_search,metadata,content_hash)
    VALUES(?,?,'mock','acc',?,?,?,?,'file','','','{}','h'||?)`).run(id, group, 'k' + id, at, at, at, id);
  db.prepare(`INSERT INTO attachments(id,message_id,revision,slot,kind,name,mime,bytes,sha256,download_status)
    VALUES(?,?,1,0,'file',?,'application/pdf',100,?,?)`).run(id, id, name, hash, status);
}

test('a pending contract or rate sheet finds the stored copy of its file by hash', t => {
  const db = store(t);
  zaloFile(db, { group: 'g1', id: 1, name: 'HOP DONG 2027.pdf', hash: hashA });
  zaloFile(db, { group: 'g2', state: 'removed', id: 2, name: 'Nhóm đã bỏ.pdf', hash: hashB });
  zaloFile(db, { group: 'g1', id: 3, name: 'Chưa tải.pdf', hash: hashD, status: 'failed' });
  db.prepare("INSERT INTO supplier_mail(id,mailbox,message_key,sender,subject,received_at) VALUES(1,'ops','m1','s','Bảng giá',?)").run(at);
  db.prepare("INSERT INTO supplier_mail_files(id,mail_id,attachment_key,name,mime,bytes,sha256) VALUES(7,1,'f','BANG GIA.xlsx','x',10,?)").run(hashC);

  assert.deepEqual(storedFileBySha256(db, hashA.toUpperCase()), { kind: 'attachment', id: 1, name: 'HOP DONG 2027.pdf' });
  assert.deepEqual(storedFileBySha256(db, hashC), { kind: 'mail_file', id: 7, name: 'BANG GIA.xlsx' });
  assert.equal(storedFileBySha256(db, hashB), null, 'files of a group no longer followed are not opened');
  assert.equal(storedFileBySha256(db, hashD), null, 'a file that was never stored has nothing to open');
  assert.equal(storedFileBySha256(db, 'not-a-hash'), null);

  const pending = withPendingFiles(db, { offline: false, items: [
    { kind: 'contract', pending_id: 'c1', incoming: { filename: 'HOP DONG 2027.pdf', sha256: hashA } },
    { kind: 'rate_sheet', pending_id: 'r1', incoming: { title: 'Bảng giá', file: { filename: 'BANG GIA.xlsx', sha256: hashC } } },
    { kind: 'contract', pending_id: 'c2', incoming: { filename: 'Không có.pdf', sha256: hashB } },
    { kind: 'hotel', pending_id: 'h1', incoming: { name: 'Khách sạn', sha256: hashA } },
  ] });
  assert.deepEqual(pending.items.map(item => item.local_file?.kind ?? null), ['attachment', 'mail_file', null, null]);
  assert.equal(pending.offline, false);
});

test('the file name of a pending contract or rate sheet opens the stored file', () => {
  const contract = { kind: 'contract', pending_id: 'c1', actions: ['LINK_ALSO', 'SKIP'], message: 'Gắn thêm?',
    hotel: { name: 'Khách sạn Thử' }, incoming: { filename: 'HOP DONG 2027.pdf', sha256: hashA, valid_from: '2027-01-01', valid_to: '2027-12-31' },
    local_file: { kind: 'attachment', id: 1, name: 'HOP DONG 2027.pdf' } };
  const html = dimoPendingPageMarkup({ items: [contract] }, { tab: 'contract' });
  const links = html.match(/<button type="button" class="file-link" data-file-open data-file-kind="attachment" data-file-id="1"[^>]*>HOP DONG 2027\.pdf<\/button>/gu) ?? [];
  assert.equal(links.length, 2, 'both the title and the file field open the file');
  assert.doesNotMatch(html, /Không tìm thấy bản lưu/u);

  const missing = dimoPendingPageMarkup({ items: [{ ...contract, local_file: undefined }] }, { tab: 'contract' });
  assert.doesNotMatch(missing, /data-file-open/u);
  assert.match(missing, /Không tìm thấy bản lưu của tệp này trong máy/u);

  const sheet = dimoPendingPageMarkup({ items: [{ kind: 'rate_sheet', pending_id: 'r1', actions: ['SKIP'], message: 'Xác nhận?',
    incoming: { title: 'Bảng giá TA 2027', rate_type: 'TA', lines: [{}], file: { filename: 'BANG GIA.pdf', sha256: hashC } },
    local_file: { kind: 'rate_sheet', id: 5, name: 'BANG GIA.pdf' } }] }, { tab: 'rate_sheet' });
  assert.match(sheet, /data-file-kind="rate_sheet" data-file-id="5"[^>]*>BANG GIA\.pdf<\/button>/u);

  const fromMessage = dimoPendingPageMarkup({ items: [{ kind: 'rate_sheet', pending_id: 'r2', actions: ['SKIP'], message: 'Xác nhận?',
    incoming: { title: 'Giá từ tin nhắn', lines: [] } }] }, { tab: 'rate_sheet' });
  assert.doesNotMatch(fromMessage, /data-file-open|Không tìm thấy bản lưu/u, 'a rate sheet with no file asks nothing about one');
});

test('the pending list returned after a decision keeps the file links of the cards that remain', t => {
  const db = store(t);
  zaloFile(db, { group: 'g1', id: 1, name: 'HOP DONG 2027.pdf', hash: hashA });
  const card = { kind: 'contract', pending_id: 'c1', incoming: { filename: 'HOP DONG 2027.pdf', sha256: hashA } };

  const decided = pendingReplyWithFiles(db, { ok: true, stale: false, results: [], pending: [card] });
  assert.deepEqual(decided.pending[0].local_file, { kind: 'attachment', id: 1, name: 'HOP DONG 2027.pdf' });
  assert.deepEqual(decided.results, []);

  const batch = pendingReplyWithFiles(db, { items: [], pending: [card, { kind: 'hotel', pending_id: 'h1' }] });
  assert.deepEqual(batch.pending.map(item => item.local_file?.id ?? null), [1, null]);

  const stale = pendingReplyWithFiles(db, { ok: false, stale: true, pending: card });
  assert.equal(stale.pending.local_file.id, 1, 'DIMO\'s newer copy of one card also opens its file');

  assert.deepEqual(pendingReplyWithFiles(db, { ok: false, stale: true, pending: null }), { ok: false, stale: true, pending: null });
});
