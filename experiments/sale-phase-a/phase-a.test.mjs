import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from './run.mjs';
import { pdfMap } from './pass-b.mjs';
import { current } from './review.mjs';

const { intake, review, results, differences, csv } = await run();

test('Giữ V3, nối đủ dấu vết và không tự xác minh', () => {
  assert.equal(review.verification, 'unverified');
  assert.ok(results.build.sheets.every(s => s.verification === 'unverified'));
  assert.ok(current(JSON.parse(JSON.stringify(review)),csv,intake,review.map));
  assert.deepEqual(results.build.vendor.map(v => [v.records,v.issues.length]),[[24,0],[46,0]]);
  assert.deepEqual(review.validation, { records:46, issues:[], warnings:[] });
  assert.equal(review.reverse.length,46);
  assert.equal(new Set(review.reverse.map(r => r.row)).size,46);
  assert.deepEqual(differences.before.status,{ LOCATOR_MISMATCH:8, MISSING:14 });
  assert.deepEqual(differences.after.status,{ MAPPED_FOR_TEST:17, BLOCKED:5 });
  assert.deepEqual(differences.after.problems,
    { V3_UNIT_LIMIT:4, UNKNOWN_UNIT:1, PAGE_COUNT:1, UNREADABLE:2, MISSING_PAGE:1, DOWNLOAD_FAILED:1 });
  assert.deepEqual(review.links.filter(l => l.role === 'EVE').map(l => [l.amount,l.per,l.loc]),[[null,null,'Meals!A10']]);
});

test('Giữ cấu trúc Word, Excel, tệp dùng chung và các vùng bị loại', () => {
  const { zones } = review.map;
  assert.deepEqual(review.ledger.find(e => e.id === 'RATES').hotels,['DEMO_A','DEMO_B']);
  assert.equal(review.ledger.find(e => e.status === 'FAILED').sha256,null);
  assert.ok(review.ledger.find(e => e.status === 'EXCLUDED').reason);
  assert.equal(zones.filter(z => z.header === 'Trực tiếp' && z.state === 'EXCLUDED').length,6);
  for (const loc of ['word/footer1.xml#1','word/header1.xml#1','word/footnotes.xml#1','P1','P3'])
    assert.ok(zones.some(z => z.loc === loc && z.page === null));
  const hidden = zones.find(z => z.loc === 'Test');
  assert.ok(hidden.hidden);
  assert.deepEqual(hidden.hiddenRows,['1']);
  assert.deepEqual(hidden.hiddenCols,[['2','2']]);
  assert.deepEqual(zones.find(z => z.loc === 'Meals').merged,['A1:D1']);
  const deposit = zones.find(z => z.loc === 'Test!B1');
  assert.equal(deposit.formula,'1/10');
  assert.ok(deposit.percent && deposit.state === 'EXCLUDED');
});

test('PDF có hai trang, một trang ảnh. Không OCR vẫn báo chưa đọc', async () => {
  assert.equal(review.map.physicalPages.ANNEX_B,2);
  assert.ok(review.map.zones.find(z => z.loc === 'p2').flags.includes('NO_TEXT_LAYER'));
  const temp = mkdtempDisposableSync(join(tmpdir(),'sale-no-ocr-'));
  try {
    const { zones } = await pdfMap(intake.files['ANNEX_B.pdf'],temp.path,async () => { throw Error('unavailable'); });
    assert.ok(zones.every(z => z.flags.includes('OCR_UNCERTAIN') && z.state === 'PARTIAL'));
  } finally { temp.remove(); }
});

for (const c of results.cases) test(c.request.id + ' • ' + c.request.name, () => {
  assert.ok(c.pass, JSON.stringify(c));
  assert.ok(c.actual.days.every(d => d.evidence.length && d.evidence.every(e => e.source && e.loc && e.record)));
});
for (const p of results.negatives) test(p.name, () => assert.deepEqual(p.actual,p.expected,JSON.stringify(p)));
