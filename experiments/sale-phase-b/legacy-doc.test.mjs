import test from 'node:test';
import assert from 'node:assert/strict';
import { readLegacyStory, checkLegacyReadings } from './legacy-doc.mjs';

// One FAT, one directory, eight WordDocument sectors and nine 0Table
// sectors. The last sector contains 120 real bytes and lacks only padding.
function fixture() {
  const bytes = Buffer.alloc(19 * 512 + 120);
  const put16 = (pos, n) => bytes.writeUInt16LE(n, pos);
  const put32 = (pos, n) => bytes.writeUInt32LE(n, pos);
  const end = 0xfffffffe;
  bytes.write('d0cf11e0a1b11ae1', 'hex');
  put16(26, 3); put16(28, 0xfffe); put16(30, 9);
  put32(44, 1); put32(48, 1); put32(56, 4096); put32(68, end); put32(76, 0);
  bytes.fill(0xff, 512, 1024);
  put32(512, 0xfffffffd); put32(516, end);
  for (let id = 2; id <= 18; id++) put32(512 + 4 * id, [9, 18].includes(id) ? end : id + 1);
  const entry = (i, name, start, size) => {
    const pos = 1024 + i * 128;
    bytes.write(name, pos, 'utf16le');
    put16(pos + 64, name.length * 2 + 2);
    bytes[pos + 66] = i ? 2 : 5;
    put32(pos + 116, start);
    put32(pos + 120, size);
  };
  entry(0, 'Root Entry', end, 0);
  entry(1, 'WordDocument', 2, 4096);
  entry(2, '0Table', 10, 4096 + 120);
  const body = 'Phòng mẫu\x071,290,000\x071,190,000\x07\x07';
  const word = 3 * 512, fc = 19 * 512;
  put16(word, 0xa5ec); put16(word + 2, 0xc1);
  put16(word + 32, 14); put16(word + 62, 22); put16(word + 152, 93);
  put32(word + 24, 1024); put32(word + 28, 1024 + body.length * 2);
  put32(word + 76, body.length);
  put32(word + 418, 4096); put32(word + 422, 21);
  bytes.write(body, word + 1024, 'utf16le');
  bytes[fc] = 2; put32(fc + 1, 16); put32(fc + 9, body.length); put32(fc + 15, 1024);
  return { bytes, body, word };
}

test('Khối Word cũ thiếu đệm nhưng đọc đủ ký tự, giữ nguyên mọi byte nguồn', () => {
  const { bytes, body } = fixture();
  const original = Buffer.from(bytes);
  assert.deepEqual(readLegacyStory(bytes), { body, characters: body.length, trailingBytes: 120 });
  assert.deepEqual(original, bytes);
  assert.throws(() => readLegacyStory(bytes.subarray(0, -1)), /SHORT_STREAM/);
});

test('Từ chối chuỗi khối hỏng, văn bản được bảo vệ và bảng ghép chưa hỗ trợ', () => {
  const { bytes, word } = fixture();
  const bad = mod => { const b = Buffer.from(bytes); mod(b); return () => readLegacyStory(b); };
  assert.throws(bad(b => b.writeUInt32LE(2, 520)), /REPEATED_SECTOR/);
  assert.throws(bad(b => b.writeUInt32LE(19, 520)), /MISSING_SECTOR/);
  assert.throws(bad(b => b.writeUInt16LE(0x100, word + 10)), /UNSUPPORTED_FIB/);
  assert.throws(bad(b => b.writeUInt32LE(33, word + 422)), /UNSUPPORTED_PIECES/);
  assert.throws(bad(b => b.writeUInt32LE(0x40000000, 19 * 512 + 15)), /BAD_TEXT_BOUNDS/);
  assert.throws(bad(b => { b[1024 + 384 + 66] = 1; b.writeUInt16LE(8, 1024 + 384 + 64); }), /EMBEDDED_STORAGE/);
});

test('Đối chiếu cả thứ tự và số lần xuất hiện của các mức tiền, không bỏ giá trùng', () => {
  const text = 'Col A 780,000 | Col B 780,000 | Col C 800,000';
  const raw = '780,000\x07780,000\x07800,000\x07';
  assert.equal(checkLegacyReadings(raw, text, text), 3);
  assert.throws(() => checkLegacyReadings(raw, text, text + '?'), /READINGS_DIFFER/);
  assert.throws(() => checkLegacyReadings(raw, '780,000 800,000', '780,000 800,000'), /AMOUNTS_DIFFER/);
  assert.throws(() => checkLegacyReadings('800,000 780,000 780,000', text, text), /AMOUNTS_DIFFER/);
});
