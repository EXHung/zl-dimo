// Exact JavaScript mirror of vendor/dimo/hotel_contract_v3.py (parse_rows + validate_payload + check_graph).
// Every field name, closed enum, type rule, cross-field rule and graph rule matches the vendored Python spec.

import { fieldText, recordTypeText, statusText } from '../frontend/friendly-text.mjs';

export const VENDOR_SPEC_SHA256 = 'e88da036569fa45a62f2d111623b59a3b26278135e87ba0a1c823d6ada27dd9b';
export const SCHEMA_VERSION = '3.0.0';
export const HEADER = Object.freeze(['schema_version', 'record_type', 'record_id', 'hotel_ref', 'operation', 'payload_json']);
export const MAX_ROWS = 3000;
export const MAX_PAYLOAD_CHARS = 20000;
export const LOCAL_ID_PREFIX = 'h_dmt_';

export const RECORD_TYPES = Object.freeze([
  'HOTEL_LINK', 'SOURCE_DOCUMENT', 'ROOM_CATEGORY', 'RATE_PLAN', 'PERIOD',
  'ROOM_RATE', 'CHARGE', 'POLICY', 'GEO', 'REVIEW_ITEM', 'HOTEL_CORRECTION',
]);
export const OPERATIONS = Object.freeze({
  HOTEL_LINK: Object.freeze(['LINK']),
  HOTEL_CORRECTION: Object.freeze(['UPDATE']),
});
export const DEFAULT_OPERATION = Object.freeze(['CREATE']);

export const MARKET_SCOPES = Object.freeze(['ALL_MARKETS', 'DOMESTIC_VN', 'UNSPECIFIED', 'FOREIGN_MARKET']);
export const DOC_KINDS = Object.freeze(['CONTRACT', 'PROMOTION', 'RATE_SHEET', 'AMENDMENT', 'OTHER']);
export const INCLUSION = Object.freeze(['IMPORTABLE', 'EXCLUDED_FOREIGN_MARKET', 'EXCLUDED_OTHER']);
export const SIGNED = Object.freeze(['SIGNED', 'UNSIGNED_OR_BLANK_PARTY', 'NOT_A_CONTRACT', 'UNKNOWN']);
export const MEAL_BASIS = Object.freeze(['RO', 'BB', 'HB', 'FB', 'AI', 'UNSPECIFIED']);
export const PERIOD_KINDS = Object.freeze(['SEASON', 'HOLIDAY', 'PROMOTION_STAY', 'BOOKING_WINDOW', 'FESTIVAL', 'CONTRACT_VALIDITY']);
export const DATE_STATUS = Object.freeze(['EXACT', 'START_UNSPECIFIED', 'END_UNSPECIFIED', 'CONFLICT', 'TBA']);
export const RATE_KINDS = Object.freeze(['BASE_SEASONAL', 'HOLIDAY_REPLACEMENT', 'PROMOTIONAL']);
export const SEGMENTS = Object.freeze(['FIT', 'GIT', 'ALL', 'UNSPECIFIED']);
export const DAY_APPLICABILITY = Object.freeze(['ALL_DAYS', 'WEEKDAY', 'WEEKEND']);
export const HOLIDAY_RULE = Object.freeze(['NOT_STATED', 'EXCLUDES_HOLIDAYS', 'HOLIDAYS_ONLY']);
export const TAX_STATUS = Object.freeze(['INCLUDED', 'EXCLUDED', 'NET_LABEL', 'NOT_STATED']);
export const EFFECTIVE_STATE = Object.freeze(['CANDIDATE', 'BLOCKED']);
export const CURRENCIES = Object.freeze(['VND']);
export const RATE_UNITS = Object.freeze(['ROOM_NIGHT']);
export const CHARGE_TYPES = Object.freeze([
  'EXTRA_BED', 'EXTRA_ADULT', 'EXTRA_PERSON', 'CHILD_CHARGE', 'MEAL_SUPPLEMENT',
  'HOLIDAY_ADDITIVE', 'FESTIVAL_ADDITIVE', 'ROOM_UPGRADE', 'EARLY_CHECKIN',
  'LATE_CHECKOUT', 'EARLY_BOOKING_DISCOUNT', 'PARKING', 'TRANSFER', 'OTHER_SERVICE',
]);
export const CHARGE_UNITS = Object.freeze([
  'PER_ROOM_PER_NIGHT', 'PER_PERSON_PER_NIGHT', 'PER_BED_PER_NIGHT', 'PER_NIGHT_UNSPECIFIED_BASIS',
  'PER_ROOM_UNSPECIFIED_PERIOD', 'PER_BOOKING', 'PER_TRIP', 'PER_VEHICLE_PER_MONTH',
  'PER_VEHICLE_PER_NIGHT', 'PERCENT_OF_ONE_NIGHT', 'PERCENT_OF_ROOM_TOTAL', 'UNSPECIFIED',
]);
export const POLICY_TYPES = Object.freeze([
  'CANCELLATION', 'NO_SHOW', 'SHORTENED_STAY', 'DEPOSIT', 'PAYMENT', 'REFUND',
  'CHILD', 'OCCUPANCY', 'EXTRA_BED', 'CHECK_IN', 'CHECK_OUT', 'EARLY_CHECK_IN',
  'LATE_CHECK_OUT', 'HOLIDAY_RESTRICTION', 'MIN_STAY', 'BOOKING_LEAD_TIME',
  'INCLUSION', 'EXCLUSION', 'PROMOTION_ELIGIBILITY', 'STACKING', 'FIT_GIT',
  'TAX_SERVICE', 'RATE_ADJUSTMENT', 'DISTRIBUTION_RESTRICTION', 'ROOM_ALLOCATION', 'OTHER',
]);
export const PENALTY_BASIS = Object.freeze(['TOTAL_BOOKING', 'ROOM_TOTAL', 'ONE_NIGHT', 'FULL_STAY', 'DEPOSIT', 'NOT_STATED']);
export const GEO_ASSERTIONS = Object.freeze(['BEACH_ACCESS', 'SEA_VIEW', 'LAKE_VIEW', 'RIVER_VIEW', 'CITY_VIEW', 'MOUNTAIN_VIEW', 'PARK_VIEW']);
export const GEO_VALUES = Object.freeze(['TRUE', 'FALSE', 'UNVERIFIED']);
export const REVIEW_KINDS = Object.freeze(['CONFLICT', 'AMBIGUITY', 'MISSING', 'MALFORMED', 'SCOPE', 'OVERLAP', 'IDENTITY', 'DATA_QUALITY']);
export const SEVERITIES = Object.freeze(['BLOCKER', 'WARNING', 'INFO']);
export const CORRECTABLE_FIELDS = Object.freeze({
  hotels: Object.freeze(['has_sea_view', 'beach_access_type', 'beach_distance_m', 'province_city',
    'star_rating', 'price_range_min', 'price_range_max', 'price_segment']),
  room_types: Object.freeze(['is_sea_view']),
});
export const DECIMAL_CORRECTION_FIELDS = Object.freeze(['price_range_min', 'price_range_max']);
export const BEACH_ACCESS_VALUES = Object.freeze(['PRIVATE_BEACH', 'BEACHFRONT', 'ACROSS_ROAD', 'WALKING_DISTANCE', 'NONE']);

const S = 'str';
const T = 'text';
const I = 'int';
const D = 'dec';
const DATE = 'date';
const B = 'bool';
const L = 'list';
const E = 'enum';
const J = 'json';
const SHA = 'sha';

const F = (name, kind, required = false, enumValues = [], maxLen = 500) =>
  Object.freeze({ name, kind, required, enum: Object.freeze(enumValues), max_len: maxLen });

const COMMON_EVIDENCE = Object.freeze([
  F('source_ref', S, true),
  F('page_ref', S, true),
  F('source_excerpt', T, true, [], 2000),
]);

export const SCHEMAS = Object.freeze({
  HOTEL_LINK: Object.freeze([
    F('target_hotel_id', S, true), F('expected_name', S, true), F('source_url', S, true),
    F('identity_evidence', T, true, [], 2000),
  ]),
  SOURCE_DOCUMENT: Object.freeze([
    F('source_url', S, true), F('filename', S, true), F('sha256', SHA, true), F('media_type', S, true),
    F('page_count', I, true), F('document_kind', E, true, DOC_KINDS), F('title', S, true),
    F('market_scope', E, true, MARKET_SCOPES), F('market_note', T), F('language', S, true),
    F('issue_date', DATE), F('stay_from', DATE), F('stay_to', DATE),
    F('booking_from', DATE), F('booking_to', DATE), F('validity_note', T, true, [], 2000),
    F('signed_status', E, true, SIGNED), F('inclusion', E, true, INCLUSION),
    F('exclusion_reason', T), F('sequence_no', I, true),
  ]),
  ROOM_CATEGORY: Object.freeze([
    ...COMMON_EVIDENCE,
    F('original_name', S, true), F('normalized_name', S, true), F('bed_config', S),
    F('size_m2', D), F('room_count', I), F('max_adults', I), F('max_children', I),
    F('max_occupancy', I), F('view_note', T), F('features', T, false, [], 2000),
    F('same_category_as', S), F('alias_evidence', T),
  ]),
  RATE_PLAN: Object.freeze([
    ...COMMON_EVIDENCE,
    F('code', S, true), F('name', S, true), F('meal_basis', E, true, MEAL_BASIS),
    F('inclusions', T, false, [], 2000), F('package_conditions', T, false, [], 2000),
  ]),
  PERIOD: Object.freeze([
    ...COMMON_EVIDENCE,
    F('group_code', S, true), F('label', S, true), F('kind', E, true, PERIOD_KINDS),
    F('start_date', DATE), F('end_date', DATE), F('raw_text', T, true),
    F('date_status', E, true, DATE_STATUS), F('note', T),
  ]),
  ROOM_RATE: Object.freeze([
    ...COMMON_EVIDENCE,
    F('room_ref', S, true), F('rate_plan_ref', S, true), F('period_group', S, true),
    F('rate_kind', E, true, RATE_KINDS), F('market_scope', E, true, MARKET_SCOPES),
    F('booking_segment', E, true, SEGMENTS), F('segment_rule', T),
    F('booking_window_group', S), F('day_applicability', E, true, DAY_APPLICABILITY),
    F('days_of_week', S), F('holiday_rule', E, true, HOLIDAY_RULE), F('occupancy', S),
    F('meal_basis', E, true, MEAL_BASIS), F('currency', E, true, CURRENCIES),
    F('amount', D), F('raw_amount_text', S, true), F('charge_unit', E, true, RATE_UNITS),
    F('tax_status', E, true, TAX_STATUS), F('service_charge_status', E, true, TAX_STATUS),
    F('min_stay_nights', I), F('conditions', T, false, [], 2000),
    F('effective_state', E, true, EFFECTIVE_STATE), F('blocked_reason', T),
  ]),
  CHARGE: Object.freeze([
    ...COMMON_EVIDENCE,
    F('charge_type', E, true, CHARGE_TYPES), F('applies_to_rooms', L, true),
    F('from_room_ref', S), F('to_room_ref', S), F('rate_plan_ref', S), F('period_group', S),
    F('booking_segment', E, true, SEGMENTS), F('day_applicability', E, true, DAY_APPLICABILITY),
    F('age_min', I), F('age_max', I), F('age_max_inclusive', B),
    F('amount', D), F('percent', D), F('raw_amount_text', S, true), F('currency', E, true, CURRENCIES),
    F('charge_unit', E, true, CHARGE_UNITS), F('includes', T), F('max_quantity', I),
    F('conditions', T, false, [], 2000), F('effective_state', E, true, EFFECTIVE_STATE), F('blocked_reason', T),
  ]),
  POLICY: Object.freeze([
    ...COMMON_EVIDENCE,
    F('policy_type', E, true, POLICY_TYPES), F('group_code', S), F('rate_plan_ref', S),
    F('period_group', S), F('booking_segment', E, true, SEGMENTS),
    F('day_applicability', E, true, DAY_APPLICABILITY), F('days_before_min', I), F('days_before_max', I),
    F('penalty_percent', D), F('penalty_basis', E, true, PENALTY_BASIS), F('flat_fee', D),
    F('time_value', S), F('age_min', I), F('age_max', I), F('normalized_rule_vi', T, true, [], 2000),
    F('boundary_flags', L), F('effective_state', E, true, EFFECTIVE_STATE), F('blocked_reason', T),
  ]),
  GEO: Object.freeze([
    F('assertion', E, true, GEO_ASSERTIONS), F('value', E, true, GEO_VALUES), F('scope', S, true),
    F('distance_m', I), F('evidence', T, true, [], 3000), F('evidence_urls', L, true),
    F('apply_to_hotel_if_null', B, true),
  ]),
  REVIEW_ITEM: Object.freeze([
    F('kind', E, true, REVIEW_KINDS), F('severity', E, true, SEVERITIES), F('related_records', L, true),
    F('subject', S, true), F('description_vi', T, true, [], 3000), F('source_values', T, false, [], 2000),
    F('source_ref', S), F('page_ref', S),
  ]),
  HOTEL_CORRECTION: Object.freeze([
    F('target_hotel_id', S, true), F('target_table', E, true, Object.keys(CORRECTABLE_FIELDS)),
    F('target_row_id', S, true), F('field', S, true), F('expected_before', J, true),
    F('after', J, true), F('expected_hotel_rowversion', I, true), F('evidence', T, true, [], 3000),
    F('evidence_urls', L, true), F('root_cause', T, true, [], 3000), F('reason_vi', T, true),
  ]),
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const REF_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const DECIMAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

const REFS = Object.freeze({
  ROOM_CATEGORY: Object.freeze([['source_ref', 'SOURCE_DOCUMENT'], ['same_category_as', 'ROOM_CATEGORY']]),
  RATE_PLAN: Object.freeze([['source_ref', 'SOURCE_DOCUMENT']]),
  PERIOD: Object.freeze([['source_ref', 'SOURCE_DOCUMENT']]),
  ROOM_RATE: Object.freeze([['source_ref', 'SOURCE_DOCUMENT'], ['room_ref', 'ROOM_CATEGORY'], ['rate_plan_ref', 'RATE_PLAN']]),
  CHARGE: Object.freeze([['source_ref', 'SOURCE_DOCUMENT'], ['from_room_ref', 'ROOM_CATEGORY'], ['to_room_ref', 'ROOM_CATEGORY'], ['rate_plan_ref', 'RATE_PLAN']]),
  POLICY: Object.freeze([['source_ref', 'SOURCE_DOCUMENT'], ['rate_plan_ref', 'RATE_PLAN']]),
  REVIEW_ITEM: Object.freeze([['source_ref', 'SOURCE_DOCUMENT']]),
});
const GROUP_REFS = Object.freeze({
  ROOM_RATE: Object.freeze(['period_group', 'booking_window_group']),
  CHARGE: Object.freeze(['period_group']),
  POLICY: Object.freeze(['period_group']),
});

const RECORD_TYPE_SET = new Set(RECORD_TYPES);
const EXCLUDED_CHECK_TYPES = new Set(['ROOM_RATE', 'CHARGE', 'ROOM_CATEGORY', 'RATE_PLAN', 'PERIOD', 'POLICY']);

// Exact Decimal parser matching Python's decimal.Decimal finiteness, sign, exponent and comparison rules.
function parseDecimal(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'type' };
  const s = raw.trim();
  if (!s) return { ok: false, reason: 'invalid' };
  if (/^[+-]?(?:nan|snan|inf|infinity)$/i.test(s)) return { ok: false, reason: 'nonfinite' };
  const m = DECIMAL_RE.exec(s);
  if (!m) return { ok: false, reason: 'invalid' };
  const sign = m[1] === '-' ? -1 : 1;
  const intPart = m[2] ?? '';
  const fracPart = m[3] ?? m[4] ?? '';
  const exp = m[5] !== undefined ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(exp)) return { ok: false, reason: 'nonfinite' };
  const tupleExponent = exp - fracPart.length;
  const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
  const isZero = digits === '0';
  const negative = !isZero && sign < 0;
  // Exact value compared against 0 and 100 without float rounding.
  let gt100 = false;
  if (!isZero && !negative) {
    // Compare digits * 10^tupleExponent > 100
    const order = digits.length - 1 + tupleExponent;
    if (order > 2) gt100 = true;
    else if (order === 2) {
      // digits scaled to 10^2 (hundredths) when tupleExponent >= -2
      const shift = tupleExponent + 2;
      const scaled = shift >= 0 ? BigInt(digits) * (10n ** BigInt(shift)) : BigInt(digits) / (10n ** BigInt(-shift));
      gt100 = scaled > 10000n;
    }
  }
  return { ok: true, finite: true, negative, isZero, positive: !isZero && !negative, tupleExponent, gt100 };
}

function isRealIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

// Reject any JSON float token (., e, E in numeric literals) before JSON.parse, matching Python parse_float.
function parseStrictJsonObject(raw) {
  let depth = 0;
  let inString = false;
  let escape = false;
  const len = raw.length;
  for (let i = 0; i < len; i++) {
    const ch = raw[i];
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth > 200) throw new Error('maximum JSON nesting depth exceeded');
      continue;
    }
    if (ch === '}' || ch === ']') { depth--; continue; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i;
      if (raw[j] === '-') j++;
      while (j < len && raw[j] >= '0' && raw[j] <= '9') j++;
      let isFloat = false;
      if (j < len && raw[j] === '.') {
        isFloat = true;
        j++;
        while (j < len && raw[j] >= '0' && raw[j] <= '9') j++;
      }
      if (j < len && (raw[j] === 'e' || raw[j] === 'E')) {
        isFloat = true;
        j++;
        if (j < len && (raw[j] === '+' || raw[j] === '-')) j++;
        while (j < len && raw[j] >= '0' && raw[j] <= '9') j++;
      }
      if (isFloat) throw new Error('floats are not allowed; use decimal strings');
      i = j - 1;
    }
  }
  return JSON.parse(raw);
}

function checkValue(spec, value) {
  if (value === null) {
    return spec.required && spec.kind !== J ? `${spec.name} is required` : null;
  }
  const k = spec.kind;
  if (k === S || k === T) {
    if (typeof value !== 'string' || !value.trim()) return `${spec.name} must be a non-empty string or null`;
    if ([...value].length > spec.max_len || CTRL_RE.test(value)) return `${spec.name} too long or has control characters`;
  } else if (k === I) {
    if (typeof value === 'boolean' || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      return `${spec.name} must be a non-negative integer`;
    }
  } else if (k === D) {
    if (typeof value !== 'string') return `${spec.name} must be a decimal string`;
    const d = parseDecimal(value);
    if (!d.ok && d.reason !== 'nonfinite') return `${spec.name} is not a decimal`;
    if (!d.ok || !d.finite || d.negative || d.tupleExponent < -2) {
      return `${spec.name} is not a valid non-negative amount`;
    }
  } else if (k === DATE) {
    if (typeof value !== 'string' || !DATE_RE.test(value)) return `${spec.name} must be YYYY-MM-DD`;
    if (!isRealIsoDate(value)) return `${spec.name} is not a real date`;
  } else if (k === B) {
    if (typeof value !== 'boolean') return `${spec.name} must be true/false`;
  } else if (k === L) {
    if (!Array.isArray(value) || !value.every(x => typeof x === 'string' && x.trim().length > 0)) {
      return `${spec.name} must be a list of strings`;
    }
  } else if (k === E) {
    if (typeof value !== 'string' || !spec.enum.includes(value)) {
      return `${spec.name} must be one of ${spec.enum.join(',')}`;
    }
  } else if (k === SHA) {
    if (typeof value !== 'string' || !SHA_RE.test(value)) return `${spec.name} must be a lowercase sha256`;
  } else if (k === J) {
    // any JSON scalar/null; validated by correction allowlist
  }
  return null;
}

export function validatePayload(recordType, payload) {
  const errors = [];
  if (!isPlainObject(payload)) return ['payload must be a JSON object'];
  const schema = SCHEMAS[recordType];
  if (!schema) return ['unknown record_type'];
  const names = new Set(schema.map(f => f.name));
  const unknown = Object.keys(payload).filter(k => !names.has(k)).sort();
  if (unknown.length) errors.push('unknown fields: ' + unknown.join(','));
  for (const spec of schema) {
    if (!Object.prototype.hasOwnProperty.call(payload, spec.name)) {
      errors.push(`${spec.name} missing (use null when the source does not state it)`);
      continue;
    }
    const msg = checkValue(spec, payload[spec.name]);
    if (msg) errors.push(msg);
  }
  if (errors.length) return errors;

  const p = payload;
  if (recordType === 'ROOM_RATE') {
    if (p.effective_state === 'BLOCKED' && !p.blocked_reason) {
      errors.push('BLOCKED rate needs blocked_reason');
    }
    if (p.effective_state === 'CANDIDATE') {
      if (p.amount === null) {
        errors.push('a CANDIDATE rate needs an amount; unreadable amounts must be BLOCKED');
      } else if (!parseDecimal(p.amount).positive) {
        errors.push('a CANDIDATE rate amount must be positive');
      }
      if (p.market_scope === 'FOREIGN_MARKET') {
        errors.push('foreign-market rates cannot be CANDIDATE');
      }
    }
    // DIMO owner decision (10/12/2026, Bước 12e): WEEKDAY/WEEKEND rates may leave days_of_week null when the
    // source does not specify exact days of week (vendor/dimo/hotel_contract_v3.py snapshot 02/12/2026 still checks it).
  }
  if (recordType === 'CHARGE') {
    if (p.effective_state === 'BLOCKED' && !p.blocked_reason) {
      errors.push('BLOCKED charge needs blocked_reason');
    }
    if (p.amount === null && p.percent === null && p.effective_state === 'CANDIDATE') {
      errors.push('a CANDIDATE charge needs amount or percent');
    }
    if (p.charge_type === 'ROOM_UPGRADE' && !(p.from_room_ref && p.to_room_ref) && p.effective_state === 'CANDIDATE') {
      errors.push('ROOM_UPGRADE needs from/to room when CANDIDATE');
    }
    if (p.age_min !== null && p.age_max !== null && p.age_min > p.age_max) {
      errors.push('age_min > age_max');
    }
  }
  if (recordType === 'POLICY') {
    if (p.effective_state === 'BLOCKED' && !p.blocked_reason) {
      errors.push('BLOCKED policy needs blocked_reason');
    }
    if (p.days_before_min !== null && p.days_before_max !== null && p.days_before_min > p.days_before_max) {
      errors.push('days_before_min > days_before_max');
    }
    if (p.penalty_percent !== null && parseDecimal(p.penalty_percent).gt100) {
      errors.push('penalty_percent > 100');
    }
  }
  if (recordType === 'PERIOD') {
    if (p.start_date && p.end_date && p.start_date > p.end_date) {
      errors.push('start_date after end_date');
    }
    if (p.date_status === 'EXACT' && !(p.start_date && p.end_date)) {
      errors.push('EXACT period needs both dates');
    }
  }
  if (recordType === 'SOURCE_DOCUMENT') {
    if (p.inclusion !== 'IMPORTABLE' && !p.exclusion_reason) {
      errors.push('excluded source needs exclusion_reason');
    }
    if (p.market_scope === 'FOREIGN_MARKET' && p.inclusion === 'IMPORTABLE') {
      errors.push('foreign-market documents are excluded in this scope');
    }
  }
  if (recordType === 'GEO') {
    if (p.distance_m !== null && p.assertion !== 'BEACH_ACCESS') {
      errors.push('distance_m only belongs to BEACH_ACCESS');
    }
    if (p.distance_m === 0) {
      errors.push('distance 0 is not allowed to mean none/unknown');
    }
    if (!p.evidence_urls.length) {
      errors.push('GEO needs at least one evidence url/path');
    }
  }
  if (recordType === 'HOTEL_CORRECTION') {
    const allowed = CORRECTABLE_FIELDS[p.target_table] ?? [];
    if (!allowed.includes(p.field)) errors.push('field is not correctable by v3');
    if (deepEqual(p.expected_before, p.after)) errors.push('correction must change the value');
    if (p.field === 'beach_access_type' && p.after !== null && !BEACH_ACCESS_VALUES.includes(p.after)) {
      errors.push('beach_access_type value not allowed');
    }
    if ((p.field === 'has_sea_view' || p.field === 'is_sea_view') &&
      p.after !== true && p.after !== false && p.after !== null) {
      errors.push('view flag must be true/false/null');
    }
    if (p.field === 'beach_distance_m' && p.after !== null &&
      (typeof p.after !== 'number' || !Number.isInteger(p.after) || p.after <= 0)) {
      errors.push('beach_distance_m must be a positive integer or null');
    }
    if (p.field === 'star_rating') {
      for (const side of ['expected_before', 'after']) {
        const v = p[side];
        if (v !== null && (typeof v === 'boolean' || typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 5)) {
          errors.push(`star_rating ${side} must be an integer 1..5 or null (never a default)`);
        }
      }
    }
    if (DECIMAL_CORRECTION_FIELDS.includes(p.field)) {
      for (const side of ['expected_before', 'after']) {
        const v = p[side];
        if (v === null) continue;
        const d = typeof v === 'string' ? parseDecimal(v) : { ok: false };
        const ok = d.ok && d.finite && !d.negative && d.tupleExponent >= -2;
        if (!ok) errors.push(`${p.field} ${side} must be a decimal string or null`);
      }
    }
    if (p.field === 'price_segment' && p.after !== null &&
      (typeof p.after !== 'string' || !p.after.trim() || [...p.after].length > 200)) {
      errors.push('price_segment must be a short non-empty string or null');
    }
  }
  return errors;
}

// The message people read for each check: plain Vietnamese with column names, never field names, codes or JSON.
// The English message stays on the issue for logs and tests.
export function translateIssueVi(message) {
  const m = String(message ?? '');
  const field = fieldText(m.split(' ')[0]);
  if (!m) return 'Tệp chưa đúng mẫu CSV của DIMO.';
  if (m.startsWith('header must be exactly:')) return 'Dòng tiêu đề không đúng mẫu: tệp phải có đúng 6 cột theo mẫu CSV của DIMO.';
  if (m.startsWith('more than ')) return `Tệp có quá ${MAX_ROWS} dòng. Hãy chia thành nhiều tệp nhỏ hơn.`;
  if (m === 'wrong column count') return 'Dòng này không có đúng 6 cột.';
  if (m.startsWith('schema_version must be')) return 'Phiên bản tệp không đúng mẫu hiện tại. Hãy xuất lại tệp từ công cụ.';
  if (m === 'unknown record_type') return 'Loại bản ghi không có trong mẫu.';
  if (m === 'bad record_id') return 'Mã bản ghi chỉ được gồm chữ, số, dấu chấm, gạch dưới, gạch nối và dài tối đa 80 ký tự.';
  if (m === 'bad hotel_ref') return 'Mã khách sạn trong tệp chỉ được gồm chữ, số, gạch dưới, gạch nối và dài tối đa 32 ký tự.';
  if (m.includes('not allowed for')) return 'Thao tác ghi trên dòng không hợp với loại bản ghi. Hãy xuất lại tệp từ công cụ.';
  if (m === 'payload too long') return 'Nội dung của dòng quá dài.';
  if (m.includes('floats are not allowed')) return 'Số tiền và số lẻ phải ghi dạng chữ số trong dấu ngoặc kép, không ghi số thập phân trần.';
  if (m.startsWith('payload_json invalid:') || m === 'payload must be a JSON object') return 'Nội dung của dòng bị hỏng, không đọc được. Hãy xuất lại tệp từ công cụ.';
  if (m === 'duplicate record_id for hotel') return 'Mã bản ghi bị trùng trong cùng một khách sạn.';
  if (m.startsWith('unknown fields:')) {
    const names = m.slice('unknown fields:'.length).split(',').map(name => fieldText(name.trim().replace(/^['"]|['"]$/gu, ''))).join(', ');
    return 'Có ô không thuộc mẫu (' + names + '). Hãy xuất lại tệp từ công cụ.';
  }
  if (m.includes(' missing (use null')) return `Thiếu ô ${field}. Nếu nguồn không ghi, vẫn phải có ô này và để trống.`;
  if (m.endsWith(' is required')) return `Thiếu ${field}.`;
  if (m.endsWith(' must be a non-empty string or null')) return `Ô ${field} phải có chữ hoặc để trống.`;
  if (m.endsWith(' too long or has control characters')) return `Ô ${field} quá dài hoặc có ký tự lạ.`;
  if (m.endsWith(' must be a non-negative integer')) return `Ô ${field} phải là số nguyên từ 0 trở lên.`;
  if (m.endsWith(' must be a decimal string') || m.endsWith(' is not a decimal') || m.endsWith(' is not a valid non-negative amount')) {
    return `Ô ${field} phải là số không âm, tối đa 2 chữ số sau dấu phẩy.`;
  }
  if (m.endsWith(' must be YYYY-MM-DD') || m.endsWith(' is not a real date')) return `Ô ${field} không phải ngày có thật (cần dạng năm-tháng-ngày, ví dụ 2027-01-31).`;
  if (m.endsWith(' must be true/false')) return `Ô ${field} chỉ nhận có hoặc không.`;
  if (m.endsWith(' must be a list of strings')) return `Ô ${field} phải là danh sách có chữ.`;
  if (m.includes(' must be one of ')) return `Giá trị ở ô ${field} không nằm trong các lựa chọn của mẫu.`;
  if (m.endsWith(' must be a lowercase sha256')) return 'Mã kiểm tra tệp nguồn không đúng. Hãy xuất lại tệp từ công cụ.';
  if (m === 'BLOCKED rate needs blocked_reason') return 'Dòng giá đang bị giữ lại phải ghi lý do.';
  if (m.startsWith('a CANDIDATE rate needs an amount')) return 'Dòng giá chờ duyệt phải có số tiền. Nếu không đọc được giá, hãy giữ dòng này lại và ghi lý do.';
  if (m === 'a CANDIDATE rate amount must be positive') return 'Số tiền của dòng giá chờ duyệt phải lớn hơn 0.';
  if (m === 'foreign-market rates cannot be CANDIDATE') return 'Giá cho thị trường nước ngoài không được đưa vào duyệt; hãy giữ dòng này lại.';
  if (m.startsWith('WEEKDAY/WEEKEND needs days_of_week')) return 'Giá ngày thường hoặc cuối tuần phải ghi rõ các thứ áp dụng đúng như nguồn.';
  if (m === 'BLOCKED charge needs blocked_reason') return 'Phụ thu đang bị giữ lại phải ghi lý do.';
  if (m === 'a CANDIDATE charge needs amount or percent') return 'Phụ thu chờ duyệt phải có số tiền hoặc phần trăm.';
  if (m === 'ROOM_UPGRADE needs from/to room when CANDIDATE') return 'Phụ thu nâng hạng phải ghi rõ hạng phòng gốc và hạng phòng nâng lên.';
  if (m === 'age_min > age_max') return 'Tuổi bắt đầu lớn hơn tuổi kết thúc.';
  if (m === 'BLOCKED policy needs blocked_reason') return 'Chính sách đang bị giữ lại phải ghi lý do.';
  if (m === 'days_before_min > days_before_max') return 'Số ngày báo trước tối thiểu lớn hơn số ngày tối đa.';
  if (m === 'penalty_percent > 100') return 'Phần trăm phạt hủy vượt quá 100%.';
  if (m === 'start_date after end_date') return 'Ngày bắt đầu sau ngày kết thúc.';
  if (m === 'EXACT period needs both dates') return 'Kỳ này phải có đủ ngày bắt đầu và ngày kết thúc.';
  if (m === 'excluded source needs exclusion_reason') return 'Tài liệu nguồn không nhập phải ghi lý do không nhập.';
  if (m === 'foreign-market documents are excluded in this scope') return 'Tài liệu cho thị trường nước ngoài không được nhập trong đợt này.';
  if (m === 'distance_m only belongs to BEACH_ACCESS') return 'Khoảng cách chỉ dùng cho thông tin đường ra biển.';
  if (m === 'distance 0 is not allowed to mean none/unknown') return 'Không ghi khoảng cách bằng 0 khi không rõ hoặc không có; hãy để trống.';
  if (m === 'GEO needs at least one evidence url/path') return 'Thông tin vị trí cần ít nhất một nguồn chứng cứ.';
  if (m === 'field is not correctable by v3') return 'Thông tin này không sửa được qua tệp CSV.';
  if (m === 'correction must change the value') return 'Thông tin sửa phải khác thông tin cũ.';
  if (m === 'beach_access_type value not allowed') return 'Kiểu đường ra biển không nằm trong các lựa chọn của mẫu.';
  if (m === 'view flag must be true/false/null') return 'Thông tin hướng biển chỉ nhận có, không, hoặc để trống.';
  if (m === 'beach_distance_m must be a positive integer or null') return 'Khoảng cách tới biển phải là số nguyên dương hoặc để trống.';
  if (m.startsWith('star_rating ')) return 'Hạng sao phải từ 1 đến 5 hoặc để trống.';
  if (m.includes(' must be a decimal string or null')) return 'Khoảng giá phải là số không âm hoặc để trống.';
  if (m.startsWith('price_segment ')) return 'Phân khúc giá phải có chữ (tối đa 200 ký tự) hoặc để trống.';
  if (m === 'only one HOTEL_LINK per hotel') return 'Mỗi khách sạn chỉ được có một dòng liên kết khách sạn.';
  if (m === 'hotel_ref has no HOTEL_LINK record') return 'Khách sạn này thiếu dòng liên kết khách sạn.';
  const ref = /^([a-z_]+)=\S* does not reference a ([A-Z_]+)/u.exec(m);
  if (ref) return `Ô ${fieldText(ref[1])} trỏ tới ${recordTypeText(ref[2])} không có trong tệp của khách sạn này.`;
  if (m.includes(' has no PERIOD')) return 'Kỳ áp dụng được nhắc tới chưa có trong tệp.';
  if (m.includes(' is not a ROOM_CATEGORY')) return 'Phụ thu nhắc tới một hạng phòng chưa có trong tệp.';
  if (m.startsWith('related record ') && m.endsWith(' not found')) return 'Mục cần xem lại nhắc tới một bản ghi không có trong tệp.';
  if (m === 'records from an excluded source must be BLOCKED') return 'Dữ liệu lấy từ tài liệu không nhập phải được giữ lại.';
  if (m === 'correction targets a different hotel than its HOTEL_LINK') return 'Dòng sửa thông tin trỏ tới một khách sạn khác với khách sạn đã liên kết.';
  if (m.includes('ambiguous duplicate rate')) return 'Có hai dòng giá chờ duyệt trùng nhau hoàn toàn. Hãy phân biệt theo kỳ, thứ, gói hoặc hạng phòng.';
  return 'Dòng này chưa đúng mẫu CSV của DIMO. Hãy xuất lại tệp từ công cụ; nếu vẫn lỗi, báo người quản lý.';
}

function makeIssue(rowNumber, recordId, message) {
  return { row_number: rowNumber, record_id: recordId, message, message_vi: translateIssueVi(message) };
}

export function checkGraph(records) {
  const issues = [];
  const byHotel = new Map();
  const links = new Map();
  const groups = new Map();

  for (const r of records) {
    if (!byHotel.has(r.hotel_ref)) byHotel.set(r.hotel_ref, new Map());
    byHotel.get(r.hotel_ref).set(r.record_id, r);
    if (r.record_type === 'HOTEL_LINK') {
      if (links.has(r.hotel_ref)) {
        issues.push(makeIssue(r.row_number, r.record_id, 'only one HOTEL_LINK per hotel'));
      }
      links.set(r.hotel_ref, r);
    }
    if (r.record_type === 'PERIOD') {
      if (!groups.has(r.hotel_ref)) groups.set(r.hotel_ref, new Set());
      groups.get(r.hotel_ref).add(r.payload.group_code);
    }
  }

  for (const r of records) {
    if (!links.has(r.hotel_ref)) {
      issues.push(makeIssue(r.row_number, r.record_id, 'hotel_ref has no HOTEL_LINK record'));
      continue;
    }
    const pool = byHotel.get(r.hotel_ref);
    for (const [field, rtype] of REFS[r.record_type] ?? []) {
      const ref = r.payload[field];
      if (ref === null || ref === undefined) continue;
      const target = pool.get(ref);
      if (!target || target.record_type !== rtype) {
        issues.push(makeIssue(r.row_number, r.record_id, `${field}=${ref} does not reference a ${rtype} of the same hotel`));
      }
    }
    for (const field of GROUP_REFS[r.record_type] ?? []) {
      const g = r.payload[field];
      const hotelGroups = groups.get(r.hotel_ref);
      if (g !== null && g !== undefined && (!hotelGroups || !hotelGroups.has(g))) {
        issues.push(makeIssue(r.row_number, r.record_id, `${field}=${g} has no PERIOD`));
      }
    }
    if (r.record_type === 'CHARGE') {
      for (const room of r.payload.applies_to_rooms ?? []) {
        if (room === 'ALL' || room === 'UNSPECIFIED') continue;
        const target = pool.get(room);
        if (!target || target.record_type !== 'ROOM_CATEGORY') {
          issues.push(makeIssue(r.row_number, r.record_id, `applies_to_rooms ${room} is not a ROOM_CATEGORY`));
        }
      }
    }
    if (r.record_type === 'REVIEW_ITEM') {
      for (const rel of r.payload.related_records ?? []) {
        if (!pool.has(rel)) {
          issues.push(makeIssue(r.row_number, r.record_id, `related record ${rel} not found`));
        }
      }
    }
    if (EXCLUDED_CHECK_TYPES.has(r.record_type)) {
      const src = pool.get(r.payload.source_ref);
      if (src && src.record_type === 'SOURCE_DOCUMENT' && src.payload.inclusion !== 'IMPORTABLE') {
        const eff = Object.prototype.hasOwnProperty.call(r.payload, 'effective_state') ? r.payload.effective_state : 'BLOCKED';
        if (eff !== 'BLOCKED') {
          issues.push(makeIssue(r.row_number, r.record_id, 'records from an excluded source must be BLOCKED'));
        }
      }
    }
    if (r.record_type === 'HOTEL_CORRECTION' && r.payload.target_hotel_id !== links.get(r.hotel_ref).payload.target_hotel_id) {
      issues.push(makeIssue(r.row_number, r.record_id, 'correction targets a different hotel than its HOTEL_LINK'));
    }
  }

  const seenScopes = new Map();
  for (const r of records) {
    if (r.record_type !== 'ROOM_RATE' || r.payload.effective_state !== 'CANDIDATE') continue;
    const p = r.payload;
    const scopeKey = JSON.stringify([
      r.hotel_ref, p.room_ref, p.rate_plan_ref, p.period_group, p.booking_segment,
      p.day_applicability, p.days_of_week, p.occupancy, p.market_scope, p.rate_kind,
      p.booking_window_group,
    ]);
    if (seenScopes.has(scopeKey)) {
      issues.push(makeIssue(r.row_number, r.record_id, `same scope as ${seenScopes.get(scopeKey).record_id}: ambiguous duplicate rate`));
    }
    seenScopes.set(scopeKey, r);
  }
  return issues;
}

// zl-dimo-specific safety check (not a v3 schema error): on DIMO, an open BLOCKER
// REVIEW_ITEM blocks approval of every rate/charge/policy sharing any record in
// related_records (SOURCE_DOCUMENT, ROOM_CATEGORY, RATE_PLAN, PERIOD).
export const SHARED_RECORD_TYPES = Object.freeze(['SOURCE_DOCUMENT', 'ROOM_CATEGORY', 'RATE_PLAN', 'PERIOD']);
const SHARED_RECORD_TYPE_SET = new Set(SHARED_RECORD_TYPES);
const SHARED_TYPE_LABELS_VI = Object.freeze({
  SOURCE_DOCUMENT: 'tài liệu nguồn',
  ROOM_CATEGORY: 'hạng phòng',
  RATE_PLAN: 'gói giá',
  PERIOD: 'giai đoạn áp dụng',
});

export const SINGLE_GROUP_POLICY_TYPES = Object.freeze([
  'CANCELLATION', 'CHILD', 'CHILD_SURCHARGE', 'EXTRA_BED', 'SURCHARGE',
]);

// Policy types without single-group enforcement keep this helper exported for callers inspecting policy scopes.
export function policyScopeKey(record) {
  const p = record?.payload ?? {};
  return JSON.stringify([
    record?.hotel_ref ?? '',
    p.policy_type ?? null,
    p.period_group ?? null,
    p.rate_plan_ref ?? null,
    p.booking_segment ?? 'UNSPECIFIED',
    p.day_applicability ?? 'ALL_DAYS',
  ]);
}

const SINGLE_GROUP_POLICY_SET = new Set(SINGLE_GROUP_POLICY_TYPES);

// On DIMO, policies do not store booking_segment, period_group, or rate_plan scope;
// for the 4 singleton-group policy types, every row of that type on a hotel must share one group_code.
export function checkPolicyGroupConsistency(records) {
  const warnings = [];
  const buckets = new Map();
  for (const r of records) {
    if (r.record_type !== 'POLICY') continue;
    const pType = r.payload?.policy_type ?? null;
    if (!SINGLE_GROUP_POLICY_SET.has(pType)) continue;
    const key = JSON.stringify([r.hotel_ref ?? '', pType]);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(r);
  }
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const groupCodes = new Set();
    for (const r of list) {
      const gc = typeof r.payload?.group_code === 'string' ? r.payload.group_code.trim() : '';
      if (!gc) {
        warnings.push({
          code: 'POLICY_GROUP_CODE_MISSING',
          row_number: r.row_number,
          record_id: r.record_id,
          policy_type: r.payload?.policy_type ?? null,
          message: `POLICY '${r.record_id}' (${r.payload?.policy_type}) shares hotel + policy_type with ${list.length - 1} other row(s) but lacks group_code`,
          message_vi: `Chính sách "${r.payload?.normalized_rule_vi ?? r.record_id}" có ${list.length} dòng cùng loại trong khách sạn nhưng chưa gom nhóm chung một mã nhóm (group_code).`,
        });
      } else {
        groupCodes.add(gc);
      }
    }
    if (groupCodes.size > 1) {
      const sorted = [...groupCodes].sort().join(', ');
      for (const r of list) {
        const gc = typeof r.payload?.group_code === 'string' ? r.payload.group_code.trim() : '';
        if (!gc) continue;
        warnings.push({
          code: 'POLICY_GROUP_CODE_MISMATCH',
          row_number: r.row_number,
          record_id: r.record_id,
          policy_type: r.payload?.policy_type ?? null,
          group_code: gc,
          message: `POLICY '${r.record_id}' (${r.payload?.policy_type}) uses differing group_code values (${sorted}) for the same hotel + policy_type`,
          message_vi: `Chính sách "${r.payload?.normalized_rule_vi ?? r.record_id}" có ${list.length} dòng cùng loại trong khách sạn nhưng đang tách nhiều mã nhóm khác nhau (${sorted}).`,
        });
      }
    }
  }
  return warnings;
}

const ALL_WEEK_DAYS = Object.freeze(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
const WEEKDAY_DEFAULT_DAYS = Object.freeze(['MON', 'TUE', 'WED', 'THU', 'SUN']);
const WEEKEND_DEFAULT_DAYS = Object.freeze(['FRI', 'SAT', 'SUN']);

function foldRoomKey(name) {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[đĐ]/gu, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

function normalizeRateAmount(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim();
  if (!s) return '';
  const m = /^([+-])?(\d+)(?:\.(\d+))?$/u.exec(s);
  if (!m) return s;
  const sign = m[1] === '-' ? '-' : '';
  const intPart = m[2].replace(/^0+/u, '') || '0';
  const fracPart = (m[3] ?? '').replace(/0+$/u, '');
  const num = fracPart ? `${intPart}.${fracPart}` : intPart;
  return num === '0' ? '0' : `${sign}${num}`;
}

function rateDaysOverlap(a, b) {
  const appA = a.day_applicability ?? 'ALL_DAYS';
  const appB = b.day_applicability ?? 'ALL_DAYS';
  const rawA = typeof a.days_of_week === 'string' && a.days_of_week.trim() ? a.days_of_week : null;
  const rawB = typeof b.days_of_week === 'string' && b.days_of_week.trim() ? b.days_of_week : null;
  if (!rawA && !rawB && ((appA === 'WEEKDAY' && appB === 'WEEKEND') || (appA === 'WEEKEND' && appB === 'WEEKDAY'))) {
    return false;
  }
  const toSet = (app, raw) => {
    if (raw) return new Set(raw.split(',').map(x => x.trim().toUpperCase()).filter(Boolean));
    if (app === 'WEEKEND') return new Set(WEEKEND_DEFAULT_DAYS);
    if (app === 'WEEKDAY') return new Set(WEEKDAY_DEFAULT_DAYS);
    return new Set(ALL_WEEK_DAYS);
  };
  const setA = toSet(appA, rawA);
  const setB = toSet(appB, rawB);
  for (const d of setA) if (setB.has(d)) return true;
  return false;
}

function overlapSegment(a, b) {
  const sA = a ?? 'UNSPECIFIED';
  const sB = b ?? 'UNSPECIFIED';
  return sA === sB || sA === 'ALL' || sB === 'ALL' || sA === 'UNSPECIFIED' || sB === 'UNSPECIFIED';
}

function overlapMarket(a, b) {
  const mA = a ?? 'UNSPECIFIED';
  const mB = b ?? 'UNSPECIFIED';
  return mA === mB || mA === 'ALL_MARKETS' || mB === 'ALL_MARKETS' || mA === 'UNSPECIFIED' || mB === 'UNSPECIFIED';
}

function periodIntervalsOverlap(aList, bList) {
  if (!aList?.length && !bList?.length) return true;
  if (!aList?.length || !bList?.length) return false;
  for (const a of aList) {
    for (const b of bList) {
      if (a.start <= b.end && b.start <= a.end) return true;
    }
  }
  return false;
}

// Section 4.4 guard: no two CANDIDATE BASE_SEASONAL ROOM_RATE rows from different SOURCE_DOCUMENTs
// may cover the same room, meal, days, segment/market, occupancy, and overlapping dates with different amounts.
export function checkCrossDocumentRateOverlap(records) {
  const warnings = [];
  const roomsByHotel = new Map();
  const periodsByHotel = new Map();
  const ratesByHotel = new Map();

  for (const r of records) {
    const href = r.hotel_ref ?? '';
    if (r.record_type === 'ROOM_CATEGORY') {
      let map = roomsByHotel.get(href);
      if (!map) { map = new Map(); roomsByHotel.set(href, map); }
      map.set(r.record_id, r.payload ?? {});
    } else if (r.record_type === 'PERIOD' && r.payload?.group_code) {
      let map = periodsByHotel.get(href);
      if (!map) { map = new Map(); periodsByHotel.set(href, map); }
      const gc = r.payload.group_code;
      let list = map.get(gc);
      if (!list) { list = []; map.set(gc, list); }
      if (r.payload.start_date || r.payload.end_date) {
        list.push({
          start: r.payload.start_date || '0000-01-01',
          end: r.payload.end_date || '9999-12-31',
        });
      }
    } else if (r.record_type === 'ROOM_RATE') {
      const p = r.payload ?? {};
      if (p.effective_state !== 'CANDIDATE') continue;
      if ((p.rate_kind ?? 'BASE_SEASONAL') !== 'BASE_SEASONAL') continue;
      let list = ratesByHotel.get(href);
      if (!list) { list = []; ratesByHotel.set(href, list); }
      list.push(r);
    }
  }

  const resolveRoomKey = (roomMap, roomRef) => {
    if (!roomMap || !roomRef) return '';
    const seen = new Set();
    let curId = roomRef;
    let cur = roomMap.get(curId);
    while (cur?.same_category_as && roomMap.has(cur.same_category_as) && !seen.has(cur.same_category_as)) {
      seen.add(curId);
      curId = cur.same_category_as;
      cur = roomMap.get(curId);
    }
    return foldRoomKey(cur?.normalized_name || cur?.original_name || '');
  };

  for (const [href, rates] of ratesByHotel.entries()) {
    const roomMap = roomsByHotel.get(href);
    const periodMap = periodsByHotel.get(href);
    for (let i = 0; i < rates.length; i++) {
      const a = rates[i];
      const ap = a.payload ?? {};
      const roomA = resolveRoomKey(roomMap, ap.room_ref);
      if (!roomA) continue;
      const amtA = normalizeRateAmount(ap.amount);
      if (!amtA) continue;
      const perA = periodMap?.get(ap.period_group) ?? [];

      for (let j = i + 1; j < rates.length; j++) {
        const b = rates[j];
        const bp = b.payload ?? {};
        if (ap.source_ref === bp.source_ref) continue;
        const roomB = resolveRoomKey(roomMap, bp.room_ref);
        if (roomA !== roomB) continue;
        if ((ap.meal_basis ?? 'UNSPECIFIED') !== (bp.meal_basis ?? 'UNSPECIFIED')) continue;
        if ((ap.occupancy ?? null) !== (bp.occupancy ?? null)) continue;
        if (!overlapSegment(ap.booking_segment, bp.booking_segment)) continue;
        if (!overlapMarket(ap.market_scope, bp.market_scope)) continue;
        if (!rateDaysOverlap(ap, bp)) continue;
        const perB = periodMap?.get(bp.period_group) ?? [];
        if (!periodIntervalsOverlap(perA, perB)) continue;
        const amtB = normalizeRateAmount(bp.amount);
        if (!amtB || amtA === amtB) continue;

        warnings.push({
          code: 'CROSS_DOCUMENT_RATE_OVERLAP',
          row_number: b.row_number,
          record_id: b.record_id,
          other_record_id: a.record_id,
          source_ref: bp.source_ref,
          other_source_ref: ap.source_ref,
          room_key: roomA,
          message: `ROOM_RATE '${b.record_id}' (${bp.source_ref}, ${bp.amount}) overlaps '${a.record_id}' (${ap.source_ref}, ${ap.amount}) for '${roomA}'`,
          message_vi: `Hai tài liệu khác nhau (${ap.source_ref} và ${bp.source_ref}) đều có giá mùa thường trùng hạng phòng "${roomA}", trùng bữa ăn, loại ngày và khoảng ngày nhưng khác số tiền (${ap.amount} và ${bp.amount}). Chỉ giữ giá mua thật hoặc tách rõ thị trường/đối tượng, hoặc tạo REVIEW_ITEM mức BLOCKER.`,
        });
      }
    }
  }
  return warnings;
}

export function checkZlDimoWarnings(records) {
  const warnings = [];
  const byHotel = new Map();
  for (const r of records) {
    let pool = byHotel.get(r.hotel_ref);
    if (!pool) {
      pool = new Map();
      byHotel.set(r.hotel_ref, pool);
    }
    pool.set(r.record_id, r);
  }
  // zl-dimo never invents a date the source does not give (stricter than the shared v3 schema, which only checks EXACT).
  for (const r of records) {
    if (r.record_type !== 'PERIOD') continue;
    const p = r.payload ?? {};
    const bad = p.date_status === 'END_UNSPECIFIED' ? !(p.start_date && !p.end_date)
      : p.date_status === 'START_UNSPECIFIED' ? !(!p.start_date && p.end_date)
        : (p.date_status === 'TBA' || p.date_status === 'CONFLICT') ? Boolean(p.start_date || p.end_date) : false;
    if (!bad) continue;
    warnings.push({
      code: 'PERIOD_DATES_DO_NOT_MATCH_STATUS',
      row_number: r.row_number,
      record_id: r.record_id,
      message: `${p.date_status} period '${r.record_id}' has dates that do not match its date_status`,
      message_vi: p.date_status === 'END_UNSPECIFIED'
        ? `Kỳ "${p.label ?? 'áp dụng'}" chỉ có ngày bắt đầu trong nguồn: phải để trống ngày kết thúc, không tự điền ngày nguồn không ghi.`
        : `Kỳ "${p.label ?? 'áp dụng'}" có ngày không khớp với nguồn (${statusText(p.date_status)}). Không tự điền ngày nguồn không ghi.`,
    });
  }
  for (const r of records) {
    if (r.record_type !== 'REVIEW_ITEM' || r.payload?.severity !== 'BLOCKER') continue;
    const pool = byHotel.get(r.hotel_ref);
    if (!pool || !Array.isArray(r.payload.related_records)) continue;
    for (const rel of r.payload.related_records) {
      const target = pool.get(rel);
      if (!target || !SHARED_RECORD_TYPE_SET.has(target.record_type)) continue;
      const typeVi = SHARED_TYPE_LABELS_VI[target.record_type] ?? target.record_type;
      warnings.push({
        code: 'BLOCKER_TARGETS_SHARED_RECORD',
        row_number: r.row_number,
        record_id: r.record_id,
        target_id: rel,
        target_type: target.record_type,
        message: `BLOCKER review item references shared ${target.record_type} '${rel}'`,
        message_vi: `Một mục cần xem lại đang giữ lại cả ${typeVi} dùng chung, nên các dòng giá đúng dùng ${typeVi} này cũng bị giữ lại trên DIMO. Hãy chỉ giữ lại dòng giá, phụ thu hoặc chính sách bị ảnh hưởng trực tiếp, hoặc hạ mục này xuống mức nhắc nhở.`,
      });
    }
  }
  warnings.push(...checkPolicyGroupConsistency(records));
  warnings.push(...checkCrossDocumentRateOverlap(records));
  return warnings;
}

export function parseRows(rows) {
  const issues = [];
  const records = [];
  const iter = rows[Symbol.iterator]();
  const first = iter.next();
  const header = first.done ? null : first.value;
  if (!header || header.length !== HEADER.length || HEADER.some((col, i) => header[i] !== col)) {
    return { records: [], issues: [makeIssue(1, '', 'header must be exactly: ' + HEADER.join(','))], warnings: [] };
  }
  const seen = new Set();
  let rowNumber = 1;
  for (let next = iter.next(); !next.done; next = iter.next()) {
    rowNumber++;
    if (rowNumber - 1 > MAX_ROWS) {
      issues.push(makeIssue(rowNumber, '', `more than ${MAX_ROWS} rows`));
      break;
    }
    const row = next.value;
    if (!Array.isArray(row) || row.length !== HEADER.length) {
      issues.push(makeIssue(rowNumber, '', 'wrong column count'));
      continue;
    }
    const [ver, rtype, rid, href, op, pj] = row;
    if (ver !== SCHEMA_VERSION) {
      issues.push(makeIssue(rowNumber, rid ?? '', 'schema_version must be ' + SCHEMA_VERSION));
      continue;
    }
    if (!RECORD_TYPE_SET.has(rtype)) {
      issues.push(makeIssue(rowNumber, rid ?? '', 'unknown record_type'));
      continue;
    }
    if (!ID_RE.test(rid ?? '')) {
      issues.push(makeIssue(rowNumber, rid ?? '', 'bad record_id'));
      continue;
    }
    if (!REF_RE.test(href ?? '')) {
      issues.push(makeIssue(rowNumber, rid ?? '', 'bad hotel_ref'));
      continue;
    }
    const allowedOps = OPERATIONS[rtype] ?? DEFAULT_OPERATION;
    if (!allowedOps.includes(op)) {
      issues.push(makeIssue(rowNumber, rid, `operation '${op}' not allowed for ${rtype}`));
      continue;
    }
    if ([...(pj ?? '')].length > MAX_PAYLOAD_CHARS) {
      issues.push(makeIssue(rowNumber, rid, 'payload too long'));
      continue;
    }
    let payload;
    try {
      payload = parseStrictJsonObject(pj);
    } catch (error) {
      issues.push(makeIssue(rowNumber, rid, `payload_json invalid: ${error.message}`));
      continue;
    }
    const key = href + '\u0000' + rid;
    if (seen.has(key)) {
      issues.push(makeIssue(rowNumber, rid, 'duplicate record_id for hotel'));
      continue;
    }
    seen.add(key);
    for (const msg of validatePayload(rtype, payload)) {
      issues.push(makeIssue(rowNumber, rid, msg));
    }
    records.push({
      row_number: rowNumber,
      record_type: rtype,
      record_id: rid,
      hotel_ref: href,
      operation: op,
      payload,
    });
  }
  issues.push(...checkGraph(records));
  const warnings = checkZlDimoWarnings(records);
  return { records, issues, warnings };
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

export function dumpsPayload(payload) {
  return JSON.stringify(sortKeysDeep(payload));
}

export function localHotelId(hotelRef) {
  return LOCAL_ID_PREFIX + hotelRef;
}

// RFC 4180 CSV parser matching Python csv.reader default dialect.
export function parseCsvText(text) {
  const rows = [];
  if (!text) return rows;
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (text[i + 1] === '\n') i++;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (inQuotes || field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function csvCell(value) {
  const str = String(value ?? '');
  return /[",\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

export function serializeCsvRows(rows) {
  return rows.map(row => row.map(csvCell).join(',')).join('\n') + '\n';
}

export function validateCsvText(text) {
  return parseRows(parseCsvText(text));
}

export function validateForZlDimoExport(text) {
  const res = validateCsvText(text);
  const canExport = res.issues.length === 0 && res.warnings.length === 0;
  return { ok: canExport, canExport, ...res };
}
