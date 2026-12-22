// Export extracted local hotel rate sheets, promotions, charges, policies and review items into
// DIMO's "Hotel contract CSV v3" format, strictly validated against src/dimo-v3-validate.mjs.

import { listProperties, getProperty, hasColumn, hasTable, propertyRef } from './properties.mjs';
import { ambiguousRateAmount, ambiguousRateVariants, listRateSheets, ratePageLookup, rateSheetMessage } from './rate-sheets.mjs';
import { chargeScopeIssues, childBoundary, disputedRoomUnit, extraBedLimit, feeRooms, fitLimit, marketLimits, mealBookingVariant,
  rateHolidayExclusion, saleRestrictions, sourceFeeIssues, stayExclusions } from './rate-scope.mjs';
import { invalidMealPlanLabel, normalizeRateOccupancy, v3Occupancy } from './rate-occupancy.mjs';
import { chosenDimoHotel, dimoHotelHold, dimoHotelName } from './hotel-names.mjs';
import { rateLineKind } from '../frontend/rate-line-kind.mjs';
import { rateIssueLabels } from '../frontend/dimo-ui.mjs';
import { dateText, daysText, moneyText, statusText } from '../frontend/friendly-text.mjs';
import { queryPromotions } from './extraction.mjs';
import { fold, localDate, parse, sha256 } from './runtime.mjs';
import { detectStayOffer, holidayChargeNights, holidayNights, normalizeDaysOfWeek, normalizeRateConditions, priceBeforeSurcharge, segmentLabel, splitConditionNotes, splitPeriodByLabel, sourcePages, subtractStayDates, weekendClause } from './dimo-v3-rules.mjs';
import {
  HEADER, SCHEMA_VERSION, SINGLE_GROUP_POLICY_TYPES, dumpsPayload, parseCsvText, parseRows, serializeCsvRows,
} from './dimo-v3-validate.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A holiday rate longer than this is a whole season, not the dates of one holiday (as HOLIDAY_RATE_SPAN_TOO_LONG of submit_promotions).
const HOLIDAY_SPAN_DAYS = 16;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;

function cleanText(value, maxLen = 500) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(CTRL_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') : text;
}

function slug(value, maxLen = 20) {
  const cleaned = fold(String(value ?? ''))
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  if (!cleaned) return 'item';
  return cleaned.slice(0, maxLen).replace(/_+$/gu, '') || 'item';
}

export function makeHotelRef(propertyKey) {
  const raw = String(propertyKey ?? '').replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^[-_]+|[-_]+$/gu, '');
  if (raw && raw.length <= 32) return raw;
  const hash = sha256(String(propertyKey ?? 'hotel')).slice(0, 8);
  const head = (raw || 'hotel').slice(0, 23).replace(/[-_]+$/gu, '') || 'hotel';
  return `${head}_${hash}`;
}

function makeRecordId(prefix, body, maxLen = 80) {
  const safeBody = String(body ?? '').replace(/[^A-Za-z0-9_.-]+/gu, '_').replace(/^_+|_+$/gu, '') || 'id';
  const candidate = `${prefix}_${safeBody}`;
  if (candidate.length <= maxLen) return candidate;
  const hash = sha256(candidate).slice(0, 8);
  return `${prefix}_${safeBody.slice(0, maxLen - prefix.length - 10).replace(/_+$/gu, '')}_${hash}`;
}

function normalizeRoomName(raw) {
  const cleaned = cleanText(raw, 500)?.replace(/^[-*•–—\s]+|[-*•–—\s]+$/gu, '').trim();
  if (!cleaned) return 'Room';
  const keepUpper = new Set(['VIP', 'DLX', 'STD', 'SUP', 'RO', 'BB', 'HB', 'FB', 'AI', 'DBL', 'TWN', 'SGL', '1BR', '2BR', '3BR', '4BR', 'D5', 'TA']);
  return cleaned.split(/\s+/u).map(token => {
    const bare = token.replace(/[^A-Za-z0-9À-ỹ]/gu, '');
    if (keepUpper.has(bare.toUpperCase()) || /^\d+BR$/iu.test(bare)) return token.toUpperCase();
    // Preserve mixed-case acronyms or hyphenated words
    return token.split(/([-/(])/u).map(part => {
      if (!part || /^[-/(]$/u.test(part)) return part;
      if (keepUpper.has(part.toUpperCase())) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    }).join('');
  }).join(' ');
}

function roomCanonicalKey(name) {
  return fold(String(name ?? ''))
    .replace(/^(?:hang\s+phong|loai\s+phong|phong|room\s+type|room)\s+/u, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

function normalizeMealBasis(...texts) {
  for (const raw of texts) {
    if (!raw) continue;
    const text = String(raw).trim();
    const upper = text.toUpperCase();
    if (['RO', 'BB', 'HB', 'FB', 'AI'].includes(upper)) return upper;
    const f = fold(text);
    if (/\b(?:all\s*inclusive|tron\s+goi\s+an\s+uong)\b/u.test(f) || /\bai\b/u.test(f) && /an|bua|meal|inclusive/u.test(f)) return 'AI';
    if (/\b(?:full\s*board|an\s+3\s+bua|3\s+bua\s+an|gom\s+3\s+bua)\b/u.test(f) || /\bfb\b/u.test(f) && /an|bua|board/u.test(f)) return 'FB';
    if (/\b(?:half\s*board|nua\s+bua|an\s+sang\s+(?:va|\+)\s+(?:toi|trua|1\s+bua))\b/u.test(f) || /\bhb\b/u.test(f) && /an|bua|board/u.test(f)) return 'HB';
    if (/\b(?:room\s*only|chi\s+phong|khong\s+(?:bao\s+)?gom\s+an\s+sang|khong\s+an\s+sang|khong\s+kem\s+an\s+sang)\b/u.test(f) || /\bro\b/u.test(f) && /phong|room|an/u.test(f)) return 'RO';
    if (/\b(?:bed\s*(?:&|and)\s*breakfast|breakfast|an\s+sang|buffet\s+sang|kem\s+an\s+sang|gom\s+an\s+sang)\b/u.test(f) || /\bbb\b/u.test(f)) return 'BB';
  }
  return 'UNSPECIFIED';
}

const MEAL_PLAN_NAMES = {
  RO: 'Chỉ phòng (không ăn sáng)',
  BB: 'Phòng kèm ăn sáng',
  HB: 'Phòng kèm ăn sáng và 1 bữa chính',
  FB: 'Phòng kèm 3 bữa ăn',
  AI: 'Trọn gói ăn uống (All Inclusive)',
  UNSPECIFIED: 'Gói giá theo nguồn',
};

export function detectMarketScope(...texts) {
  const joined = fold(texts.filter(Boolean).join(' '));
  if (!joined) return { market_scope: 'UNSPECIFIED', inclusion: 'IMPORTABLE', exclusion_reason: null, market_note: null };
  const limits = marketLimits(...texts);
  if (limits.exception) return { market_scope:'UNSPECIFIED', inclusion:'IMPORTABLE', exclusion_reason:null,
    market_note:'Có ngoại lệ thị trường. Xác minh quốc tịch áp dụng trước khi báo giá.' };
  if (limits.exclusive || /(?:foreign\s*market|international\s*market|overseas\s*market|thi\s+truong\s+nuoc\s+ngoai|khach\s+nuoc\s+ngoai|foreigners?\s+only|inbound\s+market|chi\s+ap\s+dung\s+khach\s+quoc\s+te)/u.test(joined)) {
    return {
      market_scope: 'FOREIGN_MARKET',
      inclusion: 'EXCLUDED_FOREIGN_MARKET',
      exclusion_reason: 'Tài liệu/bảng giá áp dụng cho thị trường khách nước ngoài (loại trừ khỏi phạm vi nội địa).',
      market_note: 'Phát hiện dấu hiệu thị trường nước ngoài trong nguồn.',
    };
  }
  if (/(?:\ball\s*markets?\b|\bworld\s*wide(?:\s+markets?)?\b|thi truong toan cau|moi\s+thi\s+truong|tat\s+ca\s+(?:cac\s+)?thi\s+truong|noi\s+dia\s+va\s+quoc\s+te)/u.test(joined)) {
    return { market_scope: 'ALL_MARKETS', inclusion: 'IMPORTABLE', exclusion_reason: null, market_note: null };
  }
  if (/(?:domestic|\bnoi\s+dia\b|khach\s+viet\s+nam|vn\s+market|vietnamese\s+market)/u.test(joined)) {
    return { market_scope: 'DOMESTIC_VN', inclusion: 'IMPORTABLE', exclusion_reason: null, market_note: null };
  }
  return { market_scope: 'UNSPECIFIED', inclusion: 'IMPORTABLE', exclusion_reason: null, market_note: null };
}

function detectLanguage(...texts) {
  const joined = texts.filter(Boolean).join(' ');
  if (/[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/iu.test(joined)) return 'vi';
  return 'en';
}

function detectTaxAndService(...texts) {
  const joined = fold(texts.filter(Boolean).join(' '));
  let tax = 'NOT_STATED';
  let service = 'NOT_STATED';
  if (!joined) return { tax_status: tax, service_charge_status: service };

  const hasVat = /\b(?:vat|thue|tax)\b/u.test(joined);
  const hasSvc = /(?:phi\s+phuc\s+vu|service\s*charge|svc)/u.test(joined);
  const hasPlusPlus = /\+\+/u.test(joined);
  const hasNet = /\bnett?\b/u.test(joined);

  if (hasVat) {
    if (/(?:chua\s+(?:bao\s+)?gom|khong\s+(?:bao\s+)?gom|chua\s+tinh|excluding|excl\.?)\s+[^.;]{0,30}(?:vat|thue|tax)/u.test(joined) ||
      /(?:vat|thue|tax)[^.;]{0,20}(?:chua\s+gom|excluded)/u.test(joined)) {
      tax = 'EXCLUDED';
    } else if (/(?:da\s+(?:bao\s+)?gom|bao\s+gom|gom|inclusive|included|incl\.?)\s+[^.;]{0,40}(?:vat|thue|tax)/u.test(joined) ||
      /(?:vat|thue|tax)\s+(?:included|da\s+gom)/u.test(joined)) {
      tax = 'INCLUDED';
    }
  }
  if (hasSvc) {
    if (/(?:chua\s+(?:bao\s+)?gom|khong\s+(?:bao\s+)?gom|excluding|excl\.?)\s+[^.;]{0,40}(?:phi\s+phuc\s+vu|service\s*charge)/u.test(joined)) {
      service = 'EXCLUDED';
    } else if (/(?:da\s+(?:bao\s+)?gom|bao\s+gom|gom|inclusive|included|incl\.?)\s+[^.;]{0,50}(?:phi\s+phuc\s+vu|service\s*charge)/u.test(joined)) {
      service = 'INCLUDED';
    }
  }
  if (hasPlusPlus) {
    if (tax === 'NOT_STATED') tax = 'EXCLUDED';
    if (service === 'NOT_STATED') service = 'EXCLUDED';
  }
  if (hasNet) {
    if (tax === 'NOT_STATED') tax = 'NET_LABEL';
    if (service === 'NOT_STATED') service = 'NET_LABEL';
  }
  return { tax_status: tax, service_charge_status: service };
}

const EXCLUDED_SEGMENT_CLAUSE_RE = /(?:dat\s+doan|khach\s+doan|doan\s+tu|group|mice|booking\s*\/?\s*group)[^.;\n]{0,120}(?:bao\s+gia\s+rieng|lien\s+he|theo\s+yeu\s+cau|on\s+request|quoted\s+with\s+different|khong\s+ap\s+dung)/gu;

function detectBookingSegment(...texts) {
  const joined = fold(texts.filter(Boolean).join(' ; ')).replace(EXCLUDED_SEGMENT_CLAUSE_RE, ' ');
  if (fitLimit(joined) && !/\b(?:gia doan|git|group rate)\b/u.test(joined)) return 'FIT';
  const hasFit = /\b(?:fit|khach\s+le|dat\s+phong\s+le)\b/u.test(joined);
  const hasGit = /\b(?:git|roh|run\s+of\s+house|khach\s+doan|doan\s+khach|gia\s+doan|doan\s+tap\s+the|khu\s+tap\s+the|group\s+rate)\b/u.test(joined);
  if (hasFit && hasGit) return 'ALL';
  if (hasFit) return 'FIT';
  if (hasGit) return 'GIT';
  return 'UNSPECIFIED';
}

// Pricing thresholds must come from the room table, never cancellation deadlines.
export function groupQuoteMinimum(text) {
  const values = new Set();
  for (const m of fold(text ?? '').matchAll(/(?:^|[.;\n])\s*(?:khach )?doan\s*(?:>=|≥)\s*0*(\d{1,3})\s*phong\s*(?:lien he|bao gia rieng)/gu)) values.add(Number(m[1]));
  for (const m of fold(text ?? '').matchAll(/\b(?:gia doan|khach doan|doan|git)\b[^.;\n]{0,30}?\btu\s+0*(\d{1,3})\s*phong\b[^.;\n]{0,65}?(?:bao gia|phu luc)/gu)) {
    values.add(Number(m[1]));
  }
  return values.size === 1 ? [...values][0] : null;
}

// Only use an explicit sales threshold next to the daily meal requirement.
// Never treat "100% at booking" as a meal price or borrow the price of a gala.
export function groupMealTerms(text) {
  const normalized = fold(text ?? '').replace(/\s+/gu, ' ');
  const match = /\b(?:gia khach doan|doan) (?:duoc tinh )?(?:tu|toi thieu(?: la)?) 0*(\d{1,3}) phong\b.{0,40}?\bbat buoc dat (?:bua|an) toi (?:hang|moi) ngay\b/u.exec(normalized);
  if (!match || Number(match[1]) < 2) return null;
  const minimum = Number(match[1]);
  const context = normalized.slice(match.index, match.index + 200);
  const retail = normalized.slice(match.index, match.index + 750).match(/\bkhach le (?:it hon|duoi) 0*(\d{1,3}) phong\b/u);
  const prepaid = /thanh toan 100\s*% cung dat phong/u.test(context);
  const sameMenu = /(?:1|mot) set menu cho ca doan|1 menu\s*\/\s*doan/u.test(context);
  return { minimum, fitBelow: Number(retail?.[1]) === minimum,
    note: `Đoàn từ ${minimum} phòng phải đặt bữa tối mỗi ngày` +
      (sameMenu ? ', cùng thực đơn cho đoàn' : '') + (prepaid ? ', thanh toán 100% cùng đặt phòng' : '') + '.' };
}

// Only accept a complete, unqualified stay clause. A holiday, weekend, room
// or booking-specific requirement must never become the default for a sheet.
export function statedMinimumStay(note) {
  const text = fold(note ?? '');
  const rules = text.split(/[;\n]+/u).map(s=>s.trim()).filter(s=>/(?:toi thieu\s+\d+\s+dem|minimum (?:length of )?stay)/u.test(s));
  if (rules.length !== 1) return null;
  const match = /^(?:luu tru toi thieu|minimum (?:length of )?stay(?: from)?)\s+0*([1-9]\d?)\s+(?:dem|nights?(?: onwards)?)\.?$/u.exec(rules[0]);
  return match ? Number(match[1]) : null;
}

export function fitScope(text, minimum) {
  if (!minimum || !text) return text;
  return text.replace(/(\bFIT\b|khách lẻ)(\s*\(?\s*)(?:từ\s*)?0*1\s*(?:[-–—]|đến|to)\s*(\d+)\s*(phòng|rooms?)/giu,
    (original, prefix, sep, max, unit) => Number(max) === minimum ? `${prefix}${sep}dưới ${minimum} ${unit}` : original);
}

export function detectSegmentRule(segment, ...texts) {
  if (segment !== 'FIT' && segment !== 'GIT') return null;
  // Meal and cancellation clauses can have different thresholds in the same
  // contract. If the clause is mixed, leave the price boundary for review.
  const folded = fold(texts.filter(Boolean).join(' ; ')).replace(EXCLUDED_SEGMENT_CLAUSE_RE, ' ')
    .split(/[;\n]/u).filter(s => !mealRequired(s) && !/\b(?:huy phong|phat huy|cancellation|no[ -]show)\b/u.test(s)).join(' ; ');
  if (segment === 'GIT') {
    const isRoh = /\b(?:roh|run\s+of\s+house)\b/u.test(folded);
    const minRooms = /(?:tu\s+|>=\s*|≥\s*|from\s+)(\d+)\s*(?:phong|rn|rooms?)/u.exec(folded);
    if (minRooms) return (isRoh ? 'ROH đoàn từ ' : 'Khách đoàn (GIT) từ ') + Number(minRooms[1]) + ' phòng trở lên';
    const rangeRooms = /(\d+)\s*(?:[-–]|den|to)\s*(\d+)\s*(?:phong|rooms?)/u.exec(folded);
    if (rangeRooms) return (isRoh ? 'ROH đoàn ' : 'Khách đoàn (GIT) ') + Number(rangeRooms[1]) + '–' + Number(rangeRooms[2]) + ' phòng';
    const overRooms = /(?:(?:tren|over)\s+|>\s*)(\d+)\s*(?:phong|rooms?)/u.exec(folded);
    if (overRooms) return (isRoh ? 'ROH đoàn trên ' : 'Khách đoàn (GIT) trên ') + Number(overRooms[1]) + ' phòng';
    return isRoh ? 'ROH (đoàn tập thể)' : null;
  }
  const limit = fitLimit(folded);
  if (limit) return 'Khách lẻ (FIT) 1–' + limit + ' phòng';
  const rangeFit = /(?:fit|khach\s+le)[^.;\n]{0,40}?(?:tu\s+|from\s+)?(\d+)\s*(?:[-–]|den|to)\s*(\d+)\s*(?:phong|rooms?)/u.exec(folded);
  if (rangeFit) return 'Khách lẻ (FIT) ' + Number(rangeFit[1]) + '–' + Number(rangeFit[2]) + ' phòng';
  const underFit = /(?:fit|khach\s+le)[^.;\n]{0,40}?(?:<\s*|duoi\s+|under\s+)(\d+)\s*(?:phong|rooms?)/u.exec(folded);
  if (underFit) return 'Khách lẻ (FIT) dưới ' + Number(underFit[1]) + ' phòng';
  return null;
}

export function detectHolidayRule(dayType, ...texts) {
  if (dayType === 'holiday') return 'HOLIDAYS_ONLY';
  const joined = fold(texts.filter(Boolean).join(' '));
  if (/(?:khong\s+(?:ap\s+dung|bao\s+gom)\s+(?:(?:vao|cho|trong|cac|ngay|dip|giai\s+doan|mua|ky)\s+)*(?:le|tet)\b|(?:\bngoai\s+tru|(?<!\b(?:luu|cu|tam)\s+)\btru)\s+(?:(?:cac|ngay|dip|giai\s+doan|mua|ky|cao\s+diem|va)\s+)*(?:le|tet)\b|\bexcl(?:uding|udes?)?\b\.?\s*(?:all\s+|the\s+)?(?:public\s+|national\s+)?holidays?|\bexcept(?:\s+for)?\s+(?:all\s+|the\s+)?(?:public\s+|national\s+)?holidays?)/u.test(joined)) {
    return 'EXCLUDES_HOLIDAYS';
  }
  if (/(?:chi\s+ap\s+dung\s+(?:ngay\s+)?le|holidays?\s+only)/u.test(joined)) {
    return 'HOLIDAYS_ONLY';
  }
  return 'NOT_STATED';
}

const UNSPECIFIED_DAY_PLACEHOLDER_RE = /^\(?.*(?:khong\s+dinh\s+nghia|chua\s+dinh\s+nghia|khong\s+ro|chua\s+ro).*\)?$/u;
const SOURCE_DAY_PHRASE_RE = /(?:đầu\s+tuần(?:\s*\/\s*trong\s+tuần)?|trong\s+tuần(?:\s*\/\s*đầu\s+tuần)?|ngày\s+thường|cuối\s+tuần|weekdays?|weekends?)/iu;

// What a person settles by comparing a sheet with its source and confirming it. A missing price, currency, unit or
// period, two unlabeled prices and contradicting sources stay blocked: confirming the reading does not fill those in.
const settledByReview = new Set(['unit_not_stated', 'currency_not_stated', 'price_not_in_excerpt', 'date_not_in_source',
  'image_quote_not_in_ocr', 'image_text_not_confirmed', 'property_not_in_source', 'changed_after_verification']);
const isSettledByReview = issue => settledByReview.has(issue) || issue.startsWith('ai: ');

function unspecifiedDayConditionNote(rawDays, dayType, excerpt) {
  const cleanedRaw = cleanText(rawDays, 80);
  const usableRaw = cleanedRaw && !UNSPECIFIED_DAY_PLACEHOLDER_RE.test(fold(cleanedRaw)) ? cleanedRaw : null;
  const fromExcerpt = excerpt ? cleanText(SOURCE_DAY_PHRASE_RE.exec(String(excerpt))?.[0], 80) : null;
  const label = usableRaw || fromExcerpt || (dayType === 'weekday' ? 'Trong tuần/Đầu tuần' : 'Cuối tuần');
  return `Bảng giá ghi '${label}', không ghi rõ là những ngày nào.`;
}

function appendConditionNote(base, note) {
  if (!note) return base ?? null;
  const cleanBase = cleanText(base, 2000);
  if (!cleanBase) return note;
  const foldedBase = fold(cleanBase);
  // A source that already says the days are not named keeps its own wording instead of the day note.
  if (foldedBase.includes(fold(note)) || (foldedBase.includes('khong ghi ro la nhung ngay nao') && note !== DEFAULT_ROOM_NIGHT_NOTE && note !== DEFAULT_VND_NOTE)) return cleanBase;
  const sep = /[.!?…;]\s*$/u.test(cleanBase) ? ' ' : '. ';
  return `${cleanBase}${sep}${note}`;
}

// DIMO's rule (15/12/2026): a room rate whose source (contract, rate sheet file or price message) states no unit is per
// room per night, with this note kept in its conditions. A stated unit other than per room per night still blocks;
// surcharges keep their own rule; structured promotions are not covered.
const DEFAULT_ROOM_NIGHT_NOTE = 'Hợp đồng không ghi đơn vị, mặc định phòng/đêm.';
const UNIT_NOT_IN_CONTRACT = new Set(['unit_missing', 'unit_not_stated']);
// DIMO owner's rule (17/12/2026): a domestic hotel's room rate whose source states no currency is VND when the amount is
// 10.000 or more, kept as CANDIDATE with this note; a smaller amount may be USD and stays blocked. A stated currency
// other than VND is kept as written (and is not exported as a VND rate).
const DEFAULT_VND_NOTE = 'Hợp đồng không ghi đơn vị tiền; DIMO coi là VND.';
const CURRENCY_NOT_IN_CONTRACT = new Set(['currency_missing', 'currency_not_stated']);
const DEFAULT_VND_MIN_AMOUNT = 10000;
const CHARGE_NO_UNIT = 'Phụ thu không ghi đơn vị';

function classifyUnit(rawUnit) {
  if (!rawUnit) return { kind: 'missing', raw: null };
  const f = fold(String(rawUnit));
  if (/(?:khach|nguoi|pax|person|guest)\s*\/?\s*(?:dem|night)/u.test(f) && !/phong|room/u.test(f)) {
    return { kind: 'per_guest', raw: String(rawUnit) };
  }
  if (/(?:phong|room|villa|can|cabin|suite)[^a-z0-9]{0,5}(?:dem|night)/u.test(f) || f === 'room_night' || f === 'room/night') {
    return { kind: 'room_night', raw: String(rawUnit) };
  }
  return { kind: 'unknown', raw: String(rawUnit) };
}

function extractRawAmount(excerpt, numericAmount) {
  if (excerpt && Number.isFinite(numericAmount) && numericAmount > 0) {
    const matches = String(excerpt).match(/\d{1,3}(?:[.,]\d{3})+(?:\s*(?:vnd|vnđ|đ|d))?|\d+(?:[.,]\d+)?\s*(?:triệu|trieu|tr(?=\d|(?![a-zà-ỹ]))|k(?![a-zà-ỹ]))|\d{5,9}/giu) ?? [];
    for (const m of matches) {
      const parsed = parseVietnameseMoneyToken(m);
      if (parsed === numericAmount) return cleanText(m, 100);
    }
  }
  if (Number.isFinite(numericAmount) && numericAmount > 0) {
    return Number(numericAmount).toLocaleString('vi-VN');
  }
  if (excerpt) {
    const obscured = /(\d+(?:[.,][xX*]+)+(?:[.,]\d{3})*|\b(?:liên hệ|lien he|tba|n\/a)\b)/iu.exec(String(excerpt));
    if (obscured) return cleanText(obscured[1], 100);
  }
  return 'Chưa đọc được số tiền';
}

function parseVietnameseMoneyToken(token) {
  const s = fold(String(token ?? '')).trim();
  const full = /^(\d{1,3}(?:[.,]\d{3})+)/u.exec(s);
  if (full) return Number(full[1].replace(/[.,]/gu, ''));
  const trCompact = /^(\d+)tr(\d{1,2})(?![a-z0-9])/u.exec(s);
  if (trCompact) return Number(trCompact[1]) * 1_000_000 + Number(trCompact[2].padEnd(2, '0')) * 10_000;
  const tr = /^(\d+)(?:[.,](\d{1,2}))?\s*(?:trieu|tr)(?![a-z])/u.exec(s);
  if (tr) {
    const frac = (tr[2] ?? '').padEnd(2, '0');
    return Number(tr[1]) * 1_000_000 + Number(frac) * 10_000;
  }
  const k = /^(\d+(?:[.,]\d+)?)\s*k(?![a-z])/u.exec(s);
  if (k) return Math.round(Number(k[1].replace(',', '.')) * 1000);
  const plain = /^(\d{5,9})$/u.exec(s);
  if (plain) return Number(plain[1]);
  return null;
}

function chargeAmounts(text) {
  const pattern = /(?<!\d)(\d{1,3}(?:[.,]\d{3})+(?!\d)|\d+tr\d{1,2}(?![a-zà-ỹ0-9])|\d+(?:[.,]\d{1,2})?\s*(?:triệu|trieu|tr(?![a-zà-ỹ]))|\d+(?:[.,]\d+)?\s*k(?![a-zà-ỹ])|\d{5,9}(?=\s*(?:vnđ|vnd|đ|₫)))|(?<!\d)(\d{1,3}(?:[.,]\d{1,2})?)\s*%/giu;
  const values = [];
  for (const m of String(text ?? '').matchAll(pattern)) {
    const index = m.index;
    const raw = m[0];
    if (m[2]) values.push({ index, raw, percent: m[2].replace(',', '.') });
    else {
      const value = parseVietnameseMoneyToken(raw);
      if (Number.isInteger(value) && value > 0) values.push({ index, raw, amount: String(value) });
    }
  }
  return values;
}

function extractMoneyFromClause(text) {
  const values = chargeAmounts(text);
  return values.find(v => v.amount) ?? values[0] ?? null;
}

// A semicolon inside parentheses often separates dates or age bands of the same charge.
function chargeClauses(value) {
  const parts = [];
  let depth = 0, start = 0;
  const text = String(value);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    if (text[i] === ')') depth = Math.max(0, depth - 1);
    if ((text[i] === ';' && !depth) || text[i] === '\n') {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return [...parts, text.slice(start).trim()].filter(Boolean);
}

const mealWords = /\b(?:bua (?:an|chinh|toi|trua|bat buoc)|an (?:toi|trua)|tiec|gala|dinner|lunch|meals?|(?:half|full)[ -]?board|com doan)\b/u;
export function mealRequired(text) {
  const f = fold(text).replace(/\b(?:khong (?:bat buoc|yeu cau)|not (?:compulsory|mandatory|required)|non[- ]compulsory)\b/gu, '');
  if (/\b(?:cancellations?|phi huy|phat huy|huy (?:bua|tiec)|no[ -]show)\b/u.test(f)) return false;
  return (mealWords.test(f) || /\b(?:an\s+0*1\s+bua|0*1 bua an)\b/u.test(f))
    && /\b(?:bat buoc|compulsory|mandatory|required)\b/u.test(f);
}

// Identify contradictions for review only. Counts of guests, groups or
// cancellation tiers are not room-count thresholds for the room rate.
export function roomThresholdIssue(text) {
  const f = fold(text);
  const gap = /\bfit\s*\(?\s*<\s*0*(\d{1,3})\s*(?:phong|rooms?)\b.{0,50}?\bgit\s*\(?\s*>\s*0*(\d{1,3})\s*(?:phong|rooms?)\b/u.exec(f);
  if (gap && Number(gap[1]) === Number(gap[2])) {
    const penalty = /\b(?:phat|penalty|huy|cancellation|no[ -]show)\b/u.test(f);
    return { kind: penalty ? 'CANCEL_GAP' : 'ROOM_GAP', rooms: [Number(gap[1])] };
  }
  if (!mealRequired(text)) return null;
  const en = /\b(?:of\s+)?(\d{1,3})\s+rooms?\s+or\s+more\b/u.exec(f);
  const vi = /\btu\s+0*(\d{1,3})\s+phong\b/u.exec(f);
  if (!en || !vi || Number(en[1]) === Number(vi[1])) return null;
  return { kind: 'MEAL_THRESHOLD', rooms: [Number(vi[1]), Number(en[1])].sort((a, b) => a - b) };
}

// Resolve just this meal clause. Never reuse its room count as a room-rate
// segment, or infer the governing language from paragraph order.
export function mealThresholdDecision(clause, document) {
  if (roomThresholdIssue(clause)?.kind !== 'MEAL_THRESHOLD') return null;
  const text = fold(clause);
  const vi = [...text.matchAll(/\btu\s+0*(\d{1,3})\s+phong\b/gu)];
  const en = [...text.matchAll(/\b(\d{1,3})\s+rooms?\s+or\s+more\b/gu)];
  if (vi.length !== 1 || en.length !== 1) return null;
  const source = fold(document ?? '').replace(/\s+/gu, ' ');
  const languages = new Set();
  for (const m of source.matchAll(/\b(vietnamese|english)(?: version| text| language)? (?:shall|will) prevail\b/gu)) {
    languages.add(m[1] === 'vietnamese' ? 'vi' : 'en');
  }
  for (const m of source.matchAll(/\b(?:ban )?tieng (viet|anh) (?:se )?(?:co gia tri (?:cao )?hon|duoc uu tien(?: ap dung)?)\b/gu)) {
    languages.add(m[1] === 'viet' ? 'vi' : 'en');
  }
  if (languages.size !== 1 || /\b(?:shall not prevail|khong (?:duoc uu tien|co gia tri hon))\b/u.test(source)) return null;
  const [language] = languages;
  const minimum = Number((language === 'vi' ? vi : en)[0][1]);
  return minimum > 0 ? { language, minimum } : null;
}

// Localize each value without discarding the parent clause. A repeated amount can
// refer to different dates or guests, so the occurrence is part of its identity.
export function chargeParts(clause, fallback) {
  const values = chargeAmounts(clause);
  if (!values.length) return [{ type: mealRequired(clause) ? 'MEAL_SUPPLEMENT' : fallback, excerpt: clause, money: null }];
  const breaks = [0, ...Array.from(clause.matchAll(/\.\s+|,\s+(?=(?:tiệc\s+)?gala\b|(?:full|half)[ -]?board\b)/giu), m => m.index + m[0].length), clause.length];
  return values.map((money, i) => {
    const endIndex = breaks.findIndex(n => n > money.index);
    const start = breaks[endIndex - 1];
    const stop = breaks[endIndex];
    const excerpt = clause.slice(start, stop).trim().replace(/,$/u, '');
    const left = i ? values[i - 1].index + values[i - 1].raw.length : 0;
    const right = Math.min(stop, values[i + 1]?.index ?? stop);
    const after = clause.slice(money.index + money.raw.length, right);
    // A qualifier in parentheses immediately after a price belongs to that price.
    // Do not let it qualify the next alternative in the same sentence.
    const prefix = clause.slice(Math.max(start, left), money.index);
    const local = i && left >= start ? prefix.replace(/^[^()]*\([^()]*\)\s*(?=hoặc|hay|,|\/)/iu, '') : prefix;
    const bed = fold(after).match(/^[^(),;]{0,40}\(\s*((?:khong|co) (?:ke )?giuong phu)/u)?.[1];
    const withoutPlan = text => fold(text).replace(/\bgoi (?:half|full)[ -]?board\b/gu, '');
    const before = withoutPlan(local);
    const scope = withoutPlan(clause.slice(start, money.index));
    let type = fallback;
    if (/\bthem gio\b/u.test(before)) type = 'OTHER_SERVICE';
    else if (/\b(?:tra (?:phong )?(?:tre|muon)|late check)/u.test(scope)) type = 'LATE_CHECKOUT';
    else if (/\b(?:nhan (?:phong )?som|early check)/u.test(scope)) type = 'EARLY_CHECKIN';
    else if (mealWords.test(before) || (mealWords.test(scope) && fallback !== 'CHILD_CHARGE')) type = 'MEAL_SUPPLEMENT';
    else if (bed && fallback === 'EXTRA_BED') type = bed.startsWith('khong') ? 'EXTRA_PERSON' : 'EXTRA_BED';
    else if (fallback === 'EXTRA_BED' && /khong (?:ke )?giuong phu/u.test(before)) type = 'EXTRA_PERSON';
    else if (fallback === 'EXTRA_BED' && /\btre(?: em)?\s+\d{1,2}\s*[-–]/u.test(before)) type = 'CHILD_CHARGE';
    else if (/\b(?:bat buoc|co|them) (?:ke )?giuong phu/u.test(before)) type = 'EXTRA_BED';
    const trailingAge = right === stop ? after.match(/^\s*(?:vnd|vnđ|đ)?\s*\/\s*(?:trẻ|bé|child)\s+[^/,;]{1,24}/iu)?.[0] : null;
    const ageText = local + (trailingAge ?? '');
    return { type, excerpt, money, ageText: values.length === 1 ? excerpt : ageText,
      amountContext: money.raw + after, multiple: values.length > 1 };
  });
}

function chargePlanHint(text) {
  const f = fold(text);
  if (/\bbuffet (?:le|tet)\b/u.test(f)) return 'HOLIDAY_BUFFET';
  const match = /\bgoi\s+(bb|hb|fb|half[ -]?board|full[ -]?board)\b/u.exec(f);
  return match ? match[1].replace(/^half.+/u, 'hb').replace(/^full.+/u, 'fb').toUpperCase() : null;
}

function extractAgeRange(clause) {
  const f = fold(String(clause ?? ''));
  let m = /(\d{1,2})\s*(?:[-–—]|den|toi|to)\s*(?:duoi|under|<)\s*(\d{1,2})\s*(?:tuoi|years?|yrs?|t\b)/u.exec(f);
  if (m && Number(m[1]) < Number(m[2]) && Number(m[2]) <= 25) return { age_min: Number(m[1]), age_max: Number(m[2]), age_max_inclusive: false };
  m = /(?:tu\s*)?(\d{1,2})\s*(?:[-–—]|den|toi|to)\s*(\d{1,2})\s*(?:tuoi|years?|yrs?|t\b)/u.exec(f);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a <= b && b <= 25) return { age_min: a, age_max: b, age_max_inclusive: true };
  }
  m = /(?:duoi|under|<)\s*(\d{1,2})\s*(?:tuoi|years?|yrs?)/u.exec(f);
  if (m) {
    const b = Number(m[1]);
    if (b >= 1 && b <= 25) return { age_min: 0, age_max: b, age_max_inclusive: false };
  }
  m = /(?:tu\s*)?(\d{1,2})\s*(?:tuoi|years?)\s*(?:tro\s+len|\+|up)|(?:>=|≥|\btu\s+)(\s*\d{1,2})\s*(?:tuoi|years?|t\b)/u.exec(f);
  if (m) {
    const a = Number(m[1] ?? m[2]);
    if (a <= 25) return { age_min: a, age_max: null, age_max_inclusive: null };
  }
  return { age_min: null, age_max: null, age_max_inclusive: null };
}

function detectChargeUnit(clause, chargeType, hasPercent) {
  const f = fold(String(clause ?? ''));
  if (hasPercent) {
    if (/(?:1|mot|one)\s*(?:dem|night)/u.test(f)) return 'PERCENT_OF_ONE_NIGHT';
    if (/(?:tong|total|gia\s+phong)/u.test(f)) return 'PERCENT_OF_ROOM_TOTAL';
    return 'UNSPECIFIED';
  }
  if (/(?:giuong|bed)\s*\/\s*(?:dem|night)/u.test(f)) return 'PER_BED_PER_NIGHT';
  if (/(?:phong|room)\s*\/\s*(?:dem|night)/u.test(f)) return 'PER_ROOM_PER_NIGHT';
  if (/(?:nguoi|khach|tre|be|person|pax|child|adult)\s*\/\s*(?:dem|night)/u.test(f)) return 'PER_PERSON_PER_NIGHT';
  if (/(?:\/\s*dem|\/\s*night|moi\s+dem|per\s+night)/u.test(f)) {
    if (chargeType === 'EXTRA_BED') return 'PER_BED_PER_NIGHT';
    if (chargeType === 'CHILD_CHARGE' || chargeType === 'EXTRA_ADULT' || chargeType === 'EXTRA_PERSON') return 'PER_PERSON_PER_NIGHT';
    return 'PER_NIGHT_UNSPECIFIED_BASIS';
  }
  if (/(?:\/\s*chuyen|\/\s*luot|per\s+trip)/u.test(f)) return 'PER_TRIP';
  if (/(?:\/\s*booking|per\s+booking|moi\s+booking)/u.test(f)) return 'PER_BOOKING';
  return 'UNSPECIFIED';
}

// The CHARGE type of a surcharge row, from its name first, then from its source text.
function chargeTypeForLine(line, lineKind) {
  const byName = detectSurchargeType(line.room);
  if (byName !== 'OTHER_SERVICE') return byName;
  if (lineKind.field === 'extra_bed') return 'EXTRA_PERSON';
  if (lineKind.field === 'children') return 'CHILD_CHARGE';
  return detectSurchargeType(line.excerpt);
}

// The source row as written when it carries the price; otherwise "name: price đ/unit" built from the row.
function chargeClauseForLine(line) {
  const excerpt = cleanText(line.excerpt, 2000);
  const money = excerpt ? extractMoneyFromClause(excerpt) : null;
  const named = excerpt && fold(excerpt).includes(fold(line.room).slice(0, 12));
  if (money?.amount && Number(money.amount) === Number(line.price) && named && chargeAmounts(excerpt).length === 1) return excerpt;
  if (!Number.isInteger(line.price) || line.price <= 0) return line.room;
  const price = Number(line.price).toLocaleString('vi-VN').replace(/,/gu, '.');
  const unit = String(line.unit ?? '').replace(/^\s*(?:vn[dđ]|đ|₫)\s*\/\s*/iu, '').trim();
  return cleanText(`${line.room}: ${price} đ${unit ? '/' + unit : ''}`, 2000);
}

// Multi-price clauses stay blocked. A sentence with a single value can stand
// alone. Otherwise leave the complete clause in evidence once per record, and
// never present every alternative as the conditions of each amount.
function chargeDisplay(part, text) {
  if (!part.multiple) return text;
  if (chargeAmounts(part.excerpt).length === 1) return part.excerpt;
  // One date + one parenthesized amount per item. Select by occurrence, not
  // the first matching value (several holiday dinners may cost the same).
  const dated = /^([^:()]{2,60}):\s*(.+)$/u.exec(text);
  if (dated && !chargeAmounts(dated[1]).length) {
    const items = dated[2].split(/,\s+(?=[^(),]*\()/u);
    if (items.length === chargeAmounts(text).length && items.every(item =>
      /\d{1,2}\/\d{1,2}[^()]*\([^()]+\)\.?$/u.test(item) && chargeAmounts(item).length === 1)) {
      const index = chargeAmounts(text).findIndex(value => value.index === part.money.index);
      if (index >= 0) return dated[1] + ': ' + items[index];
    }
  }
  return part.type === 'MEAL_SUPPLEMENT' && mealRequired(part.excerpt)
    ? 'Bữa ăn bắt buộc. Cần xác nhận đối tượng và ngày áp dụng.'
    : 'Cần xác nhận đối tượng và phạm vi áp dụng của mức này.';
}

function detectSurchargeType(clause) {
  const f = fold(String(clause ?? ''));
  if (/(?:giuong\s+phu|extra\s*bed)/u.test(f)) return 'EXTRA_BED';
  if (/(?:nguoi\s+lon\s+(?:thu\s+3|them)|extra\s*adult)/u.test(f)) return 'EXTRA_ADULT';
  if (/(?:khach\s+them|nguoi\s+them|extra\s*person)/u.test(f)) return 'EXTRA_PERSON';
  if (/(?:tre\s+em|em\s+be|child)/u.test(f)) return 'CHILD_CHARGE';
  if (/(?:le\s+hoi|phao\s+hoa|festival)/u.test(f)) return 'FESTIVAL_ADDITIVE';
  if (/(?:ngay\s+le|le\s+tet|tet|holiday|cao\s+diem\s+le)/u.test(f)) return 'HOLIDAY_ADDITIVE';
  if (/(?:nang\s+hang|upgrade)/u.test(f)) return 'ROOM_UPGRADE';
  if (/(?:nhan\s+phong\s+som|early\s*check)/u.test(f)) return 'EARLY_CHECKIN';
  if (/(?:tra\s+phong\s+muon|late\s*check)/u.test(f)) return 'LATE_CHECKOUT';
  if (/(?:an\s+sang|bua\s+an|gala\s+dinner|meal|dinner|lunch)/u.test(f)) return 'MEAL_SUPPLEMENT';
  if (/(?:dua\s+don|xe\s+don|transfer|shuttle)/u.test(f)) return 'TRANSFER';
  if (/(?:gui\s+xe|bai\s+do|parking)/u.test(f)) return 'PARKING';
  return 'OTHER_SERVICE';
}

const POLICY_CONTEXT_LABEL_RE = /(?:mua|cao\s*diem|thap\s*diem|dinh\s*diem|binh\s*thuong|le|tet|peak|high|low|normal|shoulder|fit|git|khach\s*le|khach\s*doan|\bphong\b|chuong\s*trinh|goi)/u;
const POLICY_RULE_TOKEN_RE = /(?:\d+\s*(?:ngay|days?)|%|phat|mien\s*phi|\bno[\s-]*show\b)/u;
const POLICY_SELF_SCOPED_START_RE = /^(?:no[\s-]*show|khong\s+den|mua\s+|cao\s+diem|thap\s+diem|dinh\s+diem|ngay\s+le|le\s*[,/&]?\s*tet|holiday|fit\b|git\b|khach\s+(?:le|doan))/u;

export function parseCancellationClauses(text) {
  const clauses = String(text ?? '').split(/[;\n]+/u).map(s => s.trim()).filter(Boolean);
  const out = [];
  let activePrefix = null;
  for (const rawClause of clauses) {
    let clause = rawClause;
    const colonMatch = /^([^:]{2,80}?):\s*(.+)$/u.exec(clause);
    if (colonMatch) {
      const labelFold = fold(colonMatch[1]);
      if (POLICY_CONTEXT_LABEL_RE.test(labelFold) && !POLICY_RULE_TOKEN_RE.test(labelFold)) {
        activePrefix = cleanText(colonMatch[1], 120);
      } else if (POLICY_SELF_SCOPED_START_RE.test(fold(clause))) {
        activePrefix = null;
      }
    } else if (POLICY_SELF_SCOPED_START_RE.test(fold(clause))) {
      activePrefix = null;
    } else if (activePrefix) {
      clause = `${activePrefix}: ${clause}`;
    }

    const f = fold(clause);
    // Extract days before arrival (only when explicitly stated; reversed ranges like "13-07 ngày" normalize to 7..13)
    let daysMin = null;
    let daysMax = null;
    let m = /(?:trong\s+vong|duoi|it\s+hon|within|<)\s*(\d{1,3})\s*(?:ngay|days?)/u.exec(f);
    if (m) {
      const n = Number(m[1]);
      daysMin = 0;
      daysMax = Math.max(0, n - 1);
    } else if ((m = /(?:tu\s*)?(\d{1,3})\s*(?:[-–—]|den|toi|to)\s*(\d{1,3})\s*(?:ngay|days?)/u.exec(f))) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      daysMin = Math.min(a, b);
      daysMax = Math.max(a, b);
    } else if ((m = /(?:truoc\s+tren|tren|>)\s*(\d{1,3})\s*(?:ngay|days?)/u.exec(f))) {
      daysMin = Number(m[1]) + 1;
      daysMax = null;
    } else if ((m = /(?:truoc(?:\s+it\s+nhat)?|>=|it\s+nhat)\s*(\d{1,3})\s*(?:ngay|days?)/u.exec(f))) {
      daysMin = Number(m[1]);
      daysMax = null;
    }

    let penaltyPercent = null;
    let penaltyBasis = 'NOT_STATED';
    let flatFee = null;
    if (/(?:mien\s+phi|khong\s+(?:mat|tinh)\s+phi|free\s+cancel)/u.test(f)) {
      penaltyPercent = '0';
      penaltyBasis = 'TOTAL_BOOKING';
    } else {
      const pct = /(\d{1,3}(?:[.,]\d{1,2})?)\s*%/u.exec(f);
      if (pct) {
        const val = Number(pct[1].replace(',', '.'));
        if (val >= 0 && val <= 100) penaltyPercent = pct[1].replace(',', '.');
      }
      if (/(?:1\s*dem|mot\s+dem|dem\s+dau|one\s+night|first\s+night)/u.test(f)) {
        penaltyBasis = 'ONE_NIGHT';
        if (penaltyPercent === null) penaltyPercent = '100';
      } else if (/(?:toan\s+bo\s+(?:ky\s+o|thoi\s+gian\s+o|gia\s+tri)|full\s+stay|100%\s+tien\s+phong)/u.test(f)) {
        penaltyBasis = 'FULL_STAY';
        if (penaltyPercent === null) penaltyPercent = '100';
      } else if (/(?:tong\s+(?:gia\s+tri\s+)?booking|total\s+booking|tong\s+don)/u.test(f)) {
        penaltyBasis = 'TOTAL_BOOKING';
      } else if (/(?:tien\s+coc|dat\s+coc|deposit)/u.test(f)) {
        penaltyBasis = 'DEPOSIT';
        if (penaltyPercent === null) penaltyPercent = '100';
      } else if (/(?:tien\s+phong|room\s+total)/u.test(f)) {
        penaltyBasis = 'ROOM_TOTAL';
      }
      if (penaltyPercent === null) {
        const money = extractMoneyFromClause(clause);
        if (money?.amount) flatFee = money.amount;
      }
    }
    const policyType = /\bno[\s-]*show\b|khong\s+den\s+nhan\s+phong/u.test(f) ? 'NO_SHOW'
      : /\b(?:tra (?:phong )?som|rut ngan (?:ky o|thoi gian luu tru)|early departure)\b/u.test(f)
        ? 'SHORTENED_STAY' : 'CANCELLATION';
    out.push({
      policy_type: policyType,
      days_before_min: daysMin,
      days_before_max: daysMax,
      penalty_percent: penaltyPercent,
      penalty_basis: penaltyBasis,
      flat_fee: flatFee,
      normalized_rule_vi: cleanText(clause, 2000),
    });
  }
  return out;
}

export function assignPolicyGroupCodes(policies, periodEntries = null) {
  if (!Array.isArray(policies) || !policies.length) return policies;
  const yearCounts = new Map();
  if (periodEntries?.values) {
    for (const entry of periodEntries.values()) {
      const sample = entry?.segments?.[0] ?? entry;
      const dt = sample?.payload?.start_date || sample?.payload?.end_date || '';
      const ym = /^(\d{4})-/u.exec(dt);
      if (ym) yearCounts.set(ym[1], (yearCounts.get(ym[1]) ?? 0) + 1);
    }
  }
  let defaultHotelYear = null;
  let bestCount = 0;
  for (const [yr, count] of yearCounts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      defaultHotelYear = yr;
    }
  }
  const periodYear = periodGroup => {
    if (periodGroup && periodEntries?.has?.(periodGroup)) {
      const entry = periodEntries.get(periodGroup);
      const sample = entry?.segments?.[0] ?? entry;
      const dt = sample?.payload?.start_date || sample?.payload?.end_date || '';
      const ym = /^(\d{4})-/u.exec(dt);
      if (ym) return ym[1];
    }
    const gm = /\b(20\d{2})\b/u.exec(String(periodGroup ?? ''));
    return gm ? gm[1] : defaultHotelYear;
  };
  const singleGroupSet = new Set(SINGLE_GROUP_POLICY_TYPES);
  const buckets = new Map();
  for (const item of policies) {
    const p = item?.payload ?? {};
    const pType = p.policy_type ?? null;
    // For the 4 singleton-group policy types, DIMO enforces one group per hotel regardless of segment/period.
    const scopeKey = singleGroupSet.has(pType)
      ? JSON.stringify([pType])
      : JSON.stringify([
        pType,
        p.period_group ?? null,
        p.rate_plan_ref ?? null,
        p.booking_segment ?? 'UNSPECIFIED',
        p.day_applicability ?? 'ALL_DAYS',
      ]);
    let list = buckets.get(scopeKey);
    if (!list) {
      list = [];
      buckets.set(scopeKey, list);
    }
    list.push(item);
  }
  const usedByType = new Map();
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const sample = list[0].payload;
    const isSingleGroupType = singleGroupSet.has(sample.policy_type ?? null);
    const pType = String(sample.policy_type || 'policy').toLowerCase();
    let seenTypes = usedByType.get(pType);
    if (!seenTypes) {
      seenTypes = new Set();
      usedByType.set(pType, seenTypes);
    }
    const existingCodes = [...new Set(list.map(it => cleanText(it.payload?.group_code, 80)).filter(Boolean))];
    let code = existingCodes.length === 1 && !seenTypes.has(existingCodes[0]) ? existingCodes[0] : null;
    if (!code) {
      const yr = periodYear(isSingleGroupType ? null : sample.period_group) ?? 'group';
      const segTag = !isSingleGroupType && (sample.booking_segment === 'FIT' || sample.booking_segment === 'GIT')
        ? `_${sample.booking_segment.toLowerCase()}`
        : '';
      const base = `${pType}${segTag}_${yr}`;
      if (!seenTypes.has(base)) {
        code = base;
      } else {
        const perPart = sample.period_group ? slug(sample.period_group, 14) : null;
        code = perPart ? `${pType}${segTag}_${perPart}_${yr}` : `${base}_${seenTypes.size + 1}`;
        if (seenTypes.has(code)) code = `${base}_${seenTypes.size + 1}`;
      }
    }
    seenTypes.add(code);
    for (const item of list) {
      item.payload.group_code = code;
    }
  }
  return policies;
}

function pageCountFromText(text, fallbackMaxPage = 1) {
  let maxPage = Number.isInteger(fallbackMaxPage) && fallbackMaxPage > 0 ? fallbackMaxPage : 1;
  if (text) {
    const matches = String(text).matchAll(/===\s*Trang\s+(\d+)\s*===/giu);
    for (const m of matches) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > maxPage) maxPage = n;
    }
  }
  return maxPage;
}

// The saved sheet may have omitted a whole clause. Only report the gap and
// location. Do not guess amounts, associate a raw page with all plans, or
// copy arbitrary lines from a potentially shared document into the export.
export function missingSourceTerms(docText, saved) {
  const source = fold(docText ?? '');
  const terms = fold(saved ?? '');
  const found = [];
  let pageRef = null;
  for (const line of source.split(/\r?\n/u)) {
    const page = /===\s*trang\s+(\d+)\s*===/u.exec(line);
    if (page) pageRef = 'p' + page[1];
    const issue = roomThresholdIssue(line);
    if (!issue) continue;
    const decided = issue.kind === 'MEAL_THRESHOLD' && mealThresholdDecision(line, source);
    const name = issue.kind === 'ROOM_GAP' ? `Kiểm tra mốc ${issue.rooms[0]} phòng giữa FIT và GIT`
      : issue.kind === 'CANCEL_GAP' ? `Kiểm tra mốc hủy ${issue.rooms[0]} phòng giữa FIT và GIT`
      : decided ? `Bữa bắt buộc từ ${decided.minimum} phòng theo bản tiếng ${decided.language === 'vi' ? 'Việt' : 'Anh'} được ưu tiên. Phạm vi ngày và mức thu`
      : `Ngưỡng bữa bắt buộc khác nhau giữa hai ngôn ngữ (${issue.rooms.join(' và ')} phòng)`;
    if (!found.some(item => item.name === name && item.pageRef === pageRef)) found.push({ name, pageRef });
  }
  // A child fee is easy to lose beside "miễn phí 01 trẻ" or in a table next to the holiday list. Its amount must be
  // somewhere in the saved terms. Meals ordered from a menu, public prices and mandatory dinners are other fees.
  const saidAmounts = new Set(chargeAmounts(saved ?? '').map(m => m.amount));
  for (const page of sourcePages(docText)) for (const line of page.text.split(/\r?\n/u)) {
    const f = fold(line);
    const second = /\btre(?: em)?\b[^.;:]{0,40}\bthu\s*(?:0?2|hai)\b|\bsecond child\b/u.test(f);
    if (!second && !/\b(?:tre(?: em)?|child(?:ren)?)\b[^.;:|]{0,30}\b\d{1,2}\s*(?:[-–]|den|to|duoi|<)+\s*(?:duoi |under |<)?\s*\d{1,2}\b|\bphu thu tre(?: em)?\b/u.test(f)) continue;
    if (/\b(?:set menu|buffet|gala|bua (?:trua|toi)|an (?:trua|toi)|lunch|dinner|ve |ticket|xe |bus|tour|cong bo|public|rack|thue)\b/u.test(f)) continue;
    const child = line.search(/trẻ|tre em|child/iu);
    for (const { amount, raw, index } of chargeAmounts(line)) {
      if (index < child) continue; // printed before the child is named: somebody else's fee
      const name = `Phụ thu ${second ? 'trẻ thứ hai' : 'trẻ em'} ${raw}`;
      if (amount && !saidAmounts.has(amount) && !found.some(item => item.amount === amount)) found.push({ name, amount, pageRef: page.page ? 'p' + page.page : null });
    }
  }
  for (const [name, pattern] of [
    ['Nhận phòng sớm', /\b(?:nhan (?:phong )?som|early check[ -]?in)\b/u],
    ['Trả phòng muộn', /\b(?:tra (?:phong )?(?:tre|muon)|late check[ -]?out)\b/u],
    ['Số đêm tối thiểu', /\b(?:toi thieu (?:la )?\d+ dem|minimum (?:length of )?stay|min\.? stay)\b/u],
    ['Bữa bắt buộc', /\b(?:bat buoc.{0,36}(?:bua|an toi|gala)|(?:bua an|bua toi|tiec|gala).{0,28}bat buoc|(?:compulsory|mandatory) (?:gala|meal|dinner))\b/u],
    ['Phụ thu ăn sáng', /\b(?:phu thu (?:bua )?an sang|breakfast (?:surcharge|supplement))\b/u],
    ['Ngày không nhận hoặc trả phòng', /\b(?:no check[ -]?(?:out|in) on|khong (?:nhan|tra) phong (?:vao )?ngay)\b/u],
    ['Lịch đóng phòng cập nhật riêng', /\b(?:dong phong (?:tai day|theo lich cap nhat)|stop[ -]?sale (?:calendar|link))\b/u],
  ]) {
    if (pattern.test(terms)) continue;
    const match = pattern.exec(source.replace(/\b(?:khong bat buoc|non[- ]compulsory|not mandatory)\b/gu, s=>' '.repeat(s.length)));
    if (!match) continue;
    const marker = [...source.slice(0,match.index).matchAll(/===\s*trang\s+(\d+)\s*===/gu)].at(-1);
    found.push({ name, pageRef: marker ? 'p'+marker[1] : null });
  }
  return found;
}

// Half board or full board prices printed under their own heading while the saved sheet has no row of that plan:
// rows below the heading that start with a saved room name and print other amounts than the ones saved for it.
export function unsavedMealTables(docText, lines) {
  const squash = text => fold(String(text ?? '')).replace(/\s+/gu, ' ').trim();
  const rooms = new Map();
  for (const line of lines ?? []) {
    const name = squash(line.room);
    if (name) rooms.set(name, (rooms.get(name) ?? new Set()).add(Number(line.price)));
  }
  const names = [...rooms.keys()].sort((a, b) => b.length - a.length);
  const found = [];
  for (const [basis, words] of [['HB', 'half'], ['FB', 'full']]) {
    if ((lines ?? []).some(line => normalizeMealBasis(line.meal_plan) === basis)) continue;
    const heading = new RegExp(`\\b(?:gia|goi|package|price|rates?)\\b.*\\b${words}[ -]?board\\b|\\b${words}[ -]?board\\b.*\\b(?:package|price|rates?)\\b`, 'u');
    for (const { page, text } of sourcePages(docText)) {
      const rows = text.split(/\r?\n/u).map(squash);
      const at = rows.findIndex(row => heading.test(row) && !chargeAmounts(row).length);
      if (at < 0) continue;
      const priced = rows.slice(at + 1).filter(row => {
        const name = names.find(n => row.startsWith(n));
        const amounts = name ? chargeAmounts(row.slice(name.length)).map(m => Number(m.amount)).filter(n => n >= 100000) : [];
        return amounts.length > 0 && amounts.every(n => !rooms.get(name).has(n));
      });
      if (priced.length >= 2) found.push({ basis, pageRef: page ? 'p' + page : null, rows: priced.length });
    }
  }
  return found;
}

// A rate's source_excerpt with the notes moved out of its conditions after it, marked as notes on reading the file.
function excerptWithNotes(excerpt, notes) {
  if (!notes?.length) return cleanText(excerpt, 2000);
  return cleanText(`${excerpt ?? ''} — Ghi chú khi đọc tệp, không phải điều kiện đặt phòng: ${notes.join('; ')}`, 2000);
}

// Collects, per source, the offers of the file that were not entered and the questions left for a person in the
// conditions of its rates, then turns them into one review item each.
function conditionNotesCollector() {
  const notEntered = new Map();
  const toCheck = new Map();
  return {
    add(split, recordId) {
      for (const name of split.notEntered) {
        const entry = notEntered.get(name) ?? { ids: new Set(), notes: new Set() };
        entry.ids.add(recordId);
        for (const note of split.notes) if (/nh[aậ]p|entered|imported/iu.test(note)) entry.notes.add(note);
        notEntered.set(name, entry);
      }
      for (const clause of split.toCheck) {
        const ids = toCheck.get(clause) ?? new Set();
        ids.add(recordId);
        toCheck.set(clause, ids);
      }
    },
    reviews(sourceRef) {
      const out = [];
      if (notEntered.size) {
        const names = [...notEntered.keys()];
        const ids = [...new Set([...notEntered.values()].flatMap(e => [...e.ids]))];
        const notes = [...new Set([...notEntered.values()].flatMap(e => [...e.notes]))];
        out.push({
          kind: 'MISSING',
          severity: 'WARNING',
          related_records: [...new Set([sourceRef, ...ids])],
          subject: `Tệp có giá hoặc ưu đãi chưa nhập: ${names.join(', ')}`,
          description_vi: `Tệp gốc có ${names.join(', ')} nhưng zl-dimo chưa nhập thành dòng giá. Các dòng giá đã xuất chỉ là giá thường của tệp. Người duyệt cần xem tệp gốc nếu muốn đưa phần này lên DIMO.`,
          source_values: notes.join('; '),
          source_ref: sourceRef,
          page_ref: 'p1',
        });
      }
      for (const [clause, ids] of toCheck) {
        out.push({
          kind: 'AMBIGUITY',
          severity: 'WARNING',
          related_records: [...new Set([sourceRef, ...ids])],
          subject: `Cần xác nhận với khách sạn: ${clause}`,
          description_vi: `Khi đọc tệp, zl-dimo ghi chú "${clause}". Câu này không phải điều kiện đặt phòng nên không đưa vào điều kiện cho sale. Người duyệt cần xác nhận với khách sạn.`,
          source_values: clause,
          source_ref: sourceRef,
          page_ref: 'p1',
        });
      }
      return out;
    },
  };
}

function formatDateVi(iso) {
  if (!iso || !DATE_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// The source's own wording of an open-ended start ("Từ 01/01/2027", "Áp dụng từ ngày 1/1/2027 trở đi"), copied verbatim.
// Only a phrase whose date is the same day as start is taken; otherwise the plain "Từ dd/mm/yyyy" form is written.
const OPEN_START_RE = /(?:(?:áp dụng|ap dung|applicable|valid)\s+)?(?:kể từ|ke tu|từ|tu|from|since)\s+(?:ngày\s+|ngay\s+)?(\d{1,2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{4})(?:\s+(?:trở đi|tro di|onwards?))?/giu;
export function openStartRawText(start, ...texts) {
  if (typeof start !== 'string' || !DATE_RE.test(start)) return null;
  for (const value of texts) {
    if (!value) continue;
    for (const match of String(value).matchAll(OPEN_START_RE)) {
      const iso = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
      if (iso === start) return match[0].trim().replace(/\s+/gu, ' ').slice(0, 200);
    }
  }
  return null;
}

function yearOnlyPeriodDecisionNote(year) {
  return `Hợp đồng chỉ ghi năm ${year}, không ghi thời hạn; DIMO tạm áp dụng 01/01/${year}–31/12/${year} theo quyết định ngày 10/12/2026.`;
}

function extractSingleYearPeriod(texts = []) {
  for (const raw of texts) {
    if (!raw) continue;
    const text = cleanText(raw, 2000);
    if (!text) continue;
    const years = new Set();
    for (const m of text.matchAll(/\b(20[2-9]\d)\b/gu)) years.add(m[1]);
    if (years.size === 1) {
      const [year] = years;
      return { year, rawText: text };
    }
    if (years.size > 1) return null;
  }
  return null;
}

// Never invents a date the source does not give: an open-ended period keeps end_date null (DIMO reads it as
// "from start_date onwards"), and a period without a start stays START_UNSPECIFIED.
// Exception (owner decision 10/12/2026, Bước 12f): a CONTRACT_VALIDITY or SEASON period stating only a single
// year N with no dates applies 01/01/N–31/12/N temporarily instead of blocking as TBA.
function periodDates(start, end, sourceTexts = [], { kind = null } = {}) {
  const sOk = typeof start === 'string' && DATE_RE.test(start);
  const eOk = typeof end === 'string' && DATE_RE.test(end);
  if (sOk && eOk) {
    if (start > end) {
      return {
        start_date: null,
        end_date: null,
        date_status: 'CONFLICT',
        raw_text: `${formatDateVi(start)} – ${formatDateVi(end)}`,
        note: `Ngày bắt đầu (${start}) lớn hơn ngày kết thúc (${end}) trong nguồn.`,
        conflict: true,
      };
    }
    return {
      start_date: start,
      end_date: end,
      date_status: 'EXACT',
      raw_text: `${formatDateVi(start)} – ${formatDateVi(end)}`,
      note: null,
      conflict: false,
    };
  }
  if (sOk) {
    return {
      start_date: start,
      end_date: null,
      date_status: 'END_UNSPECIFIED',
      raw_text: openStartRawText(start, ...sourceTexts) ?? `Từ ${formatDateVi(start)}`,
      note: 'Nguồn chỉ ghi ngày bắt đầu; giá áp dụng từ ngày này trở đi.',
      conflict: false,
    };
  }
  if (eOk) {
    return { start_date: null, end_date: end, date_status: 'START_UNSPECIFIED', raw_text: `Đến ${formatDateVi(end)}`, note: 'Nguồn chưa ghi ngày bắt đầu.', conflict: false };
  }
  if (kind === 'CONTRACT_VALIDITY' || kind === 'SEASON') {
    const yr = extractSingleYearPeriod(sourceTexts);
    if (yr) {
      const decisionNote = yearOnlyPeriodDecisionNote(yr.year);
      return {
        start_date: `${yr.year}-01-01`,
        end_date: `${yr.year}-12-31`,
        date_status: 'EXACT',
        raw_text: yr.rawText,
        note: decisionNote,
        conflict: false,
        yearOnlyNote: decisionNote,
      };
    }
  }
  return { start_date: null, end_date: null, date_status: 'TBA', raw_text: 'Chưa ghi rõ ngày áp dụng', note: 'Nguồn chưa ghi rõ khoảng ngày áp dụng.', conflict: false };
}

export function lookupDimoHotelLink(db, property) {
  const ref = propertyRef(property.property_key);
  const chosen = chosenDimoHotel(db, ref);
  if (chosen) return { target_hotel_id: chosen, result: 'CHOSEN', message: null };
  if (!hasTable(db, 'dimo_item_results')) return null;
  const row = db.prepare("SELECT dimo_id, result, message FROM dimo_item_results WHERE ref=? AND kind='hotel'").get(ref);
  if (!row?.dimo_id) return null;
  return { target_hotel_id: String(row.dimo_id), result: row.result, message: row.message ?? null };
}

export function listV3ExportCandidates(db) {
  const properties = listProperties(db, { limit: 1000 }).rows;
  return properties.map(prop => {
    const link = lookupDimoHotelLink(db, prop);
    const sheets = hasTable(db, 'rate_sheets') ? listRateSheets(db, { propertyId: prop.id, limit: 100 }) : [];
    const rateLineCount = sheets.reduce((sum, s) => sum + (s.lines?.length ?? 0), 0);
    return {
      id: prop.id,
      property_key: prop.property_key,
      hotel_ref: makeHotelRef(prop.property_key),
      name: prop.name,
      province_city: prop.province_city ?? null,
      dimo_hotel_id: link?.target_hotel_id ?? null,
      linked: Boolean(link?.target_hotel_id),
      rate_sheet_count: sheets.length,
      rate_line_count: rateLineCount,
      promotion_count: prop.promotion_count ?? 0,
    };
  });
}

// Zalo attachments keep their text in ocr_text; a doc_text column exists only in stores that added one.
const attachmentDocText = db => (hasColumn(db, 'attachments', 'doc_text') ? 'a.doc_text' : 'NULL');

function loadSupplierUpdatesForProperty(db, property) {
  if (!hasTable(db, 'supplier_updates')) return [];
  const targetKey = fold(property.name);
  const rows = db.prepare(`
    SELECT su.*, m.body AS message_body, m.sent_at AS message_sent_at,
           a.name AS att_name, a.mime AS att_mime, a.sha256 AS att_sha256, ${attachmentDocText(db)} AS att_doc_text, a.ocr_text AS att_ocr_text
    FROM supplier_updates su
    LEFT JOIN messages m ON m.id = su.message_id
    LEFT JOIN attachments a ON a.id = su.attachment_id
    ORDER BY su.id ASC
  `).all();
  return rows.filter(r => r.property && fold(r.property) === targetKey);
}

function loadMailFileMeta(db, mailFileId) {
  if (!mailFileId || !hasTable(db, 'supplier_mail_files')) return null;
  return db.prepare(`
    SELECT f.id, f.mail_id, f.name, f.mime, f.sha256, f.bytes,
           m.subject, m.sender, m.received_at, m.body,
           a.text AS analysis_text
    FROM supplier_mail_files f
    JOIN supplier_mail m ON m.id = f.mail_id
    LEFT JOIN mail_file_analysis a ON a.mail_file_id = f.id
    WHERE f.id = ?
  `).get(mailFileId) ?? null;
}

function loadAttachmentMeta(db, attachmentId) {
  if (!attachmentId || !hasTable(db, 'attachments')) return null;
  return db.prepare(`
    SELECT a.id, a.message_id, a.name, a.mime, a.sha256, a.bytes, ${attachmentDocText(db)} AS doc_text, a.ocr_text,
           m.group_id, m.body AS message_body, m.sent_at AS message_sent_at
    FROM attachments a
    JOIN messages m ON m.id = a.message_id
    WHERE a.id = ?
  `).get(attachmentId) ?? null;
}

function buildHotelRecords(db, property, options = {}) {
  const link = lookupDimoHotelLink(db, property);
  const targetHotelId = cleanText(options.targetHotelId ?? link?.target_hotel_id, 120);
  // HOTEL_LINK must carry the name DIMO shows, which can differ from the name in the partner's message.
  const expectedName = cleanText(options.expectedName ?? (targetHotelId && dimoHotelName(db, targetHotelId)) ?? property.name, 200) ?? property.name;
  const preErrors = [];
  const hold = dimoHotelHold(db, propertyRef(property.property_key));
  if (hold && (!options.targetHotelId || String(options.targetHotelId) === hold.dimo_id)) {
    const names = hold.similar.map(hotel => `${hotel.id} "${hotel.name}"`).join(', ');
    preErrors.push({
      row_number: 0,
      record_id: 'link',
      message: `hotel ${property.name} looks like another DIMO hotel and waits for the operator`,
      message_vi: `Khách sạn "${property.name}" có tên gần giống khách sạn đã có trên DIMO: ${names}. Hãy chọn đúng khách sạn ở khung Đồng bộ DIMO trước khi xuất CSV v3.`,
    });
    return { preErrors, rows: [], records: [], gaps: [], summary: null };
  }
  if (!targetHotelId) {
    preErrors.push({
      row_number: 0,
      record_id: 'link',
      message: `hotel ${property.name} is not linked to a DIMO target_hotel_id`,
      message_vi: `Khách sạn "${property.name}" chưa có mã liên kết trên DIMO. Hãy đẩy khách sạn qua API trước hoặc nhập mã DIMO để xuất CSV v3.`,
    });
    return { preErrors, rows: [], records: [], gaps: [], summary: null };
  }

  const hotelRef = makeHotelRef(property.property_key);
  const rows = [];
  const emittedIds = new Set();
  const pushRow = (recordType, recordId, operation, payload) => {
    if (emittedIds.has(recordId)) return recordId;
    emittedIds.add(recordId);
    rows.push([SCHEMA_VERSION, recordType, recordId, hotelRef, operation, dumpsPayload(payload)]);
    return recordId;
  };

  // 1. HOTEL_LINK
  const identityParts = [`Tên khách sạn "${expectedName}"`];
  if (property.province_city) identityParts.push(`tỉnh/thành ${property.province_city}`);
  if (property.address) identityParts.push(`địa chỉ ${property.address}`);
  identityParts.push(`đã khớp mã DIMO ${targetHotelId}`);
  pushRow('HOTEL_LINK', 'link', 'LINK', {
    target_hotel_id: targetHotelId,
    expected_name: expectedName,
    source_url: `zl-dimo://property/${property.property_key}`,
    identity_evidence: cleanText(identityParts.join(', '), 2000),
  });

  // Track emitted shared records within this hotel
  const sourceBySha = new Map(); // sha256 -> { recordId, info }
  let sourceSeq = 0;
  const ensureSource = ({ sha, filename, mediaType, pageCount, documentKind, title, sourceUrl, stayFrom, stayTo, bookingFrom, bookingTo, textForDetection, signedStatus, noDatesNote }) => {
    const existing = sourceBySha.get(sha);
    if (existing) return existing;
    sourceSeq++;
    const recordId = makeRecordId('src', sha.slice(0, 12));
    const market = detectMarketScope(title, filename, textForDetection);
    const validityParts = [];
    if (stayFrom || stayTo) validityParts.push(`Lưu trú: ${stayFrom ?? '?'} đến ${stayTo ?? '?'}`);
    if (bookingFrom || bookingTo) validityParts.push(`Đặt phòng: ${bookingFrom ?? '?'} đến ${bookingTo ?? '?'}`);
    const validityNote = cleanText(validityParts.join('; ') || noDatesNote || 'Nguồn không ghi đầy đủ thời hạn áp dụng.', 2000);
    const payload = {
      source_url: cleanText(sourceUrl, 500),
      filename: cleanText(filename, 500) || `source-${sha.slice(0, 8)}.txt`,
      sha256: sha,
      media_type: cleanText(mediaType, 200) || 'application/octet-stream',
      page_count: Number.isInteger(pageCount) && pageCount >= 0 ? pageCount : 1,
      document_kind: documentKind,
      title: cleanText(title, 500) || cleanText(filename, 500) || 'Tài liệu nguồn',
      market_scope: market.market_scope,
      market_note: market.market_note,
      language: detectLanguage(title, textForDetection),
      issue_date: null,
      stay_from: stayFrom && DATE_RE.test(stayFrom) ? stayFrom : null,
      stay_to: stayTo && DATE_RE.test(stayTo) ? stayTo : null,
      booking_from: bookingFrom && DATE_RE.test(bookingFrom) ? bookingFrom : null,
      booking_to: bookingTo && DATE_RE.test(bookingTo) ? bookingTo : null,
      validity_note: validityNote,
      signed_status: signedStatus ?? (documentKind === 'CONTRACT' || documentKind === 'AMENDMENT' ? 'UNKNOWN' : 'NOT_A_CONTRACT'),
      inclusion: market.inclusion,
      exclusion_reason: market.exclusion_reason,
      sequence_no: sourceSeq,
    };
    pushRow('SOURCE_DOCUMENT', recordId, 'CREATE', payload);
    const entry = { recordId, payload, marketReview: market.market_scope === 'UNSPECIFIED' ? market.market_note : null };
    sourceBySha.set(sha, entry);
    return entry;
  };

  // Rooms map: canonicalKey -> { recordId, payload, aliases: Set }
  const roomEntries = new Map();
  const registerRoom = ({ rawName, sourceRef, pageRef, excerpt }) => {
    const original = cleanText(rawName, 500) || 'Hạng phòng chưa rõ';
    const normalized = normalizeRoomName(original);
    const canon = roomCanonicalKey(normalized) || slug(original, 24);
    const existing = roomEntries.get(canon);
    if (existing) {
      if (original !== existing.payload.original_name) {
        existing.aliases.add(original);
      }
      return existing.recordId;
    }
    const recordId = makeRecordId('room', `${slug(canon, 24)}_${sha256(canon).slice(0, 6)}`);
    const entry = {
      recordId,
      aliases: new Set(),
      payload: {
        source_ref: sourceRef,
        page_ref: pageRef,
        source_excerpt: cleanText(excerpt || original, 2000),
        original_name: original,
        normalized_name: normalized,
        bed_config: null,
        size_m2: null,
        room_count: null,
        max_adults: null,
        max_children: null,
        max_occupancy: null,
        view_note: null,
        features: null,
        same_category_as: null,
        alias_evidence: null,
      },
    };
    roomEntries.set(canon, entry);
    return recordId;
  };

  // Rate plans map: planKey -> { recordId, payload }
  const planEntries = new Map();
  // offer: { name, code } of a stay offer ("Offer từ 2 đêm"), which is a rate plan of its own beside the normal one.
  const usedPlanCodes = new Set();
  const ensureRatePlan = ({ mealBasis, inclusions, packageConditions, sourceRef, pageRef, excerpt, offer = null }) => {
    const inc = cleanText(inclusions, 2000);
    const pkg = cleanText(packageConditions, 2000);
    const planKey = `${mealBasis}|${inc ?? ''}|${pkg ?? ''}` + (offer ? `|offer:${offer.name}` : '');
    const existing = planEntries.get(planKey);
    if (existing) return existing.recordId;
    const suffix = (inc || pkg || offer) ? '_' + sha256(planKey).slice(0, 6) : '';
    const recordId = makeRecordId('plan', `${mealBasis.toLowerCase()}${suffix}`);
    let code = offer ? offer.code : suffix ? `${mealBasis}_${sha256(planKey).slice(0, 4).toUpperCase()}` : mealBasis;
    if (offer && usedPlanCodes.has(code)) code = `${offer.code}_${sha256(planKey).slice(0, 4).toUpperCase()}`;
    usedPlanCodes.add(code);
    const entry = {
      recordId,
      payload: {
        source_ref: sourceRef,
        page_ref: pageRef,
        source_excerpt: cleanText(excerpt || MEAL_PLAN_NAMES[mealBasis], 2000),
        code,
        name: offer ? cleanText(offer.name, 200) : MEAL_PLAN_NAMES[mealBasis] ?? 'Gói giá theo nguồn',
        meal_basis: mealBasis,
        inclusions: inc,
        package_conditions: pkg,
      },
    };
    planEntries.set(planKey, entry);
    return recordId;
  };

  // Periods map: groupCode -> { recordId, payload }
  const periodEntries = new Map();
  const conflictedPeriodGroups = new Map();
  const yearOnlyPeriodNotes = new Map();
  const reviewDrafts = [];
  const ensurePeriod = ({ kind, start, end, label, sourceRef, pageRef, excerpt, sourceTexts = [], closed = [], nights = null }) => {
    const pd = periodDates(start, end, [label, ...sourceTexts, excerpt], { kind });
    const kindPrefix = kind === 'BOOKING_WINDOW' ? 'BOOK'
      : kind === 'HOLIDAY' ? 'HOL'
      : kind === 'PROMOTION_STAY' ? 'PROMO'
      : kind === 'CONTRACT_VALIDITY' ? 'CONTRACT' : 'STAY';
    // A label that leaves days out ("excl. 24 & 31 Dec") or lists its months is split into rows of one group_code,
    // none of them containing the other days; days the label names but that cannot be read go to a person.
    let split = label && !pd.conflict && (kind === 'SEASON' || kind === 'HOLIDAY' || kind === 'PROMOTION_STAY')
      ? splitPeriodByLabel({ label, start: pd.start_date, end: pd.end_date, holiday: kind === 'HOLIDAY' })
      : { kind: 'none' };
    // Nights listed beside the price and printed on the same source page replace the wide holiday window.
    if (nights && kind === 'HOLIDAY' && split.kind === 'none' && pd.date_status === 'EXACT'
      && (nights.length > 1 || nights[0].start !== pd.start_date || nights[0].end !== pd.end_date)) {
      split = { kind: 'split', segments: nights, reason: 'chỉ gồm các đêm lễ in trong nguồn' };
      label = [label, nights.map(segmentLabel).join(', ')].filter(Boolean).join(' · ');
    }
    if (closed.length && !pd.conflict) {
      split = subtractStayDates(split, pd.start_date, pd.end_date, closed);
      if (split.kind !== 'none') label = [label, 'Trừ ' + closed.join(', ')].filter(Boolean).join(' · ');
    }
    const keyBody = split.kind === 'split'
      ? `${(pd.start_date ?? 'X').replace(/-/gu, '')}_${(pd.end_date ?? 'X').replace(/-/gu, '')}_S${sha256(`${kind}|${label}`).slice(0, 6)}`
      : pd.date_status === 'EXACT'
        ? `${pd.start_date.replace(/-/gu, '')}_${pd.end_date.replace(/-/gu, '')}${split.kind === 'unresolved' ? `_U${sha256(`${kind}|${label}`).slice(0, 6)}` : ''}`
        : `${pd.date_status}_${sha256(`${kind}|${label ?? ''}|${start ?? ''}|${end ?? ''}`).slice(0, 8)}`;
    const groupCode = `${kindPrefix}_${keyBody}`.toUpperCase().slice(0, 48);
    if (periodEntries.has(groupCode)) {
      const existing = periodEntries.get(groupCode);
      if (label && !existing._hasExplicitLabel && split.kind === 'none' && existing.payload) {
        existing.payload.label = cleanText(label, 200) || existing.payload.label;
        existing.payload.raw_text = pd.raw_text;
        existing.payload.source_excerpt = cleanText(excerpt || pd.raw_text, 2000);
        existing.payload.note = pd.note;
        existing._hasExplicitLabel = true;
      }
      return groupCode;
    }
    const recordId = makeRecordId('per', groupCode.toLowerCase());
    const periodLabel = cleanText(label, 200) || (kind === 'BOOKING_WINDOW'
      ? `Kỳ đặt phòng ${pd.raw_text}`
      : kind === 'HOLIDAY'
        ? `Dịp lễ ${pd.raw_text}`
        : `Kỳ lưu trú ${pd.raw_text}`);
    const payload = {
      source_ref: sourceRef,
      page_ref: pageRef,
      source_excerpt: cleanText(excerpt || pd.raw_text, 2000),
      group_code: groupCode,
      label: periodLabel,
      kind,
      start_date: pd.start_date,
      end_date: pd.end_date,
      raw_text: pd.raw_text,
      date_status: pd.date_status,
      note: pd.note,
    };
    if (split.kind === 'split') {
      if (kind === 'HOLIDAY' && split.segments.some(s => (Date.parse(s.end)-Date.parse(s.start))/86400000 >= HOLIDAY_SPAN_DAYS)) {
        conflictedPeriodGroups.set(groupCode, 'Kỳ giá lễ sau tách vẫn dài hơn 16 ngày. Xác minh từng đợt lễ.');
      }
      const original = cleanText(label, 200);
      const segments = split.segments.map((seg, i) => {
        const spd = periodDates(seg.start, seg.end);
        return {
          recordId: makeRecordId('per', `${groupCode.toLowerCase()}_${i + 1}`),
          payload: {
            ...payload,
            label: segmentLabel(seg),
            start_date: spd.start_date,
            end_date: spd.end_date,
            raw_text: cleanText(label, 2000),
            date_status: spd.date_status,
            note: cleanText(`Tách từ kỳ "${original}" (${split.reason}).${spd.date_status === 'EXACT' ? '' : ` ${spd.note}`}`, 2000),
          },
        };
      });
      periodEntries.set(groupCode, { recordId, payload, segments });
      if (pd.yearOnlyNote) yearOnlyPeriodNotes.set(groupCode, pd.yearOnlyNote);
      for (const seg of segments) {
        if (seg.payload.date_status === 'EXACT' || seg.payload.date_status === 'END_UNSPECIFIED') continue;
        reviewDrafts.push({
          kind: 'MISSING',
          severity: 'WARNING',
          related_records: [seg.recordId],
          subject: `Thiếu ngày bắt đầu (${original} · ${seg.payload.label})`,
          description_vi: `Kỳ "${original}" không ghi ngày bắt đầu, nên phần ${seg.payload.label} chưa dùng được để báo giá theo đêm. Người duyệt cần tìm ngày bắt đầu trong tệp gốc hoặc tin nhắn; không tự đặt ngày.`,
          source_values: cleanText(label, 2000),
          source_ref: sourceRef,
          page_ref: pageRef,
        });
      }
      return groupCode;
    }
    periodEntries.set(groupCode, { recordId, payload, _hasExplicitLabel: Boolean(label) });
    if (pd.yearOnlyNote) yearOnlyPeriodNotes.set(groupCode, pd.yearOnlyNote);
    if (split.kind === 'unresolved') {
      conflictedPeriodGroups.set(groupCode, split.reason);
      reviewDrafts.push({
        kind: 'AMBIGUITY',
        severity: 'WARNING',
        related_records: [recordId],
        subject: `Ngày bị trừ chưa rõ (${periodLabel})`,
        description_vi: `${split.reason} Kỳ vẫn giữ nguyên ngày như nguồn, nên các đêm bị trừ có thể hiện hai giá. Người duyệt cần tìm các ngày này trong tệp gốc; không tự đoán.`,
        source_values: cleanText(label, 2000),
        source_ref: sourceRef,
        page_ref: pageRef,
      });
    }
    if (kind === 'HOLIDAY' && pd.date_status === 'EXACT'
      && (Date.parse(pd.end_date) - Date.parse(pd.start_date)) / 86400000 + 1 > HOLIDAY_SPAN_DAYS) {
      conflictedPeriodGroups.set(groupCode, 'Kỳ giá lễ dài hơn 16 ngày. Tách chính xác từng đợt lễ trước khi báo giá.');
      reviewDrafts.push({
        kind: 'AMBIGUITY',
        severity: 'WARNING',
        related_records: [recordId],
        subject: `Kỳ lễ chưa ghi ngày cụ thể (${periodLabel})`,
        description_vi: `Giá lễ "${periodLabel}" đang áp cho cả ${pd.raw_text}, nên mọi đêm trong khoảng này đều có thêm giá lễ. Hợp đồng cần ghi rõ ngày của từng dịp lễ; nếu không có thì báo lại khách sạn, không tự đặt ngày.`,
        source_values: cleanText(label || excerpt, 2000),
        source_ref: sourceRef,
        page_ref: pageRef,
      });
    }
    if (pd.conflict) {
      const conflictReason = pd.note || 'Xung đột ngày bắt đầu/kết thúc của giai đoạn áp dụng.';
      conflictedPeriodGroups.set(groupCode, conflictReason);
      reviewDrafts.push({
        kind: 'CONFLICT',
        severity: 'WARNING',
        related_records: [recordId],
        subject: `Xung đột ngày kỳ ${periodLabel}`,
        description_vi: `${conflictReason} Các dòng giá, phụ thu và chính sách phụ thuộc giai đoạn này đã được đánh dấu bị chặn (BLOCKED).`,
        source_values: pd.raw_text,
        source_ref: sourceRef,
        page_ref: pageRef,
      });
    } else if (pd.date_status !== 'EXACT' && pd.date_status !== 'END_UNSPECIFIED') {
      // An open-ended period ("Từ 01/01/2027") is a usable price from its start date: no review item for it.
      reviewDrafts.push({
        kind: 'MISSING',
        severity: 'WARNING',
        related_records: [recordId],
        subject: `Thiếu mốc ngày (${periodLabel})`,
        description_vi: pd.note || 'Kỳ áp dụng chưa đủ cả ngày bắt đầu và ngày kết thúc.',
        source_values: pd.raw_text,
        source_ref: sourceRef,
        page_ref: pageRef,
      });
    }
    return groupCode;
  };

  // Deferred entity rows (emitted in canonical dependency order: LINK -> SOURCE -> ROOM -> PLAN -> PERIOD -> RATE -> CHARGE -> POLICY -> REVIEW)
  const roomRates = [];
  const charges = [];
  const policies = [];
  const seenCandidateScopes = new Map();
  const seenChargeKeys = new Set();
  const seenPolicyKeys = new Set();

  // chargeLines: surcharge rows of a rate sheet, each one CHARGE of its own type, its source text kept whole.
  const extractChargesAndPoliciesFromConditions = ({ conditions, sourceEntry, sourceSlug, version, periodGroup, segment, excerptFallback, pageRef, chargeLines = [], scope = null, held = [], document = '', stay = null, rooms = [] }) => {
    if (!conditions || typeof conditions !== 'object') return;
    const excluded = sourceEntry.payload.inclusion !== 'IMPORTABLE';
    let chargeIdx = 0;
    let policyIdx = 0;

    const emitCharge = (text, part, extra) => {
      const { type, money, excerpt, multiple } = part;
      // A holiday fee with its own printed nights applies on those nights, not through the whole contract.
      const nights = !scope && !multiple && !extra.row && type === 'HOLIDAY_ADDITIVE' && money?.amount && stay
        ? holidayChargeNights({ clause: text, amount: money.amount, ...stay, document }) : null;
      const chargePeriod = nights ? ensurePeriod({ kind: 'HOLIDAY', start: nights[0].start, end: nights.at(-1).end, nights,
        label: 'Phụ thu ngày lễ', sourceRef: sourceEntry.recordId, pageRef, excerpt: text }) : periodGroup;
      const periodKind = nights ? 'HOLIDAY' : extra.periodKind;
      const ages = extractAgeRange(part.ageText ?? text);
      const planHint = chargePlanHint(excerpt);
      const hasAmountOrPct = Boolean(money?.amount || money?.percent);
      const needsRooms = type === 'ROOM_UPGRADE';
      let state = 'CANDIDATE';
      let blockedReason = null;
      if (excluded) {
        state = 'BLOCKED';
        blockedReason = sourceEntry.payload.exclusion_reason;
      } else if (chargePeriod && conflictedPeriodGroups.has(chargePeriod)) {
        state = 'BLOCKED';
        blockedReason = conflictedPeriodGroups.get(chargePeriod);
      } else if (!hasAmountOrPct) {
        state = 'BLOCKED';
        blockedReason = 'Không trích được số tiền hoặc phần trăm cụ thể cho phụ thu từ nguồn.';
      } else if (needsRooms && !(extra.from_room_ref && extra.to_room_ref)) {
        state = 'BLOCKED';
        blockedReason = 'Phụ thu nâng hạng chưa xác định rõ hạng phòng gốc và hạng phòng nâng lên.';
      }
      const identity = `${sourceEntry.recordId}|${type}|${text}` + (multiple ? '|' + money.index : '');
      const dedupeKey = identity + (scope ? '|' + scope.rateId : '|' + periodGroup + '|' + segment);
      if (seenChargeKeys.has(dedupeKey)) return;
      seenChargeKeys.add(dedupeKey);
      chargeIdx++;
      // Preserve historical ids for unchanged rows. Only a second, different
      // scope or a new line-specific rule needs a scoped id.
      const idKey = scope || seenChargeKeys.has(identity) ? dedupeKey : identity;
      seenChargeKeys.add(identity);
      const recordId = makeRecordId('chg', `${sourceSlug}_${type.toLowerCase().slice(0, 12)}_${sha256(idKey).slice(0, 8)}`);
      // A room/night amount and a meal price can occur in the very same sentence.
      const unit = detectChargeUnit(multiple ? part.amountContext : excerpt, type, Boolean(money?.percent && !money?.amount));
      const required = type === 'MEAL_SUPPLEMENT' && mealRequired(excerpt);
      // Reconstructed add-on rows can lose the exception printed beside a
      // price. Check the source wording too, without mining it for more prices.
      const scopeText = extra.original && extra.original !== text ? text + ' | ' + extra.original : text;
      // V3 can name the rooms of a fee. The words that name them are then settled; anything else in the clause is still checked.
      const limited = !scope && !multiple && !extra.row ? feeRooms(scopeText, rooms) : null;
      const reasons = chargeScopeIssues({ text: limited?.rest ?? scopeText, type, room: scope?.roomRef, day: scope?.day, periodKind });
      if (sourceEntry.marketReview) reasons.push(sourceEntry.marketReview);
      if (state === 'CANDIDATE' && !multiple && !reasons.length) reasons.push(...sourceFeeIssues(document, type, money?.amount, unit, ages, conditions.children));
      if (extra.held) reasons.push('Mức phí lẫn với ghi chú kiểm tra. Đối chiếu lại điều kiện áp dụng.');
      if (roomThresholdIssue(text)) {
        const decision = mealThresholdDecision(text, document);
        reasons.push(decision
          ? 'Ngưỡng bữa theo bản ưu tiên từ ' + decision.minimum + ' phòng. Kiểm tra ngày áp dụng và mức thu.'
          : 'Ngưỡng số phòng chưa thống nhất. Cần xác nhận đúng đối tượng.');
      }
      if (extra.restricted) reasons.push('Phạm vi của dòng phụ thu chưa được biểu diễn đầy đủ. Đối chiếu kỳ đặt, thứ và đối tượng.');
      if (scope?.restricted) reasons.push('Phụ thu riêng của dòng giá có điều kiện chưa biểu diễn đủ trong V3. Kiểm tra trước khi tính.');
      if (scope && planHint && planHint !== scope.mealBasis) reasons.push('Gói của phụ thu khác gói của dòng giá.');
      if (multiple) reasons.push('Một điều khoản có nhiều mức. Đối chiếu đối tượng, kỳ và cách cộng hoặc thay thế trước khi tính.');
      if (required) reasons.push('Có bữa bắt buộc. Xác nhận ngày, số bữa, tuổi và phần đã bao gồm trước khi tính.');
      if (type === 'MEAL_SUPPLEMENT' && /(?:\/\s*(?:bua|meal)|per (?:person per )?meal)\b/u.test(fold(excerpt))) {
        reasons.push('Giá theo bữa chưa có đơn vị tương ứng trong V3.');
      }
      if (planHint === 'HOLIDAY_BUFFET') reasons.push('Buffet lễ có mức riêng. Không tự cộng với BB hoặc HB.');
      if (reasons.length) {
        state = 'BLOCKED';
        blockedReason = [blockedReason, ...reasons].filter(Boolean).join(' ');
      }
      // DIMO (15/12/2026): a surcharge that states no unit stays blocked; amount and wording are kept for the operator.
      if (unit === 'UNSPECIFIED') {
        blockedReason = state === 'BLOCKED' && blockedReason ? `${blockedReason} ${CHARGE_NO_UNIT}` : CHARGE_NO_UNIT;
        state = 'BLOCKED';
      }
      const includes = /(?:da\s+(?:bao\s+)?gom|bao\s+gom|gom|included)\s+an\s+sang/iu.test(fold(multiple ? part.amountContext : text)) ? 'Ăn sáng' : null;
      charges.push({
        recordId,
        planHint,
        payload: {
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
          source_excerpt: cleanText(extra.original || text, 2000),
          charge_type: type,
          applies_to_rooms: scope ? [scope.roomRef] : limited ? [...new Set(limited.rooms.map(name => {
            const room = rooms.find(r => r.name === name);
            return registerRoom({ rawName: name, sourceRef: sourceEntry.recordId, pageRef: room.pageRef, excerpt: room.excerpt });
          }))] : ['ALL'],
          from_room_ref: extra.from_room_ref ?? null,
          to_room_ref: extra.to_room_ref ?? null,
          rate_plan_ref: scope?.planRef ?? null,
          period_group: chargePeriod ?? null,
          booking_segment: segment,
          day_applicability: scope?.day ?? 'ALL_DAYS',
          age_min: ages.age_min,
          age_max: ages.age_max,
          age_max_inclusive: ages.age_max !== null ? ages.age_max_inclusive : null,
          amount: money?.amount ?? null,
          percent: money?.amount ? null : (money?.percent ?? null),
          raw_amount_text: money?.raw ?? 'Chưa rõ mức phụ thu',
          currency: 'VND',
          charge_unit: unit,
          includes,
          max_quantity: type === 'EXTRA_BED' ? extraBedLimit(scopeText) : null,
          conditions: extra.held ? 'Cần xác nhận điều kiện áp dụng phụ thu.' : chargeDisplay(part, text),
          effective_state: state,
          blocked_reason: blockedReason,
        },
      });
      if (state === 'BLOCKED' && !excluded) {
        reviewDrafts.push({
          kind: 'AMBIGUITY',
          severity: 'WARNING',
          related_records: scope ? [recordId, scope.rateId] : [recordId],
          subject: required ? 'Kiểm tra bữa ăn bắt buộc' : `Phụ thu cần kiểm tra (${type})`,
          description_vi: blockedReason,
          source_values: text,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
      }
    };

    const addCharge = (type, clause, extra = {}) => {
      const text = cleanText(clause, 2000);
      if (!text) return;
      // A priced table row has its own amount. Other numbers in its supporting quote
      // are not additional surcharges inferred from this row.
      const parts = extra.row ? [{ type, money: extractMoneyFromClause(text), excerpt: text }] : chargeParts(text, type);
      for (const part of parts) emitCharge(text, part, extra);
    };

    const addPolicy = (policyFields) => {
      const ruleVi = cleanText(policyFields.normalized_rule_vi, 2000);
      if (!ruleVi) return;
      const dedupeKey = `${sourceEntry.recordId}|${policyFields.policy_type}|${ruleVi}` + (scope ? '|' + scope.rateId : '');
      if (seenPolicyKeys.has(dedupeKey)) return;
      seenPolicyKeys.add(dedupeKey);
      policyIdx++;
      const recordId = makeRecordId('pol', `${sourceSlug}_${policyFields.policy_type.toLowerCase().slice(0, 12)}_${sha256(dedupeKey).slice(0, 8)}`);
      const periodConflictReason = periodGroup ? conflictedPeriodGroups.get(periodGroup) ?? null : null;
      const policyBlocked = excluded || Boolean(sourceEntry.marketReview) || Boolean(periodConflictReason) || Boolean(scope);
      const policyBlockedReason = excluded ? sourceEntry.payload.exclusion_reason : sourceEntry.marketReview ?? periodConflictReason ??
        (scope ? 'Điều khoản riêng của hạng phòng. V3 chưa có trường hạng phòng cho POLICY.' : null);
      policies.push({
        recordId,
        payload: {
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
          source_excerpt: cleanText(policyFields.source_excerpt || ruleVi || excerptFallback, 2000),
          policy_type: policyFields.policy_type,
          group_code: null,
          rate_plan_ref: scope?.planRef ?? null,
          period_group: periodGroup ?? null,
          booking_segment: segment,
          day_applicability: scope?.day ?? 'ALL_DAYS',
          days_before_min: policyFields.days_before_min ?? null,
          days_before_max: policyFields.days_before_max ?? null,
          penalty_percent: policyFields.penalty_percent ?? null,
          penalty_basis: policyFields.penalty_basis ?? 'NOT_STATED',
          flat_fee: policyFields.flat_fee ?? null,
          time_value: policyFields.time_value ?? null,
          age_min: policyFields.age_min ?? null,
          age_max: policyFields.age_max ?? null,
          normalized_rule_vi: ruleVi,
          boundary_flags: [],
          effective_state: policyBlocked ? 'BLOCKED' : 'CANDIDATE',
          blocked_reason: policyBlockedReason,
        },
      });
      if (scope && !excluded) reviewDrafts.push({
        kind: 'SCOPE', severity: 'WARNING', related_records: [recordId, scope.rateId],
        subject: 'Điều khoản riêng theo hạng phòng', description_vi: policyBlockedReason,
        source_values: ruleVi, source_ref: sourceEntry.recordId, page_ref: pageRef,
      });
    };

    for (const { type, text, ...meta } of chargeLines) addCharge(type, text, { row: true, ...meta });
    for (const { field, text } of held) {
      const type = field === 'extra_bed' ? 'EXTRA_BED' : field === 'children' ? 'CHILD_CHARGE' : detectSurchargeType(text);
      addCharge(type, text, { held: true });
    }
    if (conditions.extra_bed) {
      for (const clause of chargeClauses(conditions.extra_bed)) {
        if (extractMoneyFromClause(clause)) addCharge('EXTRA_BED', clause);
        else addPolicy({ policy_type: 'EXTRA_BED', normalized_rule_vi: clause });
      }
    }
    if (conditions.children) {
      for (const clause of chargeClauses(conditions.children)) {
        const money = extractMoneyFromClause(clause);
        if (money) {
          addCharge('CHILD_CHARGE', clause);
        } else {
          const ages = extractAgeRange(clause);
          addPolicy({ policy_type: 'CHILD', age_min: ages.age_min, age_max: ages.age_max, normalized_rule_vi: clause });
        }
      }
    }
    if (conditions.surcharge) {
      const clauses = chargeClauses(conditions.surcharge);
      for (let i = 0; i < clauses.length; i++) {
        let clause = clauses[i];
        const folded = fold(clause);
        if (/^(?:phi huy|phat huy|huy (?:phong|bua|tiec|xe|dich vu)|no[ -]?show|tra phong som|cancellation fee)\b/u.test(folded)) {
          for (const rule of parseCancellationClauses(clause)) addPolicy(rule);
          continue;
        }
        if (/^(?:mien (?:phi |giam )?phu thu|khong (?:thu|tinh|ap dung) phu thu|da (?:bao )?gom (?:phi|phu thu|bua|gala)|no surcharge)\b/u.test(folded)
          && !chargeAmounts(clause).length) {
          addPolicy({ policy_type: 'INCLUSION', normalized_rule_vi: clause });
          continue;
        }
        const next = clauses[i + 1];
        if (next && mealRequired(clause) && /^(?:tre|child)[^.]{0,50}\d\s*%/u.test(fold(next))) {
          clause += '; ' + next;
          i++;
        }
        const separate = clause.split(/(?<=\.)\s+/u);
        const unpriced = separate.filter(s => mealRequired(s) && !chargeAmounts(s).length);
        if (unpriced.length) {
          for (const item of unpriced) addCharge('MEAL_SUPPLEMENT', item);
          clause = separate.filter(s => !unpriced.includes(s)).join(' ');
        }
        if (clause) addCharge(detectSurchargeType(clause), clause);
      }
    }
    for (const clause of chargeClauses(conditions.other ?? '')) {
      if (mealRequired(clause) && !/chưa nhập|ưu đãi|khuyến mãi/iu.test(clause)) {
        for (const sentence of clause.split(/(?<=\.)\s+/u).filter(mealRequired)) addCharge('MEAL_SUPPLEMENT', sentence);
      }
    }
    if (conditions.cancellation) {
      for (const parsed of parseCancellationClauses(conditions.cancellation)) {
        addPolicy(parsed);
      }
    }
    if (conditions.payment) {
      const f = fold(String(conditions.payment));
      const pType = /dat\s+coc|tien\s+coc|deposit/u.test(f) ? 'DEPOSIT' : 'PAYMENT';
      addPolicy({ policy_type: pType, normalized_rule_vi: conditions.payment });
    }
    if (conditions.blackout) {
      addPolicy({ policy_type: 'HOLIDAY_RESTRICTION', normalized_rule_vi: conditions.blackout });
    }
    if (Number.isInteger(conditions.min_nights) && conditions.min_nights > 0) {
      addPolicy({ policy_type: 'MIN_STAY', normalized_rule_vi: `Yêu cầu lưu trú tối thiểu ${conditions.min_nights} đêm.` });
    }
    if (conditions.taxes_fees) {
      addPolicy({ policy_type: 'TAX_SERVICE', normalized_rule_vi: conditions.taxes_fees });
    }
  };

  // 2. Process Rate Sheets (Migration 10)
  // rateSheetIds: only these sheets go into the file (one contract per file, e.g. the 2027 contract without the 2026 one).
  const onlySheets = Array.isArray(options.rateSheetIds) ? new Set(options.rateSheetIds.map(Number)) : null;
  const sheets = (hasTable(db, 'rate_sheets') ? listRateSheets(db, { propertyId: property.id, limit: 200 }) : [])
    .filter(sheet => !onlySheets || onlySheets.has(sheet.id));
  for (const rawSheet of sheets) {
    const common = normalizeRateConditions(rawSheet.conditions);
    const ambiguous = ambiguousRateVariants(rawSheet.lines.filter(line => rateLineKind(line).kind === 'room'));
    const sheet = { ...rawSheet, conditions: common.conditions, lines: rawSheet.lines.map(line => {
      const split = normalizeRateConditions(line.conditions);
      // Old AI output sometimes copied the entire sheet into every line.
      // Compare field + exact clause; never collapse differences in ages or dates.
      split.held = split.held.filter(item => !common.held.some(c => c.field === item.field && c.text === item.text));
      split.notes = split.notes.filter(note => !common.notes.includes(note));
      split.toCheck = split.toCheck.filter(note => !common.toCheck.includes(note));
      split.notEntered = split.notEntered.filter(name => !common.notEntered.includes(name));
      const { occupancy, meal_plan, conflict } = normalizeRateOccupancy(line);
      const wrongScope = invalidMealPlanLabel(meal_plan);
      const issues = ambiguous.has(line) ? [...new Set([...(line.issues ?? []), 'rate_variant_unlabeled'])] : line.issues;
      return { ...line, issues, occupancy, meal_plan: conflict || wrongScope ? null : meal_plan,
        occupancyConflict: conflict, wrongScope, conditions: split.conditions, split };
    }) };
    const firstSource = sheet.sources?.[0] ?? null;
    const mailMeta = firstSource?.mail_file_id ? loadMailFileMeta(db, firstSource.mail_file_id) : null;
    const attMeta = firstSource?.attachment_id ? loadAttachmentMeta(db, firstSource.attachment_id) : null;
    const zaloMessage = rateSheetMessage(db, sheet);
    const docText = mailMeta?.analysis_text ?? attMeta?.doc_text ?? attMeta?.ocr_text ?? zaloMessage?.text ?? '';
    const locate = ratePageLookup(zaloMessage ? '' : docText);
    const maxLinePage = Math.max(1, ...(sheet.lines ?? []).map(l => Number.isInteger(l.page) ? l.page : 1));
    const sourceUrl = firstSource?.mail_file_id
      ? `zl-dimo://mail-file/${firstSource.mail_file_id}`
      : firstSource?.attachment_id
        ? `zl-dimo://attachment/${firstSource.attachment_id}`
        : zaloMessage
          ? `zl-dimo://message/${zaloMessage.id}`
          : `zl-dimo://rate-sheet/${sheet.id}`;
    const evidenceText = (sheet.evidence ?? []).join(' ');
    // DIMO takes prices from a message only as an ordinary price list, never as a contract or for foreign guests.
    const docKind = sheet.rate_type === 'CONTRACT' && !zaloMessage ? 'CONTRACT' : 'RATE_SHEET';
    if (zaloMessage && detectMarketScope(sheet.title, evidenceText, zaloMessage.text).market_scope === 'FOREIGN_MARKET') {
      reviewDrafts.push({
        kind: 'SCOPE',
        severity: 'WARNING',
        related_records: ['link'],
        subject: 'Không xuất giá trong tin nhắn dành cho khách nước ngoài',
        description_vi: `Tin nhắn "${sheet.title ?? sheet.file_name}" ghi giá cho thị trường khách nước ngoài nên không được xuất sang DIMO.`,
        source_values: cleanText(evidenceText || sheet.file_name, 500),
        source_ref: null,
        page_ref: null,
      });
      continue;
    }
    const sourceEntry = ensureSource({
      sha: sheet.file_sha256,
      filename: sheet.file_name,
      mediaType: sheet.file_mime || 'application/octet-stream',
      pageCount: pageCountFromText(docText, maxLinePage),
      documentKind: docKind,
      title: sheet.title || `${sheet.rate_type_label ?? sheet.rate_type} - ${property.name}`,
      sourceUrl,
      stayFrom: sheet.stay_start,
      stayTo: sheet.stay_end,
      bookingFrom: sheet.booking_start,
      bookingTo: sheet.booking_end,
      noDatesNote: zaloMessage ? 'Tin nhắn không ghi thời hạn' : null,
      textForDetection: [sheet.title, evidenceText, mailMeta?.body, attMeta?.message_body, zaloMessage?.text,
        JSON.stringify({ ...rawSheet.conditions, other: rawSheet.conditions?.other?.split(/chưa nhập\s*[:：]/iu)[0] })].filter(Boolean).join(' '),
    });

    const sheetSlug = sheet.sheet_key.slice(0, 12);
    if (!zaloMessage && sourceEntry.payload.inclusion === 'IMPORTABLE') {
      const saved = JSON.stringify([sheet.conditions, sheet.lines?.map(l=>l.conditions)]);
      for (const gap of missingSourceTerms(docText, saved)) {
        reviewDrafts.push({ kind: 'MISSING', severity: 'WARNING', related_records: [sourceEntry.recordId],
          subject: gap.name + ' cần đối chiếu',
          description_vi: 'Đối chiếu điều khoản trong nguồn với phạm vi đã lưu. Xác nhận cơ sở, ngoại lệ, thời gian và mức áp dụng trước khi tính tiền.',
          source_values: null, source_ref: sourceEntry.recordId, page_ref: gap.pageRef });
      }
    }
    const sheetSegment = detectBookingSegment(sheet.title, evidenceText, sheet.conditions?.other);
    const quoteMinimum = groupQuoteMinimum(sheet.conditions?.other);
    const sheetLimit = fitLimit(sheet.conditions?.other);
    const restrictions = saleRestrictions(sheet.conditions?.other, sheet.conditions?.surcharge);
    const ageIssue = childBoundary(sheet.conditions?.children);
    if (ageIssue) reviewDrafts.push({ kind:'AMBIGUITY', severity:'WARNING', related_records:[sourceEntry.recordId],
      subject:ageIssue, description_vi:'Đối chiếu giới hạn tuổi của trẻ và người lớn, kể cả đêm sinh nhật, bữa và giường.',
      source_values:null, source_ref:sourceEntry.recordId, page_ref:null });
    const holidayRows = sheet.lines.filter(l=>l.day_type === 'holiday');
    const separateHoliday = holidayRows.length && holidayRows.every(l=>l.page) &&
      sheet.lines.every(l=>l.day_type === 'holiday' || (l.page && l.page <= Math.min(...holidayRows.map(r=>r.page)))) &&
      /muc gia neu tren khong ap dung cho cac ngay le\.\s*muc gia dac biet ap dung cho cac ngay le duoc neu ro trong phan ben duoi\.\s*(?:\d+\. )?danh cho cac ngay le/u.test(fold(docText).replace(/\s+/gu,' '));
    const groupMeal = groupMealTerms(docText);
    const savedGroupDinner = /\bdoan\s*(?:>=|≥)\s*0*(\d{1,3}) phong bat buoc dat an toi\b/u.exec(fold(sheet.conditions?.other ?? ''));
    const fallbackMinStay = statedMinimumStay(sheet.conditions?.other);
    const noStackHoliday = /phu thu le tet da bao gom cac phu thu khac/u.test(fold([sheet.conditions?.other, docText].join(' ')).replace(/\s+/gu, ' '));
    const hbMissing = !sheet.lines?.some(line => normalizeMealBasis(line.meal_plan) === 'HB')
      && /chua nhap[^.;]{0,90}(?:half[ -]?board|\bhb\b)/u.test(fold(rawSheet.conditions?.other ?? ''));
    const mealTables = sourceEntry.payload.inclusion === 'IMPORTABLE' ? unsavedMealTables(docText, sheet.lines) : [];
    for (const table of mealTables) {
      reviewDrafts.push({ kind: 'MISSING', severity: 'WARNING', related_records: [sourceEntry.recordId],
        subject: `Thiếu bảng giá ${table.basis}`,
        description_vi: `Nguồn có bảng giá ${table.basis} riêng, ít nhất ${table.rows} hạng phòng có giá chưa nhập. Đọc từng hạng, cột ngày, thị trường, phụ thu của gói và ngày không áp dụng trước khi báo giá ${table.basis}.`,
        source_values: null, source_ref: sourceEntry.recordId, page_ref: table.pageRef });
    }
    if (hbMissing && !mealTables.some(t => t.basis === 'HB') && sourceEntry.payload.inclusion === 'IMPORTABLE') {
      reviewDrafts.push({ kind: 'MISSING', severity: 'WARNING', related_records: [sourceEntry.recordId],
        subject: 'Thiếu bảng giá HB',
        description_vi: 'Nguồn có gói Halfboard chưa nhập. Đọc riêng từng hạng, cột giá, thị trường, phụ thu, suất ăn và ngoại lệ ngày lễ trước khi báo giá HB.',
        source_values: null, source_ref: sourceEntry.recordId, page_ref: null });
    }
    const sheetTax = detectTaxAndService(sheet.conditions?.taxes_fees, evidenceText);
    const sheetPeriodGroup = ensurePeriod({
      kind: docKind === 'CONTRACT' ? 'CONTRACT_VALIDITY' : 'SEASON',
      start: sheet.stay_start,
      end: sheet.stay_end,
      label: sheet.title ? null : undefined,
      sourceRef: sourceEntry.recordId,
      pageRef: 'p1',
      excerpt: sheet.evidence?.[0] ?? sheet.title ?? sheet.file_name,
      sourceTexts: [sheet.title, ...(sheet.evidence ?? [])],
    });

    const firstCharge = charges.length;
    const plansByMeal = new Map();
    // PUBLIC has no equivalent rate kind in V3. Retain the source for
    // comparison without treating its prices or terms as contract prices.
    if (sheet.rate_type === 'PUBLIC') {
      reviewDrafts.push({ kind: 'SCOPE', severity: 'WARNING', related_records: [sourceEntry.recordId],
        subject: 'Giá công bố chỉ dùng đối chiếu',
        description_vi: 'Bảng được phân loại PUBLIC. Không dùng làm giá hợp đồng hoặc áp chính sách cho gói khác.',
        source_values: sheet.title, source_ref: sourceEntry.recordId, page_ref: null });
      continue;
    }
    // Holiday rows may start before the sheet's own dates (31/12 of the year before).
    const stayStarts = [sheet.stay_start, ...holidayRows.map(l => l.stay_start)].filter(Boolean).sort();
    const stayEnds = [sheet.stay_end, ...holidayRows.map(l => l.stay_end)].filter(Boolean).sort();
    extractChargesAndPoliciesFromConditions({
      conditions: sheet.conditions,
      stay: { start: stayStarts[0] ?? null, end: stayEnds.at(-1) ?? null },
      rooms: sheet.lines.filter(line => rateLineKind(line).kind === 'room').map(line => {
        const { page } = locate(line);
        return { name: line.room, price: line.price, excerpt: line.excerpt, pageRef: page ? `p${page}` : 'p1' };
      }),
      held: common.held,
      sourceEntry,
      sourceSlug: sheetSlug,
      version: sheet.version,
      periodGroup: sheetPeriodGroup,
      document: docText,
      segment: sheetSegment,
      excerptFallback: sheet.evidence?.[0] ?? sheet.title ?? sheet.file_name,
      pageRef: 'p1',
    });

    const excluded = sourceEntry.payload.inclusion !== 'IMPORTABLE';
    const sheetBlockedReasons = [];
    if (excluded) sheetBlockedReasons.push(sourceEntry.payload.exclusion_reason);
    if (sourceEntry.marketReview) sheetBlockedReasons.push(sourceEntry.marketReview);
    const lineIssueSet = new Set((sheet.lines ?? []).flatMap(l => l.issues ?? []));
    const hasLineSpecificReview = (sheet.lines ?? []).some(l => l.status === 'needs_review' || (l.issues?.length ?? 0) > 0);
    const sheetOnlyIssues = (sheet.issues ?? []).filter(issue => !lineIssueSet.has(issue));
    if (sheet.verification === 'needs_review' && (sheetOnlyIssues.length > 0 || !hasLineSpecificReview)) {
      sheetBlockedReasons.push(sheetOnlyIssues.length
        ? `Bảng giá đang cần duyệt (${sheetOnlyIssues.join(', ')}).`
        : 'Bảng giá đang ở trạng thái cần duyệt.');
    }

    const sheetRateIds = [];
    const sheetNotes = conditionNotesCollector();
    sheetNotes.add(common, sourceEntry.recordId);
    const sheetExcludesHolidayIds = [];
    let sheetHasHolidayPeriod = false;
    const sheetUnspecifiedDayLabels = new Set();
    let sheetUnspecifiedDayCount = 0;
    const sheetUnspecifiedDayIds = [];
    // Normal prices of this sheet by room and period: a stay offer beside one of them is its own rate plan (DIMO, 17/12/2026).
    const stayKey = line => JSON.stringify([line.room, line.occupancy, line.guests, line.meal_plan, line.stay_start ?? sheet.stay_start ?? null,
      line.stay_end ?? sheet.stay_end ?? null, line.day_type, line.days, line.booking_start, line.booking_end]);
    const lineOffer = line => detectStayOffer({ season: line.season, conditions: line.conditions?.other });
    const normalStayKeys = new Set((sheet.lines ?? []).filter(line => !lineOffer(line)).map(stayKey));
    for (const line of sheet.lines ?? []) {
      const location = locate(line);
      const pageRef = location.page ? `p${location.page}` : 'p1';
      const lineKind = rateLineKind(line);
      // A combo is an all-in bundle price, not a nightly room price, and DIMO has no place for it yet:
      // no ROOM_RATE, only a REVIEW_ITEM (kind SCOPE) telling the reviewer it was left out.
      if (lineKind.kind === 'combo') {
        reviewDrafts.push({
          kind: 'SCOPE',
          severity: 'WARNING',
          related_records: [sourceEntry.recordId],
          subject: `Gói combo không xuất thành giá phòng (${line.room})`,
          description_vi: `Dòng "${line.room}" là giá trọn gói combo, không phải giá một hạng phòng theo đêm, nên không được xuất thành dòng giá phòng. Các dòng giá phòng khác của cùng nguồn vẫn được xuất bình thường.`,
          source_values: line.excerpt,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
        continue;
      }
      // A surcharge or add-on (extra bed, children, meals, holiday surcharge, transfer…) is a CHARGE of its own type.
      const surchargeCurrency = (line.currency ?? sheet.currency ?? 'VND').toUpperCase();
      if (lineKind.kind === 'surcharge' && surchargeCurrency === 'VND') {
        const chargePeriod = ensurePeriod({
          kind: line.day_type === 'holiday' ? 'HOLIDAY' : 'SEASON',
          start: line.stay_start ?? sheet.stay_start ?? null,
          end: line.stay_end ?? sheet.stay_end ?? null,
          label: line.season || null,
          sourceRef: sourceEntry.recordId,
          pageRef,
          excerpt: line.excerpt,
          sourceTexts: [line.days, sheet.title, ...(sheet.evidence ?? [])],
        });
        extractChargesAndPoliciesFromConditions({
          conditions: {}, sourceEntry, sourceSlug: sheetSlug, version: sheet.version, periodGroup: chargePeriod,
          segment: sheetSegment, excerptFallback: line.excerpt, pageRef, document: docText,
          chargeLines: [{ type: chargeTypeForLine(line, lineKind), text: chargeClauseForLine(line), original: line.excerpt,
            periodKind: line.day_type === 'holiday' && line.stay_start && line.stay_end
              && (Date.parse(line.stay_end) - Date.parse(line.stay_start)) / 86400000 + 1 <= HOLIDAY_SPAN_DAYS ? 'HOLIDAY' : null,
            restricted: Boolean(location.conflict || ambiguousRateAmount(line.excerpt, line.price) || line.occupancy || line.guests || line.occupancyConflict || line.wrongScope || line.days || ['weekday', 'weekend'].includes(line.day_type) || line.booking_start || line.booking_end
              || Object.entries(line.conditions).some(([k, v]) => v !== sheet.conditions[k]) || line.split.toCheck.length || !line.price) }],
        });
        continue;
      }
      const lineCurrency = (line.currency ?? sheet.currency ?? '').toUpperCase();
      if (lineCurrency && lineCurrency !== 'VND') {
        reviewDrafts.push({
          kind: 'SCOPE',
          severity: 'WARNING',
          related_records: [sourceEntry.recordId],
          subject: `Ngoại tệ ngoài phạm vi VND (${line.room})`,
          description_vi: `Dòng giá "${line.room}" ghi bằng ${lineCurrency}; CSV v3 chỉ hỗ trợ VND và không tự quy đổi nên dòng này không được xuất (các dòng VND hợp lệ khác của cùng nguồn vẫn được duyệt bình thường).`,
          source_values: line.excerpt,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
        continue;
      }

      const unitCheck = classifyUnit(line.unit);
      if (unitCheck.kind === 'per_guest') {
        reviewDrafts.push({
          kind: 'SCOPE',
          severity: 'WARNING',
          related_records: [sourceEntry.recordId],
          subject: `Đơn vị giá theo khách (${line.room})`,
          description_vi: `Dòng giá "${line.room}" tính theo "${unitCheck.raw}", không phải ROOM_NIGHT (phòng/đêm) của CSV v3 nên không được xuất (các dòng phòng/đêm hợp lệ khác của cùng nguồn vẫn được duyệt bình thường).`,
          source_values: line.excerpt,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
        continue;
      }

      const roomRef = registerRoom({ rawName: line.room, sourceRef: sourceEntry.recordId, pageRef, excerpt: line.excerpt });
      const commonBenefits = sheet.conditions?.inclusions;
      const ownBenefits = line.conditions?.inclusions;
      const benefits = [...new Set([commonBenefits, ownBenefits].filter(Boolean))].join('\n');
      const mealBasis = normalizeMealBasis(line.meal_plan, ownBenefits, commonBenefits, evidenceText, line.excerpt);
      const detectedOffer = lineOffer(line);
      const stayOffer = detectedOffer && normalStayKeys.has(stayKey(line)) ? detectedOffer : null;
      const ratePlanRef = ensureRatePlan({
        mealBasis,
        inclusions: benefits.length <= 2000 ? benefits : commonBenefits,
        packageConditions: stayOffer ? stayOffer.packageConditions : null,
        sourceRef: sourceEntry.recordId,
        pageRef,
        excerpt: stayOffer || ownBenefits ? line.excerpt : rawSheet.conditions?.inclusions || sheet.evidence?.[0] || line.excerpt,
        offer: stayOffer,
      });
      if (!stayOffer) {
        if (!plansByMeal.has(mealBasis)) plansByMeal.set(mealBasis, new Set());
        plansByMeal.get(mealBasis).add(ratePlanRef);
      }

      const lineStayStart = line.stay_start ?? sheet.stay_start ?? null;
      const lineStayEnd = line.stay_end ?? sheet.stay_end ?? null;
      const periodKind = line.day_type === 'holiday' ? 'HOLIDAY' : 'SEASON';
      if (periodKind === 'HOLIDAY') sheetHasHolidayPeriod = true;
      const periodGroup = ensurePeriod({
        kind: periodKind,
        start: lineStayStart,
        end: lineStayEnd,
        nights: periodKind === 'HOLIDAY'
          ? holidayNights({ days: line.days, start: lineStayStart, end: lineStayEnd, page: location.page ?? 1, amount: line.price, document: docText }) : null,
        label: line.season || null,
        closed: stayExclusions(sheet.conditions?.other, sheet.conditions?.blackout, line.conditions?.other, line.conditions?.blackout),
        sourceRef: sourceEntry.recordId,
        pageRef,
        excerpt: line.excerpt,
        sourceTexts: [line.days, sheet.title, ...(sheet.evidence ?? [])],
      });

      const lineBookStart = line.booking_start ?? sheet.booking_start ?? null;
      const lineBookEnd = line.booking_end ?? sheet.booking_end ?? null;
      const bookingWindowGroup = (lineBookStart || lineBookEnd)
        ? ensurePeriod({
            kind: 'BOOKING_WINDOW',
            start: lineBookStart,
            end: lineBookEnd,
            label: null,
            sourceRef: sourceEntry.recordId,
            pageRef,
            excerpt: sheet.evidence?.find(e => /đặt|booking/iu.test(e)) ?? line.excerpt,
          })
        : null;

      let dayApplicability = 'ALL_DAYS';
      let daysOfWeek = null;
      const lineBlockedReasons = [...sheetBlockedReasons];
      if (location.conflict) lineBlockedReasons.push('Trích dẫn nằm ở trang khác với trang đã ghi. Kiểm tra lại nguồn.');
      if (line.occupancyConflict) lineBlockedReasons.push('Cấu hình phòng mâu thuẫn với nhãn trong gói ăn. Kiểm tra lại tiêu đề cột.');
      if (line.wrongScope) lineBlockedReasons.push('Đã ghi ' + line.wrongScope + ' vào gói ăn. Kiểm tra lại tiêu đề cột.');
      if (benefits.length > 2000) lineBlockedReasons.push('Quyền lợi chung và riêng vượt giới hạn gói V3. Cần tách lại theo phạm vi.');
      if (conflictedPeriodGroups.has(periodGroup)) {
        lineBlockedReasons.push(conflictedPeriodGroups.get(periodGroup));
      }
      if (bookingWindowGroup && conflictedPeriodGroups.has(bookingWindowGroup)) {
        lineBlockedReasons.push(conflictedPeriodGroups.get(bookingWindowGroup));
      }
      let unspecifiedDayNote = null;
      if (line.day_type === 'weekday' || line.day_type === 'weekend') {
        dayApplicability = line.day_type === 'weekday' ? 'WEEKDAY' : 'WEEKEND';
        const normalizedDays = normalizeDaysOfWeek(line.days);
        if (normalizedDays) {
          daysOfWeek = normalizedDays;
        } else if (line.day_type === 'weekday' && sheet.weekday_days) {
          daysOfWeek = sheet.weekday_days;
          unspecifiedDayNote = 'Áp dụng từ chủ nhật đến thứ 5.';
        } else {
          // Owner decision (10/12/2026, Bước 12e): keep WEEKDAY/WEEKEND with null days_of_week as CANDIDATE
          // and preserve source wording in conditions instead of blocking.
          daysOfWeek = null;
          unspecifiedDayNote = unspecifiedDayConditionNote(line.days, line.day_type, line.excerpt);
          sheetUnspecifiedDayCount++;
          const labelSrc = cleanText(line.days, 80) && !UNSPECIFIED_DAY_PLACEHOLDER_RE.test(fold(String(line.days)))
            ? cleanText(line.days, 80)
            : (SOURCE_DAY_PHRASE_RE.exec(String(line.excerpt ?? ''))?.[0]
              || (line.day_type === 'weekday' ? 'Trong tuần/Đầu tuần' : 'Cuối tuần'));
          sheetUnspecifiedDayLabels.add(cleanText(labelSrc, 80));
        }
      }

      if (unitCheck.kind === 'unknown') {
        lineBlockedReasons.push(`Đơn vị tính "${unitCheck.raw}" chưa khớp chuẩn ROOM_NIGHT.`);
      }
      if (disputedRoomUnit(...common.notes, ...line.split.notes, sheet.conditions?.other, line.conditions?.other)) {
        lineBlockedReasons.push('Cần xác nhận giá tính theo phòng hay theo khách hoặc giường trước khi nhân số lượng.');
      }
      // No unit in the source (file or Zalo message): none read, or one the reader put in that the source does not state.
      const unitDefaulted = unitCheck.kind === 'missing'
        || (unitCheck.kind === 'room_night' && (line.issues ?? []).some(issue => UNIT_NOT_IN_CONTRACT.has(issue)));
      const defaultUnitNote = unitDefaulted ? DEFAULT_ROOM_NIGHT_NOTE : null;
      const validPrice = Number.isInteger(line.price) && line.price > 0;
      const currencyUnstated = !lineCurrency || (line.issues ?? []).some(issue => CURRENCY_NOT_IN_CONTRACT.has(issue));
      const currencyDefaulted = currencyUnstated && validPrice && line.price >= DEFAULT_VND_MIN_AMOUNT;
      const defaultCurrencyNote = currencyDefaulted ? DEFAULT_VND_NOTE : null;
      if (!lineCurrency && !currencyDefaulted) {
        lineBlockedReasons.push('Nguồn chưa ghi rõ đơn vị tiền tệ VND.');
      }

      if (!validPrice) {
        lineBlockedReasons.push('Không đọc được số tiền nguyên dương từ nguồn.');
      } else if (ambiguousRateAmount(line.excerpt, line.price)) {
        lineBlockedReasons.push('Dấu phân cách hoặc hệ số tiền chưa rõ. Kiểm tra đúng ô và đơn vị gốc.');
      }
      const confirmed = sheet.verification === 'verified';
      const remainingLineIssues = (line.issues ?? []).filter(issue => !(issue === 'stay_period_missing' && yearOnlyPeriodNotes.has(periodGroup)) &&
        !(confirmed && isSettledByReview(issue)) && !(unitDefaulted && UNIT_NOT_IN_CONTRACT.has(issue)) &&
        !(currencyDefaulted && CURRENCY_NOT_IN_CONTRACT.has(issue)));
      const onlyUnitIssues = (line.issues ?? []).length > 0 && line.issues.every(issue =>
        (unitDefaulted && UNIT_NOT_IN_CONTRACT.has(issue)) || (currencyDefaulted && CURRENCY_NOT_IN_CONTRACT.has(issue)));
      const lineNeedsReview = remainingLineIssues.length > 0
        || (!confirmed && line.status === 'needs_review' && !onlyUnitIssues && !(yearOnlyPeriodNotes.has(periodGroup) && (line.issues ?? []).includes('stay_period_missing')));
      if (lineNeedsReview) {
        lineBlockedReasons.push(remainingLineIssues.length
          ? `Dòng giá cần kiểm tra (${remainingLineIssues.join(', ')}).`
          : 'Dòng giá đang ở trạng thái cần duyệt.');
      }

      const lineTax = detectTaxAndService(line.conditions?.taxes_fees, sheet.conditions?.taxes_fees, evidenceText);
      const ownLineSegment = detectBookingSegment(line.room, line.occupancy, line.season, line.conditions?.other);
      const lineSegment = ownLineSegment !== 'UNSPECIFIED' ? ownLineSegment : sheetSegment;
      const scopedConditions = lineSegment === 'FIT' ? fitScope(line.conditions?.other, quoteMinimum) : line.conditions?.other;
      const ownMarket = detectMarketScope(line.season, scopedConditions);
      if (ownMarket.market_scope === 'UNSPECIFIED' && ownMarket.market_note) lineBlockedReasons.push(ownMarket.market_note);
      const lineMarket = ownMarket.market_scope;
      const marketScope = excluded || lineMarket === 'UNSPECIFIED' ? sourceEntry.payload.market_scope : lineMarket;
      if (!excluded && marketScope === 'FOREIGN_MARKET') lineBlockedReasons.push('Dòng giá chỉ áp dụng thị trường nước ngoài.');
      if (lineSegment === 'GIT' && (quoteMinimum || /(?:gia doan|khach doan)[^.;]{0,45}?(?:can cu|theo) bao gia/u.test(fold(scopedConditions ?? '')))) {
        lineBlockedReasons.push('Giá đoàn cần báo giá hoặc phụ lục xác nhận.');
      }
      let segmentRule = detectSegmentRule(
        lineSegment,
        ...(ownLineSegment !== 'UNSPECIFIED'
          ? [line.room, line.occupancy, line.season, scopedConditions]
          : [scopedConditions, sheet.title, sheet.conditions?.other, evidenceText]),
      );
      if (lineSegment === 'FIT' && !segmentRule && sheetLimit) segmentRule = 'Khách lẻ (FIT) 1–' + sheetLimit + ' phòng';
      const rateKind = stayOffer ? 'PROMOTIONAL' : line.day_type === 'holiday' ? 'HOLIDAY_REPLACEMENT' : 'BASE_SEASONAL';
      const holidayRule = detectHolidayRule(line.day_type, line.season, line.conditions?.blackout, sheet.conditions?.blackout,
        rateHolidayExclusion(line.conditions?.other), rateHolidayExclusion(sheet.conditions?.other),
        separateHoliday ? 'Không áp dụng cho các ngày lễ' : null, evidenceText, line.excerpt);
      const lineConditions = { ...line.split, conditions: scopedConditions };
      if (line.day_type === 'holiday' && priceBeforeSurcharge(line.season, line.conditions?.other)) {
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, 'Giá chưa gồm phụ thu ngày lễ. Cộng phụ thu trước khi báo tổng.');
      }
      const mealChoice = mealBookingVariant(line.season);
      if (mealChoice) {
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, mealChoice);
        lineBlockedReasons.push(mealChoice + ' Cần tách lựa chọn đặt ăn trước khi báo giá.');
      }
      if (!groupMeal && savedGroupDinner && lineSegment !== 'FIT') {
        const groupNote = 'Đoàn từ ' + Number(savedGroupDinner[1]) + ' phòng phải đặt bữa tối. Xác nhận số bữa và mức thu.';
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, groupNote);
        if (lineSegment === 'GIT') lineBlockedReasons.push(groupNote);
      }
      for (const note of restrictions) if (!fold(lineConditions.conditions ?? '').includes(fold(note))) {
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, note);
      }
      if (quoteMinimum && lineSegment === 'UNSPECIFIED') {
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, 'Đoàn từ ' + quoteMinimum + ' phòng cần báo giá riêng.');
        lineBlockedReasons.push('Cần xác nhận phạm vi giá dưới ngưỡng đoàn ' + quoteMinimum + ' phòng.');
      }
      if (benefits.length > 2000) lineConditions.notes.push(ownBenefits);
      if (groupMeal && lineSegment === 'GIT') {
        if (groupMeal.fitBelow) segmentRule ??= `Khách đoàn (GIT) từ ${groupMeal.minimum} phòng trở lên`;
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, groupMeal.note);
        lineBlockedReasons.push(groupMeal.note + ' Cần xác nhận tiền bữa và quan hệ với gala.');
      } else if (groupMeal?.fitBelow && lineSegment === 'FIT') {
        segmentRule ??= `Khách lẻ (FIT) dưới ${groupMeal.minimum} phòng`;
      } else if (groupMeal && ['ALL', 'UNSPECIFIED'].includes(lineSegment)) {
        // A mixed/unspecified rate must keep the group qualifier on the meal.
        lineConditions.conditions = appendConditionNote(lineConditions.conditions, groupMeal.note + ' Xác nhận tiền bữa cho đoàn.');
      }
      const yearOnlyNote = yearOnlyPeriodNotes.get(periodGroup) ?? null;
      const occupancy = cleanText(v3Occupancy(line), 100);
      const minStay = Number.isInteger(line.conditions?.min_nights) && line.conditions.min_nights > 0
        ? line.conditions.min_nights
        : stayOffer?.minNights
          ? stayOffer.minNights
          : (Number.isInteger(sheet.conditions?.min_nights) && sheet.conditions.min_nights > 0 ? sheet.conditions.min_nights : fallbackMinStay);

      const recordId = makeRecordId('rate', `${sheetSlug}_v${sheet.version}_l${line.position}`);
      let effectiveState = lineBlockedReasons.length ? 'BLOCKED' : 'CANDIDATE';
      let blockedReason = lineBlockedReasons.length ? cleanText(lineBlockedReasons.join(' '), 500) : null;
      let overlapPrevId = null;

      // Enforce no two CANDIDATE rates share identical scope in the same CSV
      if (effectiveState === 'CANDIDATE') {
        const scopeKey = JSON.stringify([
          hotelRef, roomRef, ratePlanRef, periodGroup, lineSegment,
          dayApplicability, daysOfWeek, occupancy, marketScope, rateKind, bookingWindowGroup,
        ]);
        if (seenCandidateScopes.has(scopeKey)) {
          overlapPrevId = seenCandidateScopes.get(scopeKey);
          effectiveState = 'BLOCKED';
          blockedReason = `Trùng phạm vi với dòng giá ${overlapPrevId} trong cùng tệp xuất; cần người duyệt xác nhận bản đúng.`;
        } else {
          seenCandidateScopes.set(scopeKey, recordId);
        }
      }

      const ratePayload = {
        source_ref: sourceEntry.recordId,
        page_ref: pageRef,
        source_excerpt: excerptWithNotes(line.excerpt, lineConditions.notes),
        room_ref: roomRef,
        rate_plan_ref: ratePlanRef,
        period_group: periodGroup,
        rate_kind: rateKind,
        market_scope: marketScope,
        booking_segment: lineSegment,
        segment_rule: segmentRule,
        booking_window_group: bookingWindowGroup,
        day_applicability: dayApplicability,
        days_of_week: daysOfWeek,
        holiday_rule: holidayRule,
        occupancy,
        meal_basis: mealBasis,
        currency: 'VND',
        amount: validPrice ? String(line.price) : null,
        raw_amount_text: extractRawAmount(line.excerpt, validPrice ? line.price : null),
        charge_unit: 'ROOM_NIGHT',
        tax_status: lineTax.tax_status !== 'NOT_STATED' ? lineTax.tax_status : sheetTax.tax_status,
        service_charge_status: lineTax.service_charge_status !== 'NOT_STATED' ? lineTax.service_charge_status : sheetTax.service_charge_status,
        min_stay_nights: minStay,
        conditions: cleanText(appendConditionNote(appendConditionNote(appendConditionNote(appendConditionNote(lineConditions.conditions, unspecifiedDayNote), yearOnlyNote), defaultUnitNote), defaultCurrencyNote), 2000),
        effective_state: effectiveState,
        blocked_reason: blockedReason,
      };
      // If a previous CSV export is supplied and this exact ROOM_RATE payload already existed in it,
      // preserve its prior record_id so DIMO SKIPs unchanged rates and only CREATEs changed lines.
      const prevExactId = !options.replaceRevision
        ? (options.prevRateByPayload?.get(`${hotelRef}\u0000${dumpsPayload(ratePayload)}`) ?? null)
        : null;
      const finalRecordId = prevExactId ?? recordId;
      if (effectiveState === 'CANDIDATE') {
        const scopeKey = JSON.stringify([
          hotelRef, roomRef, ratePlanRef, periodGroup, lineSegment,
          dayApplicability, daysOfWeek, occupancy, marketScope, rateKind, bookingWindowGroup,
        ]);
        if (seenCandidateScopes.get(scopeKey) === recordId) seenCandidateScopes.set(scopeKey, finalRecordId);
      }
      roomRates.push({ recordId: finalRecordId, payload: ratePayload });
      sheetRateIds.push(finalRecordId);
      sheetNotes.add(lineConditions, finalRecordId);
      // V3 has room selectors on CHARGE, but not on POLICY. Never promote a
      // room-specific clause to the entire hotel, even when the amounts match.
      const ownTerms = Object.fromEntries(Object.entries(line.conditions)
        .filter(([key, value]) => key !== 'inclusions' && value !== sheet.conditions[key]));
      if (Object.keys(ownTerms).length || line.split.held.length) extractChargesAndPoliciesFromConditions({
        conditions: ownTerms, held: line.split.held, sourceEntry, sourceSlug: sheetSlug, version: sheet.version, periodGroup,
        segment: lineSegment, excerptFallback: line.excerpt, pageRef, document: docText,
        scope: { roomRef, planRef: ratePlanRef, rateId: finalRecordId, day: dayApplicability, mealBasis,
          restricted: Boolean(bookingWindowGroup || minStay || daysOfWeek || dayApplicability !== 'ALL_DAYS'
            || effectiveState === 'BLOCKED' || marketScope !== sourceEntry.payload.market_scope || occupancy) },
      });
      if (dayApplicability !== 'ALL_DAYS' && !daysOfWeek) sheetUnspecifiedDayIds.push(finalRecordId);
      if (holidayRule === 'EXCLUDES_HOLIDAYS') sheetExcludesHolidayIds.push(finalRecordId);

      if (overlapPrevId) {
        reviewDrafts.push({
          kind: 'OVERLAP',
          severity: 'BLOCKER',
          related_records: [overlapPrevId, finalRecordId],
          subject: `Trùng phạm vi giá (${line.room})`,
          description_vi: blockedReason,
          source_values: line.excerpt,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
      } else if (effectiveState === 'BLOCKED' && !excluded) {
        reviewDrafts.push({
          kind: validPrice ? 'MISSING' : 'DATA_QUALITY',
          severity: 'BLOCKER',
          related_records: [finalRecordId],
          subject: `Dòng giá bị chặn (${line.room})`,
          description_vi: blockedReason,
          source_values: line.excerpt,
          source_ref: sourceEntry.recordId,
          page_ref: pageRef,
        });
      }
    }

    for (const { planHint, recordId, payload } of charges.slice(firstCharge)) {
      if (noStackHoliday && planHint) {
        payload.conditions = cleanText(appendConditionNote(payload.conditions, 'Phụ thu lễ Tết đã bao gồm các phụ thu khác.'), 2000);
      }
      if (payload.rate_plan_ref || !planHint || planHint === 'HOLIDAY_BUFFET') continue;
      const plans = plansByMeal.get(planHint);
      if (plans?.size === 1) payload.rate_plan_ref = [...plans][0];
      else if (payload.effective_state !== 'BLOCKED') {
        payload.effective_state = 'BLOCKED';
        payload.blocked_reason = `Chưa xác định duy nhất gói ${planHint} của khoản này trong bảng giá.`;
        reviewDrafts.push({ kind: 'SCOPE', severity: 'WARNING', related_records: [recordId],
          subject: 'Phụ thu chưa khớp gói', description_vi: payload.blocked_reason,
          source_values: payload.source_excerpt, source_ref: sourceEntry.recordId, page_ref: payload.page_ref });
      }
    }
    reviewDrafts.push(...sheetNotes.reviews(sourceEntry.recordId));

    // DIMO still sees what the source itself did not prove and that a person confirmed it.
    const settled = sheet.verification === 'verified' ? [...new Set([...(sheet.issues ?? []), ...lineIssueSet])].filter(isSettledByReview) : [];
    if (settled.length && !excluded && sheetRateIds.length) {
      reviewDrafts.push({
        kind: 'AMBIGUITY',
        severity: 'WARNING',
        related_records: [sourceEntry.recordId, ...sheetRateIds],
        subject: 'Giá do người vận hành xác nhận',
        description_vi: cleanText('Người vận hành đã so bảng giá với nguồn và xác nhận. Điểm nguồn chưa chứng minh được bằng chữ: ' +
          settled.map(issue => issue.startsWith('ai: ') ? issue.slice(4).replace(/[.\s]+$/u, '') : rateIssueLabels[issue] ?? issue).join('; ') + '.', 2000),
        source_values: cleanText(sheet.evidence?.[0] ?? sheet.title ?? sheet.file_name, 500),
        source_ref: sourceEntry.recordId,
        page_ref: 'p1',
      });
    }

    if (sheetExcludesHolidayIds.length > 0 && !sheetHasHolidayPeriod) {
      reviewDrafts.push({
        kind: 'AMBIGUITY',
        severity: 'WARNING',
        related_records: [sourceEntry.recordId, ...sheetExcludesHolidayIds],
        subject: 'Ngày lễ chưa liệt kê cụ thể',
        description_vi: "Nguồn ghi 'không áp dụng ngày lễ' nhưng chưa liệt kê cụ thể các mốc ngày lễ.",
        source_values: cleanText(sheet.evidence?.find(e => /lễ|le|holiday/iu.test(e)) ?? 'Không áp dụng ngày lễ', 500),
        source_ref: sourceEntry.recordId,
        page_ref: 'p1',
      });
    }

    if (sheetUnspecifiedDayCount > 0 && !excluded) {
      const weekend = weekendClause(docText);
      const weekendNote = weekend ? ` Nguồn${weekend.page ? ` trang ${weekend.page}` : ''} ghi: "${cleanText(weekend.text, 200)}". Hỏi khách sạn "Trong tuần" có phải là các đêm còn lại không rồi xác nhận trên bảng giá.` : '';
      reviewDrafts.push({
        kind: 'AMBIGUITY',
        severity: 'WARNING',
        related_records: [sourceEntry.recordId, ...sheetUnspecifiedDayIds],
        subject: 'Ngày trong tuần / cuối tuần chưa nêu thứ cụ thể',
        description_vi: `Tài liệu có ${sheetUnspecifiedDayCount} dòng giá phân theo đầu tuần/trong tuần/cuối tuần nhưng không ghi rõ thứ áp dụng; giữ trạng thái chờ duyệt (CANDIDATE) với days_of_week trống và nguyên văn nguồn trong conditions để sale tự chọn. Khi days_of_week trống, DIMO áp dụng giá đó cho mọi đêm, kể cả cuối tuần.${weekendNote}`,
        source_values: cleanText([...sheetUnspecifiedDayLabels].join(', '), 500),
        source_ref: sourceEntry.recordId,
        page_ref: 'p1',
      });
    }

    if (excluded) {
      reviewDrafts.push({
        kind: 'SCOPE',
        severity: 'WARNING',
        related_records: [sourceEntry.recordId, ...sheetRateIds],
        subject: `Tài liệu thị trường nước ngoài (${sheet.file_name})`,
        description_vi: sourceEntry.payload.exclusion_reason,
        source_values: cleanText(sheet.title || sheet.file_name, 500),
        source_ref: sourceEntry.recordId,
        page_ref: 'p1',
      });
    }
  }

  // 3. Process non-archived Promotions linked to this property (optional, enabled by default)
  if (options.includePromotions !== false) {
    const promos = queryPromotions(db, { limit: 200, includeExpired: true })
      .filter(p => p.property_id === property.id && !p.archived_at);
    for (const promo of promos) {
      const src = promo.sources?.[0] ?? null;
      const att = src?.attachment_id ? loadAttachmentMeta(db, src.attachment_id) : null;
      const msgRow = src?.message_id && hasTable(db, 'messages')
        ? db.prepare('SELECT id, body, sent_at FROM messages WHERE id=?').get(src.message_id)
        : null;
      const baseText = att?.doc_text || att?.ocr_text || msgRow?.body || src?.excerpt || promo.program || property.name;
      const sha = att?.sha256 && /^[0-9a-f]{64}$/u.test(att.sha256) ? att.sha256 : sha256(`promo:${promo.id}:${baseText}`);
      const sourceEntry = ensureSource({
        sha,
        filename: att?.name ?? `zalo-promo-${promo.id}.txt`,
        mediaType: att?.mime ?? 'text/plain',
        pageCount: pageCountFromText(baseText, 1),
        documentKind: 'PROMOTION',
        title: promo.program || `Ưu đãi ${property.name}`,
        sourceUrl: att ? `zl-dimo://attachment/${att.id}` : `zl-dimo://message/${src?.message_id ?? promo.id}`,
        stayFrom: promo.stay_start,
        stayTo: promo.stay_end,
        bookingFrom: promo.booking_start,
        bookingTo: promo.booking_end,
        textForDetection: [promo.program, baseText, JSON.stringify(promo.conditions ?? {})].filter(Boolean).join(' '),
        signedStatus: 'NOT_A_CONTRACT',
      });
      const promoSegment = detectBookingSegment(promo.program, baseText, promo.conditions?.other);
      const promoTax = detectTaxAndService(promo.conditions?.taxes_fees, baseText);
      const promoPeriod = ensurePeriod({
        kind: 'PROMOTION_STAY',
        start: promo.stay_start,
        end: promo.stay_end,
        label: promo.program,
        sourceRef: sourceEntry.recordId,
        pageRef: 'p1',
        excerpt: src?.excerpt || promo.program || baseText.slice(0, 200),
      });

      extractChargesAndPoliciesFromConditions({
        conditions: promo.conditions,
        sourceEntry,
        sourceSlug: `p${promo.id}`,
        version: promo.version,
        periodGroup: promoPeriod,
        segment: promoSegment,
        excerptFallback: src?.excerpt || promo.program || property.name,
        pageRef: 'p1',
      });

      const excluded = sourceEntry.payload.inclusion !== 'IMPORTABLE';
      const promoNotes = conditionNotesCollector();
      const promoUnspecifiedDayLabels = new Set();
      let promoUnspecifiedDayCount = 0;
      const promoUnspecifiedDayIds = [];
      for (let i = 0; i < (promo.rates ?? []).length; i++) {
        const rate = promo.rates[i];
        const excerpt = cleanText(src?.excerpt || `${rate.room} ${rate.price ?? ''}`, 2000);
        const cur = (rate.currency ?? promo.currency ?? '').toUpperCase();
        if (cur && cur !== 'VND') {
          reviewDrafts.push({
            kind: 'SCOPE',
            severity: 'WARNING',
            related_records: [sourceEntry.recordId],
            subject: `Ưu đãi ngoại tệ (${rate.room})`,
            description_vi: `Dòng giá ưu đãi "${rate.room}" ghi bằng ${cur}; CSV v3 chỉ hỗ trợ VND nên dòng này không được xuất (các dòng VND hợp lệ khác vẫn được duyệt bình thường).`,
            source_values: excerpt,
            source_ref: sourceEntry.recordId,
            page_ref: 'p1',
          });
          continue;
        }
        const unitCheck = classifyUnit(rate.unit);
        if (unitCheck.kind === 'per_guest') {
          reviewDrafts.push({
            kind: 'SCOPE',
            severity: 'WARNING',
            related_records: [sourceEntry.recordId],
            subject: `Đơn vị ưu đãi theo khách (${rate.room})`,
            description_vi: `Dòng giá ưu đãi "${rate.room}" tính theo "${unitCheck.raw}", không phải ROOM_NIGHT nên không được xuất (các dòng phòng/đêm hợp lệ khác vẫn được duyệt bình thường).`,
            source_values: excerpt,
            source_ref: sourceEntry.recordId,
            page_ref: 'p1',
          });
          continue;
        }

        const roomRef = registerRoom({ rawName: rate.room, sourceRef: sourceEntry.recordId, pageRef: 'p1', excerpt });
        const mealBasis = normalizeMealBasis(rate.conditions?.meal_plan, promo.conditions?.inclusions, excerpt, baseText);
        const ratePlanRef = ensureRatePlan({
          mealBasis,
          inclusions: promo.conditions?.inclusions ?? null,
          packageConditions: promo.promo_type === 'PACKAGE' ? promo.program : null,
          sourceRef: sourceEntry.recordId,
          pageRef: 'p1',
          excerpt,
        });
        const ratePeriod = ensurePeriod({
          kind: rate.conditions?.day_type === 'holiday' ? 'HOLIDAY' : 'PROMOTION_STAY',
          start: rate.stay_start ?? promo.stay_start ?? null,
          end: rate.stay_end ?? promo.stay_end ?? null,
          label: promo.program,
          sourceRef: sourceEntry.recordId,
          pageRef: 'p1',
          excerpt,
        });
        const bookGroup = (promo.booking_start || promo.booking_end)
          ? ensurePeriod({
              kind: 'BOOKING_WINDOW',
              start: promo.booking_start,
              end: promo.booking_end,
              label: null,
              sourceRef: sourceEntry.recordId,
              pageRef: 'p1',
              excerpt,
            })
          : null;

        const reasons = [];
        if (excluded) reasons.push(sourceEntry.payload.exclusion_reason);
        if (conflictedPeriodGroups.has(ratePeriod)) reasons.push(conflictedPeriodGroups.get(ratePeriod));
        if (bookGroup && conflictedPeriodGroups.has(bookGroup)) reasons.push(conflictedPeriodGroups.get(bookGroup));
        if (promo.verification === 'needs_review') reasons.push(promo.needs_review_reason || 'Ưu đãi đang ở trạng thái cần duyệt.');
        if (promo.status === 'stop_sell' || promo.status === 'cancelled') reasons.push(`Ưu đãi đang ở trạng thái ${promo.status}.`);
        if (unitCheck.kind !== 'room_night') reasons.push('Nguồn chưa ghi rõ đơn vị tính phòng/đêm.');
        const validPrice = Number.isInteger(rate.price) && rate.price > 0;
        if (!validPrice) reasons.push('Không đọc được số tiền nguyên dương từ nguồn ưu đãi.');

        let dayApp = 'ALL_DAYS';
        let dow = null;
        let promoUnspecifiedDayNote = null;
        if (rate.conditions?.day_type === 'weekday' || rate.conditions?.day_type === 'weekend') {
          dayApp = rate.conditions.day_type === 'weekday' ? 'WEEKDAY' : 'WEEKEND';
          const parsedDays = normalizeDaysOfWeek(rate.conditions?.days);
          if (parsedDays) {
            dow = parsedDays;
          } else {
            dow = null;
            promoUnspecifiedDayNote = unspecifiedDayConditionNote(rate.conditions?.days, rate.conditions.day_type, excerpt);
            promoUnspecifiedDayCount++;
            const labelSrc = cleanText(rate.conditions?.days, 80) && !UNSPECIFIED_DAY_PLACEHOLDER_RE.test(fold(String(rate.conditions.days)))
              ? cleanText(rate.conditions.days, 80)
              : (SOURCE_DAY_PHRASE_RE.exec(String(excerpt ?? ''))?.[0]
                || (rate.conditions.day_type === 'weekday' ? 'Trong tuần/Đầu tuần' : 'Cuối tuần'));
            promoUnspecifiedDayLabels.add(cleanText(labelSrc, 80));
          }
        }

        const recordId = makeRecordId('rate', `p${promo.id}_v${promo.version}_l${i + 1}`);
        const rateKind = rate.conditions?.day_type === 'holiday' ? 'HOLIDAY_REPLACEMENT' : 'PROMOTIONAL';
        const holidayRule = detectHolidayRule(rate.conditions?.day_type, promo.program, promo.conditions?.blackout, excerpt);
        const rateConditions = splitConditionNotes(rate.conditions?.other);
        let eff = reasons.length ? 'BLOCKED' : 'CANDIDATE';
        let blockedReason = reasons.length ? cleanText(reasons.join(' '), 500) : null;
        let overlapPrevId = null;

        if (eff === 'CANDIDATE') {
          const scopeKey = JSON.stringify([
            hotelRef, roomRef, ratePlanRef, ratePeriod, promoSegment,
            dayApp, dow, null, sourceEntry.payload.market_scope, rateKind, bookGroup,
          ]);
          if (seenCandidateScopes.has(scopeKey)) {
            overlapPrevId = seenCandidateScopes.get(scopeKey);
            eff = 'BLOCKED';
            blockedReason = `Trùng phạm vi với dòng giá ${overlapPrevId} trong cùng tệp xuất; cần người duyệt xác nhận.`;
          } else {
            seenCandidateScopes.set(scopeKey, recordId);
          }
        }

        const promoRatePayload = {
          source_ref: sourceEntry.recordId,
          page_ref: 'p1',
          source_excerpt: excerptWithNotes(excerpt, rateConditions.notes),
          room_ref: roomRef,
          rate_plan_ref: ratePlanRef,
          period_group: ratePeriod,
          rate_kind: rateKind,
          market_scope: sourceEntry.payload.market_scope,
          booking_segment: promoSegment,
          segment_rule: null,
          booking_window_group: bookGroup,
          day_applicability: dayApp,
          days_of_week: dow,
          holiday_rule: holidayRule,
          occupancy: null,
          meal_basis: mealBasis,
          currency: 'VND',
          amount: validPrice ? String(rate.price) : null,
          raw_amount_text: extractRawAmount(excerpt, validPrice ? rate.price : null),
          charge_unit: 'ROOM_NIGHT',
          tax_status: promoTax.tax_status,
          service_charge_status: promoTax.service_charge_status,
          min_stay_nights: Number.isInteger(promo.conditions?.min_nights) ? promo.conditions.min_nights : null,
          conditions: cleanText(appendConditionNote(appendConditionNote(rateConditions.conditions, promoUnspecifiedDayNote), yearOnlyPeriodNotes.get(ratePeriod) ?? null), 2000),
          effective_state: eff,
          blocked_reason: blockedReason,
        };
        const prevExactPromoId = !options.replaceRevision
          ? (options.prevRateByPayload?.get(`${hotelRef}\u0000${dumpsPayload(promoRatePayload)}`) ?? null)
          : null;
        const finalPromoId = prevExactPromoId ?? recordId;
        if (eff === 'CANDIDATE') {
          const scopeKey = JSON.stringify([
            hotelRef, roomRef, ratePlanRef, ratePeriod, promoSegment,
            dayApp, dow, null, sourceEntry.payload.market_scope, rateKind, bookGroup,
          ]);
          if (seenCandidateScopes.get(scopeKey) === recordId) seenCandidateScopes.set(scopeKey, finalPromoId);
        }
        roomRates.push({ recordId: finalPromoId, payload: promoRatePayload });
        promoNotes.add(rateConditions, finalPromoId);
        if (dayApp !== 'ALL_DAYS' && !dow) promoUnspecifiedDayIds.push(finalPromoId);
        if (overlapPrevId) {
          reviewDrafts.push({
            kind: 'OVERLAP',
            severity: 'BLOCKER',
            related_records: [overlapPrevId, finalPromoId],
            subject: `Trùng phạm vi ưu đãi (${rate.room})`,
            description_vi: blockedReason,
            source_values: excerpt,
            source_ref: sourceEntry.recordId,
            page_ref: 'p1',
          });
        } else if (eff === 'BLOCKED' && !excluded) {
          reviewDrafts.push({
            kind: validPrice ? 'MISSING' : 'DATA_QUALITY',
            severity: 'BLOCKER',
            related_records: [finalPromoId],
            subject: `Dòng giá ưu đãi bị chặn (${rate.room})`,
            description_vi: blockedReason,
            source_values: excerpt,
            source_ref: sourceEntry.recordId,
            page_ref: 'p1',
          });
        }
      }
      reviewDrafts.push(...promoNotes.reviews(sourceEntry.recordId));
      if (promoUnspecifiedDayCount > 0 && !excluded) {
        reviewDrafts.push({
          kind: 'AMBIGUITY',
          severity: 'WARNING',
          related_records: [sourceEntry.recordId, ...promoUnspecifiedDayIds],
          subject: 'Ngày trong tuần / cuối tuần chưa nêu thứ cụ thể',
          description_vi: `Ưu đãi có ${promoUnspecifiedDayCount} dòng giá phân theo đầu tuần/trong tuần/cuối tuần nhưng không ghi rõ thứ áp dụng; giữ trạng thái chờ duyệt (CANDIDATE) với days_of_week trống và nguyên văn nguồn trong conditions để sale tự chọn. Khi days_of_week trống, DIMO áp dụng giá đó cho mọi đêm, kể cả cuối tuần.`,
          source_values: cleanText([...promoUnspecifiedDayLabels].join(', '), 500),
          source_ref: sourceEntry.recordId,
          page_ref: 'p1',
        });
      }
    }
  }

  // 4. Process Supplier Updates (policies/surcharges captured outside rate_sheets)
  if (options.includeSupplierUpdates !== false) {
    const updates = loadSupplierUpdatesForProperty(db, property);
    for (const su of updates) {
      const rawPolicies = parse(su.policies, {});
      const normalized = normalizeRateConditions(rawPolicies);
      const suPolicies = normalized.conditions;
      if (!rawPolicies || !Object.keys(rawPolicies).length) continue;
      const baseText = su.att_doc_text || su.att_ocr_text || su.message_body || su.excerpt || su.summary || su.title || property.name;
      const sha = su.att_sha256 && /^[0-9a-f]{64}$/u.test(su.att_sha256)
        ? su.att_sha256
        : sha256(`supplier_update:${su.id}:${baseText}`);
      const docKind = su.kind === 'contract_announcement' ? 'CONTRACT' : su.kind === 'room_rate_sheet' ? 'RATE_SHEET' : 'OTHER';
      const sourceEntry = ensureSource({
        sha,
        filename: su.att_name ?? `zalo-policy-${su.id}.txt`,
        mediaType: su.att_mime ?? 'text/plain',
        pageCount: pageCountFromText(baseText, 1),
        documentKind: docKind,
        title: su.title || `Chính sách ${property.name}`,
        sourceUrl: su.attachment_id ? `zl-dimo://attachment/${su.attachment_id}` : `zl-dimo://message/${su.message_id ?? su.id}`,
        stayFrom: su.effective_from,
        stayTo: su.effective_through,
        bookingFrom: null,
        bookingTo: null,
        textForDetection: [su.title, su.summary, baseText, JSON.stringify(rawPolicies)].filter(Boolean).join(' '),
      });
      const periodGroup = (su.effective_from || su.effective_through)
        ? ensurePeriod({
            kind: 'SEASON',
            start: su.effective_from,
            end: su.effective_through,
            label: su.title,
            sourceRef: sourceEntry.recordId,
            pageRef: 'p1',
            excerpt: su.excerpt || su.title || property.name,
          })
        : null;
      const policyNotes = conditionNotesCollector();
      policyNotes.add(normalized, sourceEntry.recordId);
      reviewDrafts.push(...policyNotes.reviews(sourceEntry.recordId));
      extractChargesAndPoliciesFromConditions({
        conditions: suPolicies,
        held: normalized.held,
        sourceEntry,
        sourceSlug: `su${su.id}`,
        version: 1,
        periodGroup,
        segment: detectBookingSegment(su.title, su.summary, baseText),
        excerptFallback: su.excerpt || su.summary || su.title || property.name,
        pageRef: 'p1',
      });
    }
  }

  // Emit deferred records in clean, deterministic order
  const preserveMetaExcerpt = (recordType, recordId, payload) => {
    const prev = options.prevMetaByKey?.get(`${hotelRef}\u0000${recordType}\u0000${recordId}`);
    if (!prev) return payload;
    const sameWithoutExcerpt = dumpsPayload({ ...prev, source_excerpt: null }) === dumpsPayload({ ...payload, source_excerpt: null });
    return sameWithoutExcerpt ? { ...payload, source_excerpt: prev.source_excerpt } : payload;
  };
  for (const entry of roomEntries.values()) {
    if (entry.aliases.size) {
      entry.payload.alias_evidence = cleanText('Tên khác trong nguồn: ' + [...entry.aliases].join('; '), 500);
    }
    pushRow('ROOM_CATEGORY', entry.recordId, 'CREATE', preserveMetaExcerpt('ROOM_CATEGORY', entry.recordId, entry.payload));
  }
  for (const entry of planEntries.values()) {
    pushRow('RATE_PLAN', entry.recordId, 'CREATE', preserveMetaExcerpt('RATE_PLAN', entry.recordId, entry.payload));
  }
  for (const entry of periodEntries.values()) {
    for (const row of entry.segments ?? [entry]) {
      pushRow('PERIOD', row.recordId, 'CREATE', preserveMetaExcerpt('PERIOD', row.recordId, row.payload));
    }
  }
  for (const item of roomRates) pushRow('ROOM_RATE', item.recordId, 'CREATE', item.payload);
  for (const item of charges) pushRow('CHARGE', item.recordId, 'CREATE', item.payload);
  assignPolicyGroupCodes(policies, periodEntries);
  for (const item of policies) pushRow('POLICY', item.recordId, 'CREATE', item.payload);

  // Emit REVIEW_ITEM records with stable deterministic IDs
  const seenReviews = new Set();
  for (let i = 0; i < reviewDrafts.length; i++) {
    const rv = reviewDrafts[i];
    const validRelated = (rv.related_records ?? []).filter(id => emittedIds.has(id));
    const rvKey = `${rv.kind}|${rv.severity}|${rv.subject}|${validRelated.join(',')}`;
    if (seenReviews.has(rvKey)) continue;
    seenReviews.add(rvKey);
    const recordId = makeRecordId('rv', `${rv.kind.toLowerCase()}_${sha256(rvKey).slice(0, 10)}`);
    pushRow('REVIEW_ITEM', recordId, 'CREATE', {
      kind: rv.kind,
      severity: rv.severity,
      related_records: validRelated,
      subject: cleanText(rv.subject, 500),
      description_vi: cleanText(rv.description_vi, 3000),
      source_values: cleanText(rv.source_values, 2000),
      source_ref: rv.source_ref && emittedIds.has(rv.source_ref) ? rv.source_ref : null,
      page_ref: rv.page_ref ? cleanText(rv.page_ref, 100) : null,
    });
  }

  const gaps = [
    'ROOM_CATEGORY: bed_config, size_m2, room_count, max_adults, max_children, max_occupancy, view_note, features (zl-dimo chưa lưu bảng thông số kỹ thuật riêng theo từng hạng phòng; đang để null).',
    'SOURCE_DOCUMENT: issue_date và signed_status cho hợp đồng (zl-dimo chưa trích ngày ký / tình trạng chữ ký trên tệp; đang để null hoặc UNKNOWN).',
    'ROOM_RATE: booking_segment chi tiết (segment_rule) và tỷ lệ thuế/phí tách riêng khi nguồn chỉ ghi chung.',
    'CHARGE: from_room_ref / to_room_ref cho phụ thu nâng hạng (ROOM_UPGRADE) và danh sách hạng phòng áp dụng riêng lẻ (applies_to_rooms đang ghi ALL nếu nguồn không tách).',
    'POLICY: check-in/check-out time_value, điều kiện rút ngắn kỳ ở (SHORTENED_STAY), hoàn tiền (REFUND) và giới hạn phân phối (DISTRIBUTION_RESTRICTION) nếu nằm rải rác ngoài trường conditions.',
    'GEO & HOTEL_CORRECTION: zl-dimo chưa thu thập khẳng định hướng biển/khoảng cách biển có chứng cứ theo schema GEO hoặc đề xuất sửa trường DIMO theo HOTEL_CORRECTION.',
  ];

  if (options.replaceRevision || options.prevByHotelAndId || options.prevSourceIds) {
    const hotelKey = String(targetHotelId || hotelRef);
    const usedPrevIds = options.prevByHotelAndId?.get(hotelKey) ?? new Map();
    const prevSourceIds = options.prevSourceIds ?? new Map();
    const usedNewIds = new Set();
    const idRemap = new Map();
    const remapRef = id => idRemap.get(id) ?? id;
    const isTaken = cand => usedPrevIds.has(cand) || prevSourceIds.has(`${hotelRef}:${cand}`) || usedNewIds.has(cand);
    const mintFreshId = (baseId, payloadJson) => {
      const baseSuffix = options.replaceRevision ? `.${options.replaceRevision}` : `_r${sha256(payloadJson).slice(0, 6)}`;
      let candidate = `${baseId.slice(0, 80 - baseSuffix.length)}${baseSuffix}`;
      if (isTaken(candidate)) {
        let seq = 2;
        while (true) {
          const seqSuffix = `${baseSuffix}_${seq}`;
          const next = `${baseId.slice(0, 80 - seqSuffix.length)}${seqSuffix}`;
          if (!isTaken(next)) { candidate = next; break; }
          seq++;
        }
      }
      return candidate;
    };
    for (let idx = 0; idx < rows.length; idx++) {
      const [ver, recordType, oldId, hRef, op, payloadStr] = rows[idx];
      const payload = JSON.parse(payloadStr);
      if (payload.source_ref) payload.source_ref = remapRef(payload.source_ref);
      if (payload.same_category_as) payload.same_category_as = remapRef(payload.same_category_as);
      if (payload.room_ref) payload.room_ref = remapRef(payload.room_ref);
      if (payload.rate_plan_ref) payload.rate_plan_ref = remapRef(payload.rate_plan_ref);
      if (payload.from_room_ref) payload.from_room_ref = remapRef(payload.from_room_ref);
      if (payload.to_room_ref) payload.to_room_ref = remapRef(payload.to_room_ref);
      if (Array.isArray(payload.applies_to_rooms)) {
        payload.applies_to_rooms = payload.applies_to_rooms.map(r => (r === 'ALL' ? r : remapRef(r)));
      }
      if (Array.isArray(payload.related_records)) {
        payload.related_records = payload.related_records.map(remapRef);
      }
      const payloadJson = dumpsPayload(payload);
      const prevHit = usedPrevIds.get(oldId) ?? prevSourceIds.get(`${hRef}:${oldId}`) ?? null;
      const identical = Boolean(prevHit && prevHit.hotel_ref === hRef && prevHit.record_type === recordType && prevHit.payloadJson === payloadJson);
      const mustMintNew = Boolean(options.replaceRevision || (prevHit && !identical) || usedNewIds.has(oldId));
      const finalId = mustMintNew ? mintFreshId(oldId, payloadJson) : oldId;
      if (finalId !== oldId) idRemap.set(oldId, finalId);
      usedNewIds.add(finalId);
      rows[idx] = [ver, recordType, finalId, hRef, op, payloadJson];
    }
  }

  return { preErrors: [], rows, hotelRef, targetHotelId, expectedName, gaps };
}

const REPLACEMENT_TYPE_LABELS_VI = Object.freeze({
  ROOM_RATE: 'Giá phòng',
  CHARGE: 'Phụ thu',
  POLICY: 'Chính sách',
});

function formatAmountVi(amount) {
  if (amount === null || amount === undefined || amount === '') return null;
  const str = String(amount).trim();
  const m = str.match(/^(-?)(\d+)(?:\.(\d+))?$/u);
  if (!m) return str;
  const intFormatted = m[2].replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
  return `${m[1]}${intFormatted}${m[3] ? ',' + m[3] : ''}`;
}

function formatPeriodVi(periodPayload, groupCode) {
  if (!periodPayload) return groupCode || 'Toàn bộ hiệu lực';
  const label = cleanText(periodPayload.label, 200);
  const raw = cleanText(periodPayload.raw_text, 200);
  if (label && raw && !label.includes(raw)) return `${label} (${raw})`;
  return label || raw || groupCode || 'Toàn bộ hiệu lực';
}

function replacementScopeKey(rec) {
  const p = rec.payload ?? {};
  if (rec.record_type === 'ROOM_RATE') {
    return JSON.stringify([
      'ROOM_RATE', rec.hotel_ref, p.room_ref, p.rate_plan_ref, p.period_group, p.booking_segment,
      p.day_applicability, p.days_of_week, p.occupancy, p.market_scope, p.rate_kind, p.booking_window_group,
    ]);
  }
  if (rec.record_type === 'CHARGE') {
    const rooms = Array.isArray(p.applies_to_rooms) ? [...p.applies_to_rooms].sort() : [];
    return JSON.stringify([
      'CHARGE', rec.hotel_ref, p.charge_type, rooms, p.from_room_ref, p.to_room_ref,
      p.rate_plan_ref, p.period_group, p.booking_segment, p.day_applicability, p.age_min, p.age_max,
    ]);
  }
  if (rec.record_type === 'POLICY') {
    return JSON.stringify([
      'POLICY', rec.hotel_ref, p.policy_type, p.group_code, p.rate_plan_ref, p.period_group,
      p.booking_segment, p.day_applicability, p.days_before_min, p.days_before_max, p.age_min, p.age_max,
    ]);
  }
  return null;
}

function looseChargePolicyKey(rec) {
  const p = rec.payload ?? {};
  if (rec.record_type === 'CHARGE') {
    const rooms = Array.isArray(p.applies_to_rooms) ? [...p.applies_to_rooms].sort() : [];
    return JSON.stringify(['CHARGE', rec.hotel_ref, p.charge_type, rooms, p.period_group, p.booking_segment, p.day_applicability]);
  }
  if (rec.record_type === 'POLICY') {
    return JSON.stringify(['POLICY', rec.hotel_ref, p.policy_type, p.period_group, p.booking_segment, p.day_applicability]);
  }
  return null;
}

function formatRecordValueVi(rec) {
  const p = rec.payload ?? {};
  if (rec.record_type === 'ROOM_RATE') {
    if (p.amount !== null && p.amount !== undefined) return formatAmountVi(p.amount);
    return p.raw_amount_text ? `Bị chặn (${p.raw_amount_text})` : 'Bị chặn';
  }
  if (rec.record_type === 'CHARGE') {
    if (p.amount !== null && p.amount !== undefined) return formatAmountVi(p.amount);
    if (p.percent !== null && p.percent !== undefined) return `${p.percent}%`;
    return p.raw_amount_text || 'Bị chặn';
  }
  if (rec.record_type === 'POLICY') {
    return cleanText(p.normalized_rule_vi, 240) || '—';
  }
  return '—';
}

function formatReplacementRoomVi(rec, roomNames) {
  const p = rec.payload ?? {};
  const lookup = ref => roomNames.get(`${rec.hotel_ref}\u0000${ref}`) ?? ref;
  if (rec.record_type === 'ROOM_RATE') return lookup(p.room_ref);
  if (rec.record_type === 'CHARGE') {
    if (p.from_room_ref && p.to_room_ref) return `${lookup(p.from_room_ref)} → ${lookup(p.to_room_ref)}`;
    if (Array.isArray(p.applies_to_rooms) && p.applies_to_rooms.length) {
      if (p.applies_to_rooms.length === 1 && p.applies_to_rooms[0] === 'ALL') return 'Tất cả hạng phòng';
      return p.applies_to_rooms.map(r => (r === 'ALL' ? 'Tất cả hạng phòng' : lookup(r))).join(', ');
    }
    return 'Tất cả hạng phòng';
  }
  return 'Toàn khách sạn';
}

function parseRecordsInput(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === 'string' && input.trim()) return parseRows(parseCsvText(input.replace(/^\uFEFF/u, ''))).records;
  return [];
}

function collectReplacementMeta(list) {
  const hotelNames = new Map();
  const hotelTargets = new Map();
  const roomNames = new Map();
  const originalRoomNames = new Map();
  const roomCanonicals = new Map();
  const periodMap = new Map();
  const periodIntervals = new Map();
  const periodKinds = new Map();
  const splitGroups = new Set();
  const periodLabelSets = new Map();
  for (const r of list) {
    if (r.record_type === 'HOTEL_LINK') {
      if (r.payload?.expected_name) hotelNames.set(r.hotel_ref, r.payload.expected_name);
      if (r.payload?.target_hotel_id !== undefined && r.payload?.target_hotel_id !== null && r.payload?.target_hotel_id !== '') {
        hotelTargets.set(r.hotel_ref, String(r.payload.target_hotel_id));
      }
    } else if (r.record_type === 'ROOM_CATEGORY') {
      const key = `${r.hotel_ref}\u0000${r.record_id}`;
      const norm = r.payload?.normalized_name || r.payload?.original_name || r.record_id;
      const orig = r.payload?.original_name || r.payload?.normalized_name || 'Hạng phòng chưa có tên';
      roomNames.set(key, norm);
      originalRoomNames.set(key, orig);
      roomCanonicals.set(key, roomCanonicalKey(orig) || roomCanonicalKey(norm));
    } else if (r.record_type === 'PERIOD' && r.payload?.group_code) {
      // A period split into rows of one group_code reads as its parts: "01/11/2026 – 23/12/2026; 25/12/2026 – 30/12/2026".
      const key = `${r.hotel_ref}\u0000${r.payload.group_code}`;
      const prev = splitGroups.has(key) ? periodMap.get(key) : null;
      let labelSet = periodLabelSets.get(key);
      if (!labelSet) {
        labelSet = new Set();
        periodLabelSets.set(key, labelSet);
      }
      const lbl = r.payload.label ?? null;
      if (prev) {
        const nextLabel = (lbl && !labelSet.has(lbl)) ? `${prev.label}; ${lbl}` : prev.label;
        periodMap.set(key, { ...prev, label: nextLabel, start_date: null, end_date: null });
      } else {
        periodMap.set(key, r.payload);
      }
      if (lbl) labelSet.add(lbl);
      splitGroups.add(key);
      if (r.payload.kind) periodKinds.set(key, r.payload.kind);
      if (r.payload.start_date || r.payload.end_date) {
        const listOfBounds = periodIntervals.get(key) ?? [];
        listOfBounds.push({
          start: r.payload.start_date ?? '0000-01-01',
          end: r.payload.end_date ?? '9999-12-31',
        });
        periodIntervals.set(key, listOfBounds);
      }
    }
  }
  return { hotelNames, hotelTargets, roomNames, originalRoomNames, roomCanonicals, periodMap, periodIntervals, periodKinds };
}

function intervalsOverlap(aList, bList) {
  for (const a of aList) {
    for (const b of bList) {
      if (a.start <= b.end && b.start <= a.end) return true;
    }
  }
  return false;
}

function isBlockedRackRate(rec) {
  if (rec?.record_type !== 'ROOM_RATE') return false;
  const p = rec.payload ?? {};
  return p.effective_state === 'BLOCKED'
    && /\b(?:công bố|rack|niêm yết)\b/iu.test(p.blocked_reason ?? p.conditions ?? p.source_excerpt ?? '');
}

function semanticMatches(oldRec, currRec, prevMeta, currMeta) {
  if (oldRec.record_type !== currRec.record_type) return false;
  const oldTarget = prevMeta.hotelTargets.get(oldRec.hotel_ref);
  const currTarget = currMeta.hotelTargets.get(currRec.hotel_ref);
  if (oldTarget && currTarget) {
    if (oldTarget !== currTarget) return false;
  } else if (oldRec.hotel_ref !== currRec.hotel_ref) {
    return false;
  }
  const op = oldRec.payload ?? {};
  const np = currRec.payload ?? {};
  if (oldRec.record_type === 'ROOM_RATE') {
    if (isBlockedRackRate(oldRec) && np.effective_state === 'CANDIDATE') return false;
    const oldCanon = prevMeta.roomCanonicals.get(`${oldRec.hotel_ref}\u0000${op.room_ref}`) ?? '';
    const newCanon = currMeta.roomCanonicals.get(`${currRec.hotel_ref}\u0000${np.room_ref}`) ?? '';
    if (!oldCanon || oldCanon !== newCanon) return false;
    if ((op.meal_basis ?? 'UNSPECIFIED') !== (np.meal_basis ?? 'UNSPECIFIED')) return false;
    const oldKindRate = op.rate_kind ?? 'BASE_SEASONAL';
    const newKindRate = np.rate_kind ?? 'BASE_SEASONAL';
    const compatibleKind = oldKindRate === newKindRate
      || (oldKindRate === 'HOLIDAY_REPLACEMENT' && (newKindRate === 'BASE_SEASONAL' || newKindRate === 'PROMOTIONAL'))
      || (newKindRate === 'HOLIDAY_REPLACEMENT' && (oldKindRate === 'BASE_SEASONAL' || oldKindRate === 'PROMOTIONAL'))
      || ((oldKindRate === 'BASE_SEASONAL' || oldKindRate === 'PROMOTIONAL')
        && (newKindRate === 'BASE_SEASONAL' || newKindRate === 'PROMOTIONAL')
        && currRec.record_id.startsWith(oldRec.record_id));
    if (!compatibleKind) return false;
    const oldMarket = op.market_scope ?? 'UNSPECIFIED';
    const newMarket = np.market_scope ?? 'UNSPECIFIED';
    if (oldMarket !== 'UNSPECIFIED' && newMarket !== 'UNSPECIFIED' && oldMarket !== newMarket) return false;
    if ((op.day_applicability ?? 'ALL_DAYS') !== (np.day_applicability ?? 'ALL_DAYS')) return false;
    const normDow = v => (v ? (normalizeDaysOfWeek(v) ?? (UNSPECIFIED_DAY_PLACEHOLDER_RE.test(fold(String(v))) ? null : String(v).trim())) : null);
    if (normDow(op.days_of_week) !== normDow(np.days_of_week)) return false;
    if (op.occupancy && np.occupancy && op.occupancy !== np.occupancy) return false;
    const oldKey = `${oldRec.hotel_ref}\u0000${op.period_group ?? ''}`;
    const newKey = `${currRec.hotel_ref}\u0000${np.period_group ?? ''}`;
    const oldBounds = prevMeta.periodIntervals.get(oldKey) ?? [];
    const newBounds = currMeta.periodIntervals.get(newKey) ?? [];
    if (oldBounds.length && newBounds.length) return intervalsOverlap(oldBounds, newBounds);
    const oldKind = prevMeta.periodKinds.get(oldKey) ?? null;
    const newKind = currMeta.periodKinds.get(newKey) ?? null;
    if (oldKind === 'HOLIDAY' || newKind === 'HOLIDAY') return oldKind === newKind;
    return true;
  }
  if (oldRec.record_type === 'CHARGE') {
    const typeA = op.charge_type ?? null;
    const typeB = np.charge_type ?? null;
    const extraGroup = new Set(['EXTRA_BED', 'EXTRA_PERSON', 'EXTRA_ADULT']);
    const sameAmount = op.amount && np.amount && String(op.amount) === String(np.amount);
    const sameType = typeA === typeB
      || (extraGroup.has(typeA) && extraGroup.has(typeB) && sameAmount)
      || ((typeA === 'OTHER_SERVICE' || typeB === 'OTHER_SERVICE') && sameAmount);
    if (!sameType) return false;
    if (sameAmount) return true;
    return (op.age_min ?? null) === (np.age_min ?? null)
      && (op.age_max ?? null) === (np.age_max ?? null);
  }
  if (oldRec.record_type === 'POLICY') {
    return (op.policy_type ?? null) === (np.policy_type ?? null);
  }
  return false;
}

export function buildReplacementList(previousInput, currentInput) {
  const prevRecords = parseRecordsInput(previousInput);
  const currRecords = parseRecordsInput(currentInput);
  if (!prevRecords.length || !currRecords.length) return [];

  const prevMeta = collectReplacementMeta(prevRecords);
  const currMeta = collectReplacementMeta(currRecords);

  const TARGET_TYPES = new Set(['ROOM_RATE', 'CHARGE', 'POLICY']);
  const idKey = r => `${r.hotel_ref}\u0000${r.record_type}\u0000${r.record_id}`;
  const prevIdSet = new Set(prevRecords.filter(r => TARGET_TYPES.has(r.record_type)).map(idKey));
  const currIdSet = new Set(currRecords.filter(r => TARGET_TYPES.has(r.record_type)).map(idKey));

  const removedByScope = new Map();
  const removedList = [];
  for (const r of prevRecords) {
    if (!TARGET_TYPES.has(r.record_type) || currIdSet.has(idKey(r))) continue;
    removedList.push(r);
    const key = replacementScopeKey(r);
    if (!key) continue;
    let bucket = removedByScope.get(key);
    if (!bucket) { bucket = []; removedByScope.set(key, bucket); }
    bucket.push(r);
  }

  const addedList = currRecords.filter(r => TARGET_TYPES.has(r.record_type) && !prevIdSet.has(idKey(r)));
  const consumedPrev = new Set();
  const matchedCurr = new Set();
  const pairs = [];

  for (const currRec of addedList) {
    const key = replacementScopeKey(currRec);
    const bucket = key ? removedByScope.get(key) : null;
    if (!bucket || !bucket.length) continue;
    const isCandidate = currRec.payload?.effective_state === 'CANDIDATE';
    const avail = bucket.filter(oldRec => !consumedPrev.has(idKey(oldRec)) && !(isCandidate && isBlockedRackRate(oldRec)));
    if (!avail.length) continue;
    const stripRevisionSuffix = id => String(id ?? '').replace(/\.r\d+[a-z0-9_]*$/iu, '');
    const currBaseId = stripRevisionSuffix(currRec.record_id);
    const pick = avail.find(oldRec => (oldRec.payload?.effective_state ?? null) === (currRec.payload?.effective_state ?? null)
        && (currRec.record_id.startsWith(oldRec.record_id) || stripRevisionSuffix(oldRec.record_id) === currBaseId))
      ?? avail.find(oldRec => currRec.record_id.startsWith(oldRec.record_id) || stripRevisionSuffix(oldRec.record_id) === currBaseId)
      ?? avail.find(oldRec => (oldRec.payload?.effective_state ?? null) === (currRec.payload?.effective_state ?? null)
        && oldRec.payload?.source_ref && currRec.payload?.source_ref?.startsWith(oldRec.payload.source_ref))
      ?? avail.find(oldRec => oldRec.payload?.source_ref && currRec.payload?.source_ref?.startsWith(oldRec.payload.source_ref))
      ?? avail.find(oldRec => (oldRec.payload?.effective_state ?? null) === (currRec.payload?.effective_state ?? null))
      ?? avail[0];
    matchedCurr.add(idKey(currRec));
    consumedPrev.add(idKey(pick));
    pairs.push([pick, currRec]);
  }

  // Fallback for CHARGE/POLICY whose threshold/boundary changed (e.g., cancellation days or child age band)
  // only when a single removed record and a single added record share the same subtype + period + segment.
  const looseOld = new Map();
  for (const oldRec of removedList) {
    if (consumedPrev.has(idKey(oldRec)) || oldRec.record_type === 'ROOM_RATE') continue;
    const k = looseChargePolicyKey(oldRec);
    if (!k) continue;
    let b = looseOld.get(k);
    if (!b) { b = []; looseOld.set(k, b); }
    b.push(oldRec);
  }
  const looseNew = new Map();
  for (const currRec of addedList) {
    if (matchedCurr.has(idKey(currRec)) || currRec.record_type === 'ROOM_RATE') continue;
    const k = looseChargePolicyKey(currRec);
    if (!k) continue;
    let b = looseNew.get(k);
    if (!b) { b = []; looseNew.set(k, b); }
    b.push(currRec);
  }
  for (const [k, newBucket] of looseNew.entries()) {
    const oldBucket = looseOld.get(k);
    if (oldBucket?.length === 1 && newBucket.length === 1) {
      consumedPrev.add(idKey(oldBucket[0]));
      matchedCurr.add(idKey(newBucket[0]));
      pairs.push([oldBucket[0], newBucket[0]]);
    }
  }

  // Cross-source semantic fallback: matches records for the same target hotel even when hotel_ref,
  // room_ref or split period_group differ (e.g. legacy RECONCILE_FINAL CSV vs zl-dimo v3 export).
  for (const oldRec of removedList) {
    if (consumedPrev.has(idKey(oldRec))) continue;
    const candidates = addedList.filter(currRec => semanticMatches(oldRec, currRec, prevMeta, currMeta));
    if (!candidates.length) continue;
    const stripRevisionSuffix = id => String(id ?? '').replace(/\.r\d+[a-z0-9_]*$/iu, '');
    const oldBaseId = stripRevisionSuffix(oldRec.record_id);
    const pick = candidates.find(currRec => !matchedCurr.has(idKey(currRec)) && stripRevisionSuffix(currRec.record_id) === oldBaseId)
      ?? candidates.find(currRec => !matchedCurr.has(idKey(currRec)));
    if (!pick) continue;
    consumedPrev.add(idKey(oldRec));
    matchedCurr.add(idKey(pick));
    pairs.push([oldRec, pick]);
  }

  return pairs.map(([oldRec, currRec]) => {
    const p = currRec.payload ?? {};
    const dayApp = p.day_applicability ?? 'ALL_DAYS';
    const dow = p.days_of_week ?? null;
    let oldValue = formatRecordValueVi(oldRec);
    let newValue = formatRecordValueVi(currRec);
    if (oldValue === newValue && oldRec.payload?.effective_state !== currRec.payload?.effective_state) {
      oldValue = `${oldValue} (${statusText(oldRec.payload?.effective_state)})`;
      newValue = `${newValue} (${statusText(currRec.payload?.effective_state)})`;
    }
    // What the operator sees on DIMO's contract tab for each row: room as written in the file, period, price.
    const screenLine = (rec, meta) => ({
      room: replacementRoomOnDimo(rec, meta.originalRoomNames),
      period: replacementPeriodOnDimo(rec, meta.periodMap),
      price: replacementPriceOnDimo(rec),
    });
    return {
      record_type: currRec.record_type,
      record_type_label: REPLACEMENT_TYPE_LABELS_VI[currRec.record_type] ?? currRec.record_type,
      hotel_ref: currRec.hotel_ref,
      hotel_name: currMeta.hotelNames.get(currRec.hotel_ref) ?? prevMeta.hotelNames.get(oldRec.hotel_ref) ?? currRec.hotel_ref,
      old_record_id: oldRec.record_id,
      new_record_id: currRec.record_id,
      room: formatReplacementRoomVi(currRec, currMeta.roomNames),
      period: formatPeriodVi(p.period_group ? currMeta.periodMap.get(`${currRec.hotel_ref}\u0000${p.period_group}`) : null, p.period_group),
      day_applicability: dayApp,
      days_of_week: dow,
      day_type: dow ? `${dayApp} (${dow})` : dayApp,
      old_value: oldValue,
      new_value: newValue,
      old_line: screenLine(oldRec, prevMeta),
      new_line: screenLine(currRec, currMeta),
    };
  });
}

// Room as DIMO shows it: the original name in the file; charges name the rooms they apply to.
function replacementRoomOnDimo(rec, originalRoomNames) {
  const p = rec.payload ?? {};
  const lookup = ref => originalRoomNames.get(`${rec.hotel_ref}\u0000${ref}`) ?? 'Hạng phòng chưa có tên';
  if (rec.record_type === 'ROOM_RATE') return lookup(p.room_ref);
  if (rec.record_type === 'CHARGE') {
    const kind = REPLACEMENT_TYPE_LABELS_VI.CHARGE + (p.source_excerpt ? ' "' + cleanText(p.source_excerpt, 80) + '"' : '');
    if (p.from_room_ref && p.to_room_ref) return `${kind} · ${lookup(p.from_room_ref)} → ${lookup(p.to_room_ref)}`;
    const rooms = Array.isArray(p.applies_to_rooms) ? p.applies_to_rooms : [];
    const names = rooms.filter(r => r !== 'ALL' && r !== 'UNSPECIFIED').map(lookup);
    return `${kind} · ${names.length ? names.join(', ') : 'tất cả hạng phòng'}`;
  }
  return 'Toàn khách sạn';
}

// Period as DIMO shows it: the period name, with "dd/mm/yyyy – dd/mm/yyyy" when the dates are known, and the days it covers.
function replacementPeriodOnDimo(rec, periodMap) {
  const p = rec.payload ?? {};
  const period = p.period_group ? periodMap.get(`${rec.hotel_ref}\u0000${p.period_group}`) : null;
  const label = cleanText(period?.label, 200) || cleanText(period?.raw_text, 200) || 'Toàn bộ thời gian hiệu lực';
  const start = dateText(period?.start_date);
  const end = dateText(period?.end_date);
  const dates = start && end ? `${start} – ${end}` : start ? `từ ${start}` : end ? `đến ${end}` : '';
  const shown = dates && !(start && label.includes(start)) ? `${label} · ${dates}` : label;
  const days = p.day_applicability && p.day_applicability !== 'ALL_DAYS'
    ? statusText(p.day_applicability) + (p.days_of_week ? ' (' + daysText(p.days_of_week) + ')' : '') : '';
  return [shown, days].filter(Boolean).join(' · ');
}

// Price as DIMO shows it: "1.500.000 ₫", with the wording in the file after "nguồn:".
function replacementPriceOnDimo(rec) {
  const p = rec.payload ?? {};
  if (rec.record_type === 'POLICY') return cleanText(p.normalized_rule_vi, 240) || 'Chưa có nội dung';
  const source = cleanText(p.raw_amount_text, 120);
  const sourceNote = source ? ` (nguồn: ${source})` : '';
  if (p.amount !== null && p.amount !== undefined && p.amount !== '') return moneyText(p.amount) + sourceNote;
  if (p.percent !== null && p.percent !== undefined && p.percent !== '') return `${p.percent}%` + sourceNote;
  return 'Chưa đọc được giá' + sourceNote;
}

export function replacementsFilenameFor(csvFilename) {
  if (!csvFilename) return null;
  const str = String(csvFilename);
  return /\.csv$/iu.test(str) ? str.replace(/\.csv$/iu, '-thay-the.md') : `${str}-thay-the.md`;
}

function mdCell(value) {
  return String(value ?? '—').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

export function formatReplacementsMarkdown(
  replacements,
  {
    csvFilename = null,
    currentRecords = null,
    previousRecords = null,
    rejectedSources = null,
    untouchedSources = null,
    unmatchedItems = null,
    bulkRejectNote = null,
  } = {},
) {
  // Rows the caller lists as dropped on purpose are never shown as replaced, even if matching paired them.
  const explicitUnmatchedIds = new Set(
    (Array.isArray(unmatchedItems) ? unmatchedItems : []).filter(u => u?.old_record_id && !u.omit).map(u => u.old_record_id),
  );
  const list = (Array.isArray(replacements) ? replacements : []).filter(x => !explicitUnmatchedIds.has(x.old_record_id));
  const curr = parseRecordsInput(currentRecords);
  const prev = parseRecordsInput(previousRecords);
  // Old rows re-sent with the same record_id are kept (DIMO skips them), so they are never "rejected without replacement".
  const currIds = new Set(curr.map(r => r.record_id));

  const TARGET_TYPES = new Set(['ROOM_RATE', 'CHARGE', 'POLICY']);
  const prevDocs = prev.filter(r => r.record_type === 'SOURCE_DOCUMENT');
  const prevDocById = new Map(prevDocs.map(d => [d.record_id, d]));
  const formatSourceId = doc => `${doc.hotel_ref}:${doc.record_id}`;

  const matchedOldIds = new Set(list.map(x => x.old_record_id).filter(Boolean));
  const matchedOldSourceRefs = new Set();
  for (const rec of prev) {
    if (matchedOldIds.has(rec.record_id) && rec.payload?.source_ref) {
      matchedOldSourceRefs.add(rec.payload.source_ref);
    }
  }

  let rejectedDocsList = [];
  if (Array.isArray(rejectedSources)) {
    rejectedDocsList = rejectedSources.map(item => {
      if (typeof item === 'string') {
        const bareId = item.includes(':') ? item.split(':').slice(1).join(':') : item;
        const doc = prevDocById.get(bareId);
        return {
          record_id: doc?.record_id ?? bareId,
          source_id: doc ? formatSourceId(doc) : item,
          filename: doc?.payload?.filename ?? '—',
          document_kind: doc?.payload?.document_kind ?? '—',
          reason: null,
        };
      }
      const doc = item.record_id ? prevDocById.get(item.record_id) : null;
      return {
        record_id: item.record_id ?? doc?.record_id ?? null,
        source_id: item.source_id ?? (doc ? formatSourceId(doc) : item.record_id ?? '—'),
        filename: item.filename ?? doc?.payload?.filename ?? '—',
        document_kind: item.document_kind ?? doc?.payload?.document_kind ?? '—',
        reason: item.reason ?? null,
      };
    });
  } else if (prevDocs.length && matchedOldSourceRefs.size) {
    rejectedDocsList = prevDocs
      .filter(d => matchedOldSourceRefs.has(d.record_id))
      .map(d => ({
        record_id: d.record_id,
        source_id: formatSourceId(d),
        filename: d.payload?.filename ?? '—',
        document_kind: d.payload?.document_kind ?? '—',
        reason: null,
      }));
  }
  const rejectedDocIds = new Set(rejectedDocsList.map(d => d.record_id).filter(Boolean));

  let untouchedDocsList = [];
  if (Array.isArray(untouchedSources)) {
    untouchedDocsList = untouchedSources.map(item => {
      if (typeof item === 'string') {
        const bareId = item.includes(':') ? item.split(':').slice(1).join(':') : item;
        const doc = prevDocById.get(bareId);
        return {
          source_id: doc ? formatSourceId(doc) : item,
          filename: doc?.payload?.filename ?? '—',
          inclusion: doc?.payload?.inclusion ?? '—',
          note: doc?.payload?.exclusion_reason ?? 'Không thuộc phạm vi thay thế đợt này.',
        };
      }
      const doc = item.record_id ? prevDocById.get(item.record_id) : null;
      return {
        source_id: item.source_id ?? (doc ? formatSourceId(doc) : item.record_id ?? '—'),
        filename: item.filename ?? doc?.payload?.filename ?? '—',
        inclusion: item.inclusion ?? doc?.payload?.inclusion ?? '—',
        note: item.note ?? doc?.payload?.exclusion_reason ?? 'Không thuộc phạm vi thay thế đợt này.',
      };
    });
  } else if (prevDocs.length && rejectedDocIds.size) {
    untouchedDocsList = prevDocs
      .filter(d => !rejectedDocIds.has(d.record_id))
      .map(d => ({
        source_id: formatSourceId(d),
        filename: d.payload?.filename ?? '—',
        inclusion: d.payload?.inclusion ?? '—',
        note: d.payload?.exclusion_reason ?? 'Giữ nguyên, không từ chối tài liệu này.',
      }));
  }

  const currReviewsById = new Map(
    curr.filter(r => r.record_type === 'REVIEW_ITEM').map(r => [r.record_id, r]),
  );
  const customUnmatchedById = new Map();
  if (Array.isArray(unmatchedItems)) {
    for (const u of unmatchedItems) {
      if (u?.old_record_id) customUnmatchedById.set(u.old_record_id, u);
    }
  }

  const prevById = new Map(prev.map(r => [r.record_id, r]));
  const prevMeta = prev.length ? collectReplacementMeta(prev) : null;
  const currReviews = [...currReviewsById.values()];
  const guessReviewRef = oldRec => {
    const p = oldRec.payload ?? {};
    if (p.policy_type === 'RATE_ADJUSTMENT' || /\b(early\s*bird|eb|last\s*minute|stay\s*\d+|long\s*stay|giảm|khuyến\s*mãi|ưu\s*đãi)\b/iu.test(p.normalized_rule_vi ?? '')) {
      const hit = currReviews.find(rv => rv.payload?.kind === 'MISSING' && /ưu đãi|early\s*bird|chưa nhập/iu.test(rv.payload?.subject ?? ''));
      if (hit) return `\`${hit.record_id}\` (${hit.payload.kind}: ${hit.payload.subject})`;
    }
    if (p.effective_state === 'BLOCKED' && /\b(công bố|rack|niêm yết)\b/iu.test(p.blocked_reason ?? p.conditions ?? p.source_excerpt ?? '')) {
      return 'Không có `REVIEW_ITEM` (không nhập giá công bố/rack theo quy tắc bước 11)';
    }
    return 'Không có `REVIEW_ITEM` tương ứng';
  };
  const guessReason = oldRec => {
    const p = oldRec.payload ?? {};
    if (oldRec.record_type === 'POLICY' && p.policy_type === 'RATE_ADJUSTMENT') {
      return 'Ưu đãi giảm giá / điều chỉnh giá không xuất thành dòng chính sách cạnh tranh; chuyển thành `REVIEW_ITEM` `MISSING`.';
    }
    if (p.effective_state === 'BLOCKED') {
      return cleanText(p.blocked_reason, 220) || 'Dòng đang bị chặn ở bản cũ, không nhập lại.';
    }
    return 'Không xuất lại trong tệp mới; bị từ chối khi từ chối cả tài liệu cũ.';
  };
  const hydrateUnmatched = (u, oldRec) => {
    if (!oldRec) return u;
    const doc = prevDocById.get(oldRec.payload?.source_ref);
    const roomTxt = prevMeta ? replacementRoomOnDimo(oldRec, prevMeta.originalRoomNames) : null;
    const periodTxt = prevMeta ? replacementPeriodOnDimo(oldRec, prevMeta.periodMap) : null;
    const priceTxt = replacementPriceOnDimo(oldRec);
    const rvObj = u?.review_item_id ? currReviewsById.get(u.review_item_id) : null;
    const reviewNote = u?.review_item_note
      ?? (rvObj ? `\`${rvObj.record_id}\` (${rvObj.payload?.kind}: ${rvObj.payload?.subject})` : guessReviewRef(oldRec));
    return {
      record_type_label: u?.record_type_label ?? (REPLACEMENT_TYPE_LABELS_VI[oldRec.record_type] || oldRec.record_type),
      old_record_id: u?.old_record_id ?? oldRec.record_id,
      source_id: u?.source_id ?? (doc ? formatSourceId(doc) : oldRec.payload?.source_ref ?? '—'),
      summary: u?.summary ?? [roomTxt, periodTxt, priceTxt].filter(Boolean).join(' · '),
      reason: u?.reason ?? guessReason(oldRec),
      review_item_note: reviewNote,
    };
  };

  let autoUnmatched = [];
  if (prev.length && rejectedDocIds.size) {
    for (const oldRec of prev) {
      if (!TARGET_TYPES.has(oldRec.record_type)) continue;
      if (matchedOldIds.has(oldRec.record_id)) continue;
      if (currIds.has(oldRec.record_id)) continue;
      if (!rejectedDocIds.has(oldRec.payload?.source_ref)) continue;
      const custom = customUnmatchedById.get(oldRec.record_id);
      if (custom?.omit) continue;
      autoUnmatched.push(hydrateUnmatched(custom, oldRec));
      customUnmatchedById.delete(oldRec.record_id);
    }
  }
  const extraUnmatched = [...customUnmatchedById.values()]
    .filter(u => !u?.omit)
    .map(u => hydrateUnmatched(u, prevById.get(u.old_record_id)));
  const unmatchedList = [...autoUnmatched, ...extraUnmatched];

  if (!list.length && !curr.length && !unmatchedList.length && !rejectedDocsList.length) return null;

  const lines = [
    '# Dòng cũ cần từ chối trên DIMO',
    '',
  ];
  if (csvFilename) lines.push(`- Tệp CSV mới: \`${csvFilename}\``);
  else lines.push('- Tệp CSV mới: **Không xuất tệp CSV thay thế** (chỉ từ chối dữ liệu cũ)');
  lines.push(`- Số dòng cần đối chiếu thay thế: **${list.length}**`);
  if (rejectedDocsList.length || prev.length) {
    lines.push(`- Số dòng cũ bị từ chối theo tài liệu cũ (không có dòng thay thế): **${unmatchedList.length}**`);
  }
  lines.push('');
  lines.push(bulkRejectNote
    ? `> Lưu ý: ${bulkRejectNote}`
    : '> Lưu ý: Sau khi nhập tệp CSV mới và duyệt đủ dòng giá hợp lệ mới trên DIMO, dùng nút **"Từ chối cả tài liệu này"** cho các tài liệu cũ bên dưới (chỉ bấm sau khi đã duyệt giá mới). Riêng hạng phòng cũ còn được tài liệu khác sử dụng sẽ được DIMO tự giữ lại.');
  lines.push('');

  if (rejectedDocsList.length || prev.length) {
    lines.push(`## Tài liệu cũ cần từ chối (${rejectedDocsList.length})`);
    lines.push('');
    if (rejectedDocsList.length) {
      lines.push('| STT | `source_id` | Tên tệp gốc | Loại tài liệu | Ghi chú |');
      lines.push('| --- | --- | --- | --- | --- |');
      rejectedDocsList.forEach((doc, idx) => {
        lines.push(`| ${idx + 1} | \`${mdCell(doc.source_id)}\` | ${mdCell(doc.filename)} | ${mdCell(doc.document_kind)} | ${mdCell(doc.reason || 'Từ chối cả tài liệu này sau khi duyệt tệp mới')} |`);
      });
    } else {
      lines.push('Không có tài liệu cũ cần từ chối.');
    }
    lines.push('');

    lines.push(`## Dòng cũ bị từ chối theo tài liệu cũ (không có dòng thay thế) (${unmatchedList.length})`);
    lines.push('');
    if (unmatchedList.length) {
      lines.push('| STT | Loại | Mã bản ghi cũ | `source_id` cũ | Nội dung cũ | Lý do không thay thế | `REVIEW_ITEM` tương ứng trong tệp mới |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      unmatchedList.forEach((u, idx) => {
        lines.push(`| ${idx + 1} | ${mdCell(u.record_type_label)} | \`${mdCell(u.old_record_id)}\` | \`${mdCell(u.source_id)}\` | ${mdCell(u.summary)} | ${mdCell(u.reason)} | ${mdCell(u.review_item_note)} |`);
      });
    } else {
      lines.push('Không có dòng cũ nào bị từ chối mà không có dòng thay thế.');
    }
    lines.push('');

    if (untouchedDocsList.length) {
      lines.push(`## Tài liệu khác của cùng khách sạn không đụng tới (${untouchedDocsList.length})`);
      lines.push('');
      lines.push('| STT | `source_id` | Tên tệp gốc | Trạng thái (`inclusion`) | Ghi chú |');
      lines.push('| --- | --- | --- | --- | --- |');
      untouchedDocsList.forEach((doc, idx) => {
        lines.push(`| ${idx + 1} | \`${mdCell(doc.source_id)}\` | ${mdCell(doc.filename)} | ${mdCell(doc.inclusion)} | ${mdCell(doc.note)} |`);
      });
      lines.push('');
    }
  }

  if (curr.length) {
    const currMeta = collectReplacementMeta(curr);
    const currTargets = curr.filter(r => ['ROOM_RATE', 'CHARGE', 'POLICY'].includes(r.record_type));
    lines.push(`## Bảng dòng mới (${currTargets.length})`);
    lines.push('');
    if (currTargets.length) {
      lines.push('| STT | Loại | Khách sạn | Hạng phòng | Giai đoạn | Giá / nội dung mới | Điều kiện | Trạng thái |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      currTargets.forEach((rec, idx) => {
        const p = rec.payload ?? {};
        const typeLabel = REPLACEMENT_TYPE_LABELS_VI[rec.record_type] || rec.record_type;
        const hotelName = currMeta.hotelNames.get(rec.hotel_ref) ?? rec.hotel_ref;
        const room = replacementRoomOnDimo(rec, currMeta.originalRoomNames);
        const period = replacementPeriodOnDimo(rec, currMeta.periodMap);
        const price = replacementPriceOnDimo(rec);
        const cond = rec.record_type === 'ROOM_RATE'
          ? (cleanText(p.conditions, 300) || (p.holiday_rule === 'EXCLUDES_HOLIDAYS' ? 'Trừ ngày lễ' : '—'))
          : '—';
        const state = statusText(p.effective_state ?? 'CANDIDATE');
        lines.push(`| ${idx + 1} | ${mdCell(typeLabel)} | ${mdCell(hotelName)} | ${mdCell(room)} | ${mdCell(period)} | ${mdCell(price)} | ${mdCell(cond)} | ${mdCell(state)} |`);
      });
    } else {
      lines.push('Không có dòng mới.');
    }
    lines.push('');
  }

  if (list.length) {
    const lineText = line => [line?.room, line?.period, line?.price].filter(Boolean).join(' · ') || 'Chưa đủ thông tin';
    const grouped = [];
    for (const item of list) {
      const key = JSON.stringify([item.hotel_name, lineText(item.old_line), lineText(item.new_line)]);
      const found = grouped.find(g => g.key === key);
      if (found) found.count++;
      else grouped.push({ key, item, count: 1 });
    }
    lines.push(`## Dòng cũ cần từ chối (${list.length})`);
    lines.push('');
    lines.push('| STT | Loại | Khách sạn | Hạng phòng (cũ) | Giai đoạn (cũ) | Giá / nội dung cũ | Thao tác | Thay thế bởi |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    grouped.forEach(({ item, count }, idx) => {
      const typeLabel = item.record_type_label || REPLACEMENT_TYPE_LABELS_VI[item.record_type] || item.record_type;
      const oldRoom = item.old_line?.room || item.room;
      const oldPeriod = item.old_line?.period || item.period;
      const oldPrice = item.old_line?.price || item.old_value;
      const action = count > 1 ? `Từ chối ${count} dòng giống nhau` : 'Từ chối';
      lines.push(
        `| ${idx + 1} | ${mdCell(typeLabel)} | ${mdCell(item.hotel_name)} | ${mdCell(oldRoom)} | ${mdCell(oldPeriod)} | ${mdCell(oldPrice)} | ${mdCell(action)} | ${mdCell(lineText(item.new_line))} |`,
      );
    });
    lines.push('');

    lines.push('## Bảng đối chiếu chi tiết theo mã bản ghi');
    lines.push('');
    lines.push('| STT | Loại | Khách sạn | Hạng phòng | Giai đoạn | Loại ngày | Giá / nội dung cũ → mới | `record_id` cũ (cần từ chối) | `record_id` mới thay thế |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    list.forEach((item, idx) => {
      const typeLabel = item.record_type_label || REPLACEMENT_TYPE_LABELS_VI[item.record_type] || item.record_type;
      lines.push(
        `| ${idx + 1} | ${mdCell(typeLabel)} | ${mdCell(item.hotel_name)} | ${mdCell(item.room)} | ${mdCell(item.period)} | ${mdCell(item.day_type)} | ${mdCell(item.old_value)} → ${mdCell(item.new_value)} | \`${mdCell(item.old_record_id)}\` | \`${mdCell(item.new_record_id)}\` |`,
      );
    });
    lines.push('');
  }

  if (curr.length) {
    const currMeta = collectReplacementMeta(curr);
    const reviews = curr.filter(r => r.record_type === 'REVIEW_ITEM');
    lines.push(`## Các REVIEW_ITEM mới (${reviews.length})`);
    lines.push('');
    if (reviews.length) {
      lines.push('| STT | Khách sạn | Loại | Mức độ | Chủ đề | Chi tiết |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      reviews.forEach((rv, idx) => {
        const p = rv.payload ?? {};
        const hotelName = currMeta.hotelNames.get(rv.hotel_ref) ?? rv.hotel_ref;
        lines.push(`| ${idx + 1} | ${mdCell(hotelName)} | ${mdCell(p.kind)} | ${mdCell(p.severity)} | ${mdCell(p.subject)} | ${mdCell(p.description_vi)} |`);
      });
    } else {
      lines.push('Không có REVIEW_ITEM mới.');
    }
    lines.push('');
  }

  return lines.join('\n');
}

function hotelKeyMap(records) {
  const map = new Map();
  for (const r of records) {
    if (r.record_type === 'HOTEL_LINK' && r.payload?.target_hotel_id !== undefined && r.payload?.target_hotel_id !== null) {
      const tid = String(r.payload.target_hotel_id).trim();
      if (tid) map.set(r.hotel_ref, tid);
    }
  }
  return map;
}

function collectPreviousIdIndex(prevRecords) {
  const prevTargets = hotelKeyMap(prevRecords);
  const byHotelAndId = new Map();
  const bySourceId = new Map();
  for (const r of prevRecords) {
    const hotelKey = prevTargets.get(r.hotel_ref) ?? r.hotel_ref;
    const payloadJson = dumpsPayload(r.payload ?? {});
    const info = { hotel_ref: r.hotel_ref, hotel_key: hotelKey, record_type: r.record_type, payloadJson };
    let bucket = byHotelAndId.get(hotelKey);
    if (!bucket) { bucket = new Map(); byHotelAndId.set(hotelKey, bucket); }
    bucket.set(r.record_id, info);
    bySourceId.set(`${r.hotel_ref}:${r.record_id}`, info);
  }
  return { byHotelAndId, bySourceId };
}

export function findPreviousIdCollisions(previousInput, currentInput, { allowIdenticalUnchanged = false } = {}) {
  const prevRecords = parseRecordsInput(previousInput);
  const currRecords = parseRecordsInput(currentInput);
  if (!prevRecords.length || !currRecords.length) return [];
  const { byHotelAndId, bySourceId } = collectPreviousIdIndex(prevRecords);
  const currTargets = hotelKeyMap(currRecords);
  const collisions = [];
  for (const r of currRecords) {
    const hotelKey = currTargets.get(r.hotel_ref) ?? r.hotel_ref;
    const sourceId = `${r.hotel_ref}:${r.record_id}`;
    const payloadJson = dumpsPayload(r.payload ?? {});
    const prevById = byHotelAndId.get(hotelKey)?.get(r.record_id) ?? null;
    const prevBySrc = bySourceId.get(sourceId) ?? null;
    const hit = prevById || prevBySrc;
    if (!hit) continue;
    const identical = hit.hotel_ref === r.hotel_ref && hit.record_type === r.record_type && hit.payloadJson === payloadJson;
    if (allowIdenticalUnchanged && identical) continue;
    collisions.push({
      hotel_key: hotelKey,
      record_type: r.record_type,
      record_id: r.record_id,
      source_id: sourceId,
      reason: prevById && prevBySrc ? 'record_id_and_source_id_exist' : prevById ? 'record_id_exists' : 'source_id_exists',
    });
  }
  return collisions;
}

export function exportHotelsV3Csv(db, { propertyIds = [], targetOverrides = {}, includePromotions = true, includeSupplierUpdates = true, previousCsv = null, replaceRevision = null, rateSheetIds = null } = {}) {
  const rev = (replaceRevision === null || replaceRevision === undefined || replaceRevision === '')
    ? null
    : String(replaceRevision).trim();
  if (rev !== null && !/^[A-Za-z0-9_-]{1,12}$/u.test(rev)) {
    return {
      ok: false,
      csv: null,
      filename: null,
      validation: {
        ok: false,
        recordCount: 0,
        issues: [{
          row_number: 0,
          record_id: '',
          message: 'invalid replaceRevision',
          message_vi: 'Mã đợt thay thế chỉ được gồm 1–12 ký tự chữ, số, dấu gạch dưới hoặc gạch ngang.',
        }],
        warnings: [],
      },
      summary: null,
      replacements: [],
      replacementsFilename: null,
      replacementsMarkdown: null,
      gaps: [],
    };
  }
  const prevRateByPayload = new Map();
  const prevMetaByKey = new Map();
  let prevParsedRecords = [];
  let prevByHotelAndId = null;
  let prevSourceIds = null;
  if (typeof previousCsv === 'string' && previousCsv.trim()) {
    const prev = parseRows(parseCsvText(previousCsv.replace(/^\uFEFF/u, '')));
    prevParsedRecords = prev.records;
    const idx = collectPreviousIdIndex(prev.records);
    prevByHotelAndId = idx.byHotelAndId;
    prevSourceIds = idx.bySourceId;
    for (const rec of prev.records) {
      if (rec.record_type === 'ROOM_RATE') {
        prevRateByPayload.set(`${rec.hotel_ref}\u0000${dumpsPayload(rec.payload)}`, rec.record_id);
      } else if (['ROOM_CATEGORY', 'RATE_PLAN', 'PERIOD'].includes(rec.record_type)) {
        prevMetaByKey.set(`${rec.hotel_ref}\u0000${rec.record_type}\u0000${rec.record_id}`, rec.payload);
      }
    }
  }
  const ids = [...new Set((Array.isArray(propertyIds) ? propertyIds : [propertyIds]).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) {
    return {
      ok: false,
      csv: null,
      filename: null,
      validation: {
        ok: false,
        recordCount: 0,
        issues: [{
          row_number: 0,
          record_id: '',
          message: 'no hotel selected',
          message_vi: 'Hãy chọn ít nhất một khách sạn để xuất CSV v3.',
        }],
        warnings: [],
      },
      summary: null,
      replacements: [],
      replacementsFilename: null,
      replacementsMarkdown: null,
      gaps: [],
    };
  }

  const allRows = [HEADER];
  const preErrors = [];
  const hotelRefs = [];
  const hotels = [];
  let gaps = [];

  for (const id of ids) {
    const property = getProperty(db, id);
    if (!property) {
      preErrors.push({
        row_number: 0,
        record_id: '',
        message: `property ${id} not found`,
        message_vi: `Không tìm thấy khách sạn mã cục bộ #${id}.`,
      });
      continue;
    }
    const override = targetOverrides[id] ?? targetOverrides[String(id)] ?? {};
    const built = buildHotelRecords(db, property, {
      targetHotelId: override.targetHotelId ?? null,
      expectedName: override.expectedName ?? null,
      includePromotions,
      includeSupplierUpdates,
      rateSheetIds,
      prevRateByPayload,
      prevMetaByKey,
      prevByHotelAndId,
      prevSourceIds,
      replaceRevision: rev,
    });
    if (built.preErrors.length) {
      preErrors.push(...built.preErrors);
      continue;
    }
    allRows.push(...built.rows);
    hotelRefs.push(built.hotelRef);
    hotels.push({ id: property.id, name: property.name, hotel_ref: built.hotelRef, target_hotel_id: built.targetHotelId });
    gaps = built.gaps;
  }

  if (preErrors.length) {
    return {
      ok: false,
      csv: null,
      filename: null,
      hotels,
      validation: { ok: false, recordCount: Math.max(0, allRows.length - 1), issues: preErrors, warnings: [] },
      summary: null,
      replacements: [],
      replacementsFilename: null,
      replacementsMarkdown: null,
      gaps,
    };
  }

  // Strictly validate with the JS v3 validator + zl-dimo BLOCKER-scope guard before allowing export
  const parsed = parseRows(allRows);
  const warnings = parsed.warnings ?? [];
  const byType = {};
  let candidateRates = 0;
  let blockedRates = 0;
  let reviewBlockers = 0;
  let reviewWarnings = 0;
  for (const rec of parsed.records) {
    byType[rec.record_type] = (byType[rec.record_type] ?? 0) + 1;
    if (rec.record_type === 'ROOM_RATE') {
      if (rec.payload.effective_state === 'CANDIDATE') candidateRates++;
      else blockedRates++;
    }
    if (rec.record_type === 'REVIEW_ITEM') {
      if (rec.payload.severity === 'BLOCKER') reviewBlockers++;
      else if (rec.payload.severity === 'WARNING') reviewWarnings++;
    }
  }

  const summary = {
    totalRows: parsed.records.length,
    hotels: hotels.length,
    byType,
    candidateRates,
    blockedRates,
    reviewBlockers,
    reviewWarnings,
  };

  if (parsed.issues.length > 0 || warnings.length > 0) {
    return {
      ok: false,
      csv: null,
      filename: null,
      hotels,
      validation: { ok: false, recordCount: parsed.records.length, issues: parsed.issues, warnings },
      summary,
      replacements: [],
      replacementsFilename: null,
      replacementsMarkdown: null,
      gaps,
    };
  }

  const stamp = localDate().replace(/-/gu, '');
  const baseName = hotelRefs.length === 1 ? `dimo-v3-${hotelRefs[0]}-${stamp}.csv` : `dimo-v3-${hotelRefs.length}-hotels-${stamp}.csv`;
  const csv = serializeCsvRows(allRows);
  const replacements = prevParsedRecords.length ? buildReplacementList(prevParsedRecords, parsed.records) : [];
  const replacementsFilename = replacements.length ? replacementsFilenameFor(baseName) : null;
  const replacementsMarkdown = replacements.length
    ? formatReplacementsMarkdown(replacements, {
        csvFilename: baseName,
        currentRecords: parsed.records,
        previousRecords: prevParsedRecords,
      })
    : null;
  return {
    ok: true,
    csv,
    filename: baseName,
    hotels,
    validation: { ok: true, recordCount: parsed.records.length, issues: [], warnings: [] },
    summary,
    replacements,
    replacementsFilename,
    replacementsMarkdown,
    gaps,
  };
}

export function exportHotelV3Csv(db, propertyId, options = {}) {
  const targetOverrides = options.targetHotelId || options.expectedName
    ? { [propertyId]: { targetHotelId: options.targetHotelId, expectedName: options.expectedName } }
    : {};
  return exportHotelsV3Csv(db, { ...options, propertyIds: [propertyId], targetOverrides });
}
