"""Offline cancellation evidence. Input is a table matrix, never a flattened paragraph.
Only recognized layouts are accepted. Use separate evidence for notes outside the table.
"""
from collections import Counter
import re


def require(ok, message):
    if not ok:
        raise ValueError(message)


def clean(value):
    return " ".join((value or "").casefold().split()).replace("–", "-")


def interval(raw):
    value = clean(raw).removesuffix(" (days)")
    # Some layouts place the dash underneath the two numbers.
    value = re.sub(r"^(\d+) (\d+) ngày -$", r"\1 - \2 ngày", value)
    pair = re.fullmatch(r"(\d+) *- *(\d+) ngày", value)
    if pair:
        a, b = map(int, pair.groups())
        require(a <= b, "Reversed interval")
        return [a, b]
    match = re.fullmatch(r"(>|<|trong vòng) *(\d+) ngày", value)
    require(match, f"Unrecognized deadline {raw!r}")
    op, n = match[1], int(match[2])
    if op == ">":
        return [n + 1, None]
    require(n or op != "<", "Empty interval")
    # Inclusive candidate only. When the same day is in another tier it is unresolved.
    return [0, n - (op == "<")]


def fee(raw):
    key = clean(raw)
    if key in ("không tính phí", "miễn phí/ free of charge"):
        return 0, "FREE"
    match = re.fullmatch(r"(50|100)% (tổng tiền phòng|tiền phòng hủy/ half charge of cancellation|tiền phòng/ full charge of cancellation)", key)
    require(match, f"Unrecognized fee or basis {raw!r}")
    require("/" not in key or (match[1] == "50") == ("half" in key), "Bilingual disagreement")
    return int(match[1]), ("ROOM_TOTAL" if "tổng" in key else "CANCELLED_ROOMS" if "hủy" in key else "ROOM_AMOUNT")


def extract(table, ref):
    """ref must be verified by the caller against the chosen rate source."""
    require(all(ref.get(k) for k in ("source_id", "sha256", "page", "table", "plan")), "Missing evidence")
    require(re.fullmatch(r"[a-f0-9]{64}", ref["sha256"]), "Invalid digest")
    header = list(map(clean, table[0]))
    warnings = []
    if header == ["sốlượng", "ngày thường", "lễ tết", "chi phí phạt hủy"]:
        require(len(table) >= 4 and len(table) % 3 == 1, "Incomplete room band")
        columns, first = (1, 2), 1
        labels = ["Ngày thường", "Lễ Tết"]
    else:
        require(len(table) == 6 and len(header)==3 and "no show" in clean(table[-1][0]), "Unknown layout")
        require(list(map(clean,table[1])) == ["mùa thường/ normal season","mùa cao điểm & lễ tết/ high season & peak period","phí hủy phòng/ cancellation charge"], "Unknown scope")
        match = re.fullmatch(r"đặt phòng khách (lẻ|đoàn) \((dưới|trên) (\d+) phòng\)/ (fit|git) booking \((under|from) (\d+) rooms\)", header[0])
        require(match and match[3] == match[6], "Inconsistent room count")
        n = int(match[3])
        if match[2] == "dưới" and match[5] == "under":
            band = [1, n-1]
        else:
            require(match[2]=="trên" and match[5]=="from", "Unrecognized room limit")
            band = [n+1, None]
            warnings.append({"rooms": n, "reason":"BILINGUAL_CONFLICT","raw":table[0][0]})
        columns, first = (0, 1), 2
        labels = ["Mùa thường", "Cao điểm & lễ Tết"]
        warnings.append({"reason":"SEPARATE_EVENT","raw":table[-1][0]})
    rows = []
    for i, line in enumerate(table[first:len(table) if first==1 else -1], first):
        require(len(line) == len(header), "Wrong column count")
        if first == 1:
            if (i-1)%3 == 0:
                text = clean(line[0])
                pair = re.fullmatch(r"từ (\d+) *-? *(\d+) *-? phòng",text)
                above = re.fullmatch(r"trên (\d+) phòng",text)
                require(above or pair and "-" in text, "Ambiguous room band")
                band = list(map(int,pair.groups())) if pair else [int(above[1])+1,None]
                require(band[0] == (1 if i==1 else (rows[-1]["rooms"][1] or -2)+1) and
                        (band[1] is None or band[0] <= band[1]), "Missing or overlapping room band")
            else:
                require(not line[0], "Broken merged room cell")
        pct, basis = fee(line[-1])
        require(pct == [0,50,100][(i-first)%3], "Missing fee tier")
        for col, label in zip(columns,labels):
            rows.append(dict(ref, row=i+1, column=col+1, event="CANCEL", unit="DAY",
                        rooms=band, scope=label, days=interval(line[col]), percent=pct,
                        basis=basis, raw_deadline=line[col], raw_charge=line[-1],
                        raw_group=table[i-(i-1)%3][0] if first==1 else table[0][0],
                        raw_scope=table[first-1][col]))
    if first==1:
        require(band[1] is None, "Open-ended room band missing")
    return rows, warnings


def verify(expected, candidate):
    """Compare with independent source inventory. Detect omissions, duplicates and changed scope."""
    from json import dumps
    def bag(rows):
        return Counter(dumps(r, ensure_ascii=False, sort_keys=True) for r in rows)
    require(expected and bag(expected)==bag(candidate), "Evidence or rule mismatch")


def spans(rows):
    """Whole-day preview, never a calculation of legal notice time."""
    require(rows and all(all(r[k] == rows[0][k] for k in
            ("sha256","source_id","page","table","plan","event","rooms","scope","unit")) for r in rows),
            "Mixed policy scopes")
    edges = {0}
    for r in rows:
        a,b = r["days"]
        edges.add(a)
        if b is not None:
            edges.add(b+1)
    edges = sorted(edges)
    result = []
    for a,b in zip(edges, edges[1:]+[None]):
        match = [r for r in rows if r["days"][0]<=a and (r["days"][1] is None or a<=r["days"][1])]
        result.append(dict(lo=a, hi=None if b is None else b-1,
                      percent=match[0]["percent"] if len(match)==1 else None,
                      basis=match[0]["basis"] if len(match)==1 else None,
                      reason=None if len(match)==1 else "OVERLAP" if match else "GAP",
                      rows=[r["row"] for r in match]))
    return result


def audit_scope(records, original, plan_id, tables, candidate):
    """Compare a V3 draft's sidecar cells with an independent, page-indexed table inventory.
    No write to the V3 file. Inputs are parsed (kind, record_id, payload) tuples.
    """
    import hashlib
    plans = [v for k, rid, v in records if k == 'RATE_PLAN' and rid == plan_id]
    require(len(plans) == 1, "Missing or duplicate rate plan")
    source_id = plans[0]['source_ref']
    docs = [v for k, rid, v in records if k == 'SOURCE_DOCUMENT' and rid == source_id]
    require(len(docs) == 1 and docs[0]['inclusion'] == 'IMPORTABLE', "Ineligible rate source")
    sha = hashlib.sha256(original).hexdigest()
    require(sha == docs[0]['sha256'], "Rate source changed")
    inventory, notes, buckets, seen = [], [], {}, set()
    for t in tables:
        key = (t['page'], t['table'])
        require(key not in seen and all(isinstance(n,int) and n>0 for n in key), "Invalid table locator")
        require(not docs[0].get('page_count') or key[0]<=int(docs[0]['page_count']), "Page outside document")
        seen.add(key)
        rules, flags = extract(t['matrix'], dict(source_id=source_id, sha256=sha, plan=plan_id,
                                                page=key[0], table=key[1]))
        inventory.extend(rules)
        for flag in flags:
            notes.append(dict(flag, page=key[0], table=key[1]))
        for r in rules:
            buckets.setdefault((key,tuple(r['rooms']),r['scope']),[]).append(r)
    verify(inventory,candidate)
    bands = []
    for (key,rooms,label),rules in buckets.items():
        bands.append(dict(page=key[0],table=key[1],rooms=rooms,scope=label,intervals=spans(rules)))
    return dict(plan=plan_id,source_id=source_id,sha256=sha,cells=len(inventory),bands=bands,notes=notes)


if __name__ == '__main__':
    import argparse
    import csv
    import json
    from pathlib import Path
    parser = argparse.ArgumentParser(description="Check one plan, one V3 file and independent cancellation evidence.")
    for field in ('csv','source','inventory','candidate'):
        parser.add_argument(field, type=Path)
    parser.add_argument('plan_id')
    args = parser.parse_args()
    with args.csv.open(encoding='utf-8-sig',newline='') as f:
        records = [(x['record_type'],x['record_id'],json.loads(x['payload_json'])) for x in csv.DictReader(f)]
    print(json.dumps(audit_scope(records,args.source.read_bytes(),args.plan_id,
                     json.loads(args.inventory.read_text('utf-8-sig')),
                     json.loads(args.candidate.read_text('utf-8-sig'))),ensure_ascii=False,indent=2))
