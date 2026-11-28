import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync, crc32 } from 'node:zlib';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { extractDocumentText, readAttachmentDocument } from '../src/documents.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { analysisArgs, analysisSession, analyze } from '../src/manual-scans.mjs';
import { buildReport, renderReport } from '../src/reporting.mjs';
import { localDate, paths } from '../src/runtime.mjs';

// Minimal zip writer for synthetic Office files.
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(raw), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const workbook = zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="Giá TA 2027" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Hạng phòng</t></si><si><t>Thấp điểm</t></si><si><t>Deluxe</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1850000</v></c></row></sheetData></worksheet>',
});

test('partner files are turned into readable text without extra libraries, PDFs report a missing reader', async () => {
  const sheet = await extractDocumentText(workbook, 'Bảng giá.xlsx');
  assert.equal(sheet.method, 'spreadsheet');
  assert.equal(sheet.text, '=== Trang tính: Giá TA 2027 ===\nHạng phòng | Thấp điểm\nDeluxe | 1850000');
  const word = await extractDocumentText(zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Chính sách trẻ em</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Dưới 6 tuổi</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Miễn phí</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '<w:p><w:r><w:t xml:space="preserve">Giá &amp; điều kiện</w:t></w:r></w:p></w:body></w:document>' }), 'Hợp đồng.docx');
  assert.equal(word.text, 'Chính sách trẻ em\nDưới 6 tuổi | Miễn phí\nGiá & điều kiện');
  const slides = await extractDocumentText(zip({ 'ppt/slides/slide2.xml': '<p:sld><a:t>Trang hai</a:t></p:sld>',
    'ppt/slides/slide1.xml': '<p:sld><a:t>Ưu đãi</a:t><a:t>mùa đông</a:t></p:sld>' }), 'Giới thiệu.pptx');
  assert.equal(slides.text, '=== Trang chiếu 1 ===\nƯu đãi mùa đông\n\n=== Trang chiếu 2 ===\nTrang hai');
  assert.equal((await extractDocumentText(Buffer.from('﻿Hạng,Giá\nDeluxe,900000'), 'giá.csv')).text, 'Hạng,Giá\nDeluxe,900000');
  await assert.rejects(extractDocumentText(Buffer.from('%PDF-1.4'), 'giá.pdf', { loadPdf: async () => { throw new Error('missing'); } }),
    /PDF_READER_MISSING/u);
  // With pdf.js present, items on the same line are joined left to right and lines run top to bottom.
  const fakePdf = { getDocument: () => ({ destroy: async () => {}, promise: Promise.resolve({ numPages: 1,
    getPage: async () => ({ cleanup() {}, getTextContent: async () => ({ items: [
      { str: '1.850.000', transform: [1, 0, 0, 1, 300, 700] }, { str: 'Deluxe', transform: [1, 0, 0, 1, 50, 700] },
      { str: 'Bảng giá TA 2027', transform: [1, 0, 0, 1, 50, 760] }] }) }) }) }) };
  const pdf = await extractDocumentText(Buffer.from('%PDF-1.4'), 'giá.pdf', { loadPdf: async () => fakePdf });
  assert.equal(pdf.text, '=== Trang 1 ===\nBảng giá TA 2027\nDeluxe 1.850.000');
  await assert.rejects(extractDocumentText(Buffer.from('x'), 'ghi âm.m4a'), /DOCUMENT_TYPE_UNSUPPORTED/u);
});

// A mock store with one group of messages ready for analysis.
function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-analysis-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return { dirs, db };
}
const send = (db, dirs, groupId, items) => {
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
  ingest(db, dirs, group, { events: items.map(item => ({ kind: 'text', attachments: [], source: 'mock', accountId: 'synthetic', groupId, ...item })),
    checkpoint: { tail: items.at(-1).sourceId } });
};

test('batches keep one group in sending order', t => {
  const { dirs, db } = store(t);
  for (const id of ['group-a', 'group-b']) addGroup(db, { id, name: id });
  send(db, dirs, 'group-b', [{ sourceId: 'b1', text: 'B1', sentAt: '2026-11-20T01:00:00.000Z' }]);
  send(db, dirs, 'group-a', [{ sourceId: 'a2', text: 'A2', sentAt: '2026-11-20T03:00:00.000Z' },
    { sourceId: 'a1', text: 'A1', sentAt: '2026-11-20T02:00:00.000Z' }]);
  send(db, dirs, 'group-b', [{ sourceId: 'b2', text: 'B2', sentAt: '2026-11-20T04:00:00.000Z' }]);
  const first = claimBatch(db);
  assert.deepEqual(first.messages.map(message => message.body), ['B1', 'B2']);
});

test('backend rejects a booking date taken from the send date and unlabeled weekday or weekend prices', t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: 'hotel', name: 'Khách sạn Mẫu' });
  const body = 'Khách sạn Mẫu ưu đãi booking mới: Deluxe 1.500.000 VND/phòng/đêm ngày thường, 1.800.000 VND cuối tuần (T6, T7), 2.200.000 VND dịp Tết 03–14/02/2027.';
  send(db, dirs, 'hotel', [{ sourceId: 'm1', text: body, sentAt: '2026-11-20T03:00:00.000Z' }]);
  const batch = claimBatch(db);
  const message = batch.messages[0];
  const proposal = fields => submissionSchema.parse({ batch_id: batch.id, results: [{ message_id: message.id, disposition: 'relevant' }],
    promotions: [{ fields: { property: 'Khách sạn Mẫu', title: 'Ưu đãi booking mới', status: 'active', ...fields },
      sources: [{ message_id: message.id, excerpt: body }] }] });
  const rate = (price, conditions = {}) => ({ room: 'Deluxe', price, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null, conditions });
  assert.throws(() => submitBatch(db, proposal({ booking_start: '2026-11-20', rates: [rate(1500000)] })), /BOOKING_START_FROM_SEND_DATE/u);
  assert.throws(() => submitBatch(db, proposal({ rates: [rate(1500000), rate(1800000)] })), /RATE_VARIANT_UNLABELED/u);
  // Several holidays merged into one long stay range would read as a holiday price for months.
  const holiday = (start, end) => ({ ...rate(2200000, { day_type: 'holiday', days: 'Lễ' }), stay_start: start, stay_end: end });
  assert.throws(() => submitBatch(db, proposal({ rates: [holiday('2026-12-31', '2027-05-02')] })), /HOLIDAY_RATE_SPAN_TOO_LONG/u);
  // A single holiday period such as Tết (12 days) is accepted.
  assert.equal(submitBatch(db, proposal({ booking_start: null, rates: [rate(1500000, { day_type: 'weekday', days: 'CN–T5' }),
    rate(1800000, { day_type: 'weekend', days: 'T6, T7' }), holiday('2027-02-03', '2027-02-14')] })).status, 'staged');
  assert.equal(completeBatch(db, batch.id).new, 1);
  const report = buildReport(db, { from: localDate() });
  const md = renderReport(report, 'md');
  assert.match(md, /Deluxe · Đầu tuần \(CN–T5\)/u);
  assert.match(md, /Deluxe · Cuối tuần \(T6, T7\)/u);
  const csv = renderReport(report, 'csv');
  assert.match(csv, /"weekday","CN–T5"/u);
  assert.match(csv, /"weekend","T6, T7"/u);
});

test('a booking date written in the source is accepted even on the day the message was sent', t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: 'hotel', name: 'Khách sạn Mẫu' });
  send(db, dirs, 'hotel', [{ sourceId: 'm1', text: 'Khách sạn Mẫu: đặt từ 20/11 đến 30/11, Deluxe 1.500.000 VND/phòng/đêm.',
    sentAt: '2026-11-20T03:00:00.000Z' }]);
  const batch = claimBatch(db);
  const message = batch.messages[0];
  const input = submissionSchema.parse({ batch_id: batch.id, results: [{ message_id: message.id, disposition: 'relevant' }],
    promotions: [{ fields: { property: 'Khách sạn Mẫu', title: 'Đặt sớm', status: 'active', booking_start: '2026-11-20', booking_end: '2026-11-30',
      rates: [{ room: 'Deluxe', price: 1500000, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null, conditions: {} }] },
    sources: [{ message_id: message.id, excerpt: 'Deluxe 1.500.000 VND/phòng/đêm' }] }] });
  assert.equal(submitBatch(db, input).status, 'staged');
});

test('a quote inside a stored partner file is readable through the attachment and accepted as evidence', async t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: 'hotel', name: 'Khách sạn Mẫu', openApproved: true });
  send(db, dirs, 'hotel', [{ sourceId: 'f1', kind: 'document', text: null, sentAt: '2026-11-20T03:00:00.000Z',
    attachments: [{ kind: 'document', name: 'Bảng giá.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: workbook }] }]);
  const batch = claimBatch(db);
  const [message] = batch.messages;
  assert.equal(message.attachments[0].name, 'Bảng giá.xlsx');
  const attachmentId = message.attachments[0].id;
  const input = submissionSchema.parse({ batch_id: batch.id, results: [{ message_id: message.id, disposition: 'relevant' }],
    promotions: [{ fields: { property: 'Khách sạn Mẫu', title: 'Giá thấp điểm', status: 'active',
      rates: [{ room: 'Deluxe', price: 1850000, currency: 'VND', unit: 'phòng/đêm', stay_start: null, stay_end: null, conditions: {} }] },
    sources: [{ message_id: message.id, attachment_id: attachmentId, excerpt: 'Deluxe | 1850000' }] }] });
  // Not readable as evidence before the file has been read.
  assert.throws(() => submitBatch(db, input), /EVIDENCE_NOT_AVAILABLE/u);
  const read = await readAttachmentDocument(db, dirs, attachmentId);
  assert.equal(read.status, 'complete');
  assert.match(read.text, /Deluxe \| 1850000/u);
  assert.equal(read.next_offset, null);
  assert.equal(submitBatch(db, input).status, 'staged');
});

test('analysis runs short sessions until nothing is pending and stops when a session makes no progress', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-analysis-live-'));
  const dirs = paths('live', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  setSetting(db, 'account_id', 'synthetic');
  setSetting(db, 'ai_approve_tracked', true);
  addGroup(db, { id: 'g100000001', name: 'Nhóm mẫu', openApproved: true });
  const group = db.prepare('SELECT * FROM groups WHERE id=?').get('g100000001');
  ingest(db, dirs, group, { events: Array.from({ length: 12 }, (_, index) => ({ sourceId: 'm' + index, kind: 'text', text: 'Tin ' + index,
    attachments: [], source: 'zalo-web', accountId: 'synthetic', groupId: group.id })), checkpoint: { tail: 'm11' } });
  let sessions = 0;
  const processFive = async () => {
    sessions++;
    db.prepare("UPDATE messages SET processing_status='processed' WHERE id IN (SELECT id FROM messages WHERE processing_status='pending' LIMIT 5)").run();
    return 'pending';
  };
  assert.equal(await analyze(db, dirs, undefined, { runSession: processFive }), 'processed');
  assert.equal(sessions, 3);
  db.prepare("UPDATE messages SET processing_status='pending'").run();
  sessions = 0;
  assert.equal(await analyze(db, dirs, undefined, { runSession: async () => { sessions++; return 'failed'; } }), 'failed');
  assert.equal(sessions, 1);
});

// A small valid PDF with lines of text in a standard font.
function samplePdf(lines) {
  const stream = 'BT /F1 14 Tf ' + lines.map((line, index) => '1 0 0 1 60 ' + (760 - index * 24) + ' Tm (' + line + ') Tj').join(' ') + ' ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => { const at = body.length; body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'; return at; });
  const xref = body.length;
  body += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.map(at => String(at).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

test('PDF text is read with pdf.js, line by line', async () => {
  const pdf = await extractDocumentText(samplePdf(['Rate sheet TA 2027', 'Deluxe 1.850.000 VND']), 'rate.pdf');
  assert.equal(pdf.method, 'pdf');
  assert.equal(pdf.pages, 1);
  assert.equal(pdf.text, '=== Trang 1 ===\nRate sheet TA 2027\nDeluxe 1.850.000 VND');
});

test('visually read low-confidence image accepts a real excerpt and keeps needs_review', t => {
  const { dirs, db } = store(t);
  addGroup(db, { id: 'hotel', name: 'Khách sạn Mẫu Phú Quốc', openApproved: true });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  send(db, dirs, 'hotel', [{ sourceId: 'img1', kind: 'image', text: null, sentAt: '2026-11-20T03:00:00.000Z',
    attachments: [{ kind: 'image', name: 'stop-sell.png', mime: 'image/png', bytes: png }] }]);
  const batch = claimBatch(db);
  const [message] = batch.messages;
  const attachmentId = message.attachments[0].id;
  db.prepare("UPDATE attachments SET ocr_status='low_confidence', ocr_text='garbled ### ocr' WHERE id=?").run(attachmentId);
  const input = submissionSchema.parse({ batch_id: batch.id, results: [{ message_id: message.id, disposition: 'relevant' }],
    promotions: [{ fields: { property: 'Khách sạn Mẫu Phú Quốc', title: 'Thông báo đóng bán', status: 'stop_sell' },
      sources: [{ message_id: message.id, attachment_id: attachmentId, excerpt: 'Khách sạn Mẫu Phú Quốc đóng bán 24–31/12/2026' }] }] });
  assert.equal(submitBatch(db, input).status, 'staged');
});

test('analysisSession exits cleanly after turn.completed even when codex CLI hangs on teardown', async t => {
  const { dirs, db } = store(t);
  assert.ok(analysisArgs(db, dirs).includes('--json'));
  const started = Date.now();
  const outcome = await analysisSession(db, dirs, undefined, {
    finishGraceMs: 120, timeoutMs: 15000,
    tool: { command: process.execPath, prefix: [] },
    args: ['-e', 'console.log(JSON.stringify({type:"turn.completed"})); setInterval(()=>{}, 60000);'],
  });
  assert.equal(outcome, 'processed');
  assert.ok(Date.now() - started < 5000);
});
