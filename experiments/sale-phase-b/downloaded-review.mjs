// Local review only. Do not load the operational DB or a sync client here.
import { mkdtempDisposableSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fold } from '../../src/runtime.mjs';
import { mealRequired, roomThresholdIssue } from '../../src/dimo-v3-export.mjs';
import { occupancyLabel } from '../../src/rate-occupancy.mjs';
import { hash, withContractSource } from '../../New folder/research/source-mcp.mjs';
import { businessText, numbers, readSource, roles } from '../../New folder/research/analyze.mjs';
import { readLegacyFallback } from './legacy-doc.mjs';

// Some bilingual Word tables contain both a category and a bed type. Word
// may join two translated runs, even in the middle of a Vietnamese heading.
const categoryHeader = /\b(?:(?:hang|ten)\s*phong|room\s*cate?r?gor(?:y|ies))(?=\b|room)/u;
const typeHeader = /\b(?:loai\s*phong|room\s*types?|type of room)(?=\b|room)/u;
const publicRate = /\b(?:gia (?:cong bo|niem yet)|rack(?: rates?)?|walk[ -]?in|public rates?)\b/u;
const addOn = /\b(?:giuong phu|extra[\s–—-]*(?:bed|person)|phu thu|surcharge|supplement|phu phi)\b/u;
const column = cell => Number(/C(\d+)$/u.exec(cell.loc)?.[1]);
const counts = values => Object.fromEntries(Object.entries(Object.groupBy(values, v => v)).map(([k, a]) => [k, a.length]));

// An actual vMerge continuation must have the same grid columns and span.
// Never propagate a value merely because a neighbouring row is empty.
function verticalMerges(rows) {
  const origins = new Map(), continuations = new Map();
  let previous = new Map();
  for (const row of rows) {
    const next = new Map();
    for (const c of row.cells) {
      const key = column(c) + '/' + c.span;
      if (c.vertical === 'restart') next.set(key, c);
      if (c.vertical !== 'continue' || c.value.trim() || !previous.has(key)) continue;
      const origin = previous.get(key);
      next.set(key, origin);
      origins.set(c.loc, origin);
      if (!continuations.has(origin.loc)) continuations.set(origin.loc, []);
      continuations.get(origin.loc).push(c.loc);
    }
    previous = next;
  }
  return { origins, continuations };
}

function roomTier(text) {
  const match = /^(?:(<=|>=|<|>|≤|≥|tu)\s*(\d+)|(\d+)\s*[-–—]\s*(\d+))\s*(?:phong|rooms?)(?: tro len)?$/u.exec(fold(text));
  if (!match) return null;
  const [, op, n, lo, hi] = match;
  if (lo) return +lo > 0 && +lo <= +hi ? { min: +lo, max: +hi } : null;
  if (+n < 1 || (op === '<' && +n === 1)) return null;
  return ['<','<=','≤'].includes(op) ? { max: +n - Number(op === '<') } : { min: +n + Number(op === '>') };
}

// Hints are a review queue, never independent prices. Use the exact cell
// and its own columns, not the first amount/market seen in the same row.
function gapHints(tables, cells, gaps) {
  const grouped = Object.groupBy(gaps, g => g.loc.split('R')[0]);
  for (const [table, pending] of Object.entries(grouped)) {
    const rows = tables[table];
    if (!rows?.length) continue;
    const { origins } = verticalMerges(rows);
    const byLoc = new Map(rows.map(r => [r.loc, r]));
    const hasMoney = c => cells.get(c.loc)?.some(v => v.kind !== 'PERCENT' && v.value >= 1000);
    const firstPrice = rows.findIndex(r => r.cells.some(hasMoney));
    // Do not treat a preceding policy paragraph as a column heading just
    // because the first monetary amount appears far down in a text table.
    const headings = firstPrice > 0 && firstPrice <= 3 ? rows.slice(0, firstPrice) : [];
    const label = c => ({ loc: c.loc, label: businessText(c.value).slice(0, 180) });
    for (const gap of pending) {
      const row = byLoc.get(gap.loc.split('C')[0]);
      if (!row) continue;
      const valueCell = row.cells.find(c => c.loc === gap.loc);
      const n = valueCell && column(valueCell);
      const headers = headings.flatMap(r => r.cells.filter(c => n >= column(c) && n < column(c) + c.span))
        .map(label).filter(x => x.label);
      const left = row.cells.filter(c => (!n || column(c) < n) && !hasMoney(c))
        .map(c => origins.get(c.loc) ?? c).map(label).filter(x => x.label);
      const values = (cells.get(gap.loc) ?? []).filter(v => v.kind !== 'PERCENT').map(v => v.value);
      const caption = fold(headers.map(h => h.label).join(' '));
      const body = fold([...left.map(c => c.label), businessText(valueCell?.value)].join(' '));
      const context = body + ' ' + fold(headings[0]?.cells[0]?.value ?? '') + ' ' + caption;
      const tier = headers.map(h => roomTier(h.label)).find(Boolean);
      const market = publicRate.test(caption) ? 'PUBLIC'
        : /\b(?:gia hop dong|contract rates?)\b/u.test(caption) ? 'CONTRACT'
        : /\bgia (?:cho )?dai ly\b/u.test(caption) ? 'AGENCY'
        : /\bgia khach le\b/u.test(caption) ? 'RETAIL' : null;
      let hint = 'UNKNOWN';
      if (gap.reason === 'SHARED_PRICE_ROW') hint = 'SHARED_PRICE';
      else if (tier && /\b(?:gia phong|room rates?)\b/u.test(caption)) hint = 'ROOM_TIER';
      else if (/\b(?:roh|run of house)\b/u.test(body)) hint = 'ROH';
      else if (/\b(?:gia ban toi thieu|minimum rates?)\b/u.test(caption)) hint = 'MINIMUM_RATE';
      else if (/\b(?:phong hop|hoi truong|san choi team|meeting room|conference|teabreak|tea break|tiec tra)\b/u.test(context)) hint = 'EVENT';
      else if (/\b(?:bat buoc|compulsory|mandatory)\b/u.test(body) && /\b(?:dinner|buffet|bua an)\b/u.test(body)) hint = 'MANDATORY_MEAL';
      else if (/\b(?:khong (?:them|ke) giuong phu|non[- ]extra bed|no eb|chung giuong|ngu chung)\b/u.test(body)) hint = 'NO_EXTRA_BED';
      else if (/\b(?:bung|bungalow|villa|can ho|apartment|suites?|king\/twin)\b/u.test(body) && /\b(?:phu thu|surcharge|extra person rate)\b/u.test(context)) hint = 'ROOM_SPECIFIC_CHARGE';
      else if (/\bthem nguoi\b/u.test(body) && addOn.test(body)) hint = 'MIXED_EXTRAS';
      else if (/\b(?:giuong phu|extra[ -]*bed)\b/u.test(context)) hint = 'EXTRA_BED';
      else if (/\b(?:an sang them|set menu|tiec buffet|tiec bbq|an uong)\b/u.test(body)) hint = 'MEAL';
      else if (/\b(?:tre em|tre (?:tu|tren|\d+)|children|child)\b/u.test(body) && !/\b\d+[.,]\d+\s*m\b/u.test(body)) hint = 'CHILD';
      else if (/\b(?:phu thu|surcharge)\b/u.test(context) && /\b(?:ngay le|le tet|ngay cuoi tuan|giai doan mua|holiday|weekend|season)\b/u.test(context)) hint = 'DATE_CHARGE';
      const guide = { hint, headers, rowLabels: left, values };
      if (market) guide.market = market;
      if (hint === 'ROOM_TIER') {
        guide.rooms = tier;
        if (values.length === 2 && values[0] <= values[1] && /^\s*\d[\d.,]*\s*[-–—]\s*\d[\d.,]*\s*$/u.test(valueCell.value)) {
          guide.range = { min: values[0], max: values[1] };
        }
      }
      if (hint === 'ROH') {
        const minimum = /\btu\s+(\d+)\s*(?:p|phong|rooms?)\s+tro len\b/u.exec(body);
        if (minimum && +minimum[1] > 0) guide.rooms = { min: +minimum[1] };
      }
      gap.guide = guide;
    }
  }
}

// Git for Windows ships Antiword. Its Windows stdin mode is not binary safe.
// Use an isolated copy, never start Office, and keep text lines distinct from
// physical pages or validated table cells.
function legacyPositions(bytes, root) {
  if (bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') throw Error('NOT_OLE');
  const git = join(process.env.ProgramFiles ?? '', 'Git', 'mingw64');
  const windows = process.platform === 'win32';
  if (windows && !process.env.ProgramFiles) throw Error('NO_READER');
  const file = join(root, hash(bytes) + '.doc');
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  const text = execFileSync(windows ? join(git, 'bin', 'antiword.exe') : 'antiword', ['-m', 'UTF-8', '-w', '0', file], {
    env: windows ? { ...process.env, ANTIWORDHOME: join(git, 'share', 'antiword') } : process.env,
    encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4000000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return text.split(/\r?\n/u).flatMap((line, i) => {
    const text = businessText(line);
    if (!text || (!roles(text).length && !numbers(text).length)) return [];
    return [{ text, loc: 'docL' + (i + 1), roles: roles(text), numbers: numbers(text), cells: [] }];
  });
}

// Read the physical DOCX grid, not the ordinal of the non-blank cells.
// Cross-check each proposed amount against the previously indexed cell.
export function roomGrid(lines, evidence, gaps = []) {
  const tables = Object.groupBy(lines.filter(l => /^T\d+R\d+$/u.test(l.loc)), l => l.loc.split('R')[0]);
  const cells = new Map(evidence.flatMap(r => r.cells.map(c => [c.loc, c.values])));
  const result = [];
  for (const [table, rows] of Object.entries(tables)) {
    // Only a unit immediately attached to this table can justify scaling a
    // short price. Do not borrow a multiplier from a different rate/add-on.
    const before = lines.indexOf(rows[0]);
    const unit = lines[before - 1];
    const thousands = /^P\d+$/u.test(unit?.loc ?? '') &&
      /^(?:don vi tinh\s*:?\s*(?:nghin|ngan) vnd|unit\s*:\s*thousand vnd)(?:\s*\/\s*unit\s*:\s*thousand vnd)?[.]?$/u.test(fold(unit.text.trim()));
    const headers = [];
    const { origins, continuations } = verticalMerges(rows);
    let label, variant, categorySpan, started = false;
    for (const row of rows) {
      const heads = row.cells.filter(c => categoryHeader.test(fold(c.value)) || typeHeader.test(fold(c.value)));
      const head = heads.find(c => categoryHeader.test(fold(c.value))) ?? heads[0];
      if (head) {
        if (started) break;
        label = column(head);
        categorySpan = head.span;
        variant = heads.find(c => c !== head && typeHeader.test(fold(c.value)));
      }
      if (!label) continue;
      const nameCell = row.cells.find(c => column(c) === label);
      const room = businessText(nameCell?.value);
      const prices = row.cells.filter(c => column(c) >= label + categorySpan
        && /^\s*(?:ROH\s+)?\d{1,3}(?:[.,]\d{3}){1,2}\s*(?:(?:VND|VNĐ|đ|₫)(?:\s*net)?(?:\s*\/\s*(?:extra bed|khách|đêm)){0,2})?\s*$/iu.test(c.value));
      if (!prices.length) {
        if (started) {
          // An unpriced category, a bed description or a spare line does not
          // terminate a Word table. Never forward-fill the preceding price.
          if (row.cells.length <= 1 || /^(?:ghi chu|note|chinh sach|phu luc|tong|dieu khoan)\b/u.test(fold(room))) break;
          if (room && !/^\s*\(/u.test(room) && row.cells.every(c => column(c) <= label || !c.value.trim())) {
            const shared = row.cells.filter(c => column(c) > label && origins.has(c.loc))
              .map(c => origins.get(c.loc).loc).filter(loc => cells.has(loc));
            gaps.push({ loc: row.loc, reason: shared.length ? 'SHARED_PRICE_ROW' : 'UNPRICED_ROW',
              ...(shared.length ? { shared } : {}) });
          }
          continue;
        }
        headers.push(row);
        continue;
      }
      const transposed = /^(?:gia phong|nightly rates?)\b/u.test(fold(room));
      const extraRow = addOn.test(fold(room)) || /^extra$/u.test(fold(room));
      if (!room || !/\p{L}/u.test(room) || room.length > 150 ||
        /\b(?:hoi truong|hoi nghi|hoi thao|ban tiec|conference|meeting room|ballroom)\b/u.test(fold(room)) ||
        /^(?:ghi chu|note|tre em|child|chinh sach|phu luc|tong)\b/u.test(fold(room))) break;
      started = true;
      const detail = row.cells.filter(c => column(c) > label && column(c) < label + categorySpan)
        .map(c => origins.get(c.loc) ?? c).map(c => ({ loc: c.loc, label: businessText(c.value) })).filter(c => c.label);
      const variantCell = variant && row.cells.find(c => column(c) === column(variant));
      const configuration = variantCell && (origins.get(variantCell.loc) ?? variantCell);
      for (const c of prices) {
        const n = column(c);
        const path = headers.flatMap(r => r.cells.filter(h => column(h) < n + c.span && n < column(h) + h.span)
          .map(h => ({ loc: h.loc, label: businessText(h.value) })).filter(h => h.label));
        const values = cells.get(c.loc);
        if (!path.length || values?.length !== 1 || values[0].kind === 'PERCENT'
          || Number(c.value.replace(/\D/gu, '')) !== values[0].value || (values[0].value < 10000 && !thousands)) {
          gaps.push({ loc: c.loc, reason: 'CHECK_PRICE_CELL' });
          continue;
        }
        const category = transposed ? path.shift() : { label: room, loc: nameCell.loc };
        if (transposed && (!/\p{L}/u.test(category.label) || category.loc.split('R')[0] !== table
          || !headers[0].cells.some(h => h.loc === category.loc && h.span === 1))) continue;
        const caption = fold(path.map(p => p.label).join(' '));
        const roh = /\b(?:roh|run of house)\b/u.test(fold([room,c.value,caption].join(' ')));
        const minimum = /\b(?:minimum (?:ta )?rates?|gia toi thieu|gia ban toi thieu)\b/u.test(caption);
        const kind = publicRate.test(caption) ? 'PUBLIC' : extraRow || addOn.test(caption) ? 'EXTRA'
          : roh ? 'ROH_REVIEW' : minimum ? 'MINIMUM_REVIEW' : 'ROOM_CELL';
        const occupancy = [...new Set([...path.map(h => occupancyLabel(h.label)), occupancyLabel(configuration?.value)].filter(Boolean))];
        const review = [];
        if (c.span > 1) review.push('MERGED_COLUMNS');
        if (continuations.has(c.loc)) review.push('MERGED_ROWS');
        if (categorySpan > 1) review.push('COMPOSITE_CATEGORY');
        if (configuration?.value.trim() && !occupancyLabel(configuration.value)) review.push('CHECK_CONFIGURATION');
        if (occupancy.length > 1) review.push('MULTIPLE_CONFIGURATIONS');
        if (roh) review.push('VERIFY_ROH_THRESHOLD');
        if (minimum) review.push('MINIMUM_RATE');
        const scaled = thousands && /^(?:ROH\s+)?\d{1,2}[.,]\d{3}$/iu.test(c.value.trim());
        if (thousands && !scaled) {
          gaps.push({ loc: c.loc, reason: 'CONFLICTING_SCALE' });
          continue;
        }
        if (scaled) review.push('CHECK_SCALE');
        result.push({ table, room: category.label, roomCell: category.loc, headers: path, cell: c.loc,
          amount: values[0].value * (scaled ? 1000 : 1), kind,
          ...(detail.length ? { categoryDetails: detail } : {}),
          ...(configuration?.value.trim() ? { configurationCell: configuration.loc } : {}),
          ...(continuations.has(c.loc) ? { mergedRows: continuations.get(c.loc) } : {}),
          ...(scaled ? { rawAmount: values[0].value, multiplier: 1000, unitCell: unit.loc } : {}),
          ...(occupancy.length === 1 ? { occupancy: occupancy[0] } : {}), ...(c.span > 1 ? { span: c.span } : {}),
          ...(review.length ? { review } : {}) });
      }
    }
  }
  // Reconcile in both directions. An unrecognised layout, a price range,
  // a mandatory meal or event fee can sit outside every detected grid.
  // Report physical references only. Never turn these into bookable rates.
  const seen = new Set([...result.map(c => c.cell), ...gaps.map(g => g.loc)]);
  for (const [loc, values] of cells) {
    if (!/^T\d+R\d+C\d+$/u.test(loc) || seen.has(loc)) continue;
    const amounts = values.filter(v => v.kind !== 'PERCENT' && v.value >= 10000);
    if (amounts.length) gaps.push({ loc, reason: amounts.length > 1 ? 'MULTIPLE_AMOUNTS' : 'UNMAPPED_AMOUNT' });
  }
  gapHints(tables, cells, gaps);
  return result;
}

function indexAt(dir, name, manifest) {
  const path = join(dir, name, 'index.json');
  if (name && !existsSync(path)) return new Map();
  const { digest, ...data } = JSON.parse(readFileSync(path, 'utf8'));
  if (data.manifest !== basename(manifest) || hash(JSON.stringify(data)) !== digest) throw Error('WRONG_OR_CHANGED_INDEX');
  return new Map(data.downloaded.map(d => [d.hash, d]));
}

export function reviewPositions(evidence) {
  return evidence.map(e => {
    const values = e.numbers.length ? e.numbers : e.cells.flatMap(c => c.values);
    const roles = new Set(e.roles);
    const issue = roomThresholdIssue(e.text);
    if (mealRequired(e.text)) roles.add('mandatory-meal');
    if (values.length > 1) roles.add('multiple-values');
    if (issue) roles.add(issue.kind);
    return { loc: e.loc, layer: e.ocr ? 'OCR' : 'TEXT', roles: [...roles], issue,
      values: values.map((v, i) => ({ occurrence: i + 1, value: v.value, kind: v.kind })) };
  });
}

export async function reviewDownloads(manifest, dir) {
  const primary = indexAt(dir, '', manifest);
  const images = indexAt(dir, 'images', manifest);
  const sparse = indexAt(dir, 'sparse-pdf', manifest);
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'dimo-source-check-'));
  try {
    return await withContractSource(manifest, async api => {
      const documents = [];
      for (const entry of api.catalog.sources) {
        const d = primary.get(entry.hash);
        if (!d || d.extension !== entry.extension || JSON.stringify(d.links) !== JSON.stringify(entry.links)) throw Error('SOURCE_INDEX_MISMATCH');
        const ids = [...new Set(entry.links.map(l => l.hotelId))];
        const doc = { hash: entry.hash, hotels: ids, kind: d.kind, state: 'REVIEW', issues: [...d.issues], grid: [], positions: [] };
        documents.push(doc);
        let bytes;
        try { bytes = await api.original(entry.hash); }
        catch { doc.state = 'SOURCE_RECHECK'; continue; }
        const ocr = (images.get(entry.hash) ?? sparse.get(entry.hash))?.evidence.filter(e => e.ocr) ?? [];
        doc.positions = reviewPositions([...d.evidence, ...ocr]);
        if (d.kind === 'DOC') {
          try {
            doc.positions = reviewPositions(legacyPositions(bytes, tmp.path));
            doc.issues = ['CHECK_LEGACY_LAYOUT'];
          } catch {
            try {
              const recovered = readLegacyFallback(bytes, tmp.path);
              doc.positions = reviewPositions(recovered.positions);
              doc.legacyRecovery = recovered.meta;
              doc.issues = ['CHECK_LEGACY_LAYOUT', 'CHECK_LEGACY_PADDING'];
            } catch { doc.issues.push('CHECK_LEGACY_READER'); }
          }
        }
        if (ocr.length) doc.issues = doc.issues.filter(i => i !== 'OCR_REQUIRED' && i !== 'NO_BUSINESS_EVIDENCE').concat('CHECK_OCR');
        if (!doc.positions.length) doc.state = 'NEEDS_READER';
        if (d.kind === 'XLSX' && d.units.some(s => s.hidden !== 'visible')) doc.issues.push('CHECK_HIDDEN_SHEET');
        if (d.kind === 'DOCX') {
          try {
            doc.gridGaps = [];
            doc.grid = roomGrid((await readSource(entry, bytes, tmp.path, false)).lines, d.evidence, doc.gridGaps);
          }
          catch { doc.issues.push('GRID_RECHECK'); }
        }
      }
      const grid = documents.flatMap(d => d.grid);
      const summary = { manifest: api.catalog.manifest, links: api.catalog.links, missing: api.catalog.unavailable.length,
        hotels: new Set(documents.flatMap(d => d.hotels)).size, documents: documents.length,
        states: counts(documents.map(d => d.state)), formats: counts(documents.map(d => d.kind)),
        positions: counts(documents.flatMap(d => d.positions.map(p => p.layer))),
        signalsByDocument: counts(documents.flatMap(d => [...new Set(d.positions.flatMap(p => p.roles))])),
        gridDocuments: documents.filter(d => d.grid.length).length, cells: counts(grid.map(c => c.kind)),
        gridReviews: counts(grid.flatMap(c => c.review ?? [])),
        gridGaps: counts(documents.flatMap(d => (d.gridGaps ?? []).map(g => g.reason))),
        gridGapHints: counts(documents.flatMap(d => (d.gridGaps ?? []).map(g => g.guide?.hint ?? 'UNKNOWN'))) };
      return { schema: 'zl-dimo-review/1', status: 'NOT_SENT', summary, documents,
        unavailable: api.catalog.unavailable.map(l => ({ hotel: l.hotelId, status: l.status })) };
    });
  } finally { tmp.remove(); }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { manifest: { type: 'string' }, evidence: { type: 'string' }, save: { type: 'boolean' } } });
  if (!values.manifest || !values.evidence) throw Error('USE_--manifest_--evidence');
  const dir = resolve(values.evidence);
  if (!dir.split(/[\\/]/u).includes('.local')) throw Error('PRIVATE_EVIDENCE_REQUIRED');
  const result = await reviewDownloads(values.manifest, dir);
  console.log(result.summary);
  if (values.save) {
    const data = JSON.stringify(result);
    const file = join(dir, 'review-' + hash(data).slice(0, 12) + '.json');
    if (!existsSync(file)) writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    if (hash(readFileSync(file)) !== hash(data)) throw Error('RECEIPT_HASH_MISMATCH');
    console.log(file);
  }
}
