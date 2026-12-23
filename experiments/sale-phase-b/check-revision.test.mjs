import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRevision } from './check-revision.mjs';

const sample = { sourceDigest: 's', ledgerDigest: 'l', reports: [
  { key: 'doc', hash: 'h', valid: true, property: 1,
    rates: [{ id: 'a', state: 'CANDIDATE', amount: '100000', market: 'DOMESTIC_VN' }],
    charges: [{ id: 'b', state: 'BLOCKED', amount: '50000', ageMax: 11 }] },
] };

test('Đối chiếu cùng kho, phát hiện mất dòng, đổi giá, đổi thị trường và mở chặn', () => {
  const next = structuredClone(sample);
  const { rates, charges } = next.reports[0];
  rates[0].state = 'BLOCKED';
  assert.equal(compareRevision(sample, next).held.length, 1);
  assert.deepEqual(compareRevision(sample, next).alerts, []);
  rates[0].amount = '1000000';
  rates[0].market = 'ALL_MARKETS';
  charges[0].state = 'CANDIDATE';
  assert.deepEqual(compareRevision(sample, next).alerts.map(x => x.field ?? x.reason), ['amount', 'market', 'RELEASED']);
  rates.length = 0;
  assert.equal(compareRevision(sample, next).alerts[0].reason, 'MISSING');
  charges.push(charges[0]);
  assert.throws(() => compareRevision(sample, next), /KEY_NOT_UNIQUE/);
  assert.throws(() => compareRevision(sample, { ...next, ledgerDigest: 'changed' }), /DIFFERENT_SOURCES/);
});

test('Tệp mới chưa gắn khách sạn không chặn đối chiếu, sửa hoặc mất tệp cũ thì chặn', () => {
  const file = { key: 'doc', hash: 'h', refs: [{ property: 1 }], scope: 'linked' };
  const extra = { key: 'new', hash: 'n', refs: [], scope: 'offer' };
  const before = { ...sample, ledger: [file] };
  const run = ledger => compareRevision(before, { ...structuredClone(sample), ledgerDigest: 'l2', ledger });
  assert.deepEqual(run([file, extra]).addedFiles, [{ key: 'new', scope: 'offer' }]);
  assert.deepEqual(run([extra, file]).alerts, []);
  for (const ledger of [[extra], [{ ...file, hash: 'x' }, extra], [file], [file, file, extra],
    [file, { ...extra, refs: [{ property: 2 }] }], [file, { ...extra, hash: 'h' }]]) {
    assert.throws(() => run(ledger), /DIFFERENT_SOURCES/);
  }
});
