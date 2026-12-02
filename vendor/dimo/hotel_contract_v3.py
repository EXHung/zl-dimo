# -*- coding: utf-8 -*-
"""Hotel contract CSV v3 - one long-form, typed, application-importable file.

Single source of truth for the v3 CSV shared by the Tool-ks builder and the
pilot importer.  The two copies MUST be byte-identical (sha256 pinned in the
test suites of both projects).  Standard library only.

Every row is ``schema_version, record_type, record_id, hotel_ref, operation,
payload_json``.  ``payload_json`` is a JSON object whose keys are validated
against a closed per-record-type schema: unknown keys, missing required keys,
wrong types and out-of-vocabulary enum values are errors.  A value that the
source does not state is JSON ``null`` - never 0, never a default.

Typed concepts are deliberately separate record types / enums so that a room
price can never be confused with an upgrade, extra bed, extra person, child
charge, meal supplement, holiday additive or discount.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

SCHEMA_VERSION = "3.0.0"
HEADER = ("schema_version", "record_type", "record_id", "hotel_ref", "operation", "payload_json")
MAX_ROWS = 3000
MAX_PAYLOAD_CHARS = 20000
LOCAL_ID_PREFIX = "h_dmt_"

# ---- vocabularies -------------------------------------------------------
RECORD_TYPES = (
    "HOTEL_LINK", "SOURCE_DOCUMENT", "ROOM_CATEGORY", "RATE_PLAN", "PERIOD",
    "ROOM_RATE", "CHARGE", "POLICY", "GEO", "REVIEW_ITEM", "HOTEL_CORRECTION",
)
OPERATIONS = {
    "HOTEL_LINK": ("LINK",),
    "HOTEL_CORRECTION": ("UPDATE",),
}
DEFAULT_OPERATION = ("CREATE",)

MARKET_SCOPES = ("ALL_MARKETS", "DOMESTIC_VN", "UNSPECIFIED", "FOREIGN_MARKET")
DOC_KINDS = ("CONTRACT", "PROMOTION", "RATE_SHEET", "AMENDMENT", "OTHER")
INCLUSION = ("IMPORTABLE", "EXCLUDED_FOREIGN_MARKET", "EXCLUDED_OTHER")
SIGNED = ("SIGNED", "UNSIGNED_OR_BLANK_PARTY", "NOT_A_CONTRACT", "UNKNOWN")
MEAL_BASIS = ("RO", "BB", "HB", "FB", "AI", "UNSPECIFIED")
PERIOD_KINDS = ("SEASON", "HOLIDAY", "PROMOTION_STAY", "BOOKING_WINDOW", "FESTIVAL", "CONTRACT_VALIDITY")
DATE_STATUS = ("EXACT", "START_UNSPECIFIED", "END_UNSPECIFIED", "CONFLICT", "TBA")
RATE_KINDS = ("BASE_SEASONAL", "HOLIDAY_REPLACEMENT", "PROMOTIONAL")
SEGMENTS = ("FIT", "GIT", "ALL", "UNSPECIFIED")
DAY_APPLICABILITY = ("ALL_DAYS", "WEEKDAY", "WEEKEND")
HOLIDAY_RULE = ("NOT_STATED", "EXCLUDES_HOLIDAYS", "HOLIDAYS_ONLY")
TAX_STATUS = ("INCLUDED", "EXCLUDED", "NET_LABEL", "NOT_STATED")
EFFECTIVE_STATE = ("CANDIDATE", "BLOCKED")
CURRENCIES = ("VND",)
RATE_UNITS = ("ROOM_NIGHT",)
CHARGE_TYPES = (
    "EXTRA_BED", "EXTRA_ADULT", "EXTRA_PERSON", "CHILD_CHARGE", "MEAL_SUPPLEMENT",
    "HOLIDAY_ADDITIVE", "FESTIVAL_ADDITIVE", "ROOM_UPGRADE", "EARLY_CHECKIN",
    "LATE_CHECKOUT", "EARLY_BOOKING_DISCOUNT", "PARKING", "TRANSFER", "OTHER_SERVICE",
)
CHARGE_UNITS = (
    "PER_ROOM_PER_NIGHT", "PER_PERSON_PER_NIGHT", "PER_BED_PER_NIGHT", "PER_NIGHT_UNSPECIFIED_BASIS",
    "PER_ROOM_UNSPECIFIED_PERIOD", "PER_BOOKING", "PER_TRIP", "PER_VEHICLE_PER_MONTH",
    "PER_VEHICLE_PER_NIGHT", "PERCENT_OF_ONE_NIGHT", "PERCENT_OF_ROOM_TOTAL", "UNSPECIFIED",
)
POLICY_TYPES = (
    "CANCELLATION", "NO_SHOW", "SHORTENED_STAY", "DEPOSIT", "PAYMENT", "REFUND",
    "CHILD", "OCCUPANCY", "EXTRA_BED", "CHECK_IN", "CHECK_OUT", "EARLY_CHECK_IN",
    "LATE_CHECK_OUT", "HOLIDAY_RESTRICTION", "MIN_STAY", "BOOKING_LEAD_TIME",
    "INCLUSION", "EXCLUSION", "PROMOTION_ELIGIBILITY", "STACKING", "FIT_GIT",
    "TAX_SERVICE", "RATE_ADJUSTMENT", "DISTRIBUTION_RESTRICTION", "ROOM_ALLOCATION", "OTHER",
)
PENALTY_BASIS = ("TOTAL_BOOKING", "ROOM_TOTAL", "ONE_NIGHT", "FULL_STAY", "DEPOSIT", "NOT_STATED")
GEO_ASSERTIONS = ("BEACH_ACCESS", "SEA_VIEW", "LAKE_VIEW", "RIVER_VIEW", "CITY_VIEW", "MOUNTAIN_VIEW", "PARK_VIEW")
GEO_VALUES = ("TRUE", "FALSE", "UNVERIFIED")
REVIEW_KINDS = ("CONFLICT", "AMBIGUITY", "MISSING", "MALFORMED", "SCOPE", "OVERLAP", "IDENTITY", "DATA_QUALITY")
SEVERITIES = ("BLOCKER", "WARNING", "INFO")
# Only these fields can ever be corrected by a v3 file.
CORRECTABLE_FIELDS = {
    "hotels": ("has_sea_view", "beach_access_type", "beach_distance_m", "province_city",
               "star_rating", "price_range_min", "price_range_max", "price_segment"),
    "room_types": ("is_sea_view",),
}
# Money fields are carried as decimal strings ("1350000") or null, never floats.
DECIMAL_CORRECTION_FIELDS = ("price_range_min", "price_range_max")
BEACH_ACCESS_VALUES = ("PRIVATE_BEACH", "BEACHFRONT", "ACROSS_ROAD", "WALKING_DISTANCE", "NONE")

# ---- field kinds --------------------------------------------------------
S, T, I, D, DATE, B, L, E, J, SHA = "str", "text", "int", "dec", "date", "bool", "list", "enum", "json", "sha"


@dataclass(frozen=True)
class F:
    name: str
    kind: str
    required: bool = False     # key must be present AND non-null
    enum: Tuple[str, ...] = ()
    max_len: int = 500


COMMON_EVIDENCE = (F("source_ref", S, True), F("page_ref", S, True), F("source_excerpt", T, True, max_len=2000))

SCHEMAS: Dict[str, Tuple[F, ...]] = {
    "HOTEL_LINK": (
        F("target_hotel_id", S, True), F("expected_name", S, True), F("source_url", S, True),
        F("identity_evidence", T, True, max_len=2000),
    ),
    "SOURCE_DOCUMENT": (
        F("source_url", S, True), F("filename", S, True), F("sha256", SHA, True), F("media_type", S, True),
        F("page_count", I, True), F("document_kind", E, True, DOC_KINDS), F("title", S, True),
        F("market_scope", E, True, MARKET_SCOPES), F("market_note", T), F("language", S, True),
        F("issue_date", DATE), F("stay_from", DATE), F("stay_to", DATE),
        F("booking_from", DATE), F("booking_to", DATE), F("validity_note", T, True, max_len=2000),
        F("signed_status", E, True, SIGNED), F("inclusion", E, True, INCLUSION),
        F("exclusion_reason", T), F("sequence_no", I, True),
    ),
    "ROOM_CATEGORY": COMMON_EVIDENCE + (
        F("original_name", S, True), F("normalized_name", S, True), F("bed_config", S),
        F("size_m2", D), F("room_count", I), F("max_adults", I), F("max_children", I),
        F("max_occupancy", I), F("view_note", T), F("features", T, max_len=2000),
        F("same_category_as", S), F("alias_evidence", T),
    ),
    "RATE_PLAN": COMMON_EVIDENCE + (
        F("code", S, True), F("name", S, True), F("meal_basis", E, True, MEAL_BASIS),
        F("inclusions", T, max_len=2000), F("package_conditions", T, max_len=2000),
    ),
    "PERIOD": COMMON_EVIDENCE + (
        F("group_code", S, True), F("label", S, True), F("kind", E, True, PERIOD_KINDS),
        F("start_date", DATE), F("end_date", DATE), F("raw_text", T, True),
        F("date_status", E, True, DATE_STATUS), F("note", T),
    ),
    "ROOM_RATE": COMMON_EVIDENCE + (
        F("room_ref", S, True), F("rate_plan_ref", S, True), F("period_group", S, True),
        F("rate_kind", E, True, RATE_KINDS), F("market_scope", E, True, MARKET_SCOPES),
        F("booking_segment", E, True, SEGMENTS), F("segment_rule", T),
        F("booking_window_group", S), F("day_applicability", E, True, DAY_APPLICABILITY),
        F("days_of_week", S), F("holiday_rule", E, True, HOLIDAY_RULE), F("occupancy", S),
        F("meal_basis", E, True, MEAL_BASIS), F("currency", E, True, CURRENCIES),
        F("amount", D), F("raw_amount_text", S, True), F("charge_unit", E, True, RATE_UNITS),
        F("tax_status", E, True, TAX_STATUS), F("service_charge_status", E, True, TAX_STATUS),
        F("min_stay_nights", I), F("conditions", T, max_len=2000),
        F("effective_state", E, True, EFFECTIVE_STATE), F("blocked_reason", T),
    ),
    "CHARGE": COMMON_EVIDENCE + (
        F("charge_type", E, True, CHARGE_TYPES), F("applies_to_rooms", L, True),
        F("from_room_ref", S), F("to_room_ref", S), F("rate_plan_ref", S), F("period_group", S),
        F("booking_segment", E, True, SEGMENTS), F("day_applicability", E, True, DAY_APPLICABILITY),
        F("age_min", I), F("age_max", I), F("age_max_inclusive", B),
        F("amount", D), F("percent", D), F("raw_amount_text", S, True), F("currency", E, True, CURRENCIES),
        F("charge_unit", E, True, CHARGE_UNITS), F("includes", T), F("max_quantity", I),
        F("conditions", T, max_len=2000), F("effective_state", E, True, EFFECTIVE_STATE), F("blocked_reason", T),
    ),
    "POLICY": COMMON_EVIDENCE + (
        F("policy_type", E, True, POLICY_TYPES), F("group_code", S), F("rate_plan_ref", S),
        F("period_group", S), F("booking_segment", E, True, SEGMENTS),
        F("day_applicability", E, True, DAY_APPLICABILITY), F("days_before_min", I), F("days_before_max", I),
        F("penalty_percent", D), F("penalty_basis", E, True, PENALTY_BASIS), F("flat_fee", D),
        F("time_value", S), F("age_min", I), F("age_max", I), F("normalized_rule_vi", T, True, max_len=2000),
        F("boundary_flags", L), F("effective_state", E, True, EFFECTIVE_STATE), F("blocked_reason", T),
    ),
    "GEO": (
        F("assertion", E, True, GEO_ASSERTIONS), F("value", E, True, GEO_VALUES), F("scope", S, True),
        F("distance_m", I), F("evidence", T, True, max_len=3000), F("evidence_urls", L, True),
        F("apply_to_hotel_if_null", B, True),
    ),
    "REVIEW_ITEM": (
        F("kind", E, True, REVIEW_KINDS), F("severity", E, True, SEVERITIES), F("related_records", L, True),
        F("subject", S, True), F("description_vi", T, True, max_len=3000), F("source_values", T, max_len=2000),
        F("source_ref", S), F("page_ref", S),
    ),
    "HOTEL_CORRECTION": (
        F("target_hotel_id", S, True), F("target_table", E, True, tuple(CORRECTABLE_FIELDS)),
        F("target_row_id", S, True), F("field", S, True), F("expected_before", J, True),
        F("after", J, True), F("expected_hotel_rowversion", I, True), F("evidence", T, True, max_len=3000),
        F("evidence_urls", L, True), F("root_cause", T, True, max_len=3000), F("reason_vi", T, True),
    ),
}

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
_REF_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


@dataclass
class Issue:
    row_number: int
    record_id: str
    message: str


def _check_value(spec: F, value: Any) -> Optional[str]:
    if value is None:
        # JSON-valued fields (correction before/after) may legitimately be null.
        return f"{spec.name} is required" if spec.required and spec.kind != J else None
    k = spec.kind
    if k in (S, T):
        if not isinstance(value, str) or not value.strip():
            return f"{spec.name} must be a non-empty string or null"
        if len(value) > spec.max_len or _CTRL_RE.search(value):
            return f"{spec.name} too long or has control characters"
    elif k == I:
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return f"{spec.name} must be a non-negative integer"
    elif k == D:
        if not isinstance(value, str):
            return f"{spec.name} must be a decimal string"
        try:
            d = Decimal(value)
        except InvalidOperation:
            return f"{spec.name} is not a decimal"
        if not d.is_finite() or d < 0 or d.as_tuple().exponent < -2:
            return f"{spec.name} is not a valid non-negative amount"
    elif k == DATE:
        if not isinstance(value, str) or not _DATE_RE.match(value):
            return f"{spec.name} must be YYYY-MM-DD"
        from datetime import date
        try:
            date.fromisoformat(value)
        except ValueError:
            return f"{spec.name} is not a real date"
    elif k == B:
        if not isinstance(value, bool):
            return f"{spec.name} must be true/false"
    elif k == L:
        if not isinstance(value, list) or not all(isinstance(x, str) and x.strip() for x in value):
            return f"{spec.name} must be a list of strings"
    elif k == E:
        if value not in spec.enum:
            return f"{spec.name} must be one of {','.join(spec.enum)}"
    elif k == SHA:
        if not isinstance(value, str) or not _SHA_RE.match(value):
            return f"{spec.name} must be a lowercase sha256"
    elif k == J:
        pass  # any JSON scalar/null; validated by the correction allowlist
    return None


def validate_payload(record_type: str, payload: Any) -> List[str]:
    errors: List[str] = []
    if not isinstance(payload, dict):
        return ["payload must be a JSON object"]
    schema = SCHEMAS[record_type]
    names = {f.name for f in schema}
    unknown = sorted(set(payload) - names)
    if unknown:
        errors.append("unknown fields: " + ",".join(unknown))
    for spec in schema:
        if spec.name not in payload:
            errors.append(f"{spec.name} missing (use null when the source does not state it)")
            continue
        msg = _check_value(spec, payload[spec.name])
        if msg:
            errors.append(msg)
    if errors:
        return errors
    p = payload
    # cross-field rules
    if record_type == "ROOM_RATE":
        if p["effective_state"] == "BLOCKED" and not p["blocked_reason"]:
            errors.append("BLOCKED rate needs blocked_reason")
        if p["effective_state"] == "CANDIDATE":
            if p["amount"] is None:
                errors.append("a CANDIDATE rate needs an amount; unreadable amounts must be BLOCKED")
            elif Decimal(p["amount"]) <= 0:
                errors.append("a CANDIDATE rate amount must be positive")
            if p["market_scope"] == "FOREIGN_MARKET":
                errors.append("foreign-market rates cannot be CANDIDATE")
        if p["day_applicability"] != "ALL_DAYS" and not p["days_of_week"]:
            errors.append("WEEKDAY/WEEKEND needs days_of_week exactly as the source defines them")
    if record_type == "CHARGE":
        if p["effective_state"] == "BLOCKED" and not p["blocked_reason"]:
            errors.append("BLOCKED charge needs blocked_reason")
        if p["amount"] is None and p["percent"] is None and p["effective_state"] == "CANDIDATE":
            errors.append("a CANDIDATE charge needs amount or percent")
        if p["charge_type"] == "ROOM_UPGRADE" and not (p["from_room_ref"] and p["to_room_ref"]) and p["effective_state"] == "CANDIDATE":
            errors.append("ROOM_UPGRADE needs from/to room when CANDIDATE")
        if p["age_min"] is not None and p["age_max"] is not None and p["age_min"] > p["age_max"]:
            errors.append("age_min > age_max")
    if record_type == "POLICY":
        if p["effective_state"] == "BLOCKED" and not p["blocked_reason"]:
            errors.append("BLOCKED policy needs blocked_reason")
        if p["days_before_min"] is not None and p["days_before_max"] is not None and p["days_before_min"] > p["days_before_max"]:
            errors.append("days_before_min > days_before_max")
        if p["penalty_percent"] is not None and Decimal(p["penalty_percent"]) > 100:
            errors.append("penalty_percent > 100")
    if record_type == "PERIOD":
        if p["start_date"] and p["end_date"] and p["start_date"] > p["end_date"]:
            errors.append("start_date after end_date")
        if p["date_status"] == "EXACT" and not (p["start_date"] and p["end_date"]):
            errors.append("EXACT period needs both dates")
    if record_type == "SOURCE_DOCUMENT":
        if p["inclusion"] != "IMPORTABLE" and not p["exclusion_reason"]:
            errors.append("excluded source needs exclusion_reason")
        if p["market_scope"] == "FOREIGN_MARKET" and p["inclusion"] == "IMPORTABLE":
            errors.append("foreign-market documents are excluded in this scope")
    if record_type == "GEO":
        if p["distance_m"] is not None and p["assertion"] != "BEACH_ACCESS":
            errors.append("distance_m only belongs to BEACH_ACCESS")
        if p["distance_m"] == 0:
            errors.append("distance 0 is not allowed to mean none/unknown")
        if not p["evidence_urls"]:
            errors.append("GEO needs at least one evidence url/path")
    if record_type == "HOTEL_CORRECTION":
        allowed = CORRECTABLE_FIELDS.get(p["target_table"], ())
        if p["field"] not in allowed:
            errors.append("field is not correctable by v3")
        if p["expected_before"] == p["after"]:
            errors.append("correction must change the value")
        if p["field"] == "beach_access_type" and p["after"] not in BEACH_ACCESS_VALUES + (None,):
            errors.append("beach_access_type value not allowed")
        if p["field"] in ("has_sea_view", "is_sea_view") and p["after"] not in (True, False, None):
            errors.append("view flag must be true/false/null")
        if p["field"] == "beach_distance_m" and p["after"] is not None and (not isinstance(p["after"], int) or p["after"] <= 0):
            errors.append("beach_distance_m must be a positive integer or null")
        if p["field"] == "star_rating":
            for side in ("expected_before", "after"):
                v = p[side]
                if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= 5):
                    errors.append(f"star_rating {side} must be an integer 1..5 or null (never a default)")
        if p["field"] in DECIMAL_CORRECTION_FIELDS:
            for side in ("expected_before", "after"):
                v = p[side]
                if v is None:
                    continue
                try:
                    ok = isinstance(v, str) and Decimal(v).is_finite() and Decimal(v) >= 0 and Decimal(v).as_tuple().exponent >= -2
                except InvalidOperation:
                    ok = False
                if not ok:
                    errors.append(f"{p['field']} {side} must be a decimal string or null")
        if p["field"] == "price_segment" and p["after"] is not None and (not isinstance(p["after"], str) or not p["after"].strip() or len(p["after"]) > 200):
            errors.append("price_segment must be a short non-empty string or null")
    return errors


# Reference fields that must point to another record of the same hotel.
REFS = {
    "ROOM_CATEGORY": (("source_ref", "SOURCE_DOCUMENT"), ("same_category_as", "ROOM_CATEGORY")),
    "RATE_PLAN": (("source_ref", "SOURCE_DOCUMENT"),),
    "PERIOD": (("source_ref", "SOURCE_DOCUMENT"),),
    "ROOM_RATE": (("source_ref", "SOURCE_DOCUMENT"), ("room_ref", "ROOM_CATEGORY"), ("rate_plan_ref", "RATE_PLAN")),
    "CHARGE": (("source_ref", "SOURCE_DOCUMENT"), ("from_room_ref", "ROOM_CATEGORY"), ("to_room_ref", "ROOM_CATEGORY"), ("rate_plan_ref", "RATE_PLAN")),
    "POLICY": (("source_ref", "SOURCE_DOCUMENT"), ("rate_plan_ref", "RATE_PLAN")),
    "REVIEW_ITEM": (("source_ref", "SOURCE_DOCUMENT"),),
}
GROUP_REFS = {"ROOM_RATE": ("period_group", "booking_window_group"), "CHARGE": ("period_group",), "POLICY": ("period_group",)}


@dataclass
class Record:
    row_number: int
    record_type: str
    record_id: str
    hotel_ref: str
    operation: str
    payload: Dict[str, Any]


def parse_rows(rows: Iterable[Sequence[str]]) -> Tuple[List[Record], List[Issue]]:
    """Parse already-split CSV rows (first row = header). Pure; no I/O."""
    issues: List[Issue] = []
    records: List[Record] = []
    it = iter(rows)
    header = next(it, None)
    if header is None or tuple(header) != HEADER:
        return [], [Issue(1, "", "header must be exactly: " + ",".join(HEADER))]
    seen = set()
    for n, row in enumerate(it, 2):
        if n - 1 > MAX_ROWS:
            issues.append(Issue(n, "", f"more than {MAX_ROWS} rows"))
            break
        if len(row) != len(HEADER):
            issues.append(Issue(n, "", "wrong column count"))
            continue
        ver, rtype, rid, href, op, pj = row
        if ver != SCHEMA_VERSION:
            issues.append(Issue(n, rid, "schema_version must be " + SCHEMA_VERSION)); continue
        if rtype not in RECORD_TYPES:
            issues.append(Issue(n, rid, "unknown record_type")); continue
        if not _ID_RE.match(rid or ""):
            issues.append(Issue(n, rid, "bad record_id")); continue
        if not _REF_RE.match(href or ""):
            issues.append(Issue(n, rid, "bad hotel_ref")); continue
        if op not in OPERATIONS.get(rtype, DEFAULT_OPERATION):
            issues.append(Issue(n, rid, f"operation {op!r} not allowed for {rtype}")); continue
        if len(pj) > MAX_PAYLOAD_CHARS:
            issues.append(Issue(n, rid, "payload too long")); continue
        try:
            payload = json.loads(pj, parse_float=lambda s: (_ for _ in ()).throw(ValueError("floats are not allowed; use decimal strings")))
        except (ValueError, RecursionError) as exc:
            issues.append(Issue(n, rid, f"payload_json invalid: {exc}")); continue
        key = (href, rid)
        if key in seen:
            issues.append(Issue(n, rid, "duplicate record_id for hotel")); continue
        seen.add(key)
        for msg in validate_payload(rtype, payload):
            issues.append(Issue(n, rid, msg))
        records.append(Record(n, rtype, rid, href, op, payload))
    issues.extend(check_graph(records))
    return records, issues


def check_graph(records: List[Record]) -> List[Issue]:
    issues: List[Issue] = []
    by_hotel: Dict[str, Dict[str, Record]] = {}
    links: Dict[str, Record] = {}
    groups: Dict[str, set] = {}
    for r in records:
        by_hotel.setdefault(r.hotel_ref, {})[r.record_id] = r
        if r.record_type == "HOTEL_LINK":
            if r.hotel_ref in links:
                issues.append(Issue(r.row_number, r.record_id, "only one HOTEL_LINK per hotel"))
            links[r.hotel_ref] = r
        if r.record_type == "PERIOD":
            groups.setdefault(r.hotel_ref, set()).add(r.payload.get("group_code"))
    for r in records:
        if r.hotel_ref not in links:
            issues.append(Issue(r.row_number, r.record_id, "hotel_ref has no HOTEL_LINK record"))
            continue
        pool = by_hotel[r.hotel_ref]
        for field, rtype in REFS.get(r.record_type, ()):
            ref = r.payload.get(field)
            if ref is None:
                continue
            target = pool.get(ref)
            if target is None or target.record_type != rtype:
                issues.append(Issue(r.row_number, r.record_id, f"{field}={ref} does not reference a {rtype} of the same hotel"))
        for field in GROUP_REFS.get(r.record_type, ()):
            g = r.payload.get(field)
            if g is not None and g not in groups.get(r.hotel_ref, set()):
                issues.append(Issue(r.row_number, r.record_id, f"{field}={g} has no PERIOD"))
        if r.record_type == "CHARGE":
            for room in r.payload.get("applies_to_rooms") or []:
                if room in ("ALL", "UNSPECIFIED"):
                    continue
                t = pool.get(room)
                if t is None or t.record_type != "ROOM_CATEGORY":
                    issues.append(Issue(r.row_number, r.record_id, f"applies_to_rooms {room} is not a ROOM_CATEGORY"))
        if r.record_type == "REVIEW_ITEM":
            for rel in r.payload.get("related_records") or []:
                if rel not in pool:
                    issues.append(Issue(r.row_number, r.record_id, f"related record {rel} not found"))
        if r.record_type in ("ROOM_RATE", "CHARGE", "ROOM_CATEGORY", "RATE_PLAN", "PERIOD", "POLICY"):
            src = pool.get(r.payload.get("source_ref"))
            if src is not None and src.record_type == "SOURCE_DOCUMENT" and src.payload.get("inclusion") != "IMPORTABLE":
                if r.payload.get("effective_state", "BLOCKED") != "BLOCKED":
                    issues.append(Issue(r.row_number, r.record_id, "records from an excluded source must be BLOCKED"))
        if r.record_type == "HOTEL_CORRECTION" and r.payload["target_hotel_id"] != links[r.hotel_ref].payload["target_hotel_id"]:
            issues.append(Issue(r.row_number, r.record_id, "correction targets a different hotel than its HOTEL_LINK"))
    # overlapping CANDIDATE room rates with identical scope are ambiguous (Friday and Saturday are
    # different scopes when the source prices them separately: days_of_week is part of the scope)
    seen: Dict[tuple, Record] = {}
    for r in records:
        if r.record_type != "ROOM_RATE" or r.payload["effective_state"] != "CANDIDATE":
            continue
        p = r.payload
        k = (r.hotel_ref, p["room_ref"], p["rate_plan_ref"], p["period_group"], p["booking_segment"],
             p["day_applicability"], p["days_of_week"], p["occupancy"], p["market_scope"], p["rate_kind"],
             p["booking_window_group"])
        if k in seen:
            issues.append(Issue(r.row_number, r.record_id, f"same scope as {seen[k].record_id}: ambiguous duplicate rate"))
        seen[k] = r
    return issues


def dumps_payload(payload: Dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def local_hotel_id(hotel_ref: str) -> str:
    return LOCAL_ID_PREFIX + hotel_ref
