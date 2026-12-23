// Narrow fallback for a Word 97–2003 CFB file with a partial trailing sector.
// Read only the main Unicode story, never macros, objects or external links.
// The original bytes and their hash stay unchanged. A recovered text stream
// is suitable for *review*, never proof of the printed layout or signature.
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { businessText, numbers, roles } from '../../New folder/research/analyze.mjs';

const FREE = 0xffffffff, END = 0xfffffffe, FAT = 0xfffffffd, SECTOR = 512;
const ensure = (ok, code) => { if (!ok) throw Error('DOC_' + code); };

export function readLegacyStory(bytes) {
  ensure(Buffer.isBuffer(bytes) && bytes.length >= SECTOR * 4 &&
    bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1', 'NOT_CFB');
  const sectors = Math.ceil(bytes.length / SECTOR) - 1;
  const trailingBytes = bytes.length % SECTOR;
  ensure(bytes.readUInt16LE(26) === 3 && bytes.readUInt16LE(28) === 0xfffe &&
    bytes.readUInt16LE(30) === 9 && bytes.readUInt32LE(56) === 4096, 'UNSUPPORTED_CFB');
  const count = bytes.readUInt32LE(44);
  ensure(count > 0 && count <= 109 && count * 128 >= sectors &&
    bytes.readUInt32LE(68) === END && !bytes.readUInt32LE(72), 'UNSUPPORTED_FAT');
  const sector = id => {
    ensure(id < sectors, 'MISSING_SECTOR');
    return bytes.subarray((id + 1) * SECTOR, (id + 2) * SECTOR);
  };
  const fatIds = Array.from({ length: count }, (_, i) => bytes.readUInt32LE(76 + i * 4));
  ensure(fatIds.every(id => sector(id).length === SECTOR), 'SHORT_FAT');
  const allocation = Buffer.concat(fatIds.map(sector));
  const next = id => allocation.readUInt32LE(id * 4);
  ensure(new Set(fatIds).size === count && fatIds.every(id => next(id) === FAT), 'BAD_FAT');
  // A short final sector is safe to pad only when it is the final block
  // of a known stream and the declared logical bytes are ALL present.
  if (trailingBytes) ensure(next(sectors - 1) === END, 'BAD_LAST_SECTOR');
  for (let i = 0; i < sectors; i++) {
    const id = next(i);
    ensure(id < sectors || id === END || id === FREE || id === FAT, 'MISSING_SECTOR');
  }
  const used = new Set(fatIds);
  function chain(id, size) {
    const parts = [];
    while (id !== END) {
      ensure(!used.has(id), 'REPEATED_SECTOR');
      used.add(id);
      parts.push(sector(id));
      id = next(id);
    }
    const data = Buffer.concat(parts);
    if (size == null) {
      ensure(data.length === parts.length * SECTOR, 'SHORT_DIRECTORY');
      return data;
    }
    ensure(parts.length === Math.ceil(size / SECTOR) && data.length >= size, 'SHORT_STREAM');
    return data.subarray(0, size);
  }
  const directory = chain(bytes.readUInt32LE(48));
  const entries = new Map();
  for (let p = 0; p < directory.length; p += 128) {
    const type = directory[p + 66];
    if (!type) continue;
    const len = directory.readUInt16LE(p + 64);
    ensure(len > 2 && len <= 64 && len % 2 === 0, 'ENTRY_NAME');
    const name = directory.toString('utf16le', p, p + len - 2);
    // Refuse storage trees: a nested WordDocument could belong to an attachment.
    ensure(type === 2 || (type === 5 && p === 0), 'EMBEDDED_STORAGE');
    const start = directory.readUInt32LE(p + 116), size = directory.readUInt32LE(p + 120);
    if (size >= 4096 || type === 5 && size) ensure(start < sectors, 'MISSING_SECTOR');
    if (!['WordDocument', '0Table', '1Table'].includes(name)) continue;
    ensure(type === 2 && size >= 4096 && size <= SECTOR * sectors && !entries.has(name), 'STREAM_FORMAT');
    entries.set(name, { start, size });
  }
  const stream = name => {
    const entry = entries.get(name);
    ensure(entry, 'STREAM_MISSING');
    return chain(entry.start, entry.size);
  };
  const w = stream('WordDocument'), flags = w.readUInt16LE(10);
  ensure(w.readUInt16LE(0) === 0xa5ec && w.readUInt16LE(2) >= 0xc1 &&
    !(flags & 0x8100) && w.readUInt16LE(32) === 14 && w.readUInt16LE(62) === 22 &&
    w.readUInt16LE(152) > 33, 'UNSUPPORTED_FIB');
  const table = stream(flags & 0x200 ? '1Table' : '0Table');
  if (trailingBytes) ensure(used.has(sectors - 1), 'UNVERIFIED_TAIL');
  const characters = w.readUInt32LE(76);
  const fc = w.readUInt32LE(154 + 33 * 8), size = w.readUInt32LE(158 + 33 * 8);
  // Exactly one Unicode piece, no grpprl and no distributed edits. Ignore
  // trailing header/footer stories after ccpText and never guess code pages.
  ensure(size === 21 && fc + size <= table.length && table[fc] === 2 &&
    table.readUInt32LE(fc + 1) === 16 && table.readUInt32LE(fc + 5) === 0 &&
    table.readUInt32LE(fc + 9) >= characters, 'UNSUPPORTED_PIECES');
  const offset = table.readUInt32LE(fc + 15);
  ensure(offset >= w.readUInt32LE(24) && offset >= 512 && !(offset & 1) && characters > 0 &&
    offset + characters * 2 <= w.length && offset + characters * 2 <= w.readUInt32LE(28), 'BAD_TEXT_BOUNDS');
  const body = w.toString('utf16le', offset, offset + characters * 2);
  ensure(body.isWellFormed() && !/[\x13-\x15]/u.test(body), 'UNSUPPORTED_FIELDS');
  return { body, trailingBytes, characters };
}

const amountTokens = s => [...s.matchAll(/(?<![\d.,])\d{1,3}(?:[.,]\d{3})+(?![\d.,])/gu)].map(m => m[0]);
export function checkLegacyReadings(body, padded, alternative) {
  ensure(padded && padded === alternative, 'READINGS_DIFFER');
  const original = amountTokens(body);
  ensure(original.length && JSON.stringify(original) === JSON.stringify(amountTokens(padded)), 'AMOUNTS_DIFFER');
  return original.length;
}

export function readLegacyFallback(bytes, root) {
  const { body, trailingBytes, characters } = readLegacyStory(bytes);
  ensure(trailingBytes, 'NO_PARTIAL_SECTOR');
  const windows = process.platform === 'win32';
  const git = windows && process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'mingw64');
  ensure(!windows || git, 'NO_READER');
  const tmp = mkdtempDisposableSync(join(root, 'legacy-check-'));
  try {
    const read = (name, content) => {
      const file = join(tmp.path, name + '.doc');
      writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
      return execFileSync(windows ? join(git, 'bin', 'antiword.exe') : 'antiword', ['-m', 'UTF-8', '-w', '0', file], {
        env: windows ? { ...process.env, ANTIWORDHOME: join(git, 'share', 'antiword') } : process.env,
        encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    };
    const paddingBytes = SECTOR - trailingBytes;
    const padded = read('padded', Buffer.concat([bytes, Buffer.alloc(paddingBytes)]));
    const alternative = read('alternative', Buffer.concat([bytes, Buffer.alloc(paddingBytes, 0xff)]));
    const occurrences = checkLegacyReadings(body, padded, alternative);
    const positions = padded.split(/\r?\n/u).flatMap((line, i) => {
      const text = businessText(line);
      if (!text || (!roles(text).length && !numbers(text).length)) return [];
      return [{ loc: 'docL' + (i + 1), text, roles: roles(text), numbers: numbers(text), cells: [] }];
    });
    ensure(positions.length, 'NO_EVIDENCE');
    return { positions, meta: { paddingBytes, characters, occurrences, layoutVerified: false } };
  } finally { tmp.remove(); }
}
