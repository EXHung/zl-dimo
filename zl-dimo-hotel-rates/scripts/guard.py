"""Offline checker for one room selection at a time. Never authorizes a sale."""
import json
import sys
from datetime import date

DIMENSIONS = {"hotel", "room", "plan", "segment", "market", "meal", "extra_bed", "has_child", "night"}
BINARY = {"extra_bed", "has_child"}


def valid(key, value):
    if key in BINARY:
        return type(value) is bool
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        return False
    if key == "night":
        try:
            return date.fromisoformat(value).isoformat() == value
        except ValueError:
            return False
    return True


def evaluate(request, issues, *, ledger_complete, prices_complete):
    """Match all unresolved issues. Omitted scope = all. Omitted input = possible match.
    ledger_complete means every expected source block is mapped or represented by an issue.
    prices_complete includes eligibility and coverage for every requested room-night.
    """
    def stop(reason):
        return {"decision": "RECHECK", "reasons": [reason], "affected": {}}

    if ledger_complete is not True:
        return stop("INCOMPLETE_LEDGER")
    if not isinstance(issues, list) or not isinstance(request, dict):
        return stop("BAD_INPUT")
    if set(request) - (DIMENSIONS - {"night"} | {"nights"}):
        return stop("BAD_SELECTOR")
    for key in ("hotel", "room", "plan"):
        if not valid(key, request.get(key)):
            return stop("MISSING_" + key.upper())
    nights = request.get("nights")
    if (not isinstance(nights, list) or not nights or not all(valid("night", n) for n in nights)
            or len(set(nights)) != len(nights)):
        return stop("BAD_NIGHTS")
    if any(not valid(k,v) for k,v in request.items() if k != "nights" and v is not None):
        return stop("BAD_SELECTOR")
    affected, seen = {}, set()
    for item in issues:
        if not isinstance(item, dict) or set(item) != {"id", "scope"}:
            return stop("BAD_ISSUE")
        ident, scope = item["id"], item["scope"]
        if not valid("id", ident) or ident in seen or not isinstance(scope, dict):
            return stop("BAD_ISSUE")
        seen.add(ident)
        if any(key not in DIMENSIONS or not isinstance(vals, list) or not vals
               or not all(valid(key,v) for v in vals) for key,vals in scope.items()):
            return stop("BAD_SCOPE")
        if any(key != "night" and request.get(key) is not None and request[key] not in vals
               for key,vals in scope.items()):
            continue
        hits = [n for n in nights if n in scope.get("night", nights)]
        if hits:
            affected[ident] = hits
    reasons = list(affected)
    if prices_complete is not True:
        reasons.append("MISSING_OR_INELIGIBLE_RATE")
    return {"decision": ("NO_FULL_RATE" if prices_complete is not True else
                         "BASE_ONLY" if affected else "CHECKABLE"),
            "reasons": reasons, "affected": affected}


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8-sig") as f:
        data = json.load(f)
    print(json.dumps(evaluate(data.get("request"), data.get("issues"),
                              ledger_complete=data.get("ledger_complete"),
                              prices_complete=data.get("prices_complete")), ensure_ascii=False))
