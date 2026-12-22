// Rules for what the v3 CSV hands to DIMO's chat, which shows a rate's `conditions` to sales word for word and
// picks the rates of a night by the dates of their PERIOD rows:
// - `conditions` keeps only what a sale tells the guest. Notes about how the file was read ("cột …", "chưa nhập
//   từng cột", "đơn vị bảng 1000 VND") are moved out; offers of the file that were not entered become a review item.
// - A period that says "trừ 24 & 31 Dec" or lists its months is split into rows that do not contain the other days,
//   so one night never falls in two periods. Days that cannot be read are left for a person, never guessed.
import { fold } from './runtime.mjs';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/u;

// ---------- conditions ----------

// Clauses at ";", "·", a new line or a sentence end, outside brackets, each with the mark that ended it.
function clauses(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    const rest = text.slice(i + 1);
    const end = depth === 0 && (ch === ';' || ch === '\n' || ch === '·'
      || (ch === '.' && (/^\s*$/u.test(rest) || /^\s+(?=[\p{Lu}"'“(])/u.test(rest))));
    if (end) {
      if (cur.trim()) out.push({ text: cur.trim(), sep: ch });
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push({ text: cur.trim(), sep: '.' });
  return out;
}

// Wording about the file, its columns or what was (not) entered: never a condition for the guest.
const FILE_NOTE_RES = [
  /\bcot\b/u, /\bcolumns?\b/u,
  /\b(?:khong|chua)\s+(?:duoc\s+)?nhap\b/u, /\bnhap\s+(?:tung|rieng)\b/u, /\bnot\s+(?:imported|entered)\b/u,
  /\bdon\s+vi\s+(?:cua\s+)?bang\b/u, /\bdon\s+vi\s+tinh\s+(?:trong|cua)\s+bang\b/u,
  /\btieu\s+de\b/u, /\bheaders?\b/u,
  /\b(?:bang|tep|file|sheet)\s+(?:chi\s+|khong\s+)?ghi\b/u,
  /^(?:ghi chu (?:khi doc|noi bo)|nhat ky (?:quet|ocr)|ket qua ocr|ocr|source_excerpt|source_ref|page_ref|record_id|sha-?256|duong dan|vi tri nguon)\s*[:=#-]/u,
  /^(?:trang (?:vat ly )?\d+(?:\s*[/,]\s*\d+)?|sheet [^;]{1,60}!\$?[a-z]{1,3}\$?\d+|o [a-z]{1,3}\d+)$/u,
  /(?:[a-z]:\\|file:\/\/|zl-dimo:\/\/|\b[a-f0-9]{64}\b)/u,
];
// A question left for a person ("cần xác nhận với resort …").
const CHECK_RE = /\bcan\s+(?:xac\s+nhan|kiem\s+tra|hoi\s+lai)\b/u;
const NOT_ENTERED_RE = /\b(?:khong|chua)\s+(?:duoc\s+)?nhap\b|\bnot\s+(?:imported|entered)\b/u;
const OFFER_NAMES = [
  [/\bearly\s*bird\b|\bdat\s+som\b|\beb\s*(?:rate|offer|discount|promo)\b/u, () => 'Early bird'],
  [/\blast\s*minute\b|\bphut\s+chot\b|\bgio\s+chot\b/u, () => 'Last minute'],
  [/\bmin(?:imum)?\s*stay\b/u, () => 'Minimum stay'],
  [/\blong\s*stay\b|\bo\s+dai\s+ngay\b/u, () => 'Long stay'],
  [/\bstay\s*(\d+)\s*(?:nights?\s*)?pay\s*(\d+)\b|\bo\s*(\d+)\s*(?:dem\s*)?tra\s*(\d+)\b/u, m => `Stay ${m[1] ?? m[3]} pay ${m[2] ?? m[4]}`],
  [/\bhoneymoon\b|\btrang\s+mat\b/u, () => 'Honeymoon'],
  [/\bflash\s*sales?\b/u, () => 'Flash sale'],
  [/\bhot\s*deals?\b/u, () => 'Hot deal'],
  [/\b(?:uu\s+dai|khuyen\s+mai)\b/u, () => 'ưu đãi'],
  [/\bgia\s+sau\s+giam\b|\bgiam\s+\d+\s*%/u, () => 'giá sau giảm %'],
];

function offerNames(folded) {
  const names = [];
  for (const [re, name] of OFFER_NAMES) {
    const m = re.exec(folded);
    if (m && !names.includes(name(m))) names.push(name(m));
  }
  // "giá sau giảm %" only says how the named offers are priced.
  return names.length > 1 ? names.filter(n => n !== 'giá sau giảm %') : names;
}

// { conditions, notes, notEntered, toCheck }: conditions is the text for the guest (null when nothing is left);
// notes are the moved clauses; notEntered names offers of the file that were not entered; toCheck are open questions.
export function splitConditionNotes(value, { dedupe = true } = {}) {
  if (value === null || value === undefined) return { conditions: null, notes: [], notEntered: [], toCheck: [] };
  const text = String(value).replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ').trim();
  if (!text) return { conditions: null, notes: [], notEntered: [], toCheck: [] };
  const kept = [];
  const notes = [];
  const notEntered = [];
  const toCheck = [];
  let repeated = false;
  for (const part of clauses(text)) {
    // A physical locator can prefix a valid rule. Remove just the locator.
    const locator = /^(?:trang\s+(?:vật lý\s+)?\d+(?:\s*,\s*(?:bảng\s+\d+|ô\s+\$?[A-Z]{1,3}\$?\d+))*|(?:sheet\s+)?[^!:\n]{1,50}!\$?[A-Z]{1,3}\$?\d+)\s*[:：]\s*/iu.exec(part.text);
    if (locator) {
      notes.push(locator[0].trim());
      part.text = part.text.slice(locator[0].length);
      if (!part.text) continue;
    }
    const clause = part.text;
    const f = fold(clause.normalize('NFC'));
    const check = CHECK_RE.test(f) && !/\b(?:khach|dai ly|ben [ab]) can xac nhan\b/u.test(f);
    if (!check && !FILE_NOTE_RES.some(re => re.test(f))) {
      // Only adjacent, literally identical clauses in the same field. Never fold
      // accents, prices, ages or punctuation into an approximate match.
      if (dedupe && kept.at(-1)?.text.normalize('NFC') === clause.normalize('NFC')) {
        repeated = true;
        continue;
      }
      kept.push(part);
      continue;
    }
    notes.push(clause);
    if (check || /\b(?:bat buoc|phu thu|mien phi|khong ap dung|mandatory|compulsory|surcharge|chua ro|thi truong)\b/u.test(f)) toCheck.push(clause);
    if (NOT_ENTERED_RE.test(f)) for (const name of offerNames(f)) if (!notEntered.includes(name)) notEntered.push(name);
  }
  if (!notes.length && !repeated) return { conditions: text, notes, notEntered, toCheck };
  if (!kept.length) return { conditions: null, notes, notEntered, toCheck };
  // The kept clauses with the marks they had in the source, ending in a full stop.
  const joined = kept.map((c, i) => c.text + (i === kept.length - 1 ? '' : c.sep === '·' ? ' · ' : `${c.sep} `)).join('')
    .replace(/[\s.;,:·]+$/u, '');
  return { conditions: `${joined}.`, notes, notEntered, toCheck };
}

// Keep the saved input verbatim. Both export paths use this projection, and
// V3 routes internal notes to evidence/review before inferring any charge.
export function normalizeRateConditions(input = {}) {
  const conditions = {};
  const notes = [], held = [], notEntered = new Set(), toCheck = new Set();
  for (const [field, value] of Object.entries(input ?? {})) {
    if (value == null) continue;
    if (typeof value !== 'string') { conditions[field] = value; continue; }
    const split = splitConditionNotes(value, { dedupe: !['cancellation', 'surcharge', 'extra_bed', 'children'].includes(field) });
    if (split.conditions) conditions[field] = split.conditions;
    notes.push(...split.notes);
    for (const text of split.notes) {
      const f = fold(text);
      // A clause can mention how the document was read AND state a price.
      // Never infer a fee from an OCR trace, path, page number or file hash.
      if (['surcharge', 'children', 'extra_bed'].includes(field)
        && !/^(?:ocr|ket qua ocr|sha-?256|record_id|source_\w+|duong dan|trang \d+\s*$)/u.test(f)
        && /\d\s*(?:%|k\b|vnd|d\b|₫)|\d[.,]\d{3}\b|\b(?:bat buoc|mandatory|compulsory)\b/u.test(f)) {
        held.push({ field, text });
        toCheck.add(text);
      }
      if (NOT_ENTERED_RE.test(f) && !offerNames(f).length && !/\b(?:rack|niem yet|cong bo)\b/u.test(f)) toCheck.add(text);
    }
    for (const name of split.notEntered) notEntered.add(name);
    for (const question of split.toCheck) toCheck.add(question);
  }
  return { conditions, notes, held, notEntered: [...notEntered], toCheck: [...toCheck] };
}

// ---------- periods ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?';
const DAY_MONTH_RE = new RegExp(`\\d{1,2}\\s*[/.]\\s*\\d{1,2}|\\d{1,2}\\s*${MON}`, 'u');
const TOKEN = `(\\d{1,2})(?:\\s*[/.]\\s*(\\d{1,2})(?:\\s*[/.]\\s*(\\d{4}|\\d{2}))?)?(?:\\s*${MON})?(?:,?\\s+(\\d{4}))?`;
const RANGE_SEP = '\\s*(?:[-–—~]|den|to|until|toi)\\s*';
const ITEM_RE = new RegExp(`(?<![\\d/.])${TOKEN}(?:${RANGE_SEP}${TOKEN})?(?![\\d/])`, 'gu');
// "trừ …", "excl. …", "không áp dụng …": the words that open a list of days left out of the period.
const EXCLUDE_RE = /\bexcl(?:uding|udes?)?\b\.?|\bexcept(?:\s+for)?\b|\bngoai\s+(?:tru\b|(?=(?:tu\s+)?\d{1,2}\s*[/.]\d))|(?<!\b(?:luu|cu|tam)\s+)\btru\b|\bkhong\s+ap\s+dung\b|\bkhong\s+bao\s+gom\b|\bnot\s+(?:valid|applicable)\b|\bblackout(?:\s+dates?)?\b/u;
const HOLIDAY_WORD_RE = /\b(?:le|tet|holidays?|festivals?|ngay\s+nghi)\b/u;
const WEEKDAY_WORD_RE = /\b(?:thu\s*[2-7]|t[2-7]|cn|chu\s+nhat|cuoi\s+tuan|weekends?|weekdays?|mon|tue|wed|thu|fri|sat|sun)\b/u;
const BOOKING_WORD_RE = /\b(?:dat\s+(?:phong\s+)?(?:tu|truoc|trong|den)|book(?:ing)?\s+(?:from|by|window|period|date))/u;
const SEASON_WORD_RE = /\b(?:mua|season|cao\s+diem|thap\s+diem|binh\s+thuong)\b/u;

const pad = n => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
function validDate(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
function addDays(isoDate, days) {
  const t = new Date(`${isoDate}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function tokenFrom(m, at) {
  if (m[at] === undefined) return null;
  const year = m[at + 2] ?? m[at + 4];
  return {
    d: Number(m[at]),
    m: m[at + 1] !== undefined ? Number(m[at + 1]) : m[at + 3] !== undefined ? MONTHS[m[at + 3].slice(0, 3)] : null,
    y: year === undefined ? null : Number(year.length === 2 ? `20${year}` : year),
  };
}

// Dates and ranges in a folded text, a missing month or year taken from the next date on the right
// ("25+26/4" → 25/4 and 26/4, "24 & 31 Dec" → 24/12 and 31/12, "20/12–05/01/2026" → 20/12/2025–05/01/2026).
// A year still missing is the one that puts the date inside the period.
function readDates(text, { start, end, skipBare = false }) {
  const items = [];
  for (const m of text.matchAll(ITEM_RE)) {
    const a = tokenFrom(m, 1);
    const b = tokenFrom(m, 6);
    items.push({ a, b, explicitMonth: (a?.m ?? null) !== null || (b?.m ?? null) !== null });
  }
  let month = null;
  let year = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    for (const t of [it.b, it.a]) {
      if (!t) continue;
      if (t.m === null) t.m = month; else month = t.m;
      if (t.y === null) t.y = year; else year = t.y;
    }
    if (it.b && it.a && it.a.y !== null && it.a.y === it.b.y && (it.a.m > it.b.m || (it.a.m === it.b.m && it.a.d > it.b.d))) {
      it.a.y -= 1;
    }
  }
  const refYears = [start, end].filter(Boolean).map(s => Number(s.slice(0, 4)));
  const inside = value => (!start || value >= start) && (!end || value <= end);
  const out = [];
  for (const it of items) {
    if (skipBare && !it.b && it.a?.m === null) continue;
    if (!it.a || it.a.m === null || (it.b && it.b.m === null)) return null;
    const last = it.b ?? it.a;
    if (last.y === null) {
      const candidates = [...new Set(refYears.flatMap(y => [y - 1, y, y + 1]))].sort();
      const pick = candidates.find(y => validDate(y, last.m, last.d) && inside(iso(y, last.m, last.d)))
        ?? refYears[0] ?? null;
      if (pick === null) return null;
      last.y = pick;
      if (it.b && it.a.y === null) it.a.y = (it.a.m > it.b.m || (it.a.m === it.b.m && it.a.d > it.b.d)) ? pick - 1 : pick;
    }
    if (it.a.y === null) it.a.y = last.y;
    if (!validDate(it.a.y, it.a.m, it.a.d) || !validDate(last.y, last.m, last.d)) return null;
    const from = iso(it.a.y, it.a.m, it.a.d);
    const through = iso(last.y, last.m, last.d);
    if (from > through) return null;
    out.push({ from, through, explicitMonth: it.explicitMonth, range: Boolean(it.b) });
  }
  return out;
}

// "Tháng 1,2,6,7,8,12", "T5,6,7,8,10", "tháng 5–8": the months a season covers, or null.
function readMonths(folded) {
  const m = /\b(thang|t)\s*(\d{1,2}(?!\d)(?:\s*(?:,|&|\+|va|\.(?!\d{3})|[-–—]|den|toi|to)\s*(?:thang\s*|t)?\d{1,2}(?!\d))*)(?:\s*[/\.]\s*(20\d{2})\b)?/u.exec(folded);
  if (!m) return null;
  const months = new Set();
  for (const part of m[2].split(/\s*(?:,|&|\+|va|\.)\s*/u)) {
    const r = /(\d{1,2})\s*(?:[-–—]|den|toi|to)\s*(?:thang\s*|t)?(\d{1,2})/u.exec(part);
    const nums = r ? [Number(r[1]), Number(r[2])] : [Number(part.replace(/\D+/gu, ''))];
    if (nums.some(n => !(n >= 1 && n <= 12))) return null;
    if (!r) months.add(nums[0]);
    else {
      if (nums[0] > nums[1] || /\d\s*[-–—]\s*\d+\s*[-–—]/u.test(part)) return null;
      for (let n = nums[0]; n <= nums[1]; n++) months.add(n);
    }
  }
  const list = [...months].sort((x, y) => x - y);
  // "T5, T7" can be days of the week: the short form is a month list only in a season name with a month past 7.
  if (m[1] === 't' && !(SEASON_WORD_RE.test(folded) && !WEEKDAY_WORD_RE.test(folded.replace(m[0], ' ')) && list.some(n => n > 7) && list.length >= 2)) return null;
  return { list, year: m[3] ? Number(m[3]) : null };
}

function merge(ranges) {
  const sorted = ranges.filter(r => r.from <= r.through).sort((x, y) => x.from.localeCompare(y.from));
  const out = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && r.from <= addDays(prev.through, 1)) {
      if (r.through > prev.through) prev.through = r.through;
    } else out.push({ ...r });
  }
  return out;
}

function intersect(ranges, start, end) {
  return merge(ranges.map(r => ({ from: r.from > start ? r.from : start, through: r.through < end ? r.through : end })));
}

// Bounds null stand for an open start or end.
function subtract(base, holes) {
  let parts = base.map(r => ({ ...r }));
  for (const h of merge(holes)) {
    const next = [];
    for (const p of parts) {
      const pFrom = p.from ?? '0000-01-01';
      const pThrough = p.through ?? '9999-12-31';
      if (h.through < pFrom || h.from > pThrough) { next.push(p); continue; }
      if (h.from > pFrom) next.push({ from: p.from, through: addDays(h.from, -1) });
      if (h.through < pThrough) next.push({ from: addDays(h.through, 1), through: p.through });
    }
    parts = next;
  }
  return parts;
}

// The part of a label that names left-out days: from "trừ"/"excl." to the closing bracket or the end.
function exclusionPart(folded) {
  const m = EXCLUDE_RE.exec(folded);
  if (!m) return null;
  let depth = 0;
  for (let i = 0; i < m.index; i++) {
    if (folded[i] === '(') depth++;
    else if (folded[i] === ')' && depth > 0) depth--;
  }
  let stop = folded.length;
  if (depth > 0) {
    let d = 0;
    for (let i = m.index; i < folded.length; i++) {
      if (folded[i] === '(') d++;
      else if (folded[i] === ')') { if (d === 0) { stop = i; break; } d--; }
    }
  }
  return { at: m.index, text: folded.slice(m.index + m[0].length, stop), whole: folded.slice(m.index, stop) };
}

// Splits a period by what its label says. Returns
//   { kind: 'none' }                                    nothing to change ("trừ ngày lễ" goes to holiday_rule instead);
//   { kind: 'split', segments: [{start,end}], reason }   rows that leave the named days out;
//   { kind: 'unresolved', reason }                      the label leaves days out but they cannot be read.
export function splitPeriodByLabel({ label, start = null, end = null, holiday = false }) {
  if (!label) return { kind: 'none' };
  const s = typeof start === 'string' && ISO_RE.test(start) ? start : null;
  const e = typeof end === 'string' && ISO_RE.test(end) ? end : null;
  if (!s && !e) return { kind: 'none' };
  const original = String(label).normalize('NFC');
  const folded = fold(original);
  // fold() keeps the length of NFC text, so a slice of the folded label can be shown in the original words.
  const shown = (from, to) => (original.length === folded.length ? original : folded).slice(from, to).trim();
  const excl = exclusionPart(folded);
  const reasons = [];

  let base = [{ from: s, through: e }];
  const rest = excl ? folded.slice(0, excl.at) + ' ' + folded.slice(excl.at + excl.whole.length) : folded;
  if (s && e && !BOOKING_WORD_RE.test(rest)) {
    const months = readMonths(rest);
    let include = null;
    if (months) {
      include = [];
      for (let y = Number(s.slice(0, 4)); y <= Number(e.slice(0, 4)); y++) {
        if (months.year && months.year !== y) continue;
        for (const mo of months.list) include.push({ from: iso(y, mo, 1), through: iso(y, mo, lastDay(y, mo)) });
      }
      include = intersect(include, s, e);
      if (include.length) reasons.push(`chỉ gồm tháng ${months.list.join(', ')}`);
    } else {
      const dates = readDates(rest, { start: s, end: e, skipBare: true });
      const ranges = dates?.filter(d => d.range && d.explicitMonth) ?? [];
      // A short holiday name can name just the public holiday inside a longer price window.
      const holidayName = holiday && ranges.length === 1 && !/\(/u.test(rest) &&
        HOLIDAY_WORD_RE.test(rest) && (Date.parse(e)-Date.parse(s)) / 86400000 < 16;
      if (!holidayName && dates && ranges.length && ranges.length === dates.length) {
        include = intersect(ranges, s, e);
        if (include.length) reasons.push('chỉ gồm các khoảng ngày ghi trong tên kỳ');
      }
    }
    if (include?.length) {
      const whole = include.length === 1 && include[0].from === s && include[0].through === e;
      if (!whole) base = include; else reasons.length = 0;
    }
  }

  if (excl) {
    const text = excl.text.trim();
    const hasDates = DAY_MONTH_RE.test(text);
    if (!hasDates) {
      // "trừ ngày lễ" is the holiday rule; "không áp dụng phụ thu" or "trừ T7" is not about which nights.
      if (HOLIDAY_WORD_RE.test(text) || WEEKDAY_WORD_RE.test(text) || !/\b(?:ngay|dates?|dip|giai\s+doan|period)\b/u.test(text)) {
        if (!reasons.length) return { kind: 'none' };
      } else {
        return { kind: 'unresolved', reason: `Tên kỳ ghi "${shown(excl.at, excl.at + excl.whole.length)}" nhưng không nêu ngày cụ thể.` };
      }
    } else {
      const holes = readDates(text, { start: s, end: e });
      if (!holes || !holes.length) {
        return { kind: 'unresolved', reason: `Không đọc được các ngày bị trừ trong "${shown(excl.at, excl.at + excl.whole.length)}".` };
      }
      const touching = holes.filter(h => (!s || h.through >= s) && (!e || h.from <= e));
      if (touching.length) {
        base = subtract(base, touching);
        reasons.push(`trừ ${touching.map(h => h.from === h.through ? viDate(h.from) : `${viDate(h.from)} – ${viDate(h.through)}`).join(', ')}`);
      }
    }
  }
  if (!reasons.length) return { kind: 'none' };
  if (!base.length) return { kind: 'unresolved', reason: 'Các ngày bị trừ phủ hết kỳ áp dụng.' };
  return { kind: 'split', segments: base.map(r => ({ start: r.from, end: r.through })), reason: reasons.join('; ') };
}

// The rows of an existing month/season split stay separate. A partial parse
// of a date list would silently leave the other blackout nights on sale.
export function subtractStayDates(split, start, end, clauses) {
  if (!clauses.length || split.kind === 'unresolved') return split;
  const fail = { kind: 'unresolved', reason: 'Chưa xác minh đầy đủ danh sách đêm bị loại trừ.' };
  if (!start || !end || start > end) return fail;
  const holes = [];
  for (const clause of clauses) {
    for (const item of clause.split(/\s*,\s*/u)) {
      const m = /^(\d{1,2})[/.](\d{1,2})(?:[/.](20\d\d))?(?:\s*[-–—]\s*(\d{1,2})[/.](\d{1,2})(?:[/.](20\d\d))?)?$/u.exec(item);
      if (!m) return fail;
      const date = (d,mo,y) => {
        const year = y || (start.slice(0,4) === end.slice(0,4) ? start.slice(0,4) : null);
        if (!year || +mo < 1 || +mo > 12 || +d < 1 || +d > lastDay(+year,+mo)) return null;
        return iso(+year,+mo,+d);
      };
      const from = date(m[1],m[2],m[3]), through = m[4] ? date(m[4],m[5],m[6]) : from;
      if (!from || !through || from > through) return fail;
      if (through >= start && from <= end) holes.push({ from, through });
    }
  }
  if (!holes.length) return split;
  const base = (split.segments ?? [{ start,end }]).map(s => ({ from:s.start, through:s.end }));
  const rows = subtract(base, holes);
  if (!rows.length) return { kind:'unresolved', reason:'Các ngày bị trừ phủ hết kỳ áp dụng.' };
  if (JSON.stringify(base) === JSON.stringify(rows)) return split;
  return { kind:'split', segments:rows.map(r=>({start:r.from,end:r.through})),
    reason:[split.reason,'trừ các đêm đóng theo điều kiện lưu trú'].filter(Boolean).join(', ') };
}

// ---------- nights printed one by one ----------

// A holiday column often covers many short runs of nights ("05-14/02, 16+17/04, 31/12/2026-02/01/2027"). The reader
// keeps that list beside the price; it is used only when the whole list can be read AND the same nights are printed on
// the source page. A list with one unreadable part ("Lễ, Tết", "cập nhật sau") gives null and the price stays held.
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const DATE_TAIL = '\\s*[/.]\\s*(0?[1-9]|1[0-2])(?:\\s*[/.]\\s*(20\\d\\d))?';
const DAY_LIST = `(${DAY}(?:\\s*[-+&–—]\\s*${DAY})*)${DATE_TAIL}`;
const DATE_TO_DATE = `(${DAY})${DATE_TAIL}\\s*(?:[-–—~]|den|toi|to|until)\\s*(?:(?:het|ngay|dem)\\s+)*(${DAY})${DATE_TAIL}`;
const WHOLE_RANGE_RE = new RegExp(`^${DATE_TO_DATE}$`, 'u');
const WHOLE_LIST_RE = new RegExp(`^${DAY_LIST}$`, 'u');
const PAGE_DATE_RE = new RegExp(`(?<![\\d/.])(?:${DATE_TO_DATE}|${DAY_LIST})(?![\\d/])(?!\\.\\d)`, 'gu');
// More nights than this in one run is a season, not a holiday, and never proves a holiday date.
const HOLIDAY_RUN_DAYS = 16;
const dayCount = (from, through) => (Date.parse(through) - Date.parse(from)) / 86400000 + 1;

// Groups of one match → runs of { d, m, y } bounds, a missing first year taken from the second date.
function runsOf(range, list) {
  if (range[0]) {
    const [d1, m1, y1, d2, m2, y2] = range.map(x => x === undefined ? null : Number(x));
    const wraps = m1 > m2 || (m1 === m2 && d1 > d2);
    return [{ a: { d: d1, m: m1, y: y1 ?? (y2 === null ? null : y2 - (wraps ? 1 : 0)) },
      b: { d: d2, m: m2, y: y2 ?? (y1 === null ? null : y1 + (wraps ? 1 : 0)) }, wraps }];
  }
  const m = Number(list[1]);
  const y = list[2] === undefined ? null : Number(list[2]);
  // "24+25+26/12" and "16-17/4": a dash joins its two days, a plus or "&" lists them.
  return list[0].split(/\s*[+&]\s*/u).map(part => {
    const days = part.split(/\s*[-–—]\s*/u).map(Number);
    if (days.length > 2 || days[0] > days[days.length - 1]) return null;
    return { a: { d: days[0], m, y }, b: { d: days[days.length - 1], m, y }, wraps: false };
  });
}

function datedRun(run, year) {
  const ay = run.a.y ?? year;
  const by = run.b.y ?? year + (run.wraps ? 1 : 0);
  if (!validDate(ay, run.a.m, run.a.d) || !validDate(by, run.b.m, run.b.d)) return null;
  const out = { from: iso(ay, run.a.m, run.a.d), through: iso(by, run.b.m, run.b.d) };
  return out.from <= out.through ? out : null;
}

export function readNightList(text, { start, end }) {
  if (!ISO_RE.test(start ?? '') || !ISO_RE.test(end ?? '') || start > end) return null;
  const parts = fold(String(text ?? '')).split(/\s*[,;]\s*|\s+va\s+/u).map(s => s.trim().replace(/^(?:(?:dem|ngay)\s+)+/u, '')).filter(Boolean);
  const nights = [];
  for (const part of parts) {
    const range = WHOLE_RANGE_RE.exec(part);
    const list = range ? null : WHOLE_LIST_RE.exec(part);
    if (!range && !list) return null;
    for (const run of runsOf(range?.slice(1) ?? [], list?.slice(1))) {
      if (!run) return null;
      // A year that is not written must have exactly one reading inside the price's own dates.
      const years = run.a.y !== null ? [run.a.y] : Array.from({ length: Number(end.slice(0, 4)) - Number(start.slice(0, 4)) + 2 }, (_, i) => Number(start.slice(0, 4)) - 1 + i);
      const hits = years.map(y => datedRun(run, y)).filter(r => r && r.from <= end && r.through >= start);
      if (hits.length !== 1 || dayCount(hits[0].from, hits[0].through) > HOLIDAY_RUN_DAYS) return null;
      nights.push(hits[0]);
    }
  }
  return nights.length ? intersect(nights, start, end) : null;
}

// Nights a page prints in short runs, as full dates, or as MM-DD when the page gives no year.
function printedNights(pageText) {
  const nights = new Set();
  for (const m of fold(String(pageText ?? '')).replace(/\s+/gu, ' ').matchAll(PAGE_DATE_RE)) {
    for (const run of runsOf(m.slice(1, 7), m.slice(7))) {
      const dated = run && datedRun(run, 2028);
      if (!dated || dayCount(dated.from, dated.through) > HOLIDAY_RUN_DAYS) continue;
      for (let d = dated.from; d <= dated.through; d = addDays(d, 1)) nights.add(run.a.y === null ? d.slice(5) : d);
    }
  }
  return nights;
}

// Source text by page; a file without page marks (Word, a message) is one text.
export function sourcePages(text) {
  const parts = String(text ?? '').split(/^=== Trang (\d+) ===\r?$/gmu);
  if (parts.length < 3) return [{ page: null, text: parts[0] }];
  const pages = [];
  for (let i = 1; i < parts.length; i += 2) pages.push({ page: Number(parts[i]), text: parts[i + 1] });
  return pages;
}

const amountRe = amount => new RegExp(`(?<![\\d.,])${String(amount).replace(/\B(?=(\d{3})+(?!\d))/gu, '[., ]?')}(?!\\d|[.,]\\d)`, 'u');

// A table that runs over the page break keeps the dates of its heading on the page before. That page counts only when
// nothing above the price on its own page starts another table: no date, season, day or holiday wording.
function holidayPageText(pages, page, amount) {
  const at = pages.findIndex(p => p.page === null || p.page === page);
  if (at < 0) return '';
  const own = pages[at].text;
  const found = amount ? amountRe(amount).exec(own) : null;
  const above = found ? fold(own.slice(0, found.index)) : null;
  const continues = at > 0 && pages[at - 1].page === page - 1 && above !== null && !printedNights(own).size
    && ![HOLIDAY_WORD_RE, SEASON_WORD_RE, WEEKDAY_WORD_RE, EXCLUDE_RE, DAY_MONTH_RE, /\b(?:trong tuan|dau tuan|ngay thuong|giai doan|thoi gian|period|20\d\d)\b/u]
      .some(re => re.test(above.replace(/\d{1,3}(?:[.,]\d{3})+/gu, ' ')));
  return continues ? pages[at - 1].text : own;
}

export function holidayNights({ days, start, end, page = null, amount = null, document }) {
  const runs = readNightList(days, { start, end });
  if (!runs) return null;
  const printed = printedNights(holidayPageText(sourcePages(document), page, amount));
  for (const run of runs) for (let d = run.from; d <= run.through; d = addDays(d, 1)) {
    if (!printed.has(d) && !printed.has(d.slice(5))) return null;
  }
  return runs.map(r => ({ start: r.from, end: r.through }));
}

// The nights of "Phụ thu ngày lễ (01/01, 16/04, 30/04-01/05): 550.000 VND/phòng/đêm". Every bracket with a date must be a
// whole list, no date may stand outside the brackets, and one source page must print both the amount and all the nights.
export function holidayChargeNights({ clause, amount, start, end, document }) {
  const text = String(clause ?? '');
  const folded = fold(text);
  if (EXCLUDE_RE.test(folded) || BOOKING_WORD_RE.test(folded)) return null;
  const lists = [...folded.matchAll(/\(([^()]*)\)/gu)].map(m => m[1]).filter(s => DAY_MONTH_RE.test(s));
  if (!lists.length || DAY_MONTH_RE.test(folded.replace(/\([^()]*\)/gu, ' ').replace(/\d{1,3}(?:[.,]\d{3})+/gu, ' '))) return null;
  const price = amountRe(amount);
  for (const p of sourcePages(document)) {
    if (!price.test(p.text)) continue;
    const nights = holidayNights({ days: lists.join(', '), start, end, page: p.page, document });
    if (nights) return nights;
  }
  return null;
}

// "giá bán chưa phụ thu", "chưa gồm phụ thu lễ": the printed price needs a surcharge before it can be quoted.
export function priceBeforeSurcharge(...texts) {
  return texts.some(text => /\bgia (?:ban |phong )?(?:tren |nay )?chua (?:bao gom |gom |tinh |cong )?(?:tien )?phu thu\b/u.test(fold(String(text ?? '')).replace(/\s+/gu, ' ')));
}

export function viDate(isoDate) {
  if (!isoDate || !ISO_RE.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

// "01/11/2026 – 23/12/2026", "Đến 19/12/2025", "Từ 06/01/2026".
export function segmentLabel({ start, end }) {
  if (start && end) return `${viDate(start)} – ${viDate(end)}`;
  if (start) return `Từ ${viDate(start)}`;
  return `Đến ${viDate(end)}`;
}

// ---------- days of the week ----------

const WEEKDAY_ORDER = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
function parseSingleDayToken(token) {
  const f = fold(token).replace(/\./gu, '').trim();
  if (/^(?:cn|chu\s*nhat|sun|sunday)$/u.test(f)) return 0;
  if (/^(?:t2|thu\s*2|thu\s*hai|mon|monday)$/u.test(f)) return 1;
  if (/^(?:t3|thu\s*3|thu\s*ba|tue|tues|tuesday)$/u.test(f)) return 2;
  if (/^(?:t4|thu\s*4|thu\s*tu|wed|wednesday)$/u.test(f)) return 3;
  if (/^(?:t5|thu\s*5|thu\s*nam|thu|thur|thurs|thursday)$/u.test(f)) return 4;
  if (/^(?:t6|thu\s*6|thu\s*sau|fri|friday)$/u.test(f)) return 5;
  if (/^(?:t7|thu\s*7|thu\s*bay|sat|saturday)$/u.test(f)) return 6;
  return -1;
}

export function normalizeDaysOfWeek(raw) {
  if (!raw) return null;
  let text = String(raw).trim();
  // Extract parenthetical day list if present, e.g. "Đầu tuần (CN-T5)"
  const paren = /\(([^)]+)\)/u.exec(text);
  if (paren) text = paren[1].trim();
  const segments = text.split(/[,;&+/]|\bvà\b/iu).map(s => s.trim()).filter(Boolean);
  const out = [];
  // "Thứ 6, 7" and "T2-5" write the prefix once: a lone 2–7 after a "T"/"Thứ" day is a day too, unless the text has dates.
  const hasDates = /\d\s*\/\s*\d/u.test(text);
  let prefixed = false;
  const dayIndex = token => {
    const idx = parseSingleDayToken(token);
    if (idx >= 0) {
      if (/^t(?:hu\s*)?\s*\d$/u.test(fold(token).replace(/\./gu, '').trim())) prefixed = true;
      return idx;
    }
    return prefixed && !hasDates && /^[2-7]$/u.test(token.trim()) ? Number(token.trim()) - 1 : -1;
  };
  for (const seg of segments) {
    const rangeMatch = /^(.+?)\s*(?:[-–—~]|đến|den|to)\s*(.+)$/iu.exec(seg);
    if (rangeMatch) {
      const a = dayIndex(rangeMatch[1]);
      const b = dayIndex(rangeMatch[2]);
      if (a >= 0 && b >= 0) {
        let cur = a;
        for (let step = 0; step < 7; step++) {
          const code = WEEKDAY_ORDER[cur];
          if (!out.includes(code)) out.push(code);
          if (cur === b) break;
          cur = (cur + 1) % 7;
        }
        continue;
      }
    }
    const idx = dayIndex(seg);
    if (idx >= 0) {
      const code = WEEKDAY_ORDER[idx];
      if (!out.includes(code)) out.push(code);
    }
  }
  return out.length ? out.join(',') : null;
}

// The page and line where a source says which nights its weekend price covers ("Giá cuối tuần được áp dụng cho các đêm
// thứ 6 và thứ 7"). Shown to the person who confirms what "Trong tuần" means; it never fills the days by itself, and
// two different weekends in one file (high and low season) give nothing.
// What the source itself calls the weekend. Only the words after "cuối tuần" and before another day group count, so
// "Cuối tuần (T6 - T7) Trong tuần (CN - T5)" is Friday and Saturday. Two different definitions give null.
export function weekendClause(document) {
  const found = [];
  // A definition cut by the line break ("Thứ sáu và") goes on in the next line; when it is still cut, nothing is certain.
  const cut = text => /(?:\b(?:va|and|thu|den|to)|[-–,&/(])\s*$/u.test(text);
  for (const { page, text } of sourcePages(document)) for (const [i, first] of text.split(/\r?\n/u).entries()) {
    const line = cut(fold(first)) ? first.trimEnd() + ' ' + (text.split(/\r?\n/u)[i + 1] ?? '').trim() : first;
    const folded = fold(line);
    if (!/\b(?:cuoi tuan|weekends?)\b/u.test(folded) || /\b(?:phu thu|surcharge|nhan phong|tra phong|check)\b/u.test(folded)) continue;
    const said = folded.slice(folded.search(/\b(?:cuoi tuan|weekends?)\b/u)).split(/\b(?:trong tuan|dau tuan|giua tuan|ngay thuong|weekdays?|midweek)\b/u)[0];
    const has = [[/\bthu (?:6|sau)\b|\bt6\b|\bfri(?:day)?\b/u, 'FRI'], [/\bthu (?:7|bay)\b|\bthu (?:6|sau)\s*(?:,|&|-|–|\/|va)\s*(?:7|bay)\b|\bt7\b|\bsat(?:urday)?\b/u, 'SAT'],
      [/\bchu nhat\b|\bcn\b|\bsun(?:day)?\b/u, 'SUN']].filter(([re]) => re.test(said)).map(([, day]) => day);
    const days = (has.join() === 'FRI,SUN' ? ['FRI', 'SAT', 'SUN'] : has).join(',');
    if (days) found.push({ page, days: cut(folded) ? '?' : days, text: line.trim() });
  }
  return new Set(found.map(f => f.days)).size === 1 && found[0].days !== '?' ? found[0] : null;
}

// "Trong tuần" next to a weekend the source spells out as Friday and Saturday. Only a person can say that it means
// Sunday to Thursday; DIMO applies a rate without days to every night, the weekend included.
export const SUN_TO_THU = 'SUN,MON,TUE,WED,THU';
export function weekdayDaysUnclear(lines) {
  const weekend = lines.filter(line => line.day_type === 'weekend').map(line => normalizeDaysOfWeek(line.days));
  return weekend.length > 0 && weekend.every(days => days === 'FRI,SAT') &&
    lines.some(line => line.day_type === 'weekday' && !normalizeDaysOfWeek(line.days));
}

// A price that only applies to longer or early bookings: "Offer từ 2 đêm", "từ 3 đêm trở lên", "tối thiểu 2 đêm",
// "minimum 2 nights", "ở dài ngày", "long stay", "early bird". DIMO (17/12/2026): when such a price sits beside the normal
// price of the same room and period it is its own rate plan (rate_kind PROMOTIONAL, min_stay_nights when stated), not a
// duplicate. Returns { name, code, minNights, packageConditions } with the source's own words, or null.
const OFFER_NIGHTS = [
  /\btu\s*(\d{1,2})\s*dem\b/u,
  /\b(\d{1,2})\s*dem\s*tro\s*len\b/u,
  /\b(?:toi thieu|it nhat)\s*(\d{1,2})\s*dem\b/u,
  /\bmin(?:imum)?\.?\s*(?:stay\s*)?(?:of\s*)?(\d{1,2})\s*nights?\b/u,
  /\bstay\s*(\d{1,2})\s*nights?\s*(?:or more|and above|\+)/u,
  /\b(\d{1,2})\s*\+\s*nights?\b/u,
];
const OFFER_WORDS = /\b(?:o dai ngay|long stay|early bird|dat som|last minute)\b/u;
const offerNights = text => {
  for (const pattern of OFFER_NIGHTS) {
    const match = text.match(pattern);
    if (match && Number(match[1]) >= 2) return Number(match[1]);
  }
  return null;
};
const isOfferText = text => offerNights(text) !== null || OFFER_WORDS.test(text);

export function detectStayOffer({ season = null, conditions = null } = {}) {
  const seasonText = typeof season === 'string' ? season.trim() : '';
  const conditionText = typeof conditions === 'string' ? conditions.trim() : '';
  const folded = fold([seasonText, conditionText].join(' | '));
  if (!isOfferText(folded)) return null;
  const minNights = offerNights(folded);
  // The plan's name is the part of the season label that names the offer ("Mùa thấp điểm - Offer từ 2 đêm" → "Offer từ 2 đêm").
  const parts = seasonText.split(/\s+[-–|]\s+/u).map(part => part.trim()).filter(Boolean);
  const named = parts.find(part => isOfferText(fold(part)))
    ?? clauses(conditionText).find(part => isOfferText(fold(part.text)))?.text ?? seasonText;
  return {
    name: named.slice(0, 200),
    code: minNights ? `OFFER_${minNights}N` : 'OFFER',
    minNights,
    packageConditions: (conditionText || named).slice(0, 2000),
  };
}
