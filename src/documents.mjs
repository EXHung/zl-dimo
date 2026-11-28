// Text from partner files kept by DIMO (rate sheets, contracts, promotions), so the analysis can read and quote them.
// Office files are zip archives of XML and are read with Node's own zlib. PDFs use Mozilla's pdf.js when it is
// installed (`pdfjs-dist`); without it the file is reported as needing that reader instead of being skipped silently.
import { inflateRawSync } from 'node:zlib';
import { extname } from 'node:path';
import { loadAttachment } from './database.mjs';

export const maxDocumentText = 60000;
const maxEntryBytes = 25 * 1024 * 1024;
const maxRowsPerSheet = 600;

function readZip(data) {
  const end = data.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0) throw new Error('DOCUMENT_UNREADABLE');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const entries = new Map();
  for (let index = 0; index < count && offset + 46 <= data.length; index++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error('DOCUMENT_UNREADABLE');
    const method = data.readUInt16LE(offset + 10);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.set(name, { method, compressed, size, local });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return name => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.size > maxEntryBytes || data.readUInt32LE(entry.local) !== 0x04034b50) throw new Error('DOCUMENT_UNREADABLE');
    const start = entry.local + 30 + data.readUInt16LE(entry.local + 26) + data.readUInt16LE(entry.local + 28);
    const raw = data.subarray(start, start + entry.compressed);
    if (entry.method === 0) return raw.toString('utf8');
    if (entry.method !== 8) throw new Error('DOCUMENT_UNREADABLE');
    return inflateRawSync(raw, { maxOutputLength: maxEntryBytes }).toString('utf8');
  };
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = text => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (match, code) => code[0] === '#'
  ? String.fromCodePoint(code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)))
  : entities[code] ?? match);
const texts = (xml, tag) => [...xml.matchAll(new RegExp('<' + tag + '(?:\\s[^>]*)?>([^<]*)</' + tag + '>', 'gu'))].map(match => decode(match[1]));
const column = reference => [...reference.replace(/\d+/gu, '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);

function spreadsheet(entry) {
  const shared = (entry('xl/sharedStrings.xml') ?? '').split(/<si>/u).slice(1).map(item => texts(item, 't').join(''));
  const workbook = entry('xl/workbook.xml') ?? '';
  const relations = entry('xl/_rels/workbook.xml.rels') ?? '';
  const targets = new Map([...relations.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/gu)].map(match => [match[1], match[2]]));
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"[^>]*\br:id="([^"]+)"/gu)].map(match => ({
    name: decode(match[1]), path: 'xl/' + (targets.get(match[2]) ?? '').replace(/^\/?xl\//u, ''),
  }));
  const parts = [];
  for (const sheet of sheets) {
    const xml = entry(sheet.path);
    if (!xml) continue;
    const rows = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)) {
      const cells = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
        const reference = /\br="([A-Z]+)\d+"/u.exec(cell[1])?.[1];
        const type = /\bt="([^"]+)"/u.exec(cell[1])?.[1];
        const value = texts(cell[2] ?? '', 'v')[0];
        const inline = texts(cell[2] ?? '', 't').join('');
        const shown = type === 's' ? shared[Number(value)] : type === 'inlineStr' ? inline : value;
        if (shown?.trim()) cells.push([reference ? column(reference) : cells.length + 1, shown.trim()]);
      }
      if (cells.length) rows.push(cells.sort((a, b) => a[0] - b[0]).map(([, value]) => value).join(' | '));
      if (rows.length >= maxRowsPerSheet) break;
    }
    if (rows.length) parts.push('=== Trang tính: ' + sheet.name + ' ===\n' + rows.join('\n'));
  }
  return { text: parts.join('\n\n'), sections: parts.length };
}

function wordDocument(entry) {
  const xml = entry('word/document.xml') ?? '';
  const lines = [];
  for (const block of xml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/gu)) {
    if (block[0].startsWith('<w:tbl')) {
      for (const row of block[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/gu)) {
        const cells = [...row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/gu)].map(cell => texts(cell[0], 'w:t').join('').trim());
        if (cells.some(Boolean)) lines.push(cells.join(' | '));
      }
    } else {
      const line = texts(block[0], 'w:t').join('').trim();
      if (line) lines.push(line);
    }
  }
  return { text: lines.join('\n'), sections: 1 };
}

function slides(entry, names) {
  const parts = names.filter(name => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
    .sort((a, b) => Number(a.match(/\d+/u)[0]) - Number(b.match(/\d+/u)[0]))
    .map((name, index) => '=== Trang chiếu ' + (index + 1) + ' ===\n' + texts(entry(name) ?? '', 'a:t').join(' ').trim())
    .filter(part => !part.endsWith('===\n'));
  return { text: parts.join('\n\n'), sections: parts.length };
}

// Groups pdf.js text items into lines by their vertical position so table rows stay together.
async function pdfDocument(data, loadPdf) {
  let pdfjs;
  try { pdfjs = await loadPdf(); } catch { throw new Error('PDF_READER_MISSING'); }
  const task = pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false, disableFontFace: true,
    useSystemFonts: false, verbosity: 0 });
  const document = await task.promise;
  try {
    const pages = [];
    for (let number = 1; number <= Math.min(document.numPages, 40); number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const lines = new Map();
      for (const item of content.items) {
        if (!item.str?.trim()) continue;
        const y = Math.round(item.transform[5] / 3) * 3;
        if (!lines.has(y)) lines.set(y, []);
        lines.get(y).push([item.transform[4], item.str.trim()]);
      }
      const text = [...lines.entries()].sort((a, b) => b[0] - a[0])
        .map(([, items]) => items.sort((a, b) => a[0] - b[0]).map(([, value]) => value).join(' ')).join('\n');
      if (text) pages.push('=== Trang ' + number + ' ===\n' + text);
      page.cleanup();
    }
    return { text: pages.join('\n\n'), sections: pages.length, pages: document.numPages };
  } finally {
    await task.destroy();
  }
}

const officeKinds = { '.xlsx': 'spreadsheet', '.xlsm': 'spreadsheet', '.docx': 'word', '.pptx': 'slides' };

export async function extractDocumentText(data, name, { loadPdf = () => import('pdfjs-dist/legacy/build/pdf.mjs') } = {}) {
  const ext = extname(name ?? '').toLowerCase();
  let result;
  if (ext === '.pdf') result = { method: 'pdf', ...await pdfDocument(data, loadPdf) };
  else if (officeKinds[ext]) {
    const entry = readZip(data);
    if (officeKinds[ext] === 'spreadsheet') result = { method: 'spreadsheet', ...spreadsheet(entry) };
    else if (officeKinds[ext] === 'word') result = { method: 'word', ...wordDocument(entry) };
    else result = { method: 'slides', ...slides(entry, zipNames(data)) };
  } else if (ext === '.csv') result = { method: 'csv', text: data.toString('utf8').replace(/^﻿/u, ''), sections: 1 };
  else throw new Error('DOCUMENT_TYPE_UNSUPPORTED');
  const text = result.text.replace(/[ \t]+\n/gu, '\n').trim();
  return { ...result, text: text.slice(0, maxDocumentText), truncated: text.length > maxDocumentText, characters: Math.min(text.length, maxDocumentText) };
}

function zipNames(data) {
  const end = data.lastIndexOf(Buffer.from('504b0506', 'hex'));
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const names = [];
  for (let index = 0; index < count && offset + 46 <= data.length; index++) {
    const nameLength = data.readUInt16LE(offset + 28);
    names.push(data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return names;
}

const pageSize = 12000;

// Reads one stored file, keeps its text with the attachment (like OCR for images) and returns one page of it.
export async function readAttachmentDocument(db, dirs, id, { offset = 0, ...options } = {}) {
  const { row, bytes } = loadAttachment(db, dirs, id);
  if (row.kind !== 'document') throw new Error('DOCUMENT_REQUIRED');
  let text = row.ocr_status === 'complete' || row.ocr_status === 'empty' ? row.ocr_text ?? '' : null;
  let method = null;
  if (text === null) {
    let result;
    try { result = await extractDocumentText(bytes, row.name, options); }
    catch (error) {
      if (!['PDF_READER_MISSING'].includes(error.message)) db.prepare("UPDATE attachments SET ocr_status='failed' WHERE id=?").run(id);
      throw error;
    }
    text = result.text;
    method = result.method;
    db.prepare('UPDATE attachments SET ocr_text=?,ocr_status=? WHERE id=?').run(text, text ? 'complete' : 'empty', id);
  }
  const start = Math.max(0, Math.min(offset, text.length));
  return { attachment_id: id, name: row.name, status: text ? 'complete' : 'empty', method, characters: text.length,
    offset: start, text: text.slice(start, start + pageSize), next_offset: start + pageSize < text.length ? start + pageSize : null };
}
